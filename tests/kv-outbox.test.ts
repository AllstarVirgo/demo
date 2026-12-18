import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KvOutbox, kvPendingKey, type KvOp } from "../shared/kv";
import { BRIDGE } from "../server/published";

// The same scenarios run against KvOutbox (workspace preview) and the published page's bridge,
// which is a plain-JS copy of it.

type Reply = number | "network";
interface Harness {
  /** Ops of each request sent, with whether it used keepalive. */
  sent: { ops: KvOp[]; keepalive: boolean }[];
  /** What the next requests answer; each request takes one (default 200). Unanswered requests hang until `release()`. */
  replies: Reply[];
  storage: Map<string, string>;
  errors: string[];
  push(op: KvOp): void;
  flushNow(): void;
  online(): void;
  /** Data the app starts with on this page load. */
  startData(): Record<string, string>;
  hold: boolean;
  release(): Promise<void>;
}

const set = (key: string, value: string): KvOp => ({ op: "set", key, value });
const storageOf = (m: Map<string, string>) => ({
  getItem: (k: string) => m.get(k) ?? null,
  setItem: (k: string, v: string) => void m.set(k, v),
  removeItem: (k: string) => void m.delete(k),
});

function makeNet(h: Pick<Harness, "sent" | "replies" | "hold">) {
  const held: (() => void)[] = [];
  const send = (ops: KvOp[], keepalive: boolean) => {
    h.sent.push({ ops, keepalive });
    const answer = () => {
      const r = h.replies.shift() ?? 200;
      return r === "network" ? Promise.reject(new TypeError("Failed to fetch")) : Promise.resolve(r);
    };
    if (!h.hold) return answer();
    return new Promise<number>((resolve, reject) => held.push(() => answer().then(resolve, reject)));
  };
  const release = async () => {
    h.hold = false;
    while (held.length) held.shift()!();
    await flushMicrotasks();
  };
  return { send, release };
}

async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function outboxHarness(storage = new Map<string, string>(), server: Record<string, string> = {}): Harness {
  const h = { sent: [], replies: [], storage, errors: [], hold: false } as unknown as Harness;
  const net = makeNet(h);
  const box = new KvOutbox("p1", {
    storage: storageOf(storage),
    onError: (m) => h.errors.push(m),
    send: async (ops, keepalive) => ({ status: await net.send(ops, keepalive), error: "超过上限" }),
  });
  h.push = (op) => box.push(op);
  h.flushNow = () => box.flushNow();
  h.online = () => box.retryNow();
  h.startData = () => {
    let out = { ...server };
    for (const op of box.pending()) {
      if (op.op === "clear") out = {};
      else if (op.op === "remove") delete out[op.key];
      else out[op.key] = op.value;
    }
    return out;
  };
  h.release = net.release;
  return h;
}

function bridgeHarness(storage = new Map<string, string>(), server: Record<string, string> = {}): Harness {
  const h = { sent: [], replies: [], storage, errors: [], hold: false } as unknown as Harness;
  const net = makeNet(h);
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const on = (type: string, fn: (e: unknown) => void) => void (listeners[type] ??= []).push(fn);
  const fire = (type: string, e: unknown = {}) => (listeners[type] ?? []).forEach((fn) => fn(e));
  const frameWindow = {};
  const frame = { contentWindow: frameWindow, srcdoc: "" };
  const warnEl = { textContent: "", hidden: true };
  const doc = {
    visibilityState: "visible",
    getElementById: (id: string) => (id === "app" ? frame : id === "warn" ? warnEl : { hidden: false }),
    addEventListener: on,
  };
  const window = {
    __ATOMS_HOST__: { projectId: "p1", html: "<html><head></head><body></body></html>", data: server },
    localStorage: storageOf(storage),
    addEventListener: on,
  };
  const context = vm.createContext({
    window,
    document: doc,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    fetch: (_url: string, init: { body: string; keepalive: boolean }) =>
      net.send(JSON.parse(init.body).ops, init.keepalive).then((status) => ({
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve({ error: "超过上限" }),
      })),
    Map,
    Array,
    Object,
    JSON,
    Math,
  });
  Object.defineProperty(warnEl, "textContent", { set: (v: string) => h.errors.push(v), get: () => "" });
  vm.runInContext(BRIDGE, context);
  h.push = (op) => fire("message", { source: frameWindow, data: { source: "atoms-preview", type: "kv", op } });
  h.flushNow = () => {
    doc.visibilityState = "hidden";
    fire("visibilitychange");
    doc.visibilityState = "visible";
  };
  h.online = () => fire("online");
  h.startData = () => JSON.parse(frame.srcdoc.match(/window\.__ATOMS_KV__=(.*?);<\/script>/)![1]!.replace(/\\u003c/g, "<"));
  h.release = net.release;
  return h;
}

