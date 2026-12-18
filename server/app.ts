import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { nanoid } from "nanoid";
import { parseKvOps } from "../shared/kv";
import type { AgentId, ProjectDetail, RunEvent } from "../shared/protocol";
import { pickLane, PickError, startRace } from "./agent/race";
import { startRun, steerRun } from "./agent/runner";
import { config } from "./config";
import { filesJson, KvLimitError, type Db } from "./db";
import { buildPreview } from "./preview";
import { renderHostPage, renderNotFound } from "./published";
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

  // Anonymous identity: no sign-up, one random id per browser. It owns projects and scopes the
  // data that generated apps save, in the workspace and on published pages alike.
  const identity = async (c: Context<Env>, next: () => Promise<void>) => {
    let uid = getCookie(c, USER_COOKIE);
    if (!uid || !/^[\w-]{16,40}$/.test(uid)) {
      uid = nanoid(24);
      setCookie(c, USER_COOKIE, uid, {
        httpOnly: true,
        sameSite: "Lax",
        // Only over HTTPS (directly or behind a TLS-terminating proxy); plain-HTTP hosts would drop it.
        secure: (c.req.header("x-forwarded-proto") ?? new URL(c.req.url).protocol.replace(":", "")) === "https",
        path: "/",
        maxAge: 60 * 60 * 24 * 365,
      });
    }
    db.ensureUser(uid);
    c.set("userId", uid);
    await next();
  };
  app.use("/api/*", identity);
  app.use("/p/*", identity);

  const readText = async (c: Context<Env>) => {
    const body = (await c.req.json().catch(() => ({}))) as { text?: unknown; mode?: unknown; race?: unknown; autoPick?: unknown };
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return { error: "请输入内容" as const };
    if (text.length > MAX_PROMPT_CHARS) return { error: `内容过长（上限 ${MAX_PROMPT_CHARS} 字）` as const };
    // Plan mode: Mike writes a plan for approval instead of Alex building right away.
    const agent: AgentId = body.mode === "plan" ? "mike" : "alex";
    // Race mode: several models build the request in parallel (building only, not planning).
    const race = body.race === true && agent === "alex" && config.race.models.length > 1;
    return { text, agent, race, autoPick: race && body.autoPick === true };
  };

  /** Starts a run, or a race of several runs, for a request read by readText. */
  const start = (projectId: string, userId: string, r: { text: string; agent: AgentId; race: boolean; autoPick: boolean }) =>
    r.race
      ? startRace({ db, hub }, { projectId, userId, text: r.text, autoPick: r.autoPick })
      : startRun({ db, hub }, { projectId, userId, text: r.text, agent: r.agent });

  /** Returns the reason a new run is refused, or null when the user may start one. A race costs a run per model. */
  const overDailyLimit = (userId: string, race = false): string | null => {
    const since = Date.now() - 24 * 3600_000;
    const cost = race ? config.race.models.length : 1;
    const used = db.countRunsSince(userId, since);
    if (used + cost > config.limits.runsPerUserPerDay) {
      if (race && used < config.limits.runsPerUserPerDay)
        return `赛马会同时用 ${cost} 次生成，今天只剩 ${config.limits.runsPerUserPerDay - used} 次了，可以关掉赛马再试。`;
      return `今天的生成次数已用完（每天 ${config.limits.runsPerUserPerDay} 次），明天再来吧。`;
    }
    if (db.countAllRunsSince(since) + cost > config.limits.runsPerDayTotal)
      return "今天全站的生成额度已用完，明天再来吧。已有的项目和发布页仍可正常查看。";
    return null;
  };

  app.get("/api/health", (c) => c.json({ ok: true, llm: config.llmProvider }));

  app.get("/api/projects", (c) => c.json(db.listProjects(c.get("userId"))));

  // Create a project from the first prompt and start building immediately.
  app.post("/api/projects", async (c) => {
    const userId = c.get("userId");
    const r = await readText(c);
    if ("error" in r) return c.json({ error: r.error }, 400);
    const limited = overDailyLimit(userId, r.race);
    if (limited) return c.json({ error: limited }, 429);
    const project = db.createProject(userId, projectName(r.text));
    const run = start(project.id, userId, r);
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

  app.get("/api/projects/:id/assets", (c) => {
    const project = db.getProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    return c.json(db.listAssets(project.id));
  });

  // Generated images. Public by unguessable id: published apps load them for any visitor.
  app.get("/a/:id", (c) => {
    const asset = db.getAsset(c.req.param("id"));
    if (!asset) return c.text("Not found", 404);
    return c.body(asset.bytes as Uint8Array<ArrayBuffer>, 200, {
      "content-type": asset.mime,
      "cache-control": "public, max-age=31536000, immutable",
      // SVG placeholders must not run scripts if opened directly.
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      "x-content-type-options": "nosniff",
    });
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
    const laneId = c.req.query("lane");
    // A race lane's copy (live while it builds), a saved version, or the working copy.
    const files = laneId
      ? db.getLane(project.id, laneId)?.files
      : versionId
        ? db.getVersionFiles(project.id, versionId)
        : db.getFiles(project.id);
    if (!files) return c.json({ error: laneId ? "方案不存在" : "版本不存在" }, 404);
    if (files.size === 0) return c.json({ ok: false, empty: true, html: "", errors: [] });
    return c.json(await buildPreview(files));
  });

  app.post("/api/projects/:id/messages", async (c) => {
    const userId = c.get("userId");
    const project = db.getProject(userId, c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    const r = await readText(c);
    if ("error" in r) return c.json({ error: r.error }, 400);
    const active = db.activeRun(project.id);
    if (active && db.getRaceMessage(project.id, active)) return c.json({ error: "赛马进行中，选定方案后再继续修改" }, 409);
    if (active) {
      // Alex is working: hand the message to the running agent, which reads it after its current step.
      const userMessage = steerRun(active, r.text);
      if (!userMessage) return c.json({ error: "Alex 正在收尾，请稍后再发送" }, 409);
      return c.json({ runId: active, userMessage, queued: true }, 202);
    }
    const limited = overDailyLimit(userId, r.race);
    if (limited) return c.json({ error: limited }, 429);
    const run = start(project.id, userId, r);
    return c.json({ runId: run.runId, userMessage: run.userMessage }, 201);
  });

  // ---- race mode ----
  app.get("/api/race/config", (c) => c.json({ models: config.race.models.map((id) => ({ id, name: id.split("/").pop()! })) }));

  // A lane's steps, for its card in the race (its live events stream at /api/runs/:runId/events).
  app.get("/api/projects/:id/races/:raceId/lanes/:laneId/messages", (c) => {
    const project = db.getProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    const lane = db.getLane(project.id, c.req.param("laneId"));
    if (!lane || lane.raceId !== c.req.param("raceId")) return c.json({ error: "方案不存在" }, 404);
    return c.json(db.listRunMessages(project.id, lane.runId));
  });

  // What the render check saw: the first screen of a lane's app.
  app.get("/api/projects/:id/races/:raceId/lanes/:laneId/screenshot", (c) => {
    const project = db.getProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    const jpeg = db.getLaneScreenshot(project.id, c.req.param("laneId"));
    if (!jpeg) return c.json({ error: "没有截图" }, 404);
    return c.body(jpeg as Uint8Array<ArrayBuffer>, 200, { "content-type": "image/jpeg", "cache-control": "private, max-age=86400" });
  });

  app.post("/api/projects/:id/races/:raceId/pick", async (c) => {
    const project = db.getProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { laneId?: unknown };
    if (typeof body.laneId !== "string") return c.json({ error: "请选择一个方案" }, 400);
    const active = db.activeRun(project.id);
    if (active && active !== c.req.param("raceId")) return c.json({ error: "任务进行中，稍后再选" }, 409);
    try {
      return c.json(pickLane(db, project.id, c.req.param("raceId"), body.laneId));
    } catch (e) {
      if (e instanceof PickError) return c.json({ error: e.message }, e.status);
      throw e;
    }
  });

  // Approving a plan hands it to Alex, who builds it.
  app.post("/api/projects/:id/plans/:planId/approve", async (c) => {
    const userId = c.get("userId");
    const project = db.getProject(userId, c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    const plan = db.getPlan(project.id, c.req.param("planId"));
    if (!plan) return c.json({ error: "计划不存在" }, 404);
    if (plan.status === "approved") return c.json({ error: "这个计划已经批准过了" }, 409);
    if (db.activeRun(project.id)) return c.json({ error: "上一个任务还在进行中" }, 409);
    // The approved plan can be built by one model, or raced by several.
    const body = (await c.req.json().catch(() => ({}))) as { race?: unknown; autoPick?: unknown };
    const race = body.race === true && config.race.models.length > 1;
    const limited = overDailyLimit(userId, race);
    if (limited) return c.json({ error: limited }, 429);
    db.approvePlan(project.id, plan.planId);
    const text = `The user approved this plan. Build it now, following the task breakdown and the decisions in it.\n\n${plan.markdown}`;
    const run = race
      ? startRace(
          { db, hub },
          { projectId: project.id, userId, text, displayText: `批准了计划「${plan.title}」，开始赛马构建`, autoPick: body.autoPick === true },
        )
      : startRun({ db, hub }, { projectId: project.id, userId, agent: "alex", displayText: `批准了计划「${plan.title}」，开始构建`, text });
    return c.json({ runId: run.runId, userMessage: run.userMessage }, 201);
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

  // ---- app data: what generated apps save through localStorage ----
  // Readable/writable by the owner (preview) and, once published, by any visitor, always
  // scoped to the caller's own anonymous id.
  const canUseAppData = (projectId: string, userId: string) => {
    const owner = db.projectOwner(projectId);
    return owner !== undefined && (owner === userId || db.getPublication(projectId) !== undefined);
  };

  app.get("/api/apps/:projectId/kv", (c) => {
    const { projectId } = c.req.param();
    if (!canUseAppData(projectId, c.get("userId"))) return c.json({ error: "应用不存在" }, 404);
    return c.json({ data: db.kvGetAll(projectId, c.get("userId")) });
  });

  app.post("/api/apps/:projectId/kv", async (c) => {
    const { projectId } = c.req.param();
    if (!canUseAppData(projectId, c.get("userId"))) return c.json({ error: "应用不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { ops?: unknown };
    const ops = parseKvOps(body.ops);
    if (!ops) return c.json({ error: "数据格式不正确" }, 400);
    try {
      db.kvApply(projectId, c.get("userId"), ops);
    } catch (e) {
      if (e instanceof KvLimitError) return c.json({ error: e.message }, 413);
      throw e;
    }
    return c.json({ ok: true });
  });

  // ---- publishing ----
  const publishStatus = (projectId: string) => {
    const pub = db.getPublication(projectId);
    if (!pub) return { published: false as const };
    return {
      published: true as const,
      slug: pub.slug,
      path: `/p/${pub.slug}`,
      publishedAt: pub.published_at,
      versionSeq: pub.version_seq,
      upToDate: pub.files_json === filesJson(db.getFiles(projectId)),
    };
  };

  app.get("/api/projects/:id/publish", (c) => {
    const project = db.getProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    return c.json(publishStatus(project.id));
  });

  app.post("/api/projects/:id/publish", async (c) => {
    const project = db.getProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    if (db.activeRun(project.id)) return c.json({ error: "Alex 还在工作，完成后再发布" }, 409);
    const files = db.getFiles(project.id);
    if (files.size === 0) return c.json({ error: "还没有可以发布的内容" }, 400);
    const build = await buildPreview(files);
    if (!build.ok) return c.json({ error: "当前代码构建失败，修复后再发布" }, 400);
    const latest = db.listVersions(project.id)[0];
    db.publish(project.id, files, latest && filesJson(db.getVersionFiles(project.id, latest.id)!) === filesJson(files) ? latest.seq : null);
    return c.json(publishStatus(project.id));
  });

  app.delete("/api/projects/:id/publish", (c) => {
    const project = db.getProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "项目不存在" }, 404);
    db.unpublish(project.id);
    return c.json(publishStatus(project.id));
  });

  app.get("/p/:slug", async (c) => {
    const pub = db.getPublicationBySlug(c.req.param("slug"));
    if (!pub) return c.html(renderNotFound(), 404);
    const build = await buildPreview(pub.files);
    // The host page lays any changes this browser has not got through yet over the snapshot.
    const data = db.kvGetAll(pub.projectId, c.get("userId"));
    c.header("Cache-Control", "no-store");
    return c.html(renderHostPage({ name: pub.name, projectId: pub.projectId, appHtml: build.html, data }));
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

    c.header("X-Accel-Buffering", "no"); // nginx-style proxies must not buffer the stream
    c.header("Cache-Control", "no-cache, no-transform");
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
