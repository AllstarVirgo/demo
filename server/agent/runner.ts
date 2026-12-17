import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { nanoid } from "nanoid";
import { applyRunEvent, type ChatMessage, type RunEvent } from "../../shared/protocol";
import { config } from "../config";
import type { Db } from "../db";
import type { RunHub } from "../run-hub";
import { backendForRun } from "./models";
import { ENGINEER_PROMPT } from "./prompt";
import { createTools, describeToolCall, FILE_MUTATING_TOOLS, type Workspace } from "./tools";

export interface RunDeps {
  db: Db;
  hub: RunHub;
}

export interface StartedRun {
  runId: string;
  userMessage: ChatMessage;
  assistantMessage: ChatMessage;
  /** Resolves when the run has fully finished and been persisted. */
  done: Promise<void>;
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

function clip(s: string, n: number) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

export function startRun(deps: RunDeps, input: { projectId: string; userId: string; text: string }): StartedRun {
  const { db, hub } = deps;
  const { projectId } = input;
  const now = Date.now();

  const runId = db.createRun(projectId, input.userId);
  const userMessage: ChatMessage = {
    id: nanoid(12),
    role: "user",
    agent: null,
    blocks: [{ type: "text", text: input.text }],
    status: "done",
    createdAt: now,
  };
  db.saveMessage(projectId, userMessage);

  let assistant: ChatMessage = {
    id: nanoid(12),
    role: "assistant",
    agent: "alex",
    blocks: [],
    status: "streaming",
    createdAt: now + 1,
  };
  db.saveMessage(projectId, assistant);
  db.touchProject(projectId);

  let lastSave = 0;
  const emit = (ev: RunEvent) => {
    assistant = applyRunEvent(assistant, ev);
    hub.emit(runId, ev);
    // Persist structural events immediately and streaming text at most every 1.5s.
    if (ev.type !== "text_delta" || Date.now() - lastSave > 1500) {
      db.saveMessage(projectId, assistant);
      lastSave = Date.now();
    }
  };

  const files = db.getFiles(projectId);
  const changed = new Set<string>();
  const ws: Workspace = {
    files,
    limits: { maxFiles: config.limits.maxFiles, maxFileBytes: config.limits.maxFileBytes },
    onChange(path, content) {
      changed.add(path);
      if (content === null) db.deleteFile(projectId, path);
      else db.putFile(projectId, path, content);
    },
  };

  const { models, model } = backendForRun({ userText: input.text, existingFiles: [...files.keys()] });
  let turns = 0;
  let hitTurnLimit = false;
  let aborted = false;

  const agent = new Agent({
    initialState: {
      systemPrompt: ENGINEER_PROMPT,
      model,
      thinkingLevel: "off",
      tools: createTools(ws),
      messages: sanitizeTranscript((db.getTranscript(projectId) as AgentMessage[] | undefined) ?? []),
    },
    streamFn: models.streamSimple.bind(models),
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
  agent.subscribe((ev) => {
    switch (ev.type) {
      case "message_update": {
        const e = ev.assistantMessageEvent;
        if (e.type === "text_delta" && e.delta) emit({ type: "text_delta", delta: e.delta });
        break;
      }
      case "tool_execution_start": {
        toolArgs.set(ev.toolCallId, ev.args ?? {});
        const { label, detail } = describeToolCall(ev.toolName, ev.args);
        emit({ type: "tool_started", toolCallId: ev.toolCallId, name: ev.toolName, label, detail });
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
              : clip(text.split("\n")[0] ?? "", 160);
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
  emit({ type: "message_started", messageId: assistant.id, agent: "alex", createdAt: assistant.createdAt });

  const done = (async () => {
    const timeout = setTimeout(() => {
      aborted = true;
      agent.abort();
    }, config.limits.runTimeoutMs);
    let status: "done" | "aborted" | "error" = "done";
    let error: string | undefined;
    try {
      await agent.prompt(input.text);
      if (aborted) status = "aborted";
      else if (agent.state.errorMessage) {
        status = "error";
        error = `模型调用失败：${agent.state.errorMessage}`;
      } else if (hitTurnLimit) {
        status = "error";
        error = `已达到单次运行的步数上限（${config.limits.maxTurnsPerRun} 步）。发送“继续”可以让我接着完成。`;
      }
    } catch (e) {
      status = aborted ? "aborted" : "error";
      error = e instanceof Error ? e.message : String(e);
    } finally {
      clearTimeout(timeout);
    }

    try {
      db.saveTranscript(projectId, sanitizeTranscript(agent.state.messages));
      if (changed.size > 0) {
        const v = db.createVersion(projectId, clip(input.text.replace(/\s+/g, " "), 40), db.getFiles(projectId));
        emit({ type: "version_created", versionId: v.id, seq: v.seq, summary: v.summary });
      }
    } catch (e) {
      status = "error";
      error = `保存结果失败：${e instanceof Error ? e.message : String(e)}`;
    }

    emit({ type: "run_finished", status, error });
    db.saveMessage(projectId, assistant);
    db.finishRun(runId, status, error);
    db.touchProject(projectId);
  })();

  return { runId, userMessage, assistantMessage: assistant, done };
}
