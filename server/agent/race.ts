import { nanoid } from "nanoid";
import {
  applyRunEvent,
  type ChatMessage,
  messageFromStart,
  type RaceCheck,
  type RaceInfo,
  type RaceLane,
  type RaceScore,
  type RunEvent,
  type VersionSummary,
} from "../../shared/protocol";
import { config } from "../config";
import type { Db } from "../db";
import { buildPreview, verifyPackages } from "../preview";
import { cdnReachable, renderCheck, renderCheckAvailable } from "../render-check";
import { judgeLanes } from "./judge";
import { modelName } from "./models";
import { type RunDeps, type RunOutcome, type StartedRun, startRun } from "./runner";

// Race mode: one request, several models, each building in its own copy of the project at the
// same time. The race is a run of its own (its card in the chat streams over its event channel);
// each lane is an ordinary agent run whose changes go to the lane instead of the project. Finished
// lanes are checked and scored; a judge model compares the lanes that built; the user (or auto-pick)
// picks the one that becomes the project's next version.

export interface RaceInput {
  projectId: string;
  userId: string;
  /** What every lane is asked (and what the judge judges against). */
  text: string;
  /** What the chat shows as the user's message, when it differs from `text` (e.g. "批准了计划"). */
  displayText?: string;
  /** Defaults to config.race.models. */
  models?: string[];
  /** Apply the recommended lane by itself when the race ends. */
  autoPick?: boolean;
}

const WEIGHTS: Record<RaceCheck["key"], number> = { run: 25, build: 30, deps: 15, render: 30 };

/**
 * What a lane's result is worth. Hard checks first: the run completed, the app builds, its npm
 * packages load, and it renders in a real browser without errors. A check that cannot run because
 * an earlier one failed counts as failed; one that is unavailable (no Chromium) counts neither way.
 * Failed tool calls and console errors cost a few points, to break ties between usable lanes.
 */
export async function scoreLane(
  db: Db,
  files: Map<string, string>,
  outcome: RunOutcome,
): Promise<RaceScore & { screenshot?: Uint8Array }> {
  const run: RaceCheck = { key: "run", label: "运行完成", ok: outcome.status === "done" };
  if (!run.ok) run.detail = outcome.error ?? (outcome.status === "aborted" ? "已停止" : "运行失败");
  const build: RaceCheck = { key: "build", label: "构建", ok: false };
  const deps: RaceCheck = { key: "deps", label: "依赖加载", ok: null };
  const render: RaceCheck = { key: "render", label: "浏览器渲染", ok: null };
  let unavailable = false;
  let consoleErrors = 0;
  let screenshot: Uint8Array | undefined;

  if (files.size === 0) build.detail = "没有生成任何文件";
  else {
    const b = await buildPreview(files);
    build.ok = b.ok;
    if (!b.ok) build.detail = b.errors[0]?.split("\n")[0];
    else {
      const failures = await verifyPackages(b.packages ?? {});
      deps.ok = failures.length === 0;
      if (failures.length) deps.detail = failures[0];
      else {
        // A server that cannot reach the CDN would fail every lane's render: skip the check instead.
        const cdn = renderCheckAvailable() && config.renderCheck.cdnProbe ? await cdnReachable() : { ok: true };
        const r = cdn.ok
          ? await renderCheck(b.html, (id) => db.getAsset(id))
          : { checked: false as const, ok: false, rootChildren: 0, errors: [], consoleErrors: [], ms: 0, note: cdn.note };
        if (!r.checked) {
          unavailable = true;
          render.detail = r.note;
        } else {
          render.ok = r.ok;
          const detail = r.errors[0] ?? (r.rootChildren === 0 ? "页面空白（#root 没有内容）" : undefined);
          if (detail) render.detail = detail;
          consoleErrors = r.consoleErrors.length;
          screenshot = r.screenshot;
        }
      }
    }
  }

  const checks = [run, build, deps, render];
  const counted = checks.filter((c) => !(c.key === "render" && unavailable));
  const available = counted.reduce((a, c) => a + WEIGHTS[c.key], 0);
  const earned = counted.filter((c) => c.ok === true).reduce((a, c) => a + WEIGHTS[c.key], 0);
  const penalty = Math.min(outcome.failedToolCalls, 5) + Math.min(consoleErrors * 2, 6);
  const total = Math.max(0, Math.round((earned / available) * 100) - penalty);
  const passed = run.ok === true && build.ok === true && deps.ok === true && (unavailable || render.ok === true);
  return { total, passed, checks, ...(screenshot ? { screenshot } : {}) };
}

