import { describe, expect, it } from "vitest";
import { createApp } from "../server/app";
import { sanitizeTranscript } from "../server/agent/runner";
import { openDb } from "../server/db";
import { RunHub } from "../server/run-hub";
import type { ProjectDetail, RunEvent } from "../shared/protocol";

// End-to-end through the real pi-agent-core loop, tools, persistence and SSE,
// with the scripted offline model (no API key configured in tests).

function setup() {
  const db = openDb(":memory:");
  const hub = new RunHub();
  const app = createApp({ db, hub });
  let cookie = "";
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await app.request(path, {
      ...init,
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(init.headers ?? {}) },
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    return res;
  };
  return { db, hub, call };
}

async function readEvents(res: Response): Promise<RunEvent[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .map((chunk) => chunk.split("\n").find((l) => l.startsWith("data: "))?.slice(6))
    .filter((d): d is string => !!d && d !== "{}")
    .map((d) => JSON.parse(d) as RunEvent);
}

describe("agent run", () => {
  it("builds an app, streams events, persists files, messages and a version", async () => {
    const { call } = setup();
    const created = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "做一个计数器，带本地保存" }) });
    expect(created.status).toBe(201);
    const { project, runId } = (await created.json()) as { project: { id: string; name: string }; runId: string };
    expect(project.name).toBe("做一个计数器");

    const events = await readEvents(await call(`/api/runs/${runId}/events`));
    const types = events.map((e) => e.type);
    expect(types[0]).toBe("message_started");
    expect(types).toContain("text_delta");
    expect(types.filter((t) => t === "tool_started")).toHaveLength(4);
    expect(types).toContain("files_changed");
    expect(types.at(-2)).toBe("version_created");
    expect(events.at(-1)).toEqual({ type: "run_finished", status: "done" });

    const detail = (await (await call(`/api/projects/${project.id}`)).json()) as ProjectDetail;
    expect(detail.files).toEqual(["src/App.tsx", "src/index.css", "src/main.tsx"]);
    expect(detail.activeRunId).toBeNull();
    expect(detail.versions).toHaveLength(1);
    const [user, assistant] = detail.messages;
    expect(user!.role).toBe("user");
    expect(assistant!.status).toBe("done");
    expect(assistant!.blocks.filter((b) => b.type === "tool").every((b) => b.type === "tool" && b.status === "done")).toBe(true);

    const preview = (await (await call(`/api/projects/${project.id}/preview`)).json()) as { ok: boolean };
    expect(preview.ok).toBe(true);

    // Replay after a "reconnect": only events after the given sequence number.
    const replay = await readEvents(await call(`/api/runs/${runId}/events`, { headers: { "Last-Event-ID": String(events.length - 1) } }));
    expect(replay).toEqual([events.at(-1)]);
  });

  it("continues the conversation with an edit and supports restoring a version", async () => {
    const { call, db } = setup();
    const { project, runId } = (await (
      await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "计数器" }) })
    ).json()) as { project: { id: string }; runId: string };
    await readEvents(await call(`/api/runs/${runId}/events`));

    const second = await call(`/api/projects/${project.id}/messages`, { method: "POST", body: JSON.stringify({ text: "改一下标题" }) });
    expect(second.status).toBe(201);
    const { runId: run2 } = (await second.json()) as { runId: string };
    const ev2 = await readEvents(await call(`/api/runs/${run2}/events`));
    expect(ev2.at(-1)).toEqual({ type: "run_finished", status: "done" });
    expect(db.getFiles(project.id).get("src/App.tsx")).toContain("计数器 · 已更新");

    // The model-facing transcript carries both turns.
    const transcript = db.getTranscript(project.id) as { role: string }[];
    expect(transcript.filter((m) => m.role === "user")).toHaveLength(2);

    const detail = (await (await call(`/api/projects/${project.id}`)).json()) as ProjectDetail;
    expect(detail.versions.map((v) => v.seq)).toEqual([2, 1]);
    const v1 = detail.versions[1]!;
    expect((await call(`/api/projects/${project.id}/versions/${v1.id}/restore`, { method: "POST" })).status).toBe(200);
    expect(db.getFiles(project.id).get("src/App.tsx")).not.toContain("已更新");
  });

  it("isolates projects between anonymous users and validates input", async () => {
    const a = setup();
    const { project } = (await (
      await a.call("/api/projects", { method: "POST", body: JSON.stringify({ text: "app" }) })
    ).json()) as { project: { id: string } };
    const b = createApp({ db: a.db, hub: a.hub });
    expect((await b.request(`/api/projects/${project.id}`)).status).toBe(404);
    expect((await a.call("/api/projects", { method: "POST", body: JSON.stringify({ text: "  " }) })).status).toBe(400);
  });
});

describe("sanitizeTranscript", () => {
  it("drops trailing incomplete assistant turns", () => {
    const user = { role: "user", content: "hi" };
    const good = { role: "assistant", stopReason: "stop", content: [{ type: "text" }] };
    const dangling = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall" }] };
    const aborted = { role: "assistant", stopReason: "aborted", content: [] };
    expect(sanitizeTranscript([user, good, dangling, aborted] as never)).toEqual([user, good]);
    expect(sanitizeTranscript([user, good] as never)).toEqual([user, good]);
  });
});
