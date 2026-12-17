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
}

let siliconflow: ChatBackend | undefined;

function siliconflowBackend(): ChatBackend {
  if (siliconflow) return siliconflow;
  const { baseUrl, model: id } = config.siliconflow;
  const model: Model<"openai-completions"> = {
    id,
    name: id,
    api: "openai-completions",
    provider: "siliconflow",
    baseUrl,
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
  const provider = createProvider({
    id: "siliconflow",
    name: "SiliconFlow",
    baseUrl,
    auth: { apiKey: envApiKeyAuth("SiliconFlow API key", ["SILICONFLOW_API_KEY"]) },
    models: [model],
    api: openAICompletionsApi(),
  });
  const models = createModels();
  models.setProvider(provider);
  siliconflow = { models, model: model as Model<Api> };
  return siliconflow;
}

/**
 * Returns the chat backend for one run. The offline "faux" backend gets a fresh scripted
 * provider per run, so the whole pipeline (agent loop, tools, streaming, persistence)
 * can be exercised without an API key.
 */
export function backendForRun(input: { userText: string; existingFiles: string[] }): ChatBackend {
  if (config.llmProvider === "siliconflow") return siliconflowBackend();
  const faux = fauxProvider({ provider: "faux", tokensPerSecond: 400 });
  scriptFauxRun(faux, input);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, model: faux.getModel() as Model<Api> };
}
