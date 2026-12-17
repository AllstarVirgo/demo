import crypto from "node:crypto";
import * as esbuild from "esbuild";

// Generated apps are bundled on the server with esbuild. Local files come from the project's
// virtual file system; npm packages stay external and load from esm.sh through an import map,
// with React pinned to a single copy so hooks work across packages.

const REACT = "19.1.0";
const CDN = "https://esm.sh";

const BASE_IMPORTS: Record<string, string> = {
  react: `${CDN}/react@${REACT}`,
  "react/jsx-runtime": `${CDN}/react@${REACT}/jsx-runtime`,
  "react-dom": `${CDN}/react-dom@${REACT}?external=react`,
  "react-dom/client": `${CDN}/react-dom@${REACT}/client?external=react,react-dom`,
};

const ENTRY_CANDIDATES = ["src/main.tsx", "src/main.jsx", "src/main.ts", "src/main.js", "src/index.tsx", "src/index.jsx"];

export interface BuildResult {
  ok: boolean;
  html: string;
  errors: string[];
  /** npm imports used by the app (beyond React), mapped to their CDN URLs. */
  packages?: Record<string, string>;
}

/** Checks that each npm package URL resolves on the CDN. Returns one message per failure. */
export async function verifyPackages(packages: Record<string, string>, timeoutMs = 20_000): Promise<string[]> {
  const failures = await Promise.all(
    Object.entries(packages).map(async ([spec, url]) => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        await res.body?.cancel();
        return res.ok ? null : `npm package "${spec}" could not be loaded from the CDN (HTTP ${res.status}). Check the package name, or use a different package.`;
      } catch {
        return null; // network trouble is not the app's fault; the browser will retry
      }
    }),
  );
  return failures.filter((f): f is string => f !== null);
}

