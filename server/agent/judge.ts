import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { LaneQuality, RaceCheck } from "../../shared/protocol";
import { config } from "../config";
import { backends, modelName } from "./models";

// The race judge: a model compares the lanes that built and scores each on fixed criteria. It sees
// the request, each lane's source (and screenshot, with a vision model), and the usability checks,
// but never which model built what: lanes are labelled A, B, C in an order that changes between
// passes, and the scores of all passes are averaged, so neither a name nor a position can win.

export interface JudgeCandidate {
  laneId: string;
  files: Map<string, string>;
  checks: RaceCheck[];
  /** JPEG of the rendered app. */
  screenshot?: Uint8Array;
  /** How the user knows this lane (its model). Never shown to the judge: only used to rewrite its labels afterwards. */
  displayName?: string;
}

export interface JudgeResult {
  modelName: string;
  vision: boolean;
  qualities: Record<string, LaneQuality>;
  /** The judge's reason for its preferred lane (from the first pass). */
  note?: string;
}

const CRITERIA = ["requirement", "interaction", "visual", "code"] as const;
type Criterion = (typeof CRITERIA)[number];
const WEIGHTS: Record<Criterion, number> = { requirement: 0.4, interaction: 0.25, visual: 0.2, code: 0.15 };

const SYSTEM = `你是一名严格、公正的前端应用评审。几个工程师根据同一个用户需求各自做了一个 React 应用，你要逐个打分。

评分标准（每项 1-10 分，10 分最好，请拉开差距，不要都给 7-8 分）：
- requirement 需求覆盖：用户提到的功能是否都做了、做对了；漏做或做错一项明显扣分。
- interaction 交互完整度：增删改、空状态、输入校验、数据保存（localStorage）等是否完整可用，有无明显 bug。
- visual 视觉与体验：布局、层次、配色、间距是否美观协调，是否适配手机。有截图时以截图为准。
- code 代码质量：结构清晰、组件拆分合理、没有明显错误和冗余。

注意：
- 方案的编号和顺序与好坏无关；不要因为代码更长就给高分。
- "自动检查"是系统在真实浏览器里跑出来的结果，失败项要在相应维度扣分。
- comment 用一句中文（30 字以内）点出这个方案最大的优点或问题。

只输出一个 JSON 对象，不要输出其他内容：
{"candidates":[{"id":"A","requirement":1-10,"interaction":1-10,"visual":1-10,"code":1-10,"comment":"..."}],"best":"A","reason":"一句中文说明为什么它最好"}`;

/** Source files in reading order: entry and App first, then components, styles last; within the budget. */
export function sourceForJudge(files: Map<string, string>, budget: number): string {
  const rank = (p: string) =>
    /^src\/(main|index)\.[jt]sx?$/.test(p) ? 0 : /^src\/App\.[jt]sx?$/.test(p) ? 1 : /\.[jt]sx?$/.test(p) ? 2 : /\.css$/.test(p) ? 3 : 4;
  const paths = [...files.keys()].filter((p) => !p.endsWith(".svg")).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const out: string[] = [];
  let left = budget;
  const omitted: string[] = [];
  for (const p of paths) {
    const body = files.get(p)!;
    if (left <= 200) {
      omitted.push(p);
      continue;
    }
    const shown = body.length > left ? `${body.slice(0, left)}\n…（后面省略 ${body.length - left} 字符）` : body;
    left -= shown.length;
    out.push(`// ${p}\n${shown}`);
  }
  if (omitted.length) out.push(`（篇幅所限未展示：${omitted.join("、")}）`);
  return out.join("\n\n");
}

function checksLine(checks: RaceCheck[]): string {
  return checks.map((c) => `${c.label}${c.ok === true ? "✓" : c.ok === false ? `✗${c.detail ? `（${c.detail.slice(0, 120)}）` : ""}` : "未检查"}`).join("；");
}

type Scores = Record<Criterion, number> & { comment: string };

/** Reads the judge's reply: the JSON object in it, with each score clamped to 1-10. Null if unusable. */
export function parseJudgeReply(text: string, labels: string[]): { scores: Record<string, Scores>; best?: string; reason?: string } | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let data: { candidates?: unknown; best?: unknown; reason?: unknown };
  try {
    data = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(data.candidates)) return null;
  const scores: Record<string, Scores> = {};
  for (const c of data.candidates as Record<string, unknown>[]) {
    const id = String(c?.id ?? "").trim().toUpperCase();
    if (!labels.includes(id)) continue;
    const num = (v: unknown) => Math.min(10, Math.max(1, Number(v) || 1));
    scores[id] = {
      requirement: num(c.requirement),
      interaction: num(c.interaction),
      visual: num(c.visual),
      code: num(c.code),
      comment: String(c.comment ?? "").slice(0, 80),
    };
  }
  if (labels.some((l) => !scores[l])) return null; // every candidate must be scored
  const best = typeof data.best === "string" && labels.includes(data.best.trim().toUpperCase()) ? data.best.trim().toUpperCase() : undefined;
  return { scores, best, reason: typeof data.reason === "string" ? data.reason.slice(0, 160) : undefined };
}

