import { describe, expect, it } from "vitest";
import { compactKvOps, injectKvSnapshot, parseKvOps } from "../shared/kv";
import { client, createBuiltProject, setup } from "./helpers";

const json = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });

describe("app data (generated apps' localStorage)", () => {
  it("is saved per project and per visitor, and private until published", async () => {
    const { app, call } = setup();
    const id = await createBuiltProject(call);

    expect((await call(`/api/apps/${id}/kv`, json({ ops: [{ op: "set", key: "count", value: "2" }] }))).status).toBe(200);
    expect(await (await call(`/api/apps/${id}/kv`)).json()).toEqual({ data: { count: "2" } });

    // Another visitor cannot use an unpublished app's data at all.
    const stranger = client(app);
    expect((await stranger(`/api/apps/${id}/kv`)).status).toBe(404);
    expect((await stranger(`/api/apps/${id}/kv`, json({ ops: [{ op: "clear" }] }))).status).toBe(404);

    // Once published, they get their own empty scope; the owner's data is untouched.
    expect((await call(`/api/projects/${id}/publish`, { method: "POST" })).status).toBe(200);
    expect(await (await stranger(`/api/apps/${id}/kv`)).json()).toEqual({ data: {} });
    await stranger(`/api/apps/${id}/kv`, json({ ops: [{ op: "set", key: "count", value: "9" }] }));
    expect(await (await stranger(`/api/apps/${id}/kv`)).json()).toEqual({ data: { count: "9" } });
    expect(await (await call(`/api/apps/${id}/kv`)).json()).toEqual({ data: { count: "2" } });
  });

  it("applies remove/clear, rejects malformed ops and enforces the size limit atomically", async () => {
    const { call } = setup();
    const id = await createBuiltProject(call);
    await call(`/api/apps/${id}/kv`, json({ ops: [{ op: "set", key: "a", value: "1" }, { op: "set", key: "b", value: "2" }] }));
    await call(`/api/apps/${id}/kv`, json({ ops: [{ op: "remove", key: "a" }] }));
    expect(await (await call(`/api/apps/${id}/kv`)).json()).toEqual({ data: { b: "2" } });

    expect((await call(`/api/apps/${id}/kv`, json({ ops: [{ op: "set", key: "x", value: 1 }] }))).status).toBe(400);
    expect((await call(`/api/apps/${id}/kv`, json({ ops: [] }))).status).toBe(400);

    const huge = "x".repeat(2_100_000);
    const res = await call(`/api/apps/${id}/kv`, json({ ops: [{ op: "set", key: "c", value: "3" }, { op: "set", key: "big", value: huge }] }));
    expect(res.status).toBe(413);
    // Rolled back as a whole: "c" was not written either.
    expect(await (await call(`/api/apps/${id}/kv`)).json()).toEqual({ data: { b: "2" } });

    await call(`/api/apps/${id}/kv`, json({ ops: [{ op: "clear" }] }));
    expect(await (await call(`/api/apps/${id}/kv`)).json()).toEqual({ data: {} });
  });
});

