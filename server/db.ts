import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { nanoid } from "nanoid";
import { KV_LIMITS, type KvOp } from "../shared/kv";
import type { AssetSummary, Block, ChatMessage, PlanInfo, ProjectSummary, VersionSummary } from "../shared/protocol";

export class KvLimitError extends Error {}

/** Stable serialization so identical file sets compare equal regardless of insertion order. */
export function filesJson(files: Map<string, string>) {
  return JSON.stringify(Object.fromEntries([...files.entries()].sort(([a], [b]) => (a < b ? -1 : 1))));
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_user ON projects(user_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS files (
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, path)
);
CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  summary TEXT NOT NULL,
  files_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (project_id, seq)
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  role TEXT NOT NULL,
  agent TEXT,
  kind TEXT NOT NULL DEFAULT 'message',
  run_id TEXT,
  blocks_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_project ON messages(project_id, created_at);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS runs_user ON runs(user_id, created_at);
-- Data saved by generated apps (their localStorage), per project and per visitor.
CREATE TABLE IF NOT EXISTS app_kv (
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, user_id, key)
);
-- A published app is a frozen snapshot of the files at publish time.
CREATE TABLE IF NOT EXISTS publications (
  project_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  files_json TEXT NOT NULL,
  version_seq INTEGER,
  published_at INTEGER NOT NULL
);
-- Images generated for a project's app, served at /a/:id.
CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  mime TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  bytes BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS assets_project ON assets(project_id, created_at);
-- Plans written by Mike in Plan mode.
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  markdown TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- Race mode: one row per model building the same request in its own copy of the project.
-- race_id is the race's own run id; run_id is the lane's agent run.
CREATE TABLE IF NOT EXISTS race_lanes (
  id TEXT PRIMARY KEY,
  race_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  model TEXT NOT NULL,
  position INTEGER NOT NULL,
  files_json TEXT NOT NULL,
  transcript_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS race_lanes_race ON race_lanes(race_id, position);
CREATE INDEX IF NOT EXISTS race_lanes_run ON race_lanes(run_id);
-- The model-facing transcript (pi-agent-core messages), so follow-up turns keep context.
CREATE TABLE IF NOT EXISTS agent_sessions (
  project_id TEXT PRIMARY KEY,
  transcript_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export type Db = ReturnType<typeof openDb>;

interface MessageRow {
  id: string;
  role: ChatMessage["role"];
  agent: ChatMessage["agent"];
  kind: ChatMessage["kind"];
  run_id: string | null;
  blocks_json: string;
  status: ChatMessage["status"];
  created_at: number;
}

function messageFromRow(r: MessageRow): ChatMessage {
  return {
    id: r.id,
    role: r.role,
    agent: r.agent,
    kind: r.kind,
    runId: r.run_id,
    blocks: JSON.parse(r.blocks_json),
    status: r.status,
    createdAt: r.created_at,
  };
}

export function openDb(file: string) {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  // Databases created before runs were stored one row per model turn lack these columns.
  const messageColumns = new Set(
    (db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).map((c) => c.name),
  );
  if (!messageColumns.has("kind")) db.exec("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'message'");
  if (!messageColumns.has("run_id")) db.exec("ALTER TABLE messages ADD COLUMN run_id TEXT");
  // Race mode: a lane's run points at its race's run; weight is what a run counts against the
  // daily limits (a lane 1, the race itself 0, so a race of N models costs N runs).
  const runColumns = new Set((db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map((c) => c.name));
  if (!runColumns.has("parent_id")) db.exec("ALTER TABLE runs ADD COLUMN parent_id TEXT");
  if (!runColumns.has("weight")) db.exec("ALTER TABLE runs ADD COLUMN weight INTEGER NOT NULL DEFAULT 1");
  const laneColumns = new Set((db.prepare("PRAGMA table_info(race_lanes)").all() as { name: string }[]).map((c) => c.name));
  if (!laneColumns.has("screenshot")) db.exec("ALTER TABLE race_lanes ADD COLUMN screenshot BLOB");
  // Any run still marked running belongs to a previous process that died mid-run.
  db.prepare("UPDATE runs SET status = 'error', error = 'Server restarted', finished_at = ? WHERE status = 'running'").run(
    Date.now(),
  );
  db.prepare("UPDATE messages SET status = 'error' WHERE status = 'streaming'").run();

  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN");
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };

  return {
    raw: db,

    ensureUser(id: string) {
      db.prepare("INSERT OR IGNORE INTO users (id, created_at) VALUES (?, ?)").run(id, Date.now());
    },

    // ---- projects ----
    createProject(userId: string, name: string): ProjectSummary {
      const now = Date.now();
      const id = nanoid(12);
      db.prepare("INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
        id,
        userId,
        name,
        now,
        now,
      );
      return { id, name, createdAt: now, updatedAt: now };
    },
    listProjects(userId: string): ProjectSummary[] {
      return db
        .prepare(
          "SELECT id, name, created_at AS createdAt, updated_at AS updatedAt FROM projects WHERE user_id = ? ORDER BY updated_at DESC",
        )
        .all(userId) as unknown as ProjectSummary[];
    },
    /** Returns the project only if it belongs to the user. */
    getProject(userId: string, id: string): ProjectSummary | undefined {
      return db
        .prepare(
          "SELECT id, name, created_at AS createdAt, updated_at AS updatedAt FROM projects WHERE id = ? AND user_id = ?",
        )
        .get(id, userId) as unknown as ProjectSummary | undefined;
    },
    /** Owner id of a project, regardless of who asks (for access checks). */
    projectOwner(id: string): string | undefined {
      return (db.prepare("SELECT user_id FROM projects WHERE id = ?").get(id) as { user_id: string } | undefined)?.user_id;
    },
    touchProject(id: string) {
      db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(Date.now(), id);
    },

    // ---- files (working copy) ----
    getFiles(projectId: string): Map<string, string> {
      const rows = db.prepare("SELECT path, content FROM files WHERE project_id = ?").all(projectId) as {
        path: string;
        content: string;
      }[];
      return new Map(rows.map((r) => [r.path, r.content]));
    },
    putFile(projectId: string, filePath: string, content: string) {
      db.prepare(
        `INSERT INTO files (project_id, path, content, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (project_id, path) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
      ).run(projectId, filePath, content, Date.now());
    },
    deleteFile(projectId: string, filePath: string) {
      db.prepare("DELETE FROM files WHERE project_id = ? AND path = ?").run(projectId, filePath);
    },
    replaceFiles(projectId: string, files: Map<string, string>) {
      tx(() => {
        db.prepare("DELETE FROM files WHERE project_id = ?").run(projectId);
        const ins = db.prepare("INSERT INTO files (project_id, path, content, updated_at) VALUES (?, ?, ?, ?)");
        const now = Date.now();
        for (const [p, c] of files) ins.run(projectId, p, c, now);
      });
    },

    // ---- versions ----
    createVersion(projectId: string, summary: string, files: Map<string, string>): VersionSummary {
      return tx(() => {
        const row = db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM versions WHERE project_id = ?").get(projectId) as {
          m: number;
        };
        const v = { id: nanoid(12), seq: row.m + 1, summary, createdAt: Date.now() };
        db.prepare(
          "INSERT INTO versions (id, project_id, seq, summary, files_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(v.id, projectId, v.seq, summary, JSON.stringify(Object.fromEntries(files)), v.createdAt);
        return v;
      });
    },
    listVersions(projectId: string): VersionSummary[] {
      return db
        .prepare(
          "SELECT id, seq, summary, created_at AS createdAt FROM versions WHERE project_id = ? ORDER BY seq DESC",
        )
        .all(projectId) as unknown as VersionSummary[];
    },
    getVersionFiles(projectId: string, versionId: string): Map<string, string> | undefined {
      const row = db.prepare("SELECT files_json FROM versions WHERE project_id = ? AND id = ?").get(projectId, versionId) as
        | { files_json: string }
        | undefined;
      return row ? new Map(Object.entries(JSON.parse(row.files_json) as Record<string, string>)) : undefined;
    },

    // ---- messages ----
    saveMessage(projectId: string, m: ChatMessage) {
      db.prepare(
        `INSERT INTO messages (id, project_id, role, agent, kind, run_id, blocks_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, blocks_json = excluded.blocks_json, status = excluded.status`,
      ).run(m.id, projectId, m.role, m.agent, m.kind, m.runId, JSON.stringify(m.blocks), m.status, m.createdAt);
    },
    listMessages(projectId: string): ChatMessage[] {
      const rows = db
        .prepare(
          // A race lane's rows belong to its race card, not to the chat.
          `SELECT id, role, agent, kind, run_id, blocks_json, status, created_at FROM messages
           WHERE project_id = ? AND (run_id IS NULL OR run_id NOT IN (SELECT run_id FROM race_lanes WHERE project_id = ?))
           ORDER BY created_at, rowid`,
        )
        .all(projectId, projectId) as unknown as MessageRow[];
      return rows.map(messageFromRow);
    },
    /** Every row of one run (e.g. a race lane's steps), oldest first. */
    listRunMessages(projectId: string, runId: string): ChatMessage[] {
      const rows = db
        .prepare(
          "SELECT id, role, agent, kind, run_id, blocks_json, status, created_at FROM messages WHERE project_id = ? AND run_id = ? ORDER BY created_at, rowid",
        )
        .all(projectId, runId) as unknown as MessageRow[];
      return rows.map(messageFromRow);
    },

    // ---- runs ----
    /** parentId: the race a lane belongs to. weight: what the run counts against the daily limits. */
    createRun(projectId: string, userId: string, opts: { parentId?: string; weight?: number } = {}): string {
      const id = nanoid(14);
      db.prepare(
        "INSERT INTO runs (id, project_id, user_id, status, created_at, parent_id, weight) VALUES (?, ?, ?, 'running', ?, ?, ?)",
      ).run(id, projectId, userId, Date.now(), opts.parentId ?? null, opts.weight ?? 1);
      return id;
    },
    finishRun(id: string, status: "done" | "aborted" | "error", error?: string) {
      db.prepare("UPDATE runs SET status = ?, error = ?, finished_at = ? WHERE id = ?").run(
        status,
        error ?? null,
        Date.now(),
        id,
      );
    },
    /** The project's running top-level run (a race, not one of its lanes). */
    activeRun(projectId: string): string | null {
      const row = db
        .prepare("SELECT id FROM runs WHERE project_id = ? AND status = 'running' AND parent_id IS NULL LIMIT 1")
        .get(projectId) as
        | { id: string }
        | undefined;
      return row?.id ?? null;
    },
    getRun(id: string) {
      return db.prepare("SELECT id, project_id AS projectId, user_id AS userId, status FROM runs WHERE id = ?").get(id) as
        | { id: string; projectId: string; userId: string; status: string }
        | undefined;
    },
    countRunsSince(userId: string, since: number): number {
      return (
        db.prepare("SELECT COALESCE(SUM(weight), 0) AS n FROM runs WHERE user_id = ? AND created_at >= ?").get(userId, since) as {
          n: number;
        }
      ).n;
    },
    /** Runs by everyone since `since`: the site-wide cap that protects the API key. */
    countAllRunsSince(since: number): number {
      return (db.prepare("SELECT COALESCE(SUM(weight), 0) AS n FROM runs WHERE created_at >= ?").get(since) as { n: number }).n;
    },

    // ---- race lanes ----
    createLane(l: { raceId: string; projectId: string; runId: string; model: string; position: number; files: Map<string, string> }): string {
      const id = nanoid(12);
      db.prepare(
        "INSERT INTO race_lanes (id, race_id, project_id, run_id, model, position, files_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, l.raceId, l.projectId, l.runId, l.model, l.position, filesJson(l.files), Date.now());
      return id;
    },
    saveLaneFiles(laneId: string, files: Map<string, string>) {
      db.prepare("UPDATE race_lanes SET files_json = ? WHERE id = ?").run(filesJson(files), laneId);
    },
    saveLaneScreenshot(laneId: string, jpeg: Uint8Array) {
      db.prepare("UPDATE race_lanes SET screenshot = ? WHERE id = ?").run(jpeg, laneId);
    },
    getLaneScreenshot(projectId: string, laneId: string): Uint8Array | undefined {
      const row = db.prepare("SELECT screenshot FROM race_lanes WHERE project_id = ? AND id = ?").get(projectId, laneId) as
        | { screenshot: Uint8Array | null }
        | undefined;
      return row?.screenshot ?? undefined;
    },
    saveLaneTranscript(laneId: string, transcript: unknown[]) {
      db.prepare("UPDATE race_lanes SET transcript_json = ? WHERE id = ?").run(JSON.stringify(transcript), laneId);
    },
    getLane(projectId: string, laneId: string) {
      const row = db
        .prepare("SELECT id, race_id, run_id, model, files_json, transcript_json FROM race_lanes WHERE project_id = ? AND id = ?")
        .get(projectId, laneId) as
        | { id: string; race_id: string; run_id: string; model: string; files_json: string; transcript_json: string | null }
        | undefined;
      if (!row) return undefined;
      return {
        laneId: row.id,
        raceId: row.race_id,
        runId: row.run_id,
        model: row.model,
        files: new Map(Object.entries(JSON.parse(row.files_json) as Record<string, string>)),
        transcript: row.transcript_json ? (JSON.parse(row.transcript_json) as unknown[]) : undefined,
      };
    },
    /** The chat row that shows a race's card. */
    getRaceMessage(projectId: string, raceId: string): ChatMessage | undefined {
      const rows = db
        .prepare("SELECT id, role, agent, kind, run_id, blocks_json, status, created_at FROM messages WHERE project_id = ? AND run_id = ? AND role = 'assistant'")
        .all(projectId, raceId) as unknown as MessageRow[];
      return rows.map(messageFromRow).find((m) => m.blocks.some((b) => b.type === "race" && b.raceId === raceId));
    },

    // ---- app data (generated apps' localStorage) ----
    kvGetAll(projectId: string, userId: string): Record<string, string> {
      const rows = db.prepare("SELECT key, value FROM app_kv WHERE project_id = ? AND user_id = ?").all(projectId, userId) as {
        key: string;
        value: string;
      }[];
      return Object.fromEntries(rows.map((r) => [r.key, r.value]));
    },
    /** Applies ops atomically; rolls back and throws KvLimitError if the result exceeds the limits. */
    kvApply(projectId: string, userId: string, ops: KvOp[]) {
      tx(() => {
        const now = Date.now();
        for (const op of ops) {
          if (op.op === "clear") db.prepare("DELETE FROM app_kv WHERE project_id = ? AND user_id = ?").run(projectId, userId);
          else if (op.op === "remove")
            db.prepare("DELETE FROM app_kv WHERE project_id = ? AND user_id = ? AND key = ?").run(projectId, userId, op.key);
          else
            db.prepare(
              `INSERT INTO app_kv (project_id, user_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (project_id, user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            ).run(projectId, userId, op.key, op.value, now);
        }
        const usage = db
          .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(key) + LENGTH(value)), 0) AS chars FROM app_kv WHERE project_id = ? AND user_id = ?")
          .get(projectId, userId) as { n: number; chars: number };
        if (usage.n > KV_LIMITS.maxKeys) throw new KvLimitError(`应用数据条目过多（上限 ${KV_LIMITS.maxKeys} 个键）`);
        if (usage.chars > KV_LIMITS.maxTotalChars) throw new KvLimitError("应用数据超过 2MB 上限");
      });
    },

    // ---- assets (generated images) ----
    addAsset(projectId: string, a: { name: string; prompt: string; mime: string; width: number; height: number; bytes: Uint8Array }): AssetSummary {
      const ext = a.mime === "image/svg+xml" ? "svg" : a.mime === "image/jpeg" ? "jpg" : a.mime === "image/webp" ? "webp" : "png";
      const id = `${nanoid(16)}.${ext}`;
      const createdAt = Date.now();
      db.prepare(
        "INSERT INTO assets (id, project_id, name, prompt, mime, width, height, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, projectId, a.name, a.prompt, a.mime, a.width, a.height, a.bytes, createdAt);
      return { id, path: `/a/${id}`, name: a.name, prompt: a.prompt, width: a.width, height: a.height, size: a.bytes.byteLength, createdAt };
    },
    listAssets(projectId: string): AssetSummary[] {
      const rows = db
        .prepare(
          "SELECT id, name, prompt, width, height, LENGTH(bytes) AS size, created_at AS createdAt FROM assets WHERE project_id = ? ORDER BY created_at DESC",
        )
        .all(projectId) as unknown as Omit<AssetSummary, "path">[];
      return rows.map((r) => ({ ...r, path: `/a/${r.id}` }));
    },
    getAsset(id: string): { mime: string; bytes: Uint8Array } | undefined {
      return db.prepare("SELECT mime, bytes FROM assets WHERE id = ?").get(id) as { mime: string; bytes: Uint8Array } | undefined;
    },

    // ---- plans ----
    addPlan(projectId: string, p: { title: string; summary: string; markdown: string }): PlanInfo {
      const plan: PlanInfo = { planId: nanoid(12), ...p, status: "pending" };
      db.prepare("INSERT INTO plans (id, project_id, title, summary, markdown, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        plan.planId,
        projectId,
        p.title,
        p.summary,
        p.markdown,
        plan.status,
        Date.now(),
      );
      return plan;
    },
    getPlan(projectId: string, planId: string): PlanInfo | undefined {
      const row = db.prepare("SELECT id, title, summary, markdown, status FROM plans WHERE project_id = ? AND id = ?").get(projectId, planId) as
        | { id: string; title: string; summary: string; markdown: string; status: PlanInfo["status"] }
        | undefined;
      return row ? { planId: row.id, title: row.title, summary: row.summary, markdown: row.markdown, status: row.status } : undefined;
    },
    /** The most recent plan of a project, for Mike to revise. */
    latestPlan(projectId: string): PlanInfo | undefined {
      const row = db
        .prepare("SELECT id, title, summary, markdown, status FROM plans WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
        .get(projectId) as { id: string; title: string; summary: string; markdown: string; status: PlanInfo["status"] } | undefined;
      return row ? { planId: row.id, title: row.title, summary: row.summary, markdown: row.markdown, status: row.status } : undefined;
    },
    /** Marks a plan approved, in its table and on the chat card that shows it. */
    approvePlan(projectId: string, planId: string) {
      tx(() => {
        db.prepare("UPDATE plans SET status = 'approved' WHERE project_id = ? AND id = ?").run(projectId, planId);
        const rows = db
          .prepare("SELECT id, blocks_json FROM messages WHERE project_id = ? AND blocks_json LIKE ?")
          .all(projectId, `%${planId}%`) as { id: string; blocks_json: string }[];
        for (const r of rows) {
          const blocks = (JSON.parse(r.blocks_json) as Block[]).map((b) =>
            b.type === "plan" && b.planId === planId ? { ...b, status: "approved" as const } : b,
          );
          db.prepare("UPDATE messages SET blocks_json = ? WHERE id = ?").run(JSON.stringify(blocks), r.id);
        }
      });
    },

    // ---- publishing ----
    publish(projectId: string, files: Map<string, string>, versionSeq: number | null): { slug: string; publishedAt: number } {
      const existing = db.prepare("SELECT slug FROM publications WHERE project_id = ?").get(projectId) as { slug: string } | undefined;
      const slug = existing?.slug ?? nanoid(10).toLowerCase().replace(/[^a-z0-9]/g, "x");
      const publishedAt = Date.now();
      db.prepare(
        `INSERT INTO publications (project_id, slug, files_json, version_seq, published_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET files_json = excluded.files_json, version_seq = excluded.version_seq, published_at = excluded.published_at`,
      ).run(projectId, slug, filesJson(files), versionSeq, publishedAt);
      return { slug, publishedAt };
    },
    getPublication(projectId: string) {
      return db
        .prepare("SELECT slug, files_json, version_seq, published_at FROM publications WHERE project_id = ?")
        .get(projectId) as { slug: string; files_json: string; version_seq: number | null; published_at: number } | undefined;
    },
    getPublicationBySlug(slug: string) {
      const row = db
        .prepare(
          `SELECT p.project_id, p.files_json, pr.name FROM publications p JOIN projects pr ON pr.id = p.project_id WHERE p.slug = ?`,
        )
        .get(slug) as { project_id: string; files_json: string; name: string } | undefined;
      return row
        ? {
            projectId: row.project_id,
            name: row.name,
            files: new Map(Object.entries(JSON.parse(row.files_json) as Record<string, string>)),
          }
        : undefined;
    },
    unpublish(projectId: string) {
      db.prepare("DELETE FROM publications WHERE project_id = ?").run(projectId);
    },

    // ---- agent transcript ----
    getTranscript(projectId: string): unknown[] | undefined {
      const row = db.prepare("SELECT transcript_json FROM agent_sessions WHERE project_id = ?").get(projectId) as
        | { transcript_json: string }
        | undefined;
      return row ? (JSON.parse(row.transcript_json) as unknown[]) : undefined;
    },
    saveTranscript(projectId: string, transcript: unknown[]) {
      db.prepare(
        `INSERT INTO agent_sessions (project_id, transcript_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET transcript_json = excluded.transcript_json, updated_at = excluded.updated_at`,
      ).run(projectId, JSON.stringify(transcript), Date.now());
    },
  };
}
