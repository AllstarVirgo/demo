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