const built = (l: RaceLane) => !!l.score?.checks.find((c) => c.key === "build")?.ok && (l.files ?? 0) > 0;

/**
 * Best lane: usable first, then the judge's quality score, then usability, then speed.
 * Only lanes that built are recommended.
 */
export function recommend(lanes: RaceLane[]): string | undefined {
  const candidates = lanes.filter(built);
  candidates.sort(
    (a, b) =>
      Number(b.score!.passed) - Number(a.score!.passed) ||
      (b.quality?.total ?? -1) - (a.quality?.total ?? -1) ||
      b.score!.total - a.score!.total ||
      (a.seconds ?? 1e9) - (b.seconds ?? 1e9),
  );
  return candidates[0]?.laneId;
}

export function startRace(deps: RunDeps, input: RaceInput): StartedRun {
  const { db, hub } = deps;
  const { projectId, userId, text } = input;
  const models = (input.models ?? config.race.models).slice(0, 4);
  const now = Date.now();

  // The race's own run: it is what the project shows as active, and it counts nothing against the
  // daily limits (each lane does).
  const raceId = db.createRun(projectId, userId, { weight: 0 });
  const userMessage: ChatMessage = {
    id: nanoid(12),
    role: "user",
    agent: null,
    kind: "message",
    runId: raceId,
    blocks: [{ type: "text", text: input.displayText ?? text }],
    status: "done",
    createdAt: now,
  };
  db.saveMessage(projectId, userMessage);
  db.touchProject(projectId);

  let row: ChatMessage = messageFromStart({ type: "message_started", messageId: nanoid(12), agent: "alex", runId: raceId, createdAt: now + 1 });
  const emit = (ev: RunEvent) => {
    row = applyRunEvent(row, ev);
    hub.emit(raceId, ev);
    db.saveMessage(projectId, row);
  };
  const race: RaceInfo = { raceId, status: "running", lanes: [], ...(input.autoPick ? { autoPick: true } : {}) };
  const publish = () => emit({ type: "race_updated", race: structuredClone(race) });

  let aborted = false;
  const laneRuns: string[] = [];
  const judging = new AbortController();
  hub.open(raceId, () => {
    aborted = true;
    for (const r of laneRuns) hub.abort(r);
    judging.abort();
  });
  hub.emit(raceId, { type: "message_started", messageId: row.id, agent: "alex", runId: raceId, createdAt: row.createdAt });

  const started = models.map((modelId, position) => {
    let laneId = "";
    const t0 = Date.now();
    const run = startRun(deps, {
      projectId,
      userId,
      text,
      lane: {
        raceId,
        modelId,
        onStart: (runId) => {
          laneId = db.createLane({ raceId, projectId, runId, model: modelId, position, files: db.getFiles(projectId) });
          laneRuns.push(runId);
        },
        onFiles: (files) => db.saveLaneFiles(laneId, files),
        onTranscript: (messages) => db.saveLaneTranscript(laneId, messages),
      },
    });
    const lane: RaceLane = { laneId, runId: run.runId, model: modelId, modelName: modelName(modelId), status: "running" };
    race.lanes.push(lane);
    return { lane, run, t0 };
  });
  publish();

  const finishLane = async ({ lane, run, t0 }: (typeof started)[number]) => {
    const outcome = await run.done;
    lane.seconds = Math.round((Date.now() - t0) / 1000);
    lane.toolCalls = outcome.toolCalls;
    lane.failedToolCalls = outcome.failedToolCalls;
    if (outcome.error) lane.error = outcome.error;
    const files = db.getLane(projectId, lane.laneId)?.files ?? new Map<string, string>();
    lane.files = files.size;
    // Only a stop by the user skips the checks; a lane that failed or ran out of time is still
    // checked on what it built.
    if (aborted) {
      lane.status = "aborted";
      publish();
      return;
    }
    lane.status = "scoring";
    publish();
    try {
      const { screenshot, ...score } = await scoreLane(db, files, outcome);
      lane.score = score;
      if (screenshot) {
        db.saveLaneScreenshot(lane.laneId, screenshot);
        lane.hasScreenshot = true;
      }
    } catch (e) {
      console.warn(`[race] scoring ${lane.model} failed:`, e);
    }
    lane.status = outcome.status === "done" ? "done" : "error";
    publish();
  };

  /** The judge compares the lanes that built; with fewer than two there is nothing to compare. */
  const judge = async () => {
    const candidates = race.lanes.filter(built);
    if (!config.judge.enabled) return;
    if (candidates.length < 2) {
      race.judge = { status: "skipped", note: candidates.length ? "只有一个方案构建成功，无需评审" : "没有可评审的方案" };
      return;
    }
    race.judge = { status: "running" };
    publish();
    try {
      const result = await judgeLanes(
        text,
        candidates.map((l) => ({
          laneId: l.laneId,
          files: db.getLane(projectId, l.laneId)!.files,
          checks: l.score!.checks,
          screenshot: db.getLaneScreenshot(projectId, l.laneId),
          displayName: l.modelName,
        })),
        judging.signal,
      );
      for (const l of candidates) l.quality = result.qualities[l.laneId];
      race.judge = { status: "done", modelName: result.modelName, vision: result.vision, ...(result.note ? { note: result.note } : {}) };
    } catch (e) {
      if (aborted) return;
      console.warn("[race] judge failed:", e);
      race.judge = { status: "error", note: `评审失败（${(e as Error).message.slice(0, 120)}），按可用性推荐` };
    }
  };

  const done = (async (): Promise<RunOutcome> => {
    await Promise.all(started.map(finishLane));
    if (!aborted) await judge();
    race.recommendedLaneId = aborted ? undefined : recommend(race.lanes);
    let status: RunOutcome["status"] = "done";
    let error: string | undefined;
    if (aborted) status = "aborted";
    else if (!race.recommendedLaneId) {
      status = "error";
      error = "所有方案都没有构建成功，换个说法或者稍后再试一次。";
    }
    race.status = status;
    publish();
    // Auto-pick: the recommended lane becomes the project's next version right away.
    if (status === "done" && race.autoPick && race.recommendedLaneId) {
      try {
        const lane = db.getLane(projectId, race.recommendedLaneId)!;
        const version = applyLane(db, projectId, lane);
        race.pickedLaneId = lane.laneId;
        publish();
        emit({ type: "version_created", versionId: version.id, seq: version.seq, summary: version.summary });
      } catch (e) {
        console.warn("[race] auto-pick failed:", e);
      }
    }
    emit({ type: "run_finished", status, ...(error ? { error } : {}) });
    db.finishRun(raceId, status, error);
    db.touchProject(projectId);
    return {
      status,
      error,
      toolCalls: race.lanes.reduce((a, l) => a + (l.toolCalls ?? 0), 0),
      failedToolCalls: race.lanes.reduce((a, l) => a + (l.failedToolCalls ?? 0), 0),
    };
  })();

  return { runId: raceId, userMessage, done };
}