describe.each([
  ["workspace preview (KvOutbox)", outboxHarness],
  ["published page (bridge)", bridgeHarness],
])("app data sync: %s", (_name, make) => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("keeps a change through a network failure and retries it with backoff", async () => {
    const h = make();
    h.replies.push("network", 503);
    h.push(set("a", "1"));
    await flushMicrotasks();
    expect(h.sent).toHaveLength(1);
    expect(h.errors).toEqual(["网络异常，数据暂存在本机，正在重试保存…"]);
    // Kept in this browser until the server has it.
    expect(JSON.parse(h.storage.get(kvPendingKey("p1"))!)).toEqual([set("a", "1")]);
    // A change made while offline joins the retried batch.
    h.push(set("b", "2"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.sent[1]!.ops).toEqual([set("a", "1"), set("b", "2")]);
    // 503 again: the wait doubles, and the user is not warned twice.
    await vi.advanceTimersByTimeAsync(1999);
    expect(h.sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent).toHaveLength(3);
    expect(h.errors).toHaveLength(1);
    expect(h.storage.has(kvPendingKey("p1"))).toBe(false);
  });

  it("retries at once when the network comes back", async () => {
    const h = make();
    h.replies.push("network");
    h.push(set("a", "1"));
    await flushMicrotasks();
    h.online();
    await flushMicrotasks();
    expect(h.sent).toHaveLength(2);
    expect(h.storage.has(kvPendingKey("p1"))).toBe(false);
  });

  it("drops a batch the server rejects instead of retrying it forever", async () => {
    const h = make();
    h.replies.push(413);
    h.push(set("big", "x"));
    await flushMicrotasks();
    expect(h.errors).toEqual(["超过上限"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sent).toHaveLength(1);
    expect(h.storage.has(kvPendingKey("p1"))).toBe(false);
  });

  it("sends what is queued at once when the page is hidden, even with a batch in flight", async () => {
    const h = make();
    h.hold = true;
    h.push(set("a", "1"));
    h.push(set("b", "2")); // waits behind the batch in flight
    h.flushNow();
    expect(h.sent).toEqual([
      { ops: [set("a", "1")], keepalive: false },
      { ops: [set("b", "2")], keepalive: true },
    ]);
    await h.release();
    expect(h.storage.has(kvPendingKey("p1"))).toBe(false);
  });

  it("re-sends unconfirmed changes on the next visit and shows them straight away", async () => {
    const storage = new Map<string, string>();
    const first = make(storage);
    first.hold = true; // the tab closes before the server answers
    first.push(set("todo", "[1,2]"));
    first.push({ op: "remove", key: "old" });

    const next = make(storage, { todo: "[1]", old: "x", other: "y" });
    expect(next.startData()).toEqual({ todo: "[1,2]", other: "y" });
    await flushMicrotasks();
    expect(next.sent.at(-1)!.ops).toEqual([set("todo", "[1,2]"), { op: "remove", key: "old" }]);
    expect(storage.has(kvPendingKey("p1"))).toBe(false);
  });

  it("splits a large backlog into requests the server accepts", async () => {
    const h = make();
    h.replies.push("network");
    h.push(set("k0", "v"));
    await flushMicrotasks();
    for (let i = 1; i < 250; i++) h.push(set(`k${i}`, "v"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.sent.slice(1).map((s) => s.ops.length)).toEqual([200, 50]);
    expect(h.storage.has(kvPendingKey("p1"))).toBe(false);
  });
});
