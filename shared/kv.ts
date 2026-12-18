// App data persistence shared by the server, the workspace preview and the published app host.
//
// Generated apps keep using localStorage. Inside the sandboxed iframe, the runtime shim replaces
// localStorage with an in-memory store seeded from a snapshot (window.__ATOMS_KV__) and reports
// every change to the parent page with postMessage. The parent (workspace preview or the
// published app's host page) sends those changes to the server, scoped per project and visitor.

export type KvOp = { op: "set"; key: string; value: string } | { op: "remove"; key: string } | { op: "clear" };

export const KV_LIMITS = {
  maxKeys: 500,
  maxKeyChars: 200,
  maxTotalChars: 2_000_000,
  maxOpsPerRequest: 200,
};

/** Validates untrusted ops coming from a browser. Returns null if any op is malformed. */
export function parseKvOps(input: unknown): KvOp[] | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > KV_LIMITS.maxOpsPerRequest) return null;
  return parseKvOpList(input);
}

/** Validates a list of ops of any length (what a page kept for later is not one request). */
export function parseKvOpList(input: unknown): KvOp[] | null {
  if (!Array.isArray(input)) return null;
  const out: KvOp[] = [];
  for (const raw of input) {
    const o = raw as Record<string, unknown>;
    if (o?.op === "clear") out.push({ op: "clear" });
    else if (o?.op === "remove" && typeof o.key === "string" && o.key.length <= KV_LIMITS.maxKeyChars) out.push({ op: "remove", key: o.key });
    else if (o?.op === "set" && typeof o.key === "string" && o.key.length <= KV_LIMITS.maxKeyChars && typeof o.value === "string")
      out.push({ op: "set", key: o.key, value: o.value });
    else return null;
  }
  return out;
}

/** Collapses a queue of ops: only the last write per key matters, and "clear" drops everything before it. */
export function compactKvOps(ops: KvOp[]): KvOp[] {
  let cleared = false;
  const byKey = new Map<string, KvOp>();
  for (const op of ops) {
    if (op.op === "clear") {
      cleared = true;
      byKey.clear();
    } else {
      byKey.delete(op.key);
      byKey.set(op.key, op);
    }
  }
  return [...(cleared ? [{ op: "clear" } as KvOp] : []), ...byKey.values()];
}

