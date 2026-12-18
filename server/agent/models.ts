import {
  createModels,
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
  return {
    id,
    name: id.split("/").pop()!,
    api: "openai-completions",
    provider: "siliconflow",
    baseUrl: config.siliconflow.baseUrl,
    reasoning: false,
    input: ["text"],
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
  const provider = createProvider({
    id: "siliconflow",
    name: "SiliconFlow",
    baseUrl: config.siliconflow.baseUrl,
    auth: { apiKey: envApiKeyAuth("SiliconFlow API key", ["SILICONFLOW_API_KEY"]) },
    models: [main, ...fallbacks],
    api: openAICompletionsApi(),
  });
  const models = createModels();
  models.setProvider(provider);
  siliconflow = { models, model: main as Model<Api>, fallbacks: fallbacks as Model<Api>[] };
  return siliconflow;
}

function defaultBackendForRun(input: { userText: string; existingFiles: string[]; agent: "alex" | "mike" }): ChatBackend {
  if (config.llmProvider === "siliconflow") return siliconflowBackend();
  // The offline backend gets a fresh scripted provider per run, so the whole pipeline (agent loop,
  // tools, streaming, persistence) can be exercised without an API key.
  const faux = fauxProvider({ provider: "faux", tokensPerSecond: 400 });
  scriptFauxRun(faux, input);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, model: faux.getModel() as Model<Api>, fallbacks: [] };
}

/** Indirection so tests can substitute a backend (e.g. one whose main model fails). */
export const backends = { forRun: defaultBackendForRun };
