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
      /** Result summary (error text when status is "error"). */
      summary?: string;
    }
  | { type: "version"; versionId: string; seq: number; summary: string }
  | { type: "error"; text: string };

export type MessageStatus = "streaming" | "done" | "aborted" | "error";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  agent: AgentId | null;
  blocks: Block[];
  status: MessageStatus;
  createdAt: number;
}

/** Events streamed over SSE while a run is in progress. */
export type RunEvent =
  | { type: "message_started"; messageId: string; agent: AgentId; createdAt: number }
  | { type: "text_delta"; delta: string }
  | { type: "tool_started"; toolCallId: string; name: string; label: string; detail: string }
  | { type: "tool_finished"; toolCallId: string; ok: boolean; summary: string }
  | { type: "files_changed"; paths: string[] }
  | { type: "version_created"; versionId: string; seq: number; summary: string }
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

export interface ProjectDetail extends ProjectSummary {
  files: string[];
  messages: ChatMessage[];
  versions: VersionSummary[];
  activeRunId: string | null;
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
    case "tool_started":
      blocks.push({
        type: "tool",
        toolCallId: ev.toolCallId,
        name: ev.name,
        label: ev.label,
        detail: ev.detail,
        status: "running",
      });
      return { ...msg, blocks };
    case "tool_finished": {
      const i = blocks.findIndex((b) => b.type === "tool" && b.toolCallId === ev.toolCallId);
      if (i >= 0) {
        const b = blocks[i] as Extract<Block, { type: "tool" }>;
        blocks[i] = { ...b, status: ev.ok ? "done" : "error", summary: ev.summary };
      }
      return { ...msg, blocks };
    }
    case "version_created":
      blocks.push({ type: "version", versionId: ev.versionId, seq: ev.seq, summary: ev.summary });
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