/** Puts the data snapshot in front of the runtime shim, which reads it at startup. */
export function injectKvSnapshot(html: string, data: Record<string, string>): string {
  const json = JSON.stringify(data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const tag = `<script>window.__ATOMS_KV__=${json};</script>`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${tag}`) : tag + html;
}

/** Applies ops to a data snapshot (used to lay unsent changes over what the server returned). */
export function applyKvOps(data: Record<string, string>, ops: KvOp[]): Record<string, string> {
  let out = { ...data };
  for (const op of ops) {
    if (op.op === "clear") out = {};
    else if (op.op === "remove") delete out[op.key];
    else out[op.key] = op.value;
  }
  return out;
}

export const kvPendingKey = (projectId: string) => `atoms.kvPending.${projectId}`;

export interface KvOutboxDeps {
  /** Posts a batch. Resolves with the HTTP status (and the server's message); rejects on a network failure. */
  send(ops: KvOp[], keepalive: boolean): Promise<{ status: number; error?: string }>;
  /** Where unsent changes wait until the server has them. Optional: without it they only live in memory. */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  onError(message: string): void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export const KV_RETRY = { firstMs: 1000, maxMs: 30_000 };

/**
 * Sends a preview app's storage changes to the server without losing them:
 * - one batch in flight at a time, queued changes collapsed into the next batch;
 * - every change not yet confirmed by the server is kept in `storage`, so a reload or a closed
 *   tab re-sends it next time (`pending()` lets the page lay it over the server's snapshot);
 * - a network failure, a 5xx or a 429 is retried with backoff; a rejected batch (bad data, over
 *   the limit, app gone) is dropped and reported, since sending it again cannot succeed;
 * - `flushNow()` (page hidden or closing) sends whatever is queued at once, with keepalive.
 *
 * The published app's host page runs the same logic in plain JS (server/published.ts).
 */
export class KvOutbox {
  private queue: KvOp[] = [];
  private inflight = new Map<number, KvOp[]>();
  private nextId = 0;
  private sending = false;
  private retryMs = 0;
  private timer: unknown;
  private warnedOffline = false;

  constructor(
    private projectId: string,
    private deps: KvOutboxDeps,
  ) {
    const saved = this.read();
    if (saved.length) {
      this.queue = saved;
      this.flush();
    }
  }

  /** Changes the server has not confirmed yet, oldest first. */
  pending(): KvOp[] {
    return compactKvOps([...[...this.inflight.values()].flat(), ...this.queue]);
  }

  push(op: KvOp) {
    this.queue.push(op);
    this.save();
    this.flush();
  }

  /** Sends what is queued right now, even while another batch is in flight (page hidden or closing). */
  flushNow() {
    if (this.queue.length === 0) return;
    this.cancelTimer();
    this.sendBatch(true);
  }

  /** Back online: retry now instead of waiting out the backoff. */
  retryNow() {
    if (!this.timer) return;
    this.cancelTimer();
    this.flush();
  }

  private flush() {
    if (this.sending || this.timer || this.queue.length === 0) return;
    this.sending = true;
    this.sendBatch(false);
  }

  private sendBatch(keepalive: boolean) {
    const id = this.nextId++;
    // The server takes at most maxOpsPerRequest ops a request; the rest goes in the next batch.
    const all = compactKvOps(this.queue);
    const ops = all.slice(0, KV_LIMITS.maxOpsPerRequest);
    this.queue = all.slice(KV_LIMITS.maxOpsPerRequest);
    this.inflight.set(id, ops);
    const done = (outcome: "ok" | "retry" | "drop", message?: string) => {
      this.inflight.delete(id);
      if (outcome === "retry") this.queue = compactKvOps([...ops, ...this.queue]);
      this.save();
      if (outcome === "ok") {
        this.retryMs = 0;
        this.warnedOffline = false;
      } else if (outcome === "drop") this.deps.onError(message ?? "数据保存失败");
      else this.scheduleRetry();
      if (!keepalive) {
        this.sending = false;
        this.flush();
      } else if (outcome === "ok" && this.queue.length) this.flushNow();
    };
    this.deps.send(ops, keepalive).then(
      ({ status, error }) => {
        if (status >= 200 && status < 300) done("ok");
        else if (status >= 500 || status === 429 || status === 0) done("retry");
        else done("drop", error ?? `数据保存失败（${status}）`);
      },
      () => done("retry"),
    );
  }

  private scheduleRetry() {
    if (!this.warnedOffline) {
      this.warnedOffline = true;
      this.deps.onError("网络异常，数据暂存在本机，正在重试保存…");
    }
    if (this.timer) return;
    this.retryMs = this.retryMs ? Math.min(this.retryMs * 2, KV_RETRY.maxMs) : KV_RETRY.firstMs;
    const set = this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.timer = set(() => {
      this.timer = undefined;
      this.flush();
    }, this.retryMs);
  }

  private cancelTimer() {
    if (!this.timer) return;
    (this.deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = undefined;
  }

  private read(): KvOp[] {
    try {
      const raw = this.deps.storage?.getItem(kvPendingKey(this.projectId));
      return (raw && parseKvOpList(JSON.parse(raw))) || [];
    } catch {
      return [];
    }
  }

  private save() {
    const s = this.deps.storage;
    if (!s) return;
    try {
      const ops = this.pending();
      if (ops.length) s.setItem(kvPendingKey(this.projectId), JSON.stringify(ops));
      else s.removeItem(kvPendingKey(this.projectId));
    } catch {
      // Storage full or unavailable: changes still go out, they just would not survive a reload.
    }
  }
}
