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
  window.addEventListener("error", function (e) {
    post("error", { message: e.message || "Script error", stack: e.error && e.error.stack ? String(e.error.stack) : "" });
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    post("error", { message: "Unhandled promise rejection: " + fmt(r), stack: r && r.stack ? String(r.stack) : "" });
  });
  var origError = console.error;
  console.error = function () {
    post("console-error", { message: Array.prototype.map.call(arguments, fmt).join(" ") });
    return origError.apply(console, arguments);
  };
  // Sandboxed iframes without allow-same-origin cannot use Web Storage; fall back to memory.
  function memoryStorage() {
    var m = new Map();
    return {
      get length() { return m.size; },
      key: function (i) { return Array.from(m.keys())[i] ?? null; },
      getItem: function (k) { k = String(k); return m.has(k) ? m.get(k) : null; },
      setItem: function (k, v) { m.set(String(k), String(v)); },
      removeItem: function (k) { m.delete(String(k)); },
      clear: function () { m.clear(); }
    };
  }
  ["localStorage", "sessionStorage"].forEach(function (name) {
    try { window[name].getItem("__probe__"); }
    catch (e) { Object.defineProperty(window, name, { value: memoryStorage(), configurable: true }); }
  });
  window.addEventListener("load", function () { post("ready", {}); });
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
  for (const spec of bareImports) {
    if (!imports[spec]) imports[spec] = `${CDN}/${spec}${spec.includes("?") ? "&" : "?"}external=react,react-dom`;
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
  return { ok: true, html, errors: [] };
}
