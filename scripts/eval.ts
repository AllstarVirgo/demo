// End-to-end evaluation with the real model: build several typical apps through the HTTP API,
// then open each workspace in a headless browser and check that the app actually renders without
// errors. Writes eval/report.md and eval/results.json (screenshots in eval/shots/).
//
// Usage: npm run build && npx tsx scripts/eval.ts [concurrency=3]
// Needs SILICONFLOW_API_KEY (.env.local) and, for the render check, Chromium at /usr/bin/chromium
// or CHROMIUM_PATH.
import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "../server/app";
import { config } from "../server/config";
import { openDb } from "../server/db";
import { RunHub } from "../server/run-hub";
import type { RunEvent } from "../shared/protocol";

const CASES: { id: string; kind: string; prompt: string }[] = [
  { id: "ledger", kind: "工具", prompt: "做一个个人记账网页：可以添加收入和支出（金额、分类、日期、备注），按月查看收支汇总和支出分类饼图，支持编辑和删除记录。" },
  { id: "pomodoro", kind: "工具", prompt: "做一个番茄钟：25 分钟专注 / 5 分钟休息，可以自定义时长，有开始、暂停、重置，记录今天完成了几个番茄。" },
  { id: "todo", kind: "工具", prompt: "做一个待办清单：可以添加、完成、删除任务，支持按全部 / 未完成 / 已完成筛选，以及设置截止日期并高亮过期任务。" },
  { id: "game2048", kind: "游戏", prompt: "做一个 2048 小游戏：支持键盘方向键和手机滑动操作，显示当前分数和最高分，可以重新开始。" },
  { id: "cafe", kind: "落地页", prompt: "做一个精品咖啡店的落地页：顶部大图，介绍三款招牌咖啡（配图），营业时间和地址，以及一个预约座位的表单。" },
  { id: "habits", kind: "工具", prompt: "做一个习惯打卡应用：可以添加习惯，每天打卡，显示连续打卡天数和最近 30 天的打卡热力图。" },
  { id: "flashcards", kind: "学习", prompt: "做一个英语单词卡片：可以添加单词和释义，翻转卡片记忆，标记认识/不认识，按不认识的优先复习。" },
  { id: "weight", kind: "图表", prompt: "做一个体重记录工具：每天记录体重，显示最近 30 天的折线图，计算 7 日平均和与目标体重的差距。" },
];

const concurrency = Number(process.argv[2] ?? 3);
const outDir = path.resolve("eval");
fs.mkdirSync(path.join(outDir, "shots"), { recursive: true });
const dataDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "atoms-eval-"));

if (config.llmProvider !== "siliconflow") throw new Error("Set SILICONFLOW_API_KEY in .env.local: the eval measures the real model.");
if (!fs.existsSync("dist/index.html")) throw new Error("Run `npm run build` first: the render check opens the real web app.");

// --- a real server on a free port, with a fresh database ---
const db = openDb(path.join(dataDir, "eval.db"));
const app = createApp({ db, hub: new RunHub() });
app.use("/*", serveStatic({ root: "./dist" }));
app.get("*", serveStatic({ path: "./dist/index.html" }));
const server = await new Promise<{ port: number; close: () => void }>((resolve) => {
  const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve({ port: info.port, close: () => s.close() }));
});
const BASE = `http://127.0.0.1:${server.port}`;

// One anonymous browser identity for all cases, like a single user trying the demo.
let cookie = "";
async function api(p: string, init: RequestInit = {}) {
  const res = await fetch(BASE + p, { ...init, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) } });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0]!;
  return res;
}

async function runEvents(runId: string): Promise<RunEvent[]> {
  const res = await api(`/api/runs/${runId}/events`);
  const events: RunEvent[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const data = buf.slice(0, i).split("\n").find((l) => l.startsWith("data: "))?.slice(6);
      buf = buf.slice(i + 2);
      if (data && data !== "{}") events.push(JSON.parse(data) as RunEvent);
    }
  }
  return events;
}

interface Result {
  id: string;
  kind: string;
  projectId: string;
  status: string;
  error?: string;
  seconds: number;
  toolCalls: number;
  failedToolCalls: number;
  images: number;
  usedFallback: boolean;
  files: number;
  render?: { ok: boolean; problem: string; rootChildren: number };
}

