import type { RunEvent } from "../shared/protocol";

// In-memory fan-out of run events. Every event gets a sequence number so a client that
// reconnects (e.g. after a page refresh mid-run) can replay from the last one it saw.

type Listener = (seq: number, ev: RunEvent) => void;

interface RunChannel {
  events: RunEvent[];
  listeners: Set<Listener>;
  done: boolean;
  abort: () => void;
}

const KEEP_FINISHED_MS = 10 * 60_000;

export class RunHub {
  private runs = new Map<string, RunChannel>();

  open(runId: string, abort: () => void) {
    this.runs.set(runId, { events: [], listeners: new Set(), done: false, abort });
  }

  emit(runId: string, ev: RunEvent) {
    const ch = this.runs.get(runId);
    if (!ch || ch.done) return;
    ch.events.push(ev);
    const seq = ch.events.length;
    for (const l of ch.listeners) l(seq, ev);
    if (ev.type === "run_finished") {
      ch.done = true;
      ch.listeners.clear();
      setTimeout(() => this.runs.delete(runId), KEEP_FINISHED_MS).unref();
    }
  }

  /**
   * Replays events after `afterSeq`, then streams new ones. Returns an unsubscribe function,
   * or null if the run is unknown (finished long ago or from a previous process).
   */
  subscribe(runId: string, afterSeq: number, listener: Listener): (() => void) | null {
    const ch = this.runs.get(runId);
    if (!ch) return null;
    ch.events.slice(afterSeq).forEach((ev, i) => listener(afterSeq + i + 1, ev));
    if (ch.done) return () => {};
    ch.listeners.add(listener);
    return () => ch.listeners.delete(listener);
  }

  abort(runId: string): boolean {
    const ch = this.runs.get(runId);
    if (!ch || ch.done) return false;
    ch.abort();
    return true;
  }
}
