import { KvOutbox, type KvOp } from "../../shared/kv";

/** Sends a preview app's storage changes to the server; see KvOutbox for how none get lost. */
export function createKvSync(projectId: string, onError: (message: string) => void) {
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    // Blocked storage (some privacy modes): changes are still sent, just not kept across reloads.
  }
  return new KvOutbox(projectId, {
    storage,
    onError,
    send: async (ops: KvOp[], keepalive: boolean) => {
      const res = await fetch(`/api/apps/${projectId}/kv`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ops }),
        keepalive,
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { status: res.status, error: body.error };
    },
  });
}
