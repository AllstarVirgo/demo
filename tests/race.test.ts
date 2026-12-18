import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backends, type BackendRequest } from "../server/agent/models";
import { config } from "../server/config";
import type { ChatMessage, ProjectDetail, RaceInfo, RunEvent } from "../shared/protocol";
import { fakeJudge, readEvents, setup, type Call } from "./helpers";

// Race mode end to end, with scripted models: lanes build in parallel in their own copies of the
// project, are scored, and the picked one becomes the project's next version.

const original = { forRun: backends.forRun, forJudge: backends.forJudge, models: config.race.models };
beforeEach(() => {
  config.race.models = ["vendor/model-a", "vendor/model-b"];
});
afterEach(() => {
  backends.forRun = original.forRun;
  backends.forJudge = original.forJudge;
  config.race.models = original.models;
});

const GOOD_MAIN = `import { createRoot } from "react-dom/client";\ncreateRoot(document.getElementById("root")!).render(<h1>MODEL</h1>);\n`;

/** Per-model scripts: each lane writes its own entry file (or broken code). */
function scriptedLanes(write: Record<string, string | null>, opts: { slow?: boolean } = {}) {
  backends.forRun = (input: BackendRequest) => {
    const id = input.modelId ?? "main";
    const faux = fauxProvider({ provider: `faux-${id}`, models: [{ id }], ...(opts.slow ? { tokensPerSecond: 5 } : {}) });
    const content = write[id];
    faux.setResponses(
      content === null
        ? [fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Service Unavailable" })]
        : [
            fauxAssistantMessage([fauxToolCall("write_file", { path: "src/main.tsx", content: content ?? GOOD_MAIN })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText(`${id} 做好了。`)]),
          ],
    );
    const models = createModels();
    models.setProvider(faux.provider);
    return { models, model: faux.getModel() as Model<Api>, fallbacks: [] };
  };
}

async function startRace(call: Call, text = "做一个计数器", extra: object = {}) {
  const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text, race: true, ...extra }) });
  expect(res.status).toBe(201);
  return (await res.json()) as { project: { id: string }; runId: string };
}

function lastRace(events: RunEvent[]): RaceInfo {
  return events.filter((e): e is Extract<RunEvent, { type: "race_updated" }> => e.type === "race_updated").at(-1)!.race;
}

