import { createApp } from "../server/app";
import { openDb, type Db } from "../server/db";
import { RunHub } from "../server/run-hub";
import type { RunEvent } from "../shared/protocol";

export type Call = (path: string, init?: RequestInit) => Promise<Response>;

/** A browser-like client with its own anonymous identity cookie. */
export function client(app: ReturnType<typeof createApp>): Call {
  let cookie = "";
  return async (path, init = {}) => {
    const res = await app.request(path, {
      ...init,
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(init.headers ?? {}) },
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    return res;
  };
}

export function setup(): { db: Db; hub: RunHub; app: ReturnType<typeof createApp>; call: Call } {
  const db = openDb(":memory:");
  const hub = new RunHub();
  const app = createApp({ db, hub });
  return { db, hub, app, call: client(app) };
}

export async function readEvents(res: Response): Promise<RunEvent[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .map((chunk) => chunk.split("\n").find((l) => l.startsWith("data: "))?.slice(6))
    .filter((d): d is string => !!d && d !== "{}")
    .map((d) => JSON.parse(d) as RunEvent);
}

/** Creates a project with the scripted model and waits for its first run to finish. */
export async function createBuiltProject(call: Call, text = "做一个计数器"): Promise<string> {
  const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text }) });
  const { project, runId } = (await res.json()) as { project: { id: string }; runId: string };
  await readEvents(await call(`/api/runs/${runId}/events`));
  return project.id;
}