type StoredLane = NonNullable<ReturnType<Db["getLane"]>>;

/** Makes a lane the project's working copy and next version; follow-ups continue from its history. */
function applyLane(db: Db, projectId: string, lane: StoredLane): VersionSummary {
  db.replaceFiles(projectId, lane.files);
  if (lane.transcript) db.saveTranscript(projectId, lane.transcript);
  const version = db.createVersion(projectId, `赛马：选用 ${modelName(lane.model)} 的方案`, lane.files);
  db.touchProject(projectId);
  return version;
}

export class PickError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409,
  ) {
    super(message);
  }
}

/**
 * Applies a lane to the project: its files become the working copy and a new version, and its
 * history is what follow-up requests continue from. Picking another lane later switches again.
 */
export function pickLane(db: Db, projectId: string, raceId: string, laneId: string): { version: VersionSummary; race: RaceInfo } {
  const lane = db.getLane(projectId, laneId);
  if (!lane || lane.raceId !== raceId) throw new PickError("方案不存在", 404);
  const row = db.getRaceMessage(projectId, raceId);
  const block = row?.blocks.find((b) => b.type === "race");
  if (!row || block?.type !== "race") throw new PickError("赛马不存在", 404);
  if (block.status === "running" && db.activeRun(projectId) === raceId) throw new PickError("赛马还在进行中", 409);
  if (lane.files.size === 0) throw new PickError("这个方案没有生成任何文件", 409);

  const version = applyLane(db, projectId, lane);
  const { type: _t, ...info } = block;
  const race: RaceInfo = { ...info, pickedLaneId: laneId };
  // The race card shows the pick and the version it made, like a run's version card.
  row.blocks = [
    ...row.blocks.map((b) => (b.type === "race" ? { type: "race" as const, ...race } : b)),
    { type: "version", versionId: version.id, seq: version.seq, summary: version.summary },
  ];
  db.saveMessage(projectId, row);
  db.touchProject(projectId);
  return { version, race };
}