describe("race mode", () => {
  it("builds with every model in parallel, scores the lanes, and leaves the project untouched", async () => {
    const { call, db } = setup();
    const { project, runId } = await startRace(call);
    const events = await readEvents(await call(`/api/runs/${runId}/events`));

    expect(events[0]).toMatchObject({ type: "message_started", runId });
    expect(events.at(-1)).toEqual({ type: "run_finished", status: "done" });
    const race = lastRace(events);
    expect(race.status).toBe("done");
    expect(race.lanes.map((l) => l.modelName)).toEqual(["model-a", "model-b"]);
    for (const lane of race.lanes) {
      expect(lane.status).toBe("done");
      expect(lane.score?.passed).toBe(true); // render check is off in tests: it counts neither way
      expect(lane.score?.checks.map((c) => [c.key, c.ok])).toEqual([["run", true], ["build", true], ["deps", true], ["render", null]]);
      expect(lane.score?.total).toBe(100);
    }
    expect(race.recommendedLaneId).toBeDefined();
    expect(race.pickedLaneId).toBeUndefined();

    // Nothing reaches the project until a lane is picked.
    expect(db.getFiles(project.id).size).toBe(0);
    const detail = (await (await call(`/api/projects/${project.id}`)).json()) as ProjectDetail;
    expect(detail.activeRunId).toBeNull();
    expect(detail.versions).toHaveLength(0);
    // The chat shows the request and one race card; the lanes' own steps stay out of it.
    expect(detail.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    const card = detail.messages[1]!.blocks[0]!;
    expect(card).toMatchObject({ type: "race", raceId: runId, status: "done" });

    // Each lane's steps and preview are available on their own.
    const lane = race.lanes[0]!;
    const steps = (await (await call(`/api/projects/${project.id}/races/${runId}/lanes/${lane.laneId}/messages`)).json()) as ChatMessage[];
    expect(steps.flatMap((m) => m.blocks).some((b) => b.type === "tool" && b.name === "write_file")).toBe(true);
    const preview = (await (await call(`/api/projects/${project.id}/preview?lane=${lane.laneId}`)).json()) as { ok: boolean; html: string };
    expect(preview.ok).toBe(true);

    // A race of two models counts as two runs.
    expect(db.countRunsSince(db.getRun(runId)!.userId, 0)).toBe(2);
  });

  it("applies the picked lane: files, a version, and the history follow-ups continue from", async () => {
    scriptedLanes({ "vendor/model-a": GOOD_MAIN.replace("MODEL", "AAA"), "vendor/model-b": GOOD_MAIN.replace("MODEL", "BBB") });
    const { call, db } = setup();
    const { project, runId } = await startRace(call);
    const race = lastRace(await readEvents(await call(`/api/runs/${runId}/events`)));
    const laneB = race.lanes.find((l) => l.modelName === "model-b")!;

    const res = await call(`/api/projects/${project.id}/races/${runId}/pick`, { method: "POST", body: JSON.stringify({ laneId: laneB.laneId }) });
    expect(res.status).toBe(200);
    expect(db.getFiles(project.id).get("src/main.tsx")).toContain("BBB");
    const detail = (await (await call(`/api/projects/${project.id}`)).json()) as ProjectDetail;
    expect(detail.versions.map((v) => v.summary)).toEqual(["赛马：选用 model-b 的方案"]);
    const blocks = detail.messages[1]!.blocks;
    expect(blocks[0]).toMatchObject({ type: "race", pickedLaneId: laneB.laneId });
    expect(blocks[1]).toMatchObject({ type: "version", seq: 1 });
    expect(JSON.stringify(db.getTranscript(project.id))).toContain("model-b 做好了");

    // Switching to the other lane later makes another version.
    const laneA = race.lanes.find((l) => l.modelName === "model-a")!;
    await call(`/api/projects/${project.id}/races/${runId}/pick`, { method: "POST", body: JSON.stringify({ laneId: laneA.laneId }) });
    expect(db.getFiles(project.id).get("src/main.tsx")).toContain("AAA");
    expect(db.listVersions(project.id)).toHaveLength(2);
  });

  it("ranks a lane that fails to build or to run below one that works", async () => {
    scriptedLanes({ "vendor/model-a": "export const = ;", "vendor/model-b": GOOD_MAIN, "vendor/model-c": null });
    config.race.models = ["vendor/model-a", "vendor/model-b", "vendor/model-c"];
    const { call, db } = setup();
    const { project, runId } = await startRace(call);
    const race = lastRace(await readEvents(await call(`/api/runs/${runId}/events`)));
    const [a, b, c] = race.lanes;

    expect(a!.score).toMatchObject({ passed: false });
    expect(a!.score!.checks.find((x) => x.key === "build")).toMatchObject({ ok: false });
    expect(c!.status).toBe("error");
    expect(c!.error).toMatch(/503/);
    expect(c!.score!.checks.find((x) => x.key === "build")).toMatchObject({ ok: false, detail: "没有生成任何文件" });
    expect(b!.score!.total).toBeGreaterThan(a!.score!.total);
    expect(race.recommendedLaneId).toBe(b!.laneId);

    // A lane with no files cannot be picked.
    const res = await call(`/api/projects/${project.id}/races/${runId}/pick`, { method: "POST", body: JSON.stringify({ laneId: c!.laneId }) });
    expect(res.status).toBe(409);
    expect(db.getFiles(project.id).size).toBe(0);
  });

  it("reports an error when no lane builds", async () => {
    scriptedLanes({ "vendor/model-a": null, "vendor/model-b": null });
    const { call } = setup();
    const { runId } = await startRace(call);
    const events = await readEvents(await call(`/api/runs/${runId}/events`));
    expect(events.at(-1)).toMatchObject({ type: "run_finished", status: "error" });
    const race = lastRace(events);
    expect(race.status).toBe("error");
    expect(race.recommendedLaneId).toBeUndefined();
  });

  it("blocks chat messages while racing, and stopping stops every lane", async () => {
    scriptedLanes({}, { slow: true });
    const { call } = setup();
    const { project, runId } = await startRace(call);
    const msg = await call(`/api/projects/${project.id}/messages`, { method: "POST", body: JSON.stringify({ text: "改个颜色" }) });
    expect(msg.status).toBe(409);
    expect(((await msg.json()) as { error: string }).error).toContain("赛马进行中");

    const stream = call(`/api/runs/${runId}/events`).then(readEvents);
    await new Promise((r) => setTimeout(r, 100));
    expect(((await (await call(`/api/runs/${runId}/abort`, { method: "POST" })).json()) as { ok: boolean }).ok).toBe(true);
    const events = await stream;
    expect(events.at(-1)).toMatchObject({ type: "run_finished", status: "aborted" });
    expect(lastRace(events).lanes.every((l) => l.status === "aborted")).toBe(true);
  });

  it("is refused when the day's remaining runs cannot cover every model", async () => {
    const { call } = setup();
    const saved = { ...config.limits };
    config.limits.runsPerUserPerDay = 1;
    try {
      const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "计数器", race: true }) });
      expect(res.status).toBe(429);
      expect(((await res.json()) as { error: string }).error).toContain("赛马会同时用 2 次生成");
    } finally {
      Object.assign(config.limits, saved);
    }
  });

  it("plans with Mike as usual when race is asked for in plan mode", async () => {
    const { call } = setup();
    const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "计数器", race: true, mode: "plan" }) });
    const { runId } = (await res.json()) as { runId: string };
    const events = await readEvents(await call(`/api/runs/${runId}/events`));
    expect(events.some((e) => e.type === "plan_proposed")).toBe(true);
    expect(events.some((e) => e.type === "race_updated")).toBe(false);
  });

  it("recommends the lane the judge rates higher when both are usable", async () => {
    scriptedLanes({ "vendor/model-a": GOOD_MAIN.replace("MODEL", "AAA"), "vendor/model-b": GOOD_MAIN.replace("MODEL", "BBB") });
    fakeJudge((section) => (section.includes("BBB") ? 9 : 5));
    const { call } = setup();
    const { runId } = await startRace(call);
    const events = await readEvents(await call(`/api/runs/${runId}/events`));
    const race = lastRace(events);
    const [a, b] = race.lanes;
    expect(race.judge).toMatchObject({ status: "done", modelName: "judge-model", vision: false, note: "理由" });
    expect(a!.quality!.total).toBe(50);
    expect(b!.quality!.total).toBe(90);
    expect(b!.quality!.scores).toEqual({ requirement: 9, interaction: 9, visual: 9, code: 9 });
    expect(race.recommendedLaneId).toBe(b!.laneId);
    // The card showed the judge at work before the result.
    expect(events.some((e) => e.type === "race_updated" && e.race.judge?.status === "running")).toBe(true);
  });

  it("falls back to the usability ranking when the judge fails", async () => {
    fakeJudge(() => 5, { fail: true });
    const { call } = setup();
    const { runId } = await startRace(call);
    const race = lastRace(await readEvents(await call(`/api/runs/${runId}/events`)));
    expect(race.judge?.status).toBe("error");
    expect(race.judge?.note).toContain("按可用性推荐");
    expect(race.status).toBe("done");
    expect(race.recommendedLaneId).toBeDefined();
  });

  it("skips the judge when only one lane built", async () => {
    scriptedLanes({ "vendor/model-a": null, "vendor/model-b": GOOD_MAIN });
    const calls = fakeJudge(() => 5);
    const { call } = setup();
    const { runId } = await startRace(call);
    const race = lastRace(await readEvents(await call(`/api/runs/${runId}/events`)));
    expect(calls).toHaveLength(0);
    expect(race.judge).toMatchObject({ status: "skipped" });
    expect(race.recommendedLaneId).toBe(race.lanes[1]!.laneId);
  });

  it("auto-picks the recommended lane when asked", async () => {
    scriptedLanes({ "vendor/model-a": GOOD_MAIN.replace("MODEL", "AAA"), "vendor/model-b": GOOD_MAIN.replace("MODEL", "BBB") });
    fakeJudge((section) => (section.includes("BBB") ? 9 : 5));
    const { call, db } = setup();
    const { project, runId } = await startRace(call, "做一个计数器", { autoPick: true });
    const events = await readEvents(await call(`/api/runs/${runId}/events`));
    const race = lastRace(events);
    expect(race.autoPick).toBe(true);
    expect(race.pickedLaneId).toBe(race.recommendedLaneId);
    expect(db.getFiles(project.id).get("src/main.tsx")).toContain("BBB");
    expect(events.at(-2)).toMatchObject({ type: "version_created", summary: "赛马：选用 model-b 的方案" });
    const detail = (await (await call(`/api/projects/${project.id}`)).json()) as ProjectDetail;
    expect(detail.messages[1]!.blocks.map((b) => b.type)).toEqual(["race", "version"]);
  });

  it("races an approved plan", async () => {
    const { call } = setup();
    const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "计数器", mode: "plan" }) });
    const { project, runId } = (await res.json()) as { project: { id: string }; runId: string };
    const planEvent = (await readEvents(await call(`/api/runs/${runId}/events`))).find((e) => e.type === "plan_proposed")!;
    const { planId } = (planEvent as Extract<RunEvent, { type: "plan_proposed" }>).plan;

    const approved = await call(`/api/projects/${project.id}/plans/${planId}/approve`, { method: "POST", body: JSON.stringify({ race: true }) });
    expect(approved.status).toBe(201);
    const r = (await approved.json()) as { runId: string; userMessage: ChatMessage };
    expect(r.userMessage.blocks[0]).toMatchObject({ type: "text", text: expect.stringContaining("开始赛马构建") });
    const race = lastRace(await readEvents(await call(`/api/runs/${r.runId}/events`)));
    expect(race.status).toBe("done");
    expect(race.lanes).toHaveLength(2);
  });

  it("races a follow-up change: every lane starts from the current project", async () => {
    const { call, db } = setup();
    const created = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "做一个计数器" }) });
    const { project, runId: first } = (await created.json()) as { project: { id: string }; runId: string };
    await readEvents(await call(`/api/runs/${first}/events`));
    const before = db.getFiles(project.id).get("src/App.tsx")!;

    const sent = await call(`/api/projects/${project.id}/messages`, { method: "POST", body: JSON.stringify({ text: "把标题改一下", race: true }) });
    const { runId } = (await sent.json()) as { runId: string };
    const race = lastRace(await readEvents(await call(`/api/runs/${runId}/events`)));
    expect(race.status).toBe("done");
    for (const lane of race.lanes) {
      // The scripted model edits the existing App.tsx (it would fail if the lane started empty).
      expect(lane.score?.passed).toBe(true);
      expect(db.getLane(project.id, lane.laneId)!.files.get("src/App.tsx")).toContain("已更新");
    }
    expect(db.getFiles(project.id).get("src/App.tsx")).toBe(before); // untouched until picked
  });

  it("still checks a lane that ran out of time, on the files it wrote", async () => {
    // model-b writes a working app, then hangs until the run's time limit stops it.
    backends.forRun = (input: BackendRequest) => {
      const id = input.modelId ?? "main";
      const faux = fauxProvider({ provider: `faux-${id}`, models: [{ id }] });
      const write = fauxAssistantMessage([fauxToolCall("write_file", { path: "src/main.tsx", content: GOOD_MAIN })], { stopReason: "toolUse" });
      const hang = (_c: unknown, options: { signal?: AbortSignal } | undefined) =>
        new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage([], { stopReason: "aborted" }))),
        );
      faux.setResponses(id === "vendor/model-b" ? [write, hang] : [write, fauxAssistantMessage([fauxText("好了")])]);
      const models = createModels();
      models.setProvider(faux.provider);
      return { models, model: faux.getModel() as Model<Api>, fallbacks: [] };
    };
    const saved = config.limits.runTimeoutMs;
    config.limits.runTimeoutMs = 1500;
    try {
      const { call } = setup();
      const { runId } = await startRace(call);
      const race = lastRace(await readEvents(await call(`/api/runs/${runId}/events`)));
      const b = race.lanes.find((l) => l.modelName === "model-b")!;
      expect(b.status).toBe("error");
      expect(b.error).toContain("运行超过");
      // Scored on what it built: the run check fails, the build passes.
      expect(b.score!.checks.map((c) => [c.key, c.ok])).toEqual([["run", false], ["build", true], ["deps", true], ["render", null]]);
      expect(race.status).toBe("done");
    } finally {
      config.limits.runTimeoutMs = saved;
    }
  });
});