describe("publishing", () => {
  it("serves a frozen snapshot at /p/:slug with the visitor's own data", async () => {
    const { app, call, db } = setup();
    const id = await createBuiltProject(call);
    expect(await (await call(`/api/projects/${id}/publish`)).json()).toEqual({ published: false });

    const pub = (await (await call(`/api/projects/${id}/publish`, { method: "POST" })).json()) as {
      published: boolean;
      path: string;
      upToDate: boolean;
      versionSeq: number;
    };
    expect(pub).toMatchObject({ published: true, upToDate: true, versionSeq: 1 });
    expect(pub.path).toMatch(/^\/p\/[a-z0-9]{10}$/);

    const visitor = client(app);
    await visitor(pub.path); // first visit assigns the visitor an id
    await visitor(`/api/apps/${id}/kv`, json({ ops: [{ op: "set", key: "count", value: "5" }] }));
    const page = await visitor(pub.path);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("由 Atoms Demo 生成");
    // The app runs sandboxed, without same-origin access.
    const iframeTag = html.match(/<iframe id="app"[^>]*>/)![0];
    expect(iframeTag).toMatch(/sandbox="allow-scripts/);
    expect(iframeTag).not.toMatch(/allow-same-origin/);
    // The visitor's data goes to the host page, which lays unsent changes over it before starting the app.
    expect(html).toContain('"data":{"count":"5"}');
    expect(html).toContain("计数器");

    // Editing after publishing does not change the live app until republished.
    db.putFile(id, "src/App.tsx", db.getFiles(id).get("src/App.tsx")!.replace("计数器", "新标题"));
    expect(await (await call(`/api/projects/${id}/publish`)).json()).toMatchObject({ upToDate: false });
    expect(await (await visitor(pub.path)).text()).not.toContain("新标题");
    await call(`/api/projects/${id}/publish`, { method: "POST" });
    expect(await (await visitor(pub.path)).text()).toContain("新标题");
    // Same link after republishing.
    expect(((await (await call(`/api/projects/${id}/publish`)).json()) as { path: string }).path).toBe(pub.path);

    // Unpublish: link and visitor data access go away.
    await call(`/api/projects/${id}/publish`, { method: "DELETE" });
    expect((await visitor(pub.path)).status).toBe(404);
    expect((await visitor(`/api/apps/${id}/kv`)).status).toBe(404);
  });

  it("refuses to publish a broken build or someone else's project", async () => {
    const { app, call, db } = setup();
    const id = await createBuiltProject(call);
    db.putFile(id, "src/App.tsx", "export default function App( {");
    const res = await call(`/api/projects/${id}/publish`, { method: "POST" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/构建失败/);
    expect((await client(app)(`/api/projects/${id}/publish`, { method: "POST" })).status).toBe(404);
  });
});

describe("kv helpers", () => {
  it("compacts queued ops", () => {
    expect(
      compactKvOps([
        { op: "set", key: "a", value: "1" },
        { op: "set", key: "b", value: "1" },
        { op: "clear" },
        { op: "set", key: "a", value: "2" },
        { op: "set", key: "a", value: "3" },
        { op: "remove", key: "c" },
      ]),
    ).toEqual([{ op: "clear" }, { op: "set", key: "a", value: "3" }, { op: "remove", key: "c" }]);
  });

  it("validates ops and escapes the injected snapshot", () => {
    expect(parseKvOps([{ op: "set", key: "k", value: "v" }])).toEqual([{ op: "set", key: "k", value: "v" }]);
    expect(parseKvOps([{ op: "drop" }])).toBeNull();
    expect(parseKvOps("nope")).toBeNull();
    const html = injectKvSnapshot("<html><head></head><body></body></html>", { k: "</script><b>" });
    expect(html).not.toContain("</script><b>");
    expect(html).toContain("\\u003c/script>\\u003cb>");
  });
});

describe("tool card events", () => {
  it("upserts a card announced early, shows progress while running, drops it when finished", async () => {
    const { applyRunEvent, messageFromStart } = await import("../shared/protocol");
    let m = messageFromStart({ type: "message_started", messageId: "m", agent: "alex", runId: "r", createdAt: 0 });
    m = applyRunEvent(m, { type: "tool_started", toolCallId: "t", name: "write_file", label: "写入文件", detail: "" });
    m = applyRunEvent(m, { type: "tool_progress", toolCallId: "t", detail: "src/App.tsx", progress: "已生成 2.3 KB" });
    m = applyRunEvent(m, { type: "tool_started", toolCallId: "t", name: "write_file", label: "写入文件", detail: "src/App.tsx" });
    expect(m.blocks).toEqual([
      { type: "tool", toolCallId: "t", name: "write_file", label: "写入文件", detail: "src/App.tsx", status: "running", progress: "已生成 2.3 KB" },
    ]);
    m = applyRunEvent(m, { type: "tool_finished", toolCallId: "t", ok: true, summary: "Created src/App.tsx" });
    expect(m.blocks).toEqual([
      { type: "tool", toolCallId: "t", name: "write_file", label: "写入文件", detail: "src/App.tsx", status: "done", summary: "Created src/App.tsx" },
    ]);
  });
});
