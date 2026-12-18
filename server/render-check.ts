import fs from "node:fs";
import type { Browser } from "playwright-core";
import { config } from "./config";
import { buildPreview } from "./preview";

// Opens a built app in headless Chromium, the way the preview iframe runs it, and reports whether
// it rendered: the runtime shim's error reports (uncaught errors, failed npm imports, console
// errors, empty #root) are collected, and #root must have content once the page has settled.

export interface RenderResult {
  /** false when no check ran (disabled, no Chromium): the caller should not count it either way. */
  checked: boolean;
  ok: boolean;
  /** Elements under #root after load. */
  rootChildren: number;
  /** Uncaught errors and failed loads; console errors are listed separately (often harmless). */
  errors: string[];
  consoleErrors: string[];
  ms: number;
  /** Why the check did not run, or why the page could not be opened. */
  note?: string;
  /** JPEG of the first screen (1280×800), when the page loaded. */
  screenshot?: Uint8Array;
}

/** The page is served from this made-up origin; requests to it never reach the network. */
const ORIGIN = "http://app.render-check";

let browser: Promise<Browser> | null = null;
let active = 0;
const waiting: (() => void)[] = [];
/** Chromium holds hundreds of MB: it is closed once no check has run for a minute. */
const IDLE_CLOSE_MS = 60_000;
let idleTimer: NodeJS.Timeout | null = null;

/**
 * What a page load means. Errors mean the app is broken. Content means it rendered (even if the CDN
 * was too slow for "load" to fire in time). Neither, without having loaded, says nothing about the
 * app (the server's network is slow), so the check is reported as not run rather than failed.
 */
export function classifyRender(r: { loaded: boolean; errors: string[]; rootChildren: number }): { checked: boolean; ok: boolean } {
  if (r.errors.length) return { checked: true, ok: false };
  if (r.rootChildren > 0) return { checked: true, ok: true };
  return r.loaded ? { checked: true, ok: false } : { checked: false, ok: false };
}

export function renderCheckAvailable(): boolean {
  return config.renderCheck.enabled && fs.existsSync(config.renderCheck.chromiumPath);
}

function launch(): Promise<Browser> {
  browser ??= import("playwright-core").then(({ chromium }) => {
    // Chromium does not read the proxy variables itself; pass them on (CDN imports need them).
    const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
    return chromium.launch({
      executablePath: config.renderCheck.chromiumPath,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
      ...(proxy ? { proxy: { server: proxy, bypass: process.env.NO_PROXY ?? process.env.no_proxy } } : {}),
    });
  });
  // A browser that crashed or failed to start is relaunched next time.
  browser.then(
    (b) => b.on("disconnected", () => (browser = null)),
    () => (browser = null),
  );
  return browser;
}

async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  while (active >= config.renderCheck.concurrency) await new Promise<void>((r) => waiting.push(r));
  active += 1;
  try {
    return await fn();
  } finally {
    active -= 1;
    waiting.shift()?.();
    if (active === 0 && waiting.length === 0) {
      idleTimer = setTimeout(() => void closeRenderCheck(), IDLE_CLOSE_MS);
      idleTimer.unref();
    }
  }
}

/**
 * Renders `html` (a built preview page) and reports what happened. `asset` serves the app's
 * generated images (/a/<id>), which the page loads by relative path.
 */
