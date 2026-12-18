import {
  createModels,
  fauxAssistantMessage,
  fauxText,
  createProvider,
  envApiKeyAuth,
  fauxProvider,
  type Api,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { config } from "../config";
import { scriptFauxRun } from "./faux-script";

export interface ChatBackend {
  models: Models;
  model: Model<Api>;
  /** Models to switch to, in order, if `model` fails during a run. */
  fallbacks: Model<Api>[];
}

function siliconflowModel(id: string): Model<"openai-completions"> {
  const vision = id === config.judge.visionModel;
  return {
    id,
    name: id.split("/").pop()!,
    api: "openai-completions",
    provider: "siliconflow",
    baseUrl: config.siliconflow.baseUrl,
    reasoning: false,
    input: vision ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_000,
    // SiliconFlow is OpenAI-compatible but not auto-detected by pi-ai.
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
    },
  };
}

let siliconflow: ChatBackend | undefined;

function siliconflowBackend(): ChatBackend {
  if (siliconflow) return siliconflow;
  const { model: mainId, fallbackModels } = config.siliconflow;
  const main = siliconflowModel(mainId);
  const fallbacks = fallbackModels.filter((id) => id !== mainId).map(siliconflowModel);
  // Race lanes run on models of their own; the provider has to know them too.
  // Race lanes and the judge run on models of their own; the provider has to know them too.
  const extra = [...config.race.models, config.judge.model, config.judge.visionModel].filter(
    (id, i, all) => id && id !== mainId && !fallbackModels.includes(id) && all.indexOf(id) === i,
  );
  const raceOnly = extra.map(siliconflowModel);
  const provider = createProvider({
    id: "siliconflow",
    name: "SiliconFlow",
    baseUrl: config.siliconflow.baseUrl,
    auth: { apiKey: envApiKeyAuth("SiliconFlow API key", ["SILICONFLOW_API_KEY"]) },
    models: [main, ...fallbacks, ...raceOnly],
    api: openAICompletionsApi(),
  });
  const models = createModels();
  models.setProvider(provider);
  siliconflow = { models, model: main as Model<Api>, fallbacks: fallbacks as Model<Api>[] };
  return siliconflow;
}

export interface BackendRequest {
  userText: string;
  existingFiles: string[];
  agent: "alex" | "mike";
  /** Run on this model only, without fallbacks (a race lane: a failing model just loses). */
  modelId?: string;
}

function defaultBackendForRun(input: BackendRequest): ChatBackend {
  if (config.llmProvider === "siliconflow") {
    const backend = siliconflowBackend();
    if (!input.modelId) return backend;
    return { models: backend.models, model: siliconflowModel(input.modelId) as Model<Api>, fallbacks: [] };
  }
  // The offline backend gets a fresh scripted provider per run, so the whole pipeline (agent loop,
  // tools, streaming, persistence) can be exercised without an API key.
  const faux = fauxProvider({ provider: "faux", tokensPerSecond: 400, ...(input.modelId ? { models: [{ id: input.modelId }] } : {}) });
  scriptFauxRun(faux, input);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, model: faux.getModel() as Model<Api>, fallbacks: [] };
}

export interface JudgeBackend {
  models: Models;
  model: Model<Api>;
  /** The model accepts images (screenshots of the apps). */
  vision: boolean;
}

/** The judge: the vision model when screenshots are available and one is configured, else the text model. */
function defaultBackendForJudge(input: { screenshots: boolean }): JudgeBackend {
  if (config.llmProvider === "siliconflow") {
    const { models } = siliconflowBackend();
    const vision = input.screenshots && !!config.judge.visionModel;
    return { models, model: siliconflowModel(vision ? config.judge.visionModel : config.judge.model) as Model<Api>, vision };
  }
  // Offline: a scripted judge that scores each candidate by how much code it wrote.
  const faux = fauxProvider({ provider: "faux-judge", models: [{ id: "faux-judge" }] });
  faux.setResponses(Array.from({ length: 8 }, () => (context: { messages: { content: unknown }[] }) => scriptedJudgeReply(context)));
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, model: faux.getModel() as Model<Api>, vision: false };
}

function scriptedJudgeReply(context: { messages: { content: unknown }[] }) {
  const parts = context.messages.at(-1)?.content;
  const text = typeof parts === "string" ? parts : (parts as { type: string; text?: string }[]).map((p) => p.text ?? "").join("\n");
  const sections = text.split(/^### 方案 ([A-Z])$/m).slice(1);
  const candidates: object[] = [];
  for (let i = 0; i < sections.length; i += 2) {
    const size = Math.min(9, 5 + Math.floor((sections[i + 1]?.length ?? 0) / 1500));
    candidates.push({ id: sections[i], requirement: size, interaction: size, visual: 7, code: 7, comment: "（离线演示）按代码量估算的分数。" });
  }
  return fauxAssistantMessage([fauxText(JSON.stringify({ candidates, best: (candidates[0] as { id?: string })?.id, reason: "（离线演示模式）" }))]);
}

/** Display name of a model id, e.g. "deepseek-ai/DeepSeek-V3" -> "DeepSeek-V3". */
export function modelName(id: string): string {
  return id.split("/").pop()!;
}

/** Indirection so tests can substitute a backend (e.g. one whose main model fails). */
export const backends = { forRun: defaultBackendForRun, forJudge: defaultBackendForJudge };