async function build(c: (typeof CASES)[number]): Promise<Result> {
  const t0 = Date.now();
  const res = await api("/api/projects", { method: "POST", body: JSON.stringify({ text: c.prompt }) });
  const { project, runId } = (await res.json()) as { project: { id: string }; runId: string };
  const events = await runEvents(runId);
  const end = events.at(-1) as Extract<RunEvent, { type: "run_finished" }> | undefined;
  const finished = events.filter((e): e is Extract<RunEvent, { type: "tool_finished" }> => e.type === "tool_finished");
  const r: Result = {
    id: c.id,
    kind: c.kind,
    projectId: project.id,
    status: end?.status ?? "unknown",
    error: end?.error,
    seconds: Math.round((Date.now() - t0) / 1000),
    toolCalls: finished.length,
    failedToolCalls: finished.filter((e) => !e.ok).length,
    images: events.filter((e) => e.type === "asset_created").length,
    usedFallback: events.some((e) => e.type === "text_delta" && e.delta.includes("已自动切换到备用模型")),
    files: db.getFiles(project.id).size,
  };
  console.log(`[eval] ${c.id}: ${r.status} in ${r.seconds}s, ${r.toolCalls} tool calls (${r.failedToolCalls} failed)`);
  return r;
}

// --- build all cases, a few at a time ---
// Get the identity cookie first: concurrent first requests would each be given a different one.
await api("/api/health");
if (!cookie) throw new Error("no identity cookie");
const results: Result[] = [];
const queue = [...CASES];
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) results.push(await build(c));
  }),
);
results.sort((a, b) => CASES.findIndex((c) => c.id === a.id) - CASES.findIndex((c) => c.id === b.id));

// --- render check: open each workspace like a user and look at the preview ---
const chromiumPath = process.env.CHROMIUM_PATH ?? "/usr/bin/chromium";
if (fs.existsSync(chromiumPath)) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox"] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const [name, value] = cookie.split("=");
  await ctx.addCookies([{ name: name!, value: value!, url: BASE }]);
  for (const r of results) {
    const page = await ctx.newPage();
    await page.goto(`${BASE}/project/${r.projectId}`);
    await page.locator(".preview-loading, .preview-empty").first().waitFor({ timeout: 30_000 }).catch(() => {});
    await page.locator(".preview-loading").waitFor({ state: "detached", timeout: 90_000 }).catch(() => {});
    await page.waitForTimeout(3000); // let the empty-render check in the app runtime fire
    const problem = (await page.locator(".problem-bar").count()) ? await page.locator(".problem-bar").innerText() : "";
    const frame = page.frames().find((f) => f.url() === "about:srcdoc");
    const rootChildren = frame ? await frame.evaluate(() => document.getElementById("root")?.children.length ?? 0) : 0;
    r.render = { ok: !problem && rootChildren > 0, problem: problem.replace(/\s+/g, " ").slice(0, 200), rootChildren };
    await page.screenshot({ path: path.join(outDir, "shots", `${r.id}.png`) });
    console.log(`[render] ${r.id}: ${r.render.ok ? "ok" : `problem: ${r.render.problem || "empty root"}`}`);
    await page.close();
  }
  await browser.close();
} else {
  console.warn(`[render] skipped: no Chromium at ${chromiumPath}`);
}
server.close();

// --- report ---
const done = results.filter((r) => r.status === "done");
const rendered = results.filter((r) => r.render?.ok);
const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);
const date = new Date().toISOString().slice(0, 10);
const lines = [
  `# 评测结果（${date}）`,
  "",
  `模型：${config.siliconflow.model}（备用：${config.siliconflow.fallbackModels.join("、") || "无"}），并发 ${concurrency}，${results.length} 个需求。`,
  "",
  `- 运行完成：**${done.length}/${results.length}**`,
  `- 浏览器中正常渲染、无报错：**${rendered.length}/${results.length}**`,
  `- 平均耗时：${avg(results.map((r) => r.seconds))} 秒；平均工具调用：${avg(results.map((r) => r.toolCalls))} 次`,
  `- 出错后自行恢复的工具调用：${results.reduce((a, r) => a + r.failedToolCalls, 0)} 次；切换备用模型：${results.filter((r) => r.usedFallback).length} 次`,
  "",
  "| 需求 | 类型 | 结果 | 渲染 | 耗时 | 工具调用（失败） | 文件 | 图片 |",
  "|---|---|---|---|---|---|---|---|",
  ...results.map(
    (r) =>
      `| ${r.id} | ${r.kind} | ${r.status === "done" ? "✅" : `❌ ${r.error ?? r.status}`} | ${r.render ? (r.render.ok ? "✅" : `❌ ${r.render.problem || "空白"}`) : "—"} | ${r.seconds}s | ${r.toolCalls}（${r.failedToolCalls}） | ${r.files} | ${r.images} |`,
  ),
  "",
];
fs.writeFileSync(path.join(outDir, "report.md"), lines.join("\n"));
fs.writeFileSync(path.join(outDir, "results.json"), JSON.stringify({ date, model: config.siliconflow.model, results }, null, 2));
console.log(lines.join("\n"));
fs.rmSync(dataDir, { recursive: true, force: true });
process.exit(0);
