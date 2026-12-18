import { createModels, fauxAssistantMessage, fauxProvider, fauxText, type Api, type Context, type Model } from "@earendil-works/pi-ai";
import { backends } from "../server/agent/models";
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

/** A scripted judge: `score` gives each section (label + its text) a score; every call is recorded. */
export function fakeJudge(
  score: (section: string) => number,
  opts: { vision?: boolean; fail?: boolean; comment?: (label: string) => string } = {},
) {
  const calls: Context[] = [];
  backends.forJudge = () => {
    const faux = fauxProvider({ provider: "faux-judge-test", models: [{ id: "judge-model" }] });
    const reply = (context: Context) => {
      calls.push(context);
      if (opts.fail) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 judge down" });
      const content = context.messages.at(-1)!.content as { type: string; text?: string }[];
      const text = content.map((p) => p.text ?? "").join("\n");
      const parts = text.split(/^### 方案 ([A-Z])$/m).slice(1);
      const candidates = [];
      for (let i = 0; i < parts.length; i += 2) {
        const s = score(parts[i + 1]!);
        candidates.push({ id: parts[i], requirement: s, interaction: s, visual: s, code: s, comment: opts.comment ? opts.comment(parts[i]!) : `方案${parts[i]}` });
      }
      return fauxAssistantMessage([fauxText("```json\n" + JSON.stringify({ candidates, best: "A", reason: "理由" }) + "\n```")]);
    };
    faux.setResponses([reply, reply, reply, reply]);
    const models = createModels();
    models.setProvider(faux.provider);
    return { models, model: faux.getModel() as Model<Api>, vision: !!opts.vision };
  };
  return calls;
}