export const DEFAULT_INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>App</title>
    <script src="https://cdn.tailwindcss.com"></script>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`;

function isBare(spec: string) {
  return !spec.startsWith(".") && !spec.startsWith("/") && !/^https?:\/\//.test(spec);
}

function resolveLocal(files: Map<string, string>, importer: string, spec: string): string | undefined {
  const baseDir = importer.includes("/") ? importer.slice(0, importer.lastIndexOf("/")) : "";
  const joined = spec.startsWith("/") ? spec.slice(1) : [baseDir, spec].filter(Boolean).join("/");
  const parts: string[] = [];
  for (const seg of joined.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== "." && seg !== "") parts.push(seg);
  }
  const p = parts.join("/");
  const exts = ["", ".tsx", ".ts", ".jsx", ".js", ".json", ".css", "/index.tsx", "/index.ts", "/index.jsx", "/index.js"];
  return exts.map((e) => p + e).find((c) => files.has(c));
}

function loaderFor(p: string): esbuild.Loader {
  const ext = p.slice(p.lastIndexOf(".") + 1);
  if (ext === "svg") return "dataurl";
  if (ext === "md" || ext === "txt" || ext === "html") return "text";
  return ext as esbuild.Loader; // tsx | ts | jsx | js | css | json
}

/** Runs inside the preview iframe: reports errors to the parent and stubs storage in opaque origins. */
const RUNTIME_SHIM = `
(function () {
  function post(type, payload) {
    try { parent.postMessage(Object.assign({ source: "atoms-preview", type: type }, payload), "*"); } catch (e) {}
  }
  function fmt(v) {
    if (v instanceof Error) return v.message;
    if (typeof v === "string") return v;
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }
  // Capture phase also sees load failures on elements (they don't bubble), e.g. a module
  // script whose npm import could not be fetched from the CDN.
  window.addEventListener("error", function (e) {
    var t = e.target;
    if (t && t !== window && t.tagName) {
      var src = t.src || t.href || "";
      post("error", {
        message: t.tagName === "SCRIPT" && !src
          ? "依赖模块加载失败：某个 import 的 npm 包无法从 CDN 加载（包名错误、版本不存在或网络问题）。"
          : "资源加载失败：<" + t.tagName.toLowerCase() + "> " + src
      });
      return;
    }
    post("error", { message: e.message || "Script error", stack: e.error && e.error.stack ? String(e.error.stack) : "" });
  }, true);
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    post("error", { message: "Unhandled promise rejection: " + fmt(r), stack: r && r.stack ? String(r.stack) : "" });
  });
  var origError = console.error;
  console.error = function () {
    post("console-error", { message: Array.prototype.map.call(arguments, fmt).join(" ") });
    return origError.apply(console, arguments);
  };
  // Sandboxed iframes without allow-same-origin cannot use Web Storage. localStorage is replaced
  // with a store seeded from window.__ATOMS_KV__ whose changes are sent to the parent page, which
  // saves them on the server. Without a snapshot it is in-memory only.
  function createStorage(seed, onChange) {
    var m = new Map(Object.entries(seed || {}));
    var api = {
      key: function (i) { return Array.from(m.keys())[i] ?? null; },
      getItem: function (k) { k = String(k); return m.has(k) ? m.get(k) : null; },
      setItem: function (k, v) {
        k = String(k); v = String(v);
        if (m.get(k) === v) return;
        m.set(k, v);
        onChange && onChange({ op: "set", key: k, value: v });
      },
      removeItem: function (k) {
        k = String(k);
        if (!m.has(k)) return;
        m.delete(k);
        onChange && onChange({ op: "remove", key: k });
      },
      clear: function () {
        if (!m.size) return;
        m.clear();
        onChange && onChange({ op: "clear" });
      }
    };
    // A Proxy keeps property-style access working: localStorage.foo, Object.keys(localStorage).
    return new Proxy(api, {
      get: function (t, p) {
        if (p === "length") return m.size;
        if (typeof p === "string" && !(p in t)) return m.has(p) ? m.get(p) : undefined;
        return t[p];
      },
      set: function (t, p, v) { api.setItem(p, v); return true; },
      deleteProperty: function (t, p) { api.removeItem(p); return true; },
      has: function (t, p) { return p in t || m.has(p); },
      ownKeys: function () { return Array.from(m.keys()); },
      getOwnPropertyDescriptor: function (t, p) {
        return m.has(p) ? { value: m.get(p), writable: true, enumerable: true, configurable: true } : undefined;
      }
    });
  }
  var seed = window.__ATOMS_KV__;
  var persistent = seed && typeof seed === "object";
  try {
    if (persistent) throw 0;
    window.localStorage.getItem("__probe__");
  } catch (e) {
    Object.defineProperty(window, "localStorage", {
      value: createStorage(persistent ? seed : {}, persistent ? function (op) { post("kv", { op: op }); } : null),
      configurable: true
    });
  }
  try { window.sessionStorage.getItem("__probe__"); }
  catch (e) { Object.defineProperty(window, "sessionStorage", { value: createStorage({}, null), configurable: true }); }
  // Module scripts run before "load", so by then the app has had its first render.
  window.addEventListener("load", function () {
    post("ready", {});
    setTimeout(function () {
      var root = document.getElementById("root");
      if (root && !root.children.length && !root.textContent.trim()) {
        post("error", { message: "应用没有渲染出任何内容（#root 为空）。请检查入口文件是否调用了 createRoot(...).render(...)，以及组件是否在渲染时提前返回了空内容。" });
      }
    }, 1500);
  });
})();
`;

function escapeScript(code: string) {
  return code.replace(/<\/script/gi, "<\\/script");
}

function errorPage(errors: string[]) {
  const items = errors.map((e) => `<pre>${e.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
body{font:14px/1.5 ui-monospace,Menlo,monospace;padding:24px;color:#991b1b;background:#fef2f2}
h1{font:600 16px system-ui;margin:0 0 12px}pre{white-space:pre-wrap;background:#fff;border:1px solid #fecaca;padding:12px;border-radius:8px}
</style></head><body><h1>Build failed</h1>${items}</body></html>`;
}

const cache = new Map<string, BuildResult>();

function hashFiles(files: Map<string, string>) {
  const h = crypto.createHash("sha256");
  for (const p of [...files.keys()].sort()) h.update(p).update("\0").update(files.get(p)!).update("\0");
  return h.digest("hex");
}

export async function buildPreview(files: Map<string, string>): Promise<BuildResult> {
  const key = hashFiles(files);
  const hit = cache.get(key);
  if (hit) return hit;
  const result = await build(files);
  cache.set(key, result);
  if (cache.size > 50) cache.delete(cache.keys().next().value!);
  return result;
}

async function build(files: Map<string, string>): Promise<BuildResult> {
  const entry = ENTRY_CANDIDATES.find((c) => files.has(c));
  if (!entry) {
    const errors = [`No entry file found. Create one of: ${ENTRY_CANDIDATES.slice(0, 2).join(", ")}`];
    return { ok: false, html: errorPage(errors), errors };
  }

  const bareImports = new Set<string>();
  const cssLinks = new Set<string>();

  const vfsPlugin: esbuild.Plugin = {
    name: "vfs",
    setup(b) {
      b.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === "entry-point") return { path: args.path, namespace: "vfs" };
        if (/^https?:\/\//.test(args.path)) return { path: args.path, external: true };
        if (isBare(args.path)) {
          if (args.path.endsWith(".css")) {
            cssLinks.add(`${CDN}/${args.path}`);
            return { path: args.path, namespace: "empty" };
          }
          bareImports.add(args.path);
          return { path: args.path, external: true };
        }
        const resolved = resolveLocal(files, args.importer, args.path);
        if (!resolved) return { errors: [{ text: `Cannot find "${args.path}" (imported from ${args.importer})` }] };
        return { path: resolved, namespace: "vfs" };
      });
      b.onLoad({ filter: /.*/, namespace: "vfs" }, (args) => ({
        contents: files.get(args.path)!,
        loader: loaderFor(args.path),
        resolveDir: "/",
      }));
      b.onLoad({ filter: /.*/, namespace: "empty" }, () => ({ contents: "", loader: "js" }));
    },
  };

  let js = "";
  let css = "";
  try {
    const out = await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: "esm",
      target: "es2022",
      jsx: "automatic",
      charset: "utf8", // keep Chinese text as-is instead of \uXXXX escapes (smaller, readable)
      outdir: "out",
      logLevel: "silent",
      plugins: [vfsPlugin],
      define: { "process.env.NODE_ENV": '"production"' },
    });
    for (const f of out.outputFiles) {
      if (f.path.endsWith(".js")) js = f.text;
      else if (f.path.endsWith(".css")) css = f.text;
    }
  } catch (e) {
    const failure = e as esbuild.BuildFailure;
    const errors = (failure.errors ?? [{ text: String(e) }]).map((m) =>
      m.location ? `${m.location.file}:${m.location.line}:${m.location.column}: ${m.text}\n  ${m.location.lineText}` : m.text,
    );
    return { ok: false, html: errorPage(errors), errors };
  }

  const imports: Record<string, string> = { ...BASE_IMPORTS };
  const packages: Record<string, string> = {};
  for (const spec of bareImports) {
    if (!imports[spec]) {
      imports[spec] = `${CDN}/${spec}${spec.includes("?") ? "&" : "?"}external=react,react-dom`;
      packages[spec] = imports[spec];
    }
  }

  // Use the project's index.html when present, minus dev-server script tags pointing at local files.
  let html = files.get("index.html") ?? DEFAULT_INDEX_HTML;
  html = html.replace(/<script[^>]*\bsrc=["'](?!https?:)[^"']*["'][^>]*>\s*<\/script>/gi, "");

  const head = [
    `<script>${RUNTIME_SHIM}</script>`,
    `<script type="importmap">${JSON.stringify({ imports })}</script>`,
    ...[...cssLinks].map((href) => `<link rel="stylesheet" href="${href}">`),
    css ? `<style>${css.replace(/<\/style/gi, "<\\/style")}</style>` : "",
  ].join("\n");
  const body = `<script type="module">${escapeScript(js)}</script>`;

  html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${head}`) : head + html;
  html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, () => `${body}\n</body>`) : html + body;
  return { ok: true, html, errors: [], packages };
}
