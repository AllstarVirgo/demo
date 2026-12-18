import { describe, expect, it, vi } from "vitest";
import { createApp } from "../server/app";
import { config } from "../server/config";
import { sanitizeTranscript } from "../server/agent/runner";
import type { ProjectDetail } from "../shared/protocol";
import { readEvents, setup } from "./helpers";

// End-to-end through the real pi-agent-core loop, tools, persistence and SSE,
// with the scripted offline model (no API key configured in tests).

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
    // Each tool card appears as soon as the model starts generating the call (then updates when it
    // runs), so the chat is not silent while a long file is being written.
    const started = events.filter((e): e is Extract<typeof e, { type: "tool_started" }> => e.type === "tool_started");
    expect(new Set(started.map((e) => e.toolCallId)).size).toBe(4);
    const appCall = started.find((e) => e.detail === "src/App.tsx")!;
    const firstSeen = events.findIndex((e) => e.type === "tool_started" && e.toolCallId === appCall.toolCallId);
    const progress = events.findIndex((e) => e.type === "tool_progress" && e.toolCallId === appCall.toolCallId);
    const finished = events.findIndex((e) => e.type === "tool_finished" && e.toolCallId === appCall.toolCallId);
    expect(firstSeen).toBeGreaterThanOrEqual(0);
    expect(progress).toBeGreaterThan(firstSeen); // ~1.1 KB file, streamed: at least one progress update
    expect(finished).toBeGreaterThan(progress);
    expect(types).toContain("files_changed");
    expect(types.at(-2)).toBe("version_created");
    expect(events.at(-1)).toEqual({ type: "run_finished", status: "done" });

    const detail = (await (await call(`/api/projects/${project.id}`)).json()) as ProjectDetail;
    expect(detail.files).toEqual(["src/App.tsx", "src/index.css", "src/main.tsx"]);
    expect(detail.activeRunId).toBeNull();
    expect(detail.versions).toHaveLength(1);
    // One row per model turn: two tool-calling steps, then the answer carrying the version card.
    const [user, ...rows] = detail.messages;
    expect(user!.role).toBe("user");
    expect(rows.map((r) => r.kind)).toEqual(["step", "step", "message"]);
    expect(rows.every((r) => r.role === "assistant" && r.runId === runId && r.status === "done")).toBe(true);
    expect(user!.runId).toBe(runId);
    const tools = rows.flatMap((r) => r.blocks).filter((b) => b.type === "tool");
    expect(tools).toHaveLength(4);
    expect(tools.every((b) => b.type === "tool" && b.status === "done")).toBe(true);
    expect(rows[0]!.blocks[0]).toMatchObject({ type: "text" });
    expect(rows[2]!.blocks.map((b) => b.type)).toEqual(["text", "version"]);
    expect(types.filter((t) => t === "message_started")).toHaveLength(3);
    expect(types.filter((t) => t === "message_finished")).toHaveLength(2);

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

  it("checkpoints the transcript after every turn", async () => {
    const { call, db } = setup();
    const save = vi.spyOn(db, "saveTranscript");
    const { runId } = (await (
      await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "计数器" }) })
    ).json()) as { runId: string };
    await readEvents(await call(`/api/runs/${runId}/events`));
    // Three model turns, plus the save when the run finishes.
    expect(save).toHaveBeenCalledTimes(4);
    // The first checkpoint already holds the user prompt, the first turn and its tool results.
    const first = save.mock.calls[0]![1] as { role: string }[];
    expect(first.map((m) => m.role).slice(-5)).toEqual(["user", "assistant", "toolResult", "toolResult", "toolResult"]);
  });

  it("puts the closing cards on a fresh answer row when the run ends on a step", async () => {
    const { call } = setup();
    const limit = config.limits.maxTurnsPerRun;
    config.limits.maxTurnsPerRun = 1;
    try {
      const { project, runId } = (await (
        await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "计数器" }) })
      ).json()) as { project: { id: string }; runId: string };
      const events = await readEvents(await call(`/api/runs/${runId}/events`));
      expect(events.at(-1)).toMatchObject({ type: "run_finished", status: "error" });

      const detail = (await (await call(`/api/projects/${project.id}`)).json()) as ProjectDetail;
      const rows = detail.messages.filter((m) => m.role === "assistant");
      expect(rows.map((r) => [r.kind, r.status])).toEqual([
        ["step", "done"],
        ["message", "error"],
      ]);
      expect(rows[1]!.blocks.map((b) => b.type)).toEqual(["version", "error"]);
    } finally {
      config.limits.maxTurnsPerRun = limit;
    }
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
