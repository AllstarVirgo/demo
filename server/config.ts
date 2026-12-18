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
