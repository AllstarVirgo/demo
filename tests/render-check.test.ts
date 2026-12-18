import { afterAll, describe, expect, it } from "vitest";
import { scoreLane } from "../server/agent/race";
import { config } from "../server/config";
import { openDb } from "../server/db";
import { buildPreview } from "../server/preview";
import { classifyRender, closeRenderCheck, renderCheck, renderCheckAvailable } from "../server/render-check";

// Real headless Chromium. The apps here use no npm packages and no CDN scripts, so no network is
// needed. Skipped where Chromium is not installed.

const INDEX = `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div></body></html>`;
const app = (main: string) =>
  new Map([
    ["index.html", INDEX],
    ["src/main.ts", main],
  ]);

const saved = { ...config.renderCheck };
config.renderCheck.enabled = true;
config.renderCheck.cdnProbe = false; // the apps here load nothing from the network
const available = renderCheckAvailable();
afterAll(async () => {
  Object.assign(config.renderCheck, saved);
  await closeRenderCheck();
});

describe("render verdict", () => {
  it("fails errors and blank pages, passes content, and skips pages that never loaded", () => {
    expect(classifyRender({ loaded: true, errors: ["boom"], rootChildren: 3 })).toEqual({ checked: true, ok: false });
    expect(classifyRender({ loaded: true, errors: [], rootChildren: 0 })).toEqual({ checked: true, ok: false });
    expect(classifyRender({ loaded: false, errors: [], rootChildren: 2 })).toEqual({ checked: true, ok: true }); // slow CDN, but rendered
    expect(classifyRender({ loaded: false, errors: [], rootChildren: 0 })).toEqual({ checked: false, ok: false }); // says nothing about the app
  });
});

describe.skipIf(!available)("render check", () => {
  const noAssets = () => undefined;

  it("passes an app that renders", async () => {
    const b = await buildPreview(app(`document.getElementById("root")!.innerHTML = "<h1>hi</h1>";`));
    const r = await renderCheck(b.html, noAssets);
    expect(r).toMatchObject({ checked: true, ok: true, rootChildren: 1, errors: [] });
    // A JPEG of the first screen, for the race card and the vision judge.
    expect([...r.screenshot!.slice(0, 2)]).toEqual([0xff, 0xd8]);
  }, 60_000);

  it("fails an app that throws, or renders nothing", async () => {
    const thrown = await renderCheck((await buildPreview(app(`throw new Error("boom");`))).html, noAssets);
    expect(thrown.ok).toBe(false);
    expect(thrown.errors.join("\n")).toContain("boom");

    const blank = await renderCheck((await buildPreview(app(`console.log("nothing");`))).html, noAssets);
    expect(blank.ok).toBe(false);
    expect(blank.rootChildren).toBe(0);
  }, 60_000);

  it("serves the app's generated images to the page", async () => {
    const db = openDb(":memory:");
    db.ensureUser("u");
    const p = db.createProject("u", "p");
    const svg = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>`);
    const asset = db.addAsset(p.id, { name: "x", prompt: "x", mime: "image/svg+xml", width: 4, height: 4, bytes: svg });
    const main = `const img = new Image(); img.src = "${asset.path}"; img.onload = () => document.getElementById("root")!.append(img);`;
    const r = await renderCheck((await buildPreview(app(main))).html, (id) => db.getAsset(id));
    expect(r).toMatchObject({ ok: true, rootChildren: 1 });
  }, 60_000);

  it("is part of a lane's score", async () => {
    const db = openDb(":memory:");
    const outcome = { status: "done" as const, toolCalls: 3, failedToolCalls: 0 };
    const good = await scoreLane(db, app(`document.getElementById("root")!.textContent = "ok"; document.getElementById("root")!.append(document.createElement("p"));`), outcome);
    expect(good.checks.find((c) => c.key === "render")).toMatchObject({ ok: true });
    expect(good).toMatchObject({ passed: true, total: 100 });
    expect(good.screenshot?.length).toBeGreaterThan(1000);
    const bad = await scoreLane(db, app(`throw new Error("boom");`), outcome);
    expect(bad.checks.find((c) => c.key === "render")).toMatchObject({ ok: false });
    expect(bad.passed).toBe(false);
    expect(bad.total).toBe(70);
  }, 60_000);
});
