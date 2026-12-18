// Host page for a published app at /p/:slug.
//
// The page itself is ours (same origin as the API) and only contains the bridge below. The
// generated app runs in a sandboxed iframe without allow-same-origin, exactly like the
// workspace preview, so it cannot read cookies or call the API as the visitor.

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function jsonForScript(value: unknown) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

// Mirrors KvOutbox in shared/kv.ts (keep the two in step; tests/kv-outbox.test.ts runs both):
// queue changes, collapse repeated writes, one batch at a time; keep unsent changes in this
// page's localStorage, retry failures with backoff, send what is queued when the page is hidden
// or closed, and lay unsent changes over the snapshot on the next visit.
export const BRIDGE = String.raw`
(function () {
  var cfg = window.__ATOMS_HOST__;
  var frame = document.getElementById("app");
  var KEY = "atoms.kvPending." + cfg.projectId, MAX_OPS = 200, FIRST_MS = 1000, MAX_MS = 30000;
  var queue = [], inflight = {}, nextId = 0, sending = false, retryMs = 0, timer = null, warnedOffline = false;
  var store = null;
  try { store = window.localStorage; } catch (e) {}
  function compact(ops) {
    var cleared = false, byKey = new Map();
    ops.forEach(function (o) {
      if (o.op === "clear") { cleared = true; byKey.clear(); }
      else { byKey.delete(o.key); byKey.set(o.key, o); }
    });
    return (cleared ? [{ op: "clear" }] : []).concat(Array.from(byKey.values()));
  }
  function pending() {
    var all = [];
    Object.keys(inflight).forEach(function (k) { all = all.concat(inflight[k]); });
    return compact(all.concat(queue));
  }
  function save() {
    if (!store) return;
    try {
      var ops = pending();
      if (ops.length) store.setItem(KEY, JSON.stringify(ops)); else store.removeItem(KEY);
    } catch (e) {}
  }
  function read() {
    try {
      var ops = JSON.parse((store && store.getItem(KEY)) || "[]");
      return Array.isArray(ops) ? ops.filter(function (o) {
        return o && (o.op === "clear" || (o.op === "remove" && typeof o.key === "string") ||
          (o.op === "set" && typeof o.key === "string" && typeof o.value === "string"));
      }) : [];
    } catch (e) { return []; }
  }
  function apply(data, ops) {
    var out = Object.assign({}, data);
    ops.forEach(function (o) {
      if (o.op === "clear") out = {};
      else if (o.op === "remove") delete out[o.key];
      else out[o.key] = o.value;
    });
    return out;
  }
  function flush() {
    if (sending || timer || !queue.length) return;
    sending = true;
    sendBatch(false);
  }
  function flushNow() {
    if (!queue.length) return;
    if (timer) { clearTimeout(timer); timer = null; }
    sendBatch(true);
  }
  function sendBatch(keepalive) {
    var id = nextId++;
    var all = compact(queue);
    var ops = all.slice(0, MAX_OPS);
    queue = all.slice(MAX_OPS);
    inflight[id] = ops;
    function done(outcome, message) {
      delete inflight[id];
      if (outcome === "retry") queue = compact(ops.concat(queue));
      save();
      if (outcome === "ok") { retryMs = 0; warnedOffline = false; }
      else if (outcome === "drop") warn(message || "数据保存失败");
      else scheduleRetry();
      if (!keepalive) { sending = false; flush(); }
      else if (outcome === "ok" && queue.length) flushNow();
    }
    fetch("/api/apps/" + cfg.projectId + "/kv", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ops: ops }),
      keepalive: keepalive
    }).then(function (r) {
      if (r.ok) return done("ok");
      if (r.status >= 500 || r.status === 429) return done("retry");
      return r.json().catch(function () { return {}; }).then(function (b) { done("drop", b.error || ("数据保存失败（" + r.status + "）")); });
    }, function () { done("retry"); });
  }
  function scheduleRetry() {
    if (!warnedOffline) { warnedOffline = true; warn("网络异常，数据暂存在本机，正在重试保存…"); }
    if (timer) return;
    retryMs = retryMs ? Math.min(retryMs * 2, MAX_MS) : FIRST_MS;
    timer = setTimeout(function () { timer = null; flush(); }, retryMs);
  }
  function warn(text) {
    var el = document.getElementById("warn");
    el.textContent = text; el.hidden = false;
    setTimeout(function () { el.hidden = true; }, 4000);
  }
  function injectSnapshot(html, data) {
    var json = JSON.stringify(data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    var tag = "<script>window.__ATOMS_KV__=" + json + ";<\/script>";
    return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, function (m) { return m + "\n" + tag; }) : tag + html;
  }
  window.addEventListener("message", function (e) {
    if (e.source !== frame.contentWindow) return;
    var d = e.data || {};
    if (d.source !== "atoms-preview") return;
    if (d.type === "kv" && d.op) { queue.push(d.op); save(); flush(); }
    if (d.type === "ready") document.getElementById("loading").hidden = true;
  });
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") flushNow(); });
  window.addEventListener("pagehide", flushNow);
  window.addEventListener("online", function () { if (timer) { clearTimeout(timer); timer = null; flush(); } });
  queue = read();
  frame.srcdoc = injectSnapshot(cfg.html, apply(cfg.data, queue));
  flush();
})();
`;

export function renderHostPage(opts: { name: string; projectId: string; appHtml: string; data: Record<string, string> }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(opts.name)}</title>
<style>
  html, body { margin: 0; height: 100%; background: #fff; }
  #app { position: fixed; inset: 0; width: 100%; height: 100%; border: 0; background: #fff; }
  #loading { position: fixed; inset: 0; z-index: 1; display: grid; place-items: center; font: 14px system-ui, "PingFang SC", sans-serif; color: #71717a; background: #fafafa; }
  [hidden] { display: none !important; }
  #badge { position: fixed; right: 12px; bottom: 12px; z-index: 2; font: 12px system-ui, "PingFang SC", sans-serif; color: #52525b;
    background: rgba(255,255,255,.92); border: 1px solid #e4e4e7; border-radius: 999px; padding: 5px 10px; text-decoration: none; box-shadow: 0 2px 8px rgba(0,0,0,.06); }
  #warn { position: fixed; left: 50%; top: 12px; transform: translateX(-50%); z-index: 3; font: 13px system-ui, sans-serif; color: #991b1b;
    background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 6px 12px; }
</style>
</head>
<body>
<div id="loading">正在加载…</div>
<div id="warn" hidden></div>
<iframe id="app" title="${escapeHtml(opts.name)}" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"></iframe>
<a id="badge" href="/" target="_blank" rel="noopener">由 Atoms Demo 生成</a>
<script>window.__ATOMS_HOST__ = ${jsonForScript({ projectId: opts.projectId, html: opts.appHtml, data: opts.data })};</script>
<script>${BRIDGE}</script>
</body>
</html>`;
}

export function renderNotFound() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>应用不存在</title>
<style>body{margin:0;min-height:100vh;display:grid;place-content:center;gap:12px;text-align:center;font:15px system-ui,"PingFang SC",sans-serif;color:#52525b;background:#f4f4f5}a{color:#3b5bfd}</style></head>
<body><p>这个应用不存在，或者已经取消发布。</p><a href="/">去创建一个</a></body></html>`;
}
