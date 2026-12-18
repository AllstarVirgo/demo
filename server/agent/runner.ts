import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { nanoid } from "nanoid";
import { type AgentId, applyRunEvent, type ChatMessage, formatProgress, messageFromStart, type RunEvent } from "../../shared/protocol";
import { config } from "../config";
import type { Db } from "../db";
import type { RunHub } from "../run-hub";
import { compactTranscript, startOfRecentTurns, transcriptChars } from "./compaction";
import { backends } from "./models";
import { ENGINEER_PROMPT, PLANNER_PROMPT } from "./prompt";
import { createPlannerTools, createTools, describeToolCall, FILE_MUTATING_TOOLS, type SubmittedPlan, type Workspace } from "./tools";

export interface RunDeps {
  db: Db;
  hub: RunHub;
}

export interface RunOutcome {
  status: "done" | "aborted" | "error";
  error?: string;
  toolCalls: number;
  failedToolCalls: number;
}

export interface StartedRun {
  runId: string;
  userMessage: ChatMessage;
  /** Resolves when the run has fully finished and been persisted. */
  done: Promise<RunOutcome>;
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] } | undefined)?.content ?? [];
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

/**
 * Drops a trailing assistant turn that never completed (aborted, errored, or left tool calls
 * without results), so the next run starts from a transcript the provider will accept.
 */
export function sanitizeTranscript(messages: AgentMessage[]): AgentMessage[] {
  const out = messages.slice();
  for (;;) {
    const last = out[out.length - 1] as { role?: string; stopReason?: string; content?: { type: string }[] } | undefined;
    if (!last || last.role !== "assistant") break;
    const incomplete =
      last.stopReason === "error" ||
      last.stopReason === "aborted" ||
      (last.content ?? []).some((c) => c.type === "toolCall");
    if (!incomplete) break;
    out.pop();
  }
  return out;
}

/** Runs in progress in this process, so a message sent mid-run can reach its agent. */
const activeRuns = new Map<string, { steer: (text: string) => ChatMessage | null }>();

/**
 * Passes a user message to a running agent; it is read after the agent's current step.
 * Returns the saved user message, or null if the run is not accepting input (finishing up).
 */
export function steerRun(runId: string, text: string): ChatMessage | null {
  return activeRuns.get(runId)?.steer(text) ?? null;
}

function clip(s: string, n: number) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

export interface RunInput {
  projectId: string;
  userId: string;
  /** What the agent is asked. */
  text: string;
  /** What the chat shows as the user's message, when it differs from `text` (e.g. "批准了计划"). */
  displayText?: string;
  /** alex builds (default); mike writes a plan for approval. */
  agent?: AgentId;
  /** Set for a race lane: the run builds in its own copy of the project. */
  lane?: LaneTarget;
}

/**
 * Where a race lane works. It starts from the project's files and history, but its changes go to
 * the lane (and become the project's only if the user picks it). It shows no user message of its
 * own, creates no version, takes no mid-run messages, and runs on one model without fallbacks.
 */
export interface LaneTarget {
  /** The race's run, which the lane's run is recorded under. */
  raceId: string;
  modelId: string;
  /** Called with the lane's run id as soon as it exists, before any work starts. */
  onStart(runId: string): void;
  onFiles(files: Map<string, string>): void;
  onTranscript(messages: AgentMessage[]): void;
}

