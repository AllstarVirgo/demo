// Types shared by the server and the web client.

export type AgentId = "alex" | "mike";

export const AGENTS: Record<AgentId, { name: string; role: string }> = {
  alex: { name: "Alex", role: "Engineer" },
  mike: { name: "Mike", role: "Team Leader" },
};

/** One rendered piece of an agent message. */
export type Block =
  | { type: "text"; text: string }
  | {
      type: "tool";
      toolCallId: string;
      name: string;
      /** Short human label, e.g. "Write file". */
      label: string;
      /** Detail shown next to the label, e.g. a file path. */
      detail: string;
      status: "running" | "done" | "error";
      /** Live progress while the model is still generating the call, e.g. "已生成 2.3 KB". */
      progress?: string;
      /** Result summary (error text when status is "error"). */
      summary?: string;
    }
  | { type: "version"; versionId: string; seq: number; summary: string }
  | ({ type: "plan" } & PlanInfo)
  | { type: "error"; text: string };

/** A build plan written by Mike in Plan mode, waiting for the user's approval. */
export interface PlanInfo {
  planId: string;
  title: string;
  summary: string;
  /** The full plan (Markdown). */
  markdown: string;
  status: "pending" | "approved";
}

/** Build: Alex writes code directly. Plan: Mike writes a plan first, Alex builds once it is approved. */
export type Mode = "build" | "plan";

export type MessageStatus = "streaming" | "done" | "aborted" | "error";

/**
 * What an assistant row holds. A run is stored as one row per model turn:
 * - "step": a turn that called tools (its narration plus tool cards); shown folded as "N 步".
 * - "message": the run's closing answer, plus the run's version / error cards.
 * User rows and rows saved before per-turn storage are "message".
 */
export type MessageKind = "step" | "message";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  agent: AgentId | null;
  kind: MessageKind;
  /** The run this row belongs to; null for rows saved before runs were recorded on messages. */
  runId: string | null;
  blocks: Block[];
  status: MessageStatus;
  createdAt: number;
}

/**
 * Events streamed over SSE while a run is in progress. A run produces one assistant row per
 * model turn: `message_started` opens a row, and every later event applies to the row opened
 * last, until `message_finished` closes it.
 */
export type RunEvent =
  | { type: "message_started"; messageId: string; agent: AgentId; runId: string; createdAt: number }
  | { type: "message_finished" }
  | { type: "text_delta"; delta: string }
  /** A tool call appeared (possibly while its arguments are still streaming); repeats update it. */
  | { type: "tool_started"; toolCallId: string; name: string; label: string; detail: string }
  /** The model is still writing the call's arguments (e.g. a long file). */
  | { type: "tool_progress"; toolCallId: string; detail: string; progress: string }
  | { type: "tool_finished"; toolCallId: string; ok: boolean; summary: string }
  | { type: "files_changed"; paths: string[] }
  /** The agent generated an image for the app. */
  | { type: "asset_created"; asset: AssetSummary }
  /** The user sent a message while the run was working; the agent reads it after its current step. */
  | { type: "user_message"; message: ChatMessage }
  | { type: "version_created"; versionId: string; seq: number; summary: string }
  | { type: "plan_proposed"; plan: PlanInfo }
  | { type: "run_finished"; status: "done" | "aborted" | "error"; error?: string };

export interface ProjectSummary {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export interface VersionSummary {
  id: string;
  seq: number;
  summary: string;
  createdAt: number;
}

/** A generated image, served at `path` (/a/<id>); apps reference it by that path. */
export interface AssetSummary {
  id: string;
  path: string;
  name: string;
  prompt: string;
  width: number;
  height: number;
  /** Bytes. */
  size: number;
  createdAt: number;
}

export interface ProjectDetail extends ProjectSummary {
  files: string[];
  messages: ChatMessage[];
  versions: VersionSummary[];
  activeRunId: string | null;
}

/** The empty assistant row a `message_started` event opens. */
export function messageFromStart(ev: Extract<RunEvent, { type: "message_started" }>): ChatMessage {
  return {
    id: ev.messageId,
    role: "assistant",
    agent: ev.agent,
    kind: "message",
    runId: ev.runId,
    blocks: [],
    status: "streaming",
    createdAt: ev.createdAt,
  };
}

type ToolBlock = Extract<Block, { type: "tool" }>;

function toolIndex(blocks: Block[], toolCallId: string) {
  return blocks.findIndex((b) => b.type === "tool" && b.toolCallId === toolCallId);
}

/** Human-readable size of text being generated, e.g. "已生成 2.3 KB". */
export function formatProgress(chars: number): string {
  return chars < 1000 ? `已生成 ${chars} 字符` : `已生成 ${(chars / 1000).toFixed(1)} KB`;
}

/**
 * Applies a run event to an assistant message. Used by the server to build the
 * persisted message and by the client to render the live stream, so both always agree.
 */
export function applyRunEvent(msg: ChatMessage, ev: RunEvent): ChatMessage {
  const blocks = msg.blocks.slice();
  const last = blocks[blocks.length - 1];
  switch (ev.type) {
    case "text_delta":
      if (last?.type === "text") blocks[blocks.length - 1] = { ...last, text: last.text + ev.delta };
      else blocks.push({ type: "text", text: ev.delta });
      return { ...msg, blocks };
    case "tool_started": {
      // A turn that calls tools is a working step, not the run's answer.
      msg = { ...msg, kind: "step" };
      const i = toolIndex(blocks, ev.toolCallId);
      if (i >= 0) {
        const b = blocks[i] as ToolBlock;
        blocks[i] = { ...b, name: ev.name, label: ev.label, detail: ev.detail || b.detail };
      } else {
        blocks.push({ type: "tool", toolCallId: ev.toolCallId, name: ev.name, label: ev.label, detail: ev.detail, status: "running" });
      }
      return { ...msg, blocks };
    }
    case "tool_progress": {
      const i = toolIndex(blocks, ev.toolCallId);
      if (i >= 0) {
        const b = blocks[i] as ToolBlock;
        blocks[i] = { ...b, detail: ev.detail || b.detail, progress: ev.progress };
      }
      return { ...msg, blocks };
    }
    case "tool_finished": {
      const i = toolIndex(blocks, ev.toolCallId);
      if (i >= 0) {
        const { progress: _done, ...b } = blocks[i] as ToolBlock;
        blocks[i] = { ...b, status: ev.ok ? "done" : "error", summary: ev.summary };
      }
      return { ...msg, blocks };
    }
    case "message_finished":
      return { ...msg, status: msg.status === "streaming" ? "done" : msg.status };
    case "version_created":
      blocks.push({ type: "version", versionId: ev.versionId, seq: ev.seq, summary: ev.summary });
      return { ...msg, blocks };
    case "plan_proposed":
      blocks.push({ type: "plan", ...ev.plan });
      return { ...msg, blocks };
    case "run_finished": {
      // Anything still marked running did not complete.
      const settled = blocks.map((b) =>
        b.type === "tool" && b.status === "running" ? { ...b, status: "error" as const, summary: "Interrupted" } : b,
      );
      if (ev.status === "error" && ev.error) settled.push({ type: "error", text: ev.error });
      return { ...msg, blocks: settled, status: ev.status === "done" ? "done" : ev.status };
    }
    default:
      return msg;
  }
}
