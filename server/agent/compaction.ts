import type { AgentMessage } from "@earendil-works/pi-agent-core";

// Context compaction for the engineer agent.
//
// Measured on real runs, 73-81% of the transcript is file content: the bodies sent with
// write_file/edit_file and the text returned by read_file (plus long build errors). The project's
// current files always live in the virtual file system, so these old copies are redundant: the
// model can read_file again whenever it needs one. Compaction therefore replaces them with a
// one-line note instead of asking the model to summarize, which costs no extra model call and is
// deterministic (the same input always compacts the same way, keeping provider prompt caches warm).
//
// What stays verbatim: user messages, the assistant's own text, system messages, tool names and
// paths, short arguments and results. Message count and tool-call ids never change, so every tool
// call still pairs with its result.

/** Bodies shorter than this are kept: eliding them would save little and lose detail. */
const MIN_ELIDE_CHARS = 400;
/** Long tool errors (e.g. build output) keep their beginning, which names the problem. */
const ERROR_KEEP_CHARS = 600;

type Block = { type: string; [k: string]: unknown };
type Msg = { role?: string; content?: unknown; toolName?: string; isError?: boolean; [k: string]: unknown };

const note = (what: string, chars: number) =>
  `[${what}: ${chars} chars omitted to save context. The file's current content is in the project; call read_file if you need it.]`;

function compactArgs(name: string, args: Record<string, unknown>): Record<string, unknown> | null {
  const out = { ...args };
  let changed = false;
  const fields = name === "write_file" ? ["content"] : name === "edit_file" ? ["old_text", "new_text"] : [];
  for (const f of fields) {
    const v = out[f];
    if (typeof v === "string" && v.length >= MIN_ELIDE_CHARS) {
      out[f] = note(`${name} ${f}`, v.length);
      changed = true;
    }
  }
  return changed ? out : null;
}

function compactMessage(m: AgentMessage): AgentMessage {
  const msg = m as unknown as Msg;
  if (msg.role === "assistant" && Array.isArray(msg.content)) {
    let changed = false;
    const content = (msg.content as Block[]).map((c) => {
      if (c.type !== "toolCall" || !c.arguments || typeof c.arguments !== "object") return c;
      const args = compactArgs(String(c.name), c.arguments as Record<string, unknown>);
      if (!args) return c;
      changed = true;
      return { ...c, arguments: args };
    });
    return changed ? ({ ...msg, content } as unknown as AgentMessage) : m;
  }
  if (msg.role === "toolResult" && Array.isArray(msg.content)) {
    let changed = false;
    const content = (msg.content as Block[]).map((c) => {
      if (c.type !== "text" || typeof c.text !== "string") return c;
      const text = c.text;
      if (msg.toolName === "read_file" && !msg.isError && text.length >= MIN_ELIDE_CHARS) {
        changed = true;
        return { ...c, text: note("read_file result", text.length) };
      }
      if (msg.isError && text.length > ERROR_KEEP_CHARS + MIN_ELIDE_CHARS) {
        changed = true;
        return { ...c, text: `${text.slice(0, ERROR_KEEP_CHARS)}\n[… ${text.length - ERROR_KEEP_CHARS} more chars of this error omitted]` };
      }
      return c;
    });
    return changed ? ({ ...msg, content } as unknown as AgentMessage) : m;
  }
  return m;
}

/**
 * Returns a copy of `messages` where file bodies in messages before index `keepFrom` are
 * replaced by short notes. Messages from `keepFrom` on are returned as-is. Never mutates the input.
 */
export function compactTranscript(messages: AgentMessage[], keepFrom = messages.length): AgentMessage[] {
  return messages.map((m, i) => (i < keepFrom ? compactMessage(m) : m));
}

/** Bookkeeping fields stored on messages but never sent to the model. */
const NOT_SENT = new Set(["usage", "timestamp", "api", "provider", "model", "responseId", "stopReason", "thinkingLevel", "errorMessage", "cost"]);

/** Approximate size of what is sent to the model, in characters (message bookkeeping excluded). */
export function transcriptChars(messages: AgentMessage[]): number {
  let n = 0;
  for (const m of messages) n += JSON.stringify(m, (k, v) => (NOT_SENT.has(k) ? undefined : v)).length;
  return n;
}

/**
 * Index where the last `turns` assistant turns begin (each turn is an assistant message plus the
 * tool results that follow it). Returns 0 if there are fewer turns than that.
 */
export function startOfRecentTurns(messages: AgentMessage[], turns: number): number {
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if ((messages[i] as unknown as Msg).role === "assistant" && ++seen === turns) return i;
  }
  return 0;
}
