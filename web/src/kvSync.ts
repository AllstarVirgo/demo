import { compactKvOps, type KvOp } from "../../shared/kv";
import { api } from "./api";

/**
 * Sends a preview app's storage changes to the server: one request in flight at a time,
 * with queued changes collapsed into the next batch. (The published host page runs the same
 * logic in plain JS; see server/published.ts.)
 */
export class KvSync {
  private queue: KvOp[] = [];
  private sending = false;

  constructor(
    private projectId: string,
    private onError: (message: string) => void,
  ) {}

  push(op: KvOp) {
    this.queue.push(op);
    void this.flush();
  }

  private async flush() {
    if (this.sending || this.queue.length === 0) return;
    this.sending = true;
    const ops = compactKvOps(this.queue.splice(0));
    try {
      await api.saveAppData(this.projectId, ops);
    } catch (e) {
      this.onError((e as Error).message);
    } finally {
      this.sending = false;
      void this.flush();
    }
  }
}
