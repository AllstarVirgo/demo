import fs from "node:fs";
import path from "node:path";

// Load .env.local / .env if present (never committed).
for (const file of [".env.local", ".env"]) {
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

const env = process.env;

export const config = {
  port: Number(env.PORT ?? 8787),
  isProd: env.NODE_ENV === "production",
  dataDir: path.resolve(env.DATA_DIR ?? "data"),
  /** "siliconflow" when a key is configured, otherwise the scripted offline model. */
  llmProvider: (env.LLM_PROVIDER ?? (env.SILICONFLOW_API_KEY ? "siliconflow" : "faux")) as "siliconflow" | "faux",
  siliconflow: {
    baseUrl: env.SILICONFLOW_BASE_URL ?? "https://api.siliconflow.cn/v1",
    model: env.SILICONFLOW_MODEL ?? "deepseek-ai/DeepSeek-V4-Flash",
    /** Tried in order when the main model fails (outage, timeout); comma-separated. */
    fallbackModels: (env.SILICONFLOW_FALLBACK_MODELS ?? "deepseek-ai/DeepSeek-V3")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    /** How long to wait for the provider to start responding before failing (then retry once). */
    requestTimeoutMs: Number(env.LLM_REQUEST_TIMEOUT_MS ?? 30_000),
  },
  /** Race mode: the models that build the same request in parallel, one lane each (comma-separated). */
  race: {
    // V4-Pro and Kimi-K2.7-Code built good apps but ran into the 8-minute limit in real races;
    // Qwen3-Coder-30B finished the same request in about 2 minutes (see docs).
    models: (env.RACE_MODELS ?? "deepseek-ai/DeepSeek-V4-Flash,Qwen/Qwen3-Coder-30B-A3B-Instruct,deepseek-ai/DeepSeek-V3")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 4),
    /** Images a lane may generate (they stay in the project's assets even if the lane loses). */
    imagesPerLane: 1,
  },
  /** Race mode: a model that compares the lanes that built and scores their quality. */
  judge: {
    enabled: env.RACE_JUDGE !== "off",
    model: env.JUDGE_MODEL ?? env.SILICONFLOW_MODEL ?? "deepseek-ai/DeepSeek-V4-Flash",
    /** Used instead when the lanes have screenshots: it sees the apps, not only their code. "off" to disable. */
    visionModel: env.JUDGE_VISION_MODEL === "off" ? "" : (env.JUDGE_VISION_MODEL ?? "Qwen/Qwen3-VL-32B-Instruct"),
    /** Each pass sees the lanes in a different order (against position bias); scores are averaged. */
    passes: Math.max(1, Number(env.JUDGE_PASSES ?? 2)),
    timeoutMs: Number(env.JUDGE_TIMEOUT_MS ?? 150_000),
    /** Source shown to the judge, in characters, shared among the lanes. */
    codeBudgetChars: 72_000,
  },
  /** Server-side render check (headless Chromium): "on" when Chromium is found, "off" to skip. */
  renderCheck: {
    enabled: env.RENDER_CHECK !== "off",
    chromiumPath: env.CHROMIUM_PATH ?? "/usr/bin/chromium",
    /** At most this many pages render at once (each costs a renderer process; free hosting tiers have ~512 MB). */
    concurrency: Number(env.RENDER_CHECK_CONCURRENCY ?? 1),
    timeoutMs: Number(env.RENDER_CHECK_TIMEOUT_MS ?? 45_000),
    /** Check once that the server can load the CDNs before blaming a lane's app for a failed render. */
    cdnProbe: env.RENDER_CHECK_CDN_PROBE !== "off",
  },
  /** SiliconFlow model used by the generate_image tool. */
  imageModel: env.IMAGE_MODEL ?? "Tongyi-MAI/Z-Image-Turbo",
  /** Guard rails for a public, login-free demo. */
  limits: {
    runsPerUserPerDay: Number(env.RUNS_PER_USER_PER_DAY ?? 40),
    /** Site-wide cap over the last 24h; anonymous cookies are easy to reset, this is not. */
    runsPerDayTotal: Number(env.RUNS_PER_DAY_TOTAL ?? 300),
    maxTurnsPerRun: Number(env.MAX_TURNS_PER_RUN ?? 40),
    runTimeoutMs: Number(env.RUN_TIMEOUT_MS ?? 8 * 60_000),
    /** Within a run, compact older turns once the context grows past this many characters. */
    compactAboveChars: Number(env.COMPACT_ABOVE_CHARS ?? 60_000),
    /** The most recent assistant turns are never compacted. */
    keepRecentTurns: 4,
    imagesPerRun: 4,
    imagesPerProject: 24,
    maxFiles: 80,
    maxFileBytes: 200_000,
  },
};