/** Orders for the passes: a shuffle, then its reverse, then more shuffles. */
function passOrders(n: number, passes: number): number[][] {
  const shuffled = Array.from({ length: n }, (_, i) => i).sort(() => Math.random() - 0.5);
  const orders = [shuffled, shuffled.slice().reverse()];
  while (orders.length < passes) orders.push(Array.from({ length: n }, (_, i) => i).sort(() => Math.random() - 0.5));
  return orders.slice(0, passes);
}

export async function judgeLanes(requirement: string, candidates: JudgeCandidate[], signal?: AbortSignal): Promise<JudgeResult> {
  const screenshots = candidates.every((c) => c.screenshot);
  const { models, model, vision } = backends.forJudge({ screenshots });
  const perLane = Math.floor(config.judge.codeBudgetChars / candidates.length);

  const runPass = async (order: number[]) => {
    const labels = order.map((_, i) => String.fromCharCode(65 + i));
    const content: (TextContent | ImageContent)[] = [
      {
        type: "text",
        text: `## 用户需求\n${requirement.slice(0, 6000)}\n\n## 待评审的方案（${labels.join("、")}，共 ${labels.length} 个）`,
      },
    ];
    order.forEach((idx, i) => {
      const c = candidates[idx]!;
      content.push({
        type: "text",
        text: `### 方案 ${labels[i]}\n自动检查：${checksLine(c.checks)}\n${vision ? "截图（桌面尺寸，首屏）见下图。\n" : ""}源码：\n${sourceForJudge(c.files, perLane)}`,
      });
      if (vision && c.screenshot) content.push({ type: "image", data: Buffer.from(c.screenshot).toString("base64"), mimeType: "image/jpeg" });
    });
    content.push({ type: "text", text: `请按要求对方案 ${labels.join("、")} 逐个打分，只输出 JSON。` });
    const reply = await models.completeSimple(
      model,
      { systemPrompt: SYSTEM, messages: [{ role: "user", content, timestamp: Date.now() }] },
      { temperature: 0.2, maxTokens: 2000, timeoutMs: config.judge.timeoutMs, maxRetries: 1, signal },
    );
    if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage ?? "评审模型调用失败");
    const text = reply.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    const parsed = parseJudgeReply(text, labels);
    if (!parsed) throw new Error("评审模型没有给出有效的评分");
    // Back from labels to lanes.
    const byLane: Record<string, Scores> = {};
    order.forEach((idx, i) => (byLane[candidates[idx]!.laneId] = parsed.scores[labels[i]!]!));
    // The labels mean nothing outside this pass: name the lanes the way the user knows them.
    // Judges write both "方案B" and "B方案".
    const named = (text: string) =>
      text.replace(/方案\s*([A-Z])(?![A-Za-z])|(?<![A-Za-z])([A-Z])\s*方案/g, (m, a?: string, b?: string) => {
        const l = (a ?? b)!;
        const c = labels.includes(l) ? candidates[order[labels.indexOf(l)]!] : undefined;
        return c?.displayName ?? (c ? "该方案" : m);
      });
    for (const s of Object.values(byLane)) s.comment = named(s.comment);
    const bestLane = parsed.best ? candidates[order[labels.indexOf(parsed.best)]!]!.laneId : undefined;
    return { byLane, bestLane, reason: parsed.reason && named(parsed.reason) };
  };

  // Passes run in parallel; a failed pass is dropped as long as one succeeds.
  const settled = await Promise.allSettled(passOrders(candidates.length, config.judge.passes).map(runPass));
  const passes = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (passes.length === 0) throw (settled[0] as PromiseRejectedResult).reason;

  const qualities: Record<string, LaneQuality> = {};
  for (const c of candidates) {
    const avg = (k: Criterion) => Math.round((passes.reduce((a, p) => a + p.byLane[c.laneId]![k], 0) / passes.length) * 10) / 10;
    const scores = { requirement: avg("requirement"), interaction: avg("interaction"), visual: avg("visual"), code: avg("code") };
    const total = Math.round(CRITERIA.reduce((a, k) => a + scores[k] * WEIGHTS[k], 0) * 10);
    qualities[c.laneId] = { total, scores, comment: passes[0]!.byLane[c.laneId]!.comment };
  }
  // The reason shown must argue for the lane that wins on average: take it from a pass that
  // preferred that lane; if no pass did, the passes disagreed and the reason would mislead.
  const top = [...candidates].sort((a, b) => qualities[b.laneId]!.total - qualities[a.laneId]!.total)[0]!.laneId;
  const agreeing = passes.find((p) => p.bestLane === top && p.reason);
  const note = agreeing ? agreeing.reason : passes.length > 1 ? "几轮评审的首选不一致，按平均分排序" : undefined;
  return { modelName: modelName(model.id), vision, qualities, ...(note ? { note } : {}) };
}