export function startRun(deps: RunDeps, input: RunInput): StartedRun {
  const { db, hub } = deps;
  const { projectId } = input;
  const agentId: AgentId = input.agent ?? "alex";
  const planner = agentId === "mike";
  const lane = planner ? undefined : input.lane;
  const now = Date.now();

  const runId = db.createRun(projectId, input.userId, lane ? { parentId: lane.raceId } : {});
  lane?.onStart(runId);
  const userMessage: ChatMessage = {
    id: nanoid(12),
    role: "user",
    agent: null,
    kind: "message",
    runId,
    blocks: [{ type: "text", text: input.displayText ?? input.text }],
    status: "done",
    createdAt: now,
  };
  if (!lane) db.saveMessage(projectId, userMessage);
  db.touchProject(projectId);

  // One assistant row per model turn. `current` is the row being written; it is opened lazily on
  // the turn's first event, so a turn that produced nothing leaves no empty row behind.
  let current: ChatMessage | null = null;
  let lastCreatedAt = now;
  let lastRowAt = now;
  // A row is ordered by when its turn started, not when its first output arrived: a message the
  // user sends during a turn belongs after that turn's row, since the turn could not have seen it.
  let turnStartedAt: number | null = null;
  let lastSave = 0;
  const save = () => {
    if (current) db.saveMessage(projectId, current);
    lastSave = Date.now();
  };
  const openRow = () => {
    lastRowAt = Math.max(turnStartedAt ?? Date.now(), lastRowAt + 1);
    lastCreatedAt = Math.max(lastCreatedAt, lastRowAt);
    const ev: RunEvent = { type: "message_started", messageId: nanoid(12), agent: agentId, runId, createdAt: lastRowAt };
    current = messageFromStart(ev);
    hub.emit(runId, ev);
    save();
  };
  const emit = (ev: RunEvent) => {
    if (!current) openRow();
    current = applyRunEvent(current!, ev);
    hub.emit(runId, ev);
    // Persist structural events immediately; streaming text and progress at most every 1.5s.
    const frequent = ev.type === "text_delta" || ev.type === "tool_progress";
    if (!frequent || Date.now() - lastSave > 1500) save();
  };
  /**
   * Ends the current turn's row. A step is closed; the answer row stays open for the run's closing
   * cards, unless the user sent a message meanwhile: then the agent's next output must appear below it.
   */
  let userInterjected = false;
  const closeStep = () => {
    if (!current || (current.kind !== "step" && !userInterjected)) return;
    userInterjected = false;
    emit({ type: "message_finished" });
    current = null;
  };
  /** False once the agent has stopped reading new input (the run is finishing). */
  let accepting = true;
  const steer = (text: string): ChatMessage | null => {
    if (!accepting) return null;
    lastCreatedAt = Math.max(Date.now(), lastCreatedAt + 1);
    const message: ChatMessage = {
      id: nanoid(12),
      role: "user",
      agent: null,
      kind: "message",
      runId,
      blocks: [{ type: "text", text }],
      status: "done",
      createdAt: lastCreatedAt,
    };
    db.saveMessage(projectId, message);
    hub.emit(runId, { type: "user_message", message });
    userInterjected = true;
    agent.steer({ role: "user", content: text, timestamp: Date.now() });
    return message;
  };
  // Only Alex's history is kept: it is what follow-up build requests continue from. Mike plans
  // from the current files and the previous plan instead.
  const saveTranscript = () => {
    if (lane) lane.onTranscript(sanitizeTranscript(agent.state.messages));
    else if (!planner) db.saveTranscript(projectId, sanitizeTranscript(agent.state.messages));
  };

  const files = db.getFiles(projectId);
  const changed = new Set<string>();
  const ws: Workspace = {
    files,
    limits: { maxFiles: config.limits.maxFiles, maxFileBytes: config.limits.maxFileBytes },
    onChange(path, content) {
      changed.add(path);
      if (lane) lane.onFiles(files);
      else if (content === null) db.deleteFile(projectId, path);
      else db.putFile(projectId, path, content);
    },
    images: {
      perRun: lane ? config.race.imagesPerLane : config.limits.imagesPerRun,
      perProject: config.limits.imagesPerProject,
      count: () => db.listAssets(projectId).length,
      save: (name, prompt, image) => {
        const asset = db.addAsset(projectId, { name, prompt, ...image });
        hub.emit(runId, { type: "asset_created", asset });
        return asset;
      },
    },
  };

  const { models, model, fallbacks } = backends.forRun({
    userText: input.text,
    existingFiles: [...files.keys()],
    agent: agentId,
    modelId: lane?.modelId,
  });
  let submittedPlan: SubmittedPlan | null = null;
  const tools = planner ? createPlannerTools(ws, (p) => (submittedPlan = p)) : createTools(ws);
  let turns = 0;
  let toolCalls = 0;
  let failedToolCalls = 0;
  let hitTurnLimit = false;
  let aborted = false;

  // Earlier runs' file bodies are dropped up front: the files themselves are in the project, and
  // prepareNextTurn (below) only runs from a run's second turn on, so it can't cover this.
  const history = planner ? [] : sanitizeTranscript((db.getTranscript(projectId) as AgentMessage[] | undefined) ?? []);
  const compactedHistory = compactTranscript(history);
  if (history.length) {
    console.log(`[compact] ${projectId} new run: ${transcriptChars(history)} -> ${transcriptChars(compactedHistory)} chars`);
  }

  const agent = new Agent({
    initialState: {
      systemPrompt: planner ? PLANNER_PROMPT : ENGINEER_PROMPT,
      model,
      thinkingLevel: "off",
      tools,
      messages: compactedHistory,
    },
    // Within a long run, compact older turns once the context passes the threshold. The most
    // recent turns stay verbatim so the model keeps exact details of what it is working on.
    prepareNextTurnWithContext: (turn) => {
      const messages = turn.context.messages;
      const before = transcriptChars(messages);
      if (before <= config.limits.compactAboveChars) return undefined;
      const compacted = compactTranscript(messages, startOfRecentTurns(messages, config.limits.keepRecentTurns));
      const after = transcriptChars(compacted);
      if (after === before) return undefined; // everything large is still among the recent turns
      console.log(`[compact] ${projectId} turn ${turns}: ${before} -> ${after} chars`);
      return { context: { ...turn.context, messages: compacted } };
    },
    // The OpenAI SDK defaults to a 10-minute timeout with 2 retries, so a provider that hangs
    // would leave the user waiting up to half an hour. Fail fast and let the fallback take over.
    // The timeout covers waiting for the response to start, not a long streamed answer.
    streamFn: (m, context, options) =>
      models.streamSimple(m, context, { ...options, timeoutMs: config.siliconflow.requestTimeoutMs, maxRetries: 1 }),
    toolExecution: "sequential",
    identity: { attribution: null },
    finishTurn: () => {
      turns += 1;
      if (turns >= config.limits.maxTurnsPerRun) {
        hitTurnLimit = true;
        return { action: "end" };
      }
      return undefined;
    },
  });

  const toolArgs = new Map<string, Record<string, unknown>>();
  // While the model is still generating a tool call (a long file can take 20-30s), show its card
  // right away with live progress instead of leaving the chat silent until the call is complete.
  const streamingCalls = new Map<string, { lastEmit: number; detail: string }>();
  agent.subscribe((ev) => {
    switch (ev.type) {
      case "message_update": {
        const e = ev.assistantMessageEvent;
        if (e.type === "text_delta" && e.delta) emit({ type: "text_delta", delta: e.delta });
        if (e.type === "toolcall_start" || e.type === "toolcall_delta") {
          const block = e.partial.content[e.contentIndex] as { type: string; id?: string; name?: string; arguments?: Record<string, unknown> };
          if (block?.type !== "toolCall" || !block.id || !block.name) break;
          const args = block.arguments ?? {};
          const { label, detail } = describeToolCall(block.name, args);
          const seen = streamingCalls.get(block.id);
          if (!seen) {
            streamingCalls.set(block.id, { lastEmit: Date.now(), detail });
            emit({ type: "tool_started", toolCallId: block.id, name: block.name, label, detail });
            break;
          }
          const body = args.content ?? args.new_text;
          const now = Date.now();
          if (typeof body === "string" && (now - seen.lastEmit >= 300 || detail !== seen.detail)) {
            streamingCalls.set(block.id, { lastEmit: now, detail });
            emit({ type: "tool_progress", toolCallId: block.id, detail, progress: formatProgress(body.length) });
          }
        }
        break;
      }
      case "tool_execution_start": {
        toolArgs.set(ev.toolCallId, ev.args ?? {});
        const { label, detail } = describeToolCall(ev.toolName, ev.args);
        emit({ type: "tool_started", toolCallId: ev.toolCallId, name: ev.toolName, label, detail });
        break;
      }
      case "turn_start":
        turnStartedAt = Date.now();
        break;
      case "turn_end": {
        turnStartedAt = null;
        closeStep();
        // Checkpoint the model-facing history after every complete turn, so a crash mid-run does not
        // lose what the model already did (files are written as it goes). Never throw back into the agent.
        try {
          saveTranscript();
        } catch (e) {
          console.warn("transcript checkpoint failed:", e);
        }
        break;
      }
      case "tool_execution_end": {
        const text = textOf(ev.result);
        const summary = ev.isError
          ? clip(text || "Tool failed", 600)
          : ev.toolName === "read_file"
            ? `${text.split("\n").length} 行`
            : ev.toolName === "check_build"
              ? "构建通过"
              : ev.toolName === "generate_image"
                ? (text.match(/\/a\/[\w-]+\.\w+/)?.[0] ?? "")
                : clip(text.split("\n")[0] ?? "", 160);
        toolCalls += 1;
        if (ev.isError) failedToolCalls += 1;
        emit({ type: "tool_finished", toolCallId: ev.toolCallId, ok: !ev.isError, summary });
        if (!ev.isError && FILE_MUTATING_TOOLS.has(ev.toolName)) {
          const p = toolArgs.get(ev.toolCallId)?.path;
          if (typeof p === "string") emit({ type: "files_changed", paths: [p] });
        }
        break;
      }
    }
  });

  hub.open(runId, () => {
    aborted = true;
    agent.abort();
  });
  if (!lane) activeRuns.set(runId, { steer });

  const done = (async () => {
    // Running out of time is not the user stopping the run: it is reported as an error, and the
    // work done so far is kept (and, in a race, still checked).
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      aborted = true;
      agent.abort();
    }, config.limits.runTimeoutMs);
    const timeoutError = () =>
      `运行超过 ${Math.round(config.limits.runTimeoutMs / 60_000)} 分钟，已自动停止。已写好的文件都保留了，发送“继续”可以让我接着完成。`;
    let status: "done" | "aborted" | "error" = "done";
    let error: string | undefined;
    try {
      // Earlier file bodies are compacted away, so tell the model what exists right now.
      const fileList = [...files.keys()].sort();
      const notes: string[] = [];
      if (fileList.length) notes.push(`[Current project files: ${fileList.join(", ")}. Read a file before changing it.]`);
      const previousPlan = planner ? db.latestPlan(projectId) : undefined;
      if (previousPlan) notes.push(`[Previous plan (${previousPlan.status}), revise it if the request is feedback on it:]\n${previousPlan.markdown}`);
      await agent.prompt(notes.length ? `${input.text}\n\n${notes.join("\n\n")}` : input.text);
      // If the model failed (outage, timeout, server error), drop the failed turn and let the next
      // fallback model carry on from there. Work already done (files, tool results) is kept.
      const remaining = [...fallbacks];
      while (!aborted && agent.state.errorMessage && remaining.length > 0) {
        const next = remaining.shift()!;
        console.warn(`[fallback] ${projectId}: ${agent.state.model.id} failed (${agent.state.errorMessage}); switching to ${next.id}`);
        emit({ type: "text_delta", delta: `\n\n（${agent.state.model.name} 暂时不可用，已自动切换到备用模型 ${next.name} 继续。）\n\n` });
        agent.state.messages = sanitizeTranscript(agent.state.messages);
        agent.state.model = next;
        await agent.continue();
      }
      // Stop taking new messages, then answer any that arrived as the loop was ending (the agent
      // only polls for them between steps). Synchronous with steer(), so none can slip in between.
      accepting = false;
      while (!aborted && !hitTurnLimit && !agent.state.errorMessage && agent.hasQueuedMessages()) {
        await agent.continue();
      }
      if (timedOut) {
        status = "error";
        error = timeoutError();
      } else if (aborted) status = "aborted";
      else if (agent.state.errorMessage) {
        status = "error";
        error = `模型调用失败：${agent.state.errorMessage}`;
      } else if (hitTurnLimit) {
        status = "error";
        error = `已达到单次运行的步数上限（${config.limits.maxTurnsPerRun} 步）。发送“继续”可以让我接着完成。`;
      }
    } catch (e) {
      status = timedOut ? "error" : aborted ? "aborted" : "error";
      error = timedOut ? timeoutError() : e instanceof Error ? e.message : String(e);
    } finally {
      clearTimeout(timeout);
      accepting = false;
      activeRuns.delete(runId);
    }

    try {
      saveTranscript();
      if (changed.size > 0 && !lane) {
        const v = db.createVersion(projectId, clip((input.displayText ?? input.text).replace(/\s+/g, " "), 40), db.getFiles(projectId));
        emit({ type: "version_created", versionId: v.id, seq: v.seq, summary: v.summary });
      }
      // Mike's plan goes on his answer row, like a version card on Alex's.
      const plan = submittedPlan as SubmittedPlan | null;
      if (plan) emit({ type: "plan_proposed", plan: db.addPlan(projectId, plan) });
      else if (planner && status === "done") {
        status = "error";
        error = "Mike 没有提交计划，请换个说法再试一次。";
      }
    } catch (e) {
      status = "error";
      error = `保存结果失败：${e instanceof Error ? e.message : String(e)}`;
    }

    // Closing cards (version, error) and the final status go on the answer row; if the run ended
    // on a step (stopped, failed, or hit the turn limit), emit opens a fresh answer row for them.
    emit({ type: "run_finished", status, error });
    db.finishRun(runId, status, error);
    db.touchProject(projectId);
    return { status, error, toolCalls, failedToolCalls };
  })();

  return { runId, userMessage, done };
}
