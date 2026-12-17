import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { nanoid } from "nanoid";
import type { ProjectDetail, RunEvent } from "../shared/protocol";
import { startRun } from "./agent/runner";
import { config } from "./config";
import type { Db } from "./db";
import { buildPreview } from "./preview";
import type { RunHub } from "./run-hub";

type Env = { Variables: { userId: string } };

const USER_COOKIE = "atoms_uid";
const MAX_PROMPT_CHARS = 4000;

function projectName(text: string) {
  const firstLine = text.trim().split("\n")[0]!.replace(/[，。,.!！?？:：].*$/, "");
  return (firstLine || "未命名项目").slice(0, 24);
}

export function createApp({ db, hub }: { db: Db; hub: RunHub }) {
  const app = new Hono<Env>();

  // Anonymous identity: no sign-up, one random id per browser, owns its projects.
  app.use("/api/*", async (c, next) => {
    let uid = getCookie(c, USER_COOKIE);
    if (!uid || !/^[\w-]{16,40}$/.test(uid)) {
      uid = nanoid(24);
      setCookie(c, USER_COOKIE, uid, {
        httpOnly: true,
        sameSite: "Lax",
        secure: config.isProd,
        path: "/",
        maxAge: 60 * 60 * 24 * 365,
      });
    }
    db.ensureUser(uid);
    c.set("userId", uid);
    await next();
  });

  const readText = async (c: Context<Env>) => {
    const body = (await c.req.json().catch(() => ({}))) as { text?: unknown };
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return { error: "请输入内容" as const };
    if (text.length > MAX_PROMPT_CHARS) return { error: `内容过长（上限 ${MAX_PROMPT_CHARS} 字）` as const };
    return { text };
  };

  const overDailyLimit = (userId: string) =>
    db.countRunsSince(userId, Date.now() - 24 * 3600_000) >= config.limits.runsPerUserPerDay;

  const limitMessage = `今天的生成次数已用完（每天 ${config.limits.runsPerUserPerDay} 次），明天再来吧。`;

  app.get("/api/health", (c) => c.json({ ok: true, llm: config.llmProvider }));

  app.get("/api/projects", (c) => c.json(db.listProjects(c.get("userId"))));

  // Create a project from the first prompt and start building immediately.
  app.post("/api/projects", async (c) => {
    const userId = c.get("userId");
    const r = await readText(c);
    if ("error" in r) return c.json({ error: r.error }, 400);
    if (overDailyLimit(userId)) return c.json({ error: limitMessage }, 429);
    const project = db.createProject(userId, projectName(r.text));
    const run = startRun({ db, hub }, { projectId: project.id, userId, text: r.text });
    return c.json({ project, runId: run.runId }, 201);
  });

  app.get("/api/projects/:id", (c) => {
    const project = db.getProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    const detail: ProjectDetail = {
      ...project,
      files: [...db.getFiles(project.id).keys()].sort(),
      messages: db.listMessages(project.id),
      versions: db.listVersions(project.id),
      activeRunId: db.activeRun(project.id),
    };
    return c.json(detail);
  });

  app.get("/api/projects/:id/file", (c) => {
    const project = db.getProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    const content = db.getFiles(project.id).get(c.req.query("path") ?? "");
    if (content === undefined) return c.json({ error: "文件不存在" }, 404);
    return c.json({ content });
  });

  // Bundled preview HTML for the working copy, or for a specific version.
  app.get("/api/projects/:id/preview", async (c) => {
    const project = db.getProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    const versionId = c.req.query("version");
    const files = versionId ? db.getVersionFiles(project.id, versionId) : db.getFiles(project.id);
    if (!files) return c.json({ error: "版本不存在" }, 404);
    if (files.size === 0) return c.json({ ok: false, empty: true, html: "", errors: [] });
    return c.json(await buildPreview(files));
  });

  app.post("/api/projects/:id/messages", async (c) => {
    const userId = c.get("userId");
    const project = db.getProject(userId, c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    const r = await readText(c);
    if ("error" in r) return c.json({ error: r.error }, 400);
    if (db.activeRun(project.id)) return c.json({ error: "上一个任务还在进行中" }, 409);
    if (overDailyLimit(userId)) return c.json({ error: limitMessage }, 429);
    const run = startRun({ db, hub }, { projectId: project.id, userId, text: r.text });
    return c.json({ runId: run.runId, userMessage: run.userMessage, assistantMessage: run.assistantMessage }, 201);
  });

  app.post("/api/projects/:id/versions/:versionId/restore", (c) => {
    const project = db.getProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    if (db.activeRun(project.id)) return c.json({ error: "任务进行中，无法回滚" }, 409);
    const files = db.getVersionFiles(project.id, c.req.param("versionId"));
    if (!files) return c.json({ error: "版本不存在" }, 404);
    db.replaceFiles(project.id, files);
    db.touchProject(project.id);
    return c.json({ ok: true });
  });

  app.post("/api/runs/:runId/abort", (c) => {
    const run = db.getRun(c.req.param("runId"));
    if (!run || run.userId !== c.get("userId")) return c.json({ error: "任务不存在" }, 404);
    return c.json({ ok: hub.abort(run.id) });
  });

  // Live run events. Supports resume via Last-Event-ID (EventSource sends it on reconnect).
  app.get("/api/runs/:runId/events", (c) => {
    const run = db.getRun(c.req.param("runId"));
    if (!run || run.userId !== c.get("userId")) return c.json({ error: "任务不存在" }, 404);
    const after = Number(c.req.header("Last-Event-ID") ?? c.req.query("after") ?? 0) || 0;

    return streamSSE(c, async (stream) => {
      const queue: { seq: number; ev: RunEvent }[] = [];
      let wake: (() => void) | undefined;
      const unsubscribe = hub.subscribe(run.id, after, (seq, ev) => {
        queue.push({ seq, ev });
        wake?.();
      });
      if (!unsubscribe) {
        // Run is no longer in memory: tell the client to reload state from the database.
        await stream.writeSSE({ event: "gone", data: "{}" });
        return;
      }
      stream.onAbort(() => {
        unsubscribe();
        wake?.();
      });
      let finished = false;
      while (!finished && !stream.aborted) {
        if (queue.length === 0) {
          await Promise.race([new Promise<void>((r) => (wake = r)), stream.sleep(15_000)]);
          wake = undefined;
          if (queue.length === 0) {
            await stream.writeSSE({ event: "ping", data: "{}" }); // keep proxies from closing idle streams
            continue;
          }
        }
        const { seq, ev } = queue.shift()!;
        await stream.writeSSE({ id: String(seq), data: JSON.stringify(ev) });
        if (ev.type === "run_finished") finished = true;
      }
      unsubscribe();
    });
  });

  return app;
}