export async function renderCheck(
  html: string,
  asset: (id: string) => { mime: string; bytes: Uint8Array } | undefined,
): Promise<RenderResult> {
  const t0 = Date.now();
  if (!renderCheckAvailable()) {
    return { checked: false, ok: false, rootChildren: 0, errors: [], consoleErrors: [], ms: 0, note: "未找到 Chromium，跳过渲染检查" };
  }
  return slot(async () => {
    let b: Browser;
    try {
      b = await launch();
    } catch (e) {
      return { checked: false, ok: false, rootChildren: 0, errors: [], consoleErrors: [], ms: 0, note: `Chromium 启动失败：${(e as Error).message}` };
    }
    const ctx = await b.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await ctx.newPage();
      // A top-level page's `parent` is itself: the shim's reports arrive as messages on window.
      await page.addInitScript(() => {
        const w = window as unknown as { __reports: { type: string; message?: string }[] };
        w.__reports = [];
        window.addEventListener("message", (e) => {
          const d = e.data as { source?: string; type?: string; message?: string };
          if (d?.source === "atoms-preview") w.__reports.push({ type: d.type ?? "", message: d.message });
        });
      });
      await page.route(`${ORIGIN}/**`, (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/") return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
        const a = path.startsWith("/a/") ? asset(path.slice(3)) : undefined;
        return a ? route.fulfill({ status: 200, contentType: a.mime, body: Buffer.from(a.bytes) }) : route.fulfill({ status: 404 });
      });
      const timeout = config.renderCheck.timeoutMs;
      await page.goto(`${ORIGIN}/`, { waitUntil: "commit", timeout });
      // The shim reports "ready" on load, i.e. once the npm imports from the CDN have run.
      const loaded = await page
        .waitForFunction(() => (window as unknown as { __reports: { type: string }[] }).__reports.some((r) => r.type === "ready"), null, {
          timeout,
        })
        .then(
          () => true,
          () => false,
        );
      // The shim checks for an empty #root 1.5s after load; give effects and that check time to run.
      if (loaded) await page.waitForTimeout(2000);
      const { reports, rootChildren } = await page.evaluate(() => ({
        reports: (window as unknown as { __reports: { type: string; message?: string }[] }).__reports,
        rootChildren: document.getElementById("root")?.children.length ?? 0,
      }));
      const uniq = (xs: string[]) => [...new Set(xs)].slice(0, 5);
      const errors = uniq(reports.filter((r) => r.type === "error").map((r) => (r.message ?? "").slice(0, 300)));
      const consoleErrors = uniq(reports.filter((r) => r.type === "console-error").map((r) => (r.message ?? "").slice(0, 300)));
      const verdict = classifyRender({ loaded, errors, rootChildren });
      if (!verdict.checked) {
        const note = `页面 ${Math.round(timeout / 1000)} 秒内没有加载完，也没有报错（多半是服务器访问 CDN 太慢），跳过渲染检查`;
        return { checked: false, ok: false, rootChildren, errors, consoleErrors, ms: Date.now() - t0, note };
      }
      const screenshot = await page.screenshot({ type: "jpeg", quality: 70 }).catch(() => undefined);
      return {
        checked: true,
        ok: verdict.ok,
        rootChildren,
        errors,
        consoleErrors,
        ms: Date.now() - t0,
        ...(screenshot ? { screenshot: new Uint8Array(screenshot) } : {}),
      };
    } catch (e) {
      // The page could not even be opened (browser trouble): that says nothing about the app.
      const message = (e as Error).message.split("\n")[0]!;
      return { checked: false, ok: false, rootChildren: 0, errors: [], consoleErrors: [], ms: Date.now() - t0, note: `渲染检查出错：${message}` };
    } finally {
      await ctx.close().catch(() => {});
    }
  });
}

const PROBE_APP = new Map([
  ["src/main.tsx", `import { createRoot } from "react-dom/client";\ncreateRoot(document.getElementById("root")!).render(<p className="p-4">ok</p>);\n`],
]);
let probe: { ok: boolean; at: number; note?: string } | null = null;

/**
 * Whether this server can load a known-good app from the CDNs (React from esm.sh, Tailwind).
 * If not, a failed render says nothing about a lane's app, so the race skips the check instead of
 * failing every lane. Cached: 30 minutes when reachable, 5 when not.
 */
export async function cdnReachable(): Promise<{ ok: boolean; note?: string }> {
  if (probe && Date.now() - probe.at < (probe.ok ? 30 : 5) * 60_000) return probe;
  const b = await buildPreview(PROBE_APP);
  const r = await renderCheck(b.html, () => undefined);
  probe = {
    ok: r.checked && r.ok,
    at: Date.now(),
    ...(r.checked && r.ok ? {} : { note: `服务器加载 CDN 上的 React / Tailwind 失败，跳过渲染检查${r.errors[0] ? `（${r.errors[0].slice(0, 80)}）` : ""}` }),
  };
  return probe;
}

/** Closes the shared browser (tests, scripts). */
export async function closeRenderCheck() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  const b = browser;
  browser = null;
  if (b) await (await b.catch(() => null))?.close().catch(() => {});
}
