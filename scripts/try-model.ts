// Runs one real agent build against the configured model and prints a compact report.
// Usage: SILICONFLOW_MODEL=<id> npx tsx scripts/try-model.ts "<prompt>" [follow-up prompt]
import { startRun } from "../server/agent/runner";
import { config } from "../server/config";
import { openDb } from "../server/db";
import { buildPreview } from "../server/preview";
import { RunHub } from "../server/run-hub";
import type { RunEvent } from "../shared/protocol";

const prompts = process.argv.slice(2);
if (prompts.length === 0) throw new Error("pass a prompt");

const db = openDb(":memory:");
const hub = new RunHub();
db.ensureUser("tester");
const project = db.createProject("tester", "try");
console.log(`model: ${config.siliconflow.model} (provider: ${config.llmProvider})`);

for (const text of prompts) {
  const t0 = Date.now();
  const run = startRun({ db, hub }, { projectId: project.id, userId: "tester", text });
  const tools: string[] = [];
  let finished: Extract<RunEvent, { type: "run_finished" }> | undefined;
  let firstTokenMs: number | undefined;
  hub.subscribe(run.runId, 0, (_seq, ev) => {
    if (firstTokenMs === undefined && (ev.type === "text_delta" || ev.type === "tool_started")) firstTokenMs = Date.now() - t0;
    if (ev.type === "tool_finished") tools.push(`${ev.ok ? "ok " : "ERR"} ${ev.summary.split("\n")[0]!.slice(0, 90)}`);
    if (ev.type === "run_finished") finished = ev;
  });
  await run.done;
  const files = db.getFiles(project.id);
  const build = await buildPreview(files);
  const reply = db
    .listMessages(project.id)
    .at(-1)!
    .blocks.filter((b) => b.type === "text")
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("")
    .trim();
  console.log(`\n=== "${text.slice(0, 40)}" ===`);
  console.log(`status: ${finished?.status}${finished?.error ? ` (${finished.error})` : ""}`);
  console.log(`time: ${((Date.now() - t0) / 1000).toFixed(1)}s, first output: ${((firstTokenMs ?? 0) / 1000).toFixed(1)}s`);
  console.log(`tool calls (${tools.length}):\n  ${tools.join("\n  ")}`);
  const transcript = (db.getTranscript(project.id) ?? []) as { role: string; content?: { type: string }[] }[];
  const perResponse = transcript
    .filter((m) => m.role === "assistant")
    .map((m) => (m.content ?? []).filter((c) => c.type === "toolCall").length);
  console.log(`max tool calls in one response: ${Math.max(0, ...perResponse)}`);
  console.log(`files (${files.size}): ${[...files.keys()].join(", ")}`);
  console.log(`final build: ${build.ok ? "OK" : `FAILED\n  ${build.errors.join("\n  ")}`}`);
  console.log(`reply: ${reply.slice(-300)}`);
}
