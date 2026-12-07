import type {
  AIProvider,
  AIModel,
  AIExecutionRequest,
  AIExecutionResponse,
  AIFallbackConfig,
  HubAttemptLog,
} from "@/types/aiProviders";
import {
  AI_PROVIDERS,
  DEFAULT_FALLBACK_CONFIG,
  GROK_DEFAULT_MODEL,
} from "@/types/aiProviders";
import {
  buildAttemptLog,
  classifyError,
  markKeyAttempt,
  normalizeKeyPool,
  pickNextKey,
  POOL_FIELD_BY_PROVIDER,
} from "@/lib/aiHubPool";
import {
  getApiKeysConfig,
  migrateLegacySingleKeys,
  setKeyPool,
} from "@/lib/aiHubStore";

function getApiKey(provider: AIProvider): string | null {
  const config = AI_PROVIDERS[provider];
  if (!config.apiKeyLocalStorage) return null;
  try {
    return localStorage.getItem(config.apiKeyLocalStorage);
  } catch {
    return null;
  }
}

async function executeOpenRouter(
  request: AIExecutionRequest,
  modelId: string,
  apiKey: string
): Promise<AIExecutionResponse> {
  const response = await fetch(`${AI_PROVIDERS.openrouter.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": window.location.origin,
      "X-Title": "NexIA Video",
    },
    body: JSON.stringify({
      model: modelId,
      messages: [
        ...(request.systemPrompt
          ? [{ role: "system" as const, content: request.systemPrompt }]
          : []),
        { role: "user" as const, content: request.prompt },
      ],
      max_tokens: request.maxTokens || 4096,
      temperature: request.temperature ?? 0.7,
      stream: request.stream ?? false,
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error?.message || `OpenRouter API error: ${response.status}`);
  }

  const data = await response.json();
  const choice = data.choices?.[0];
  return {
    content: choice?.message?.content || "",
    model: data.model || modelId,
    provider: "openrouter",
    usage: data.usage
      ? {
          promptTokens: data.usage.prompt_tokens || 0,
          completionTokens: data.usage.completion_tokens || 0,
          totalTokens: data.usage.total_tokens || 0,
        }
      : undefined,
  };
}

async function executeGroq(
  request: AIExecutionRequest,
  modelId: string,
  apiKey: string
): Promise<AIExecutionResponse> {
  const response = await fetch(`${AI_PROVIDERS.groq.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: modelId,
      messages: [
        ...(request.systemPrompt
          ? [{ role: "system" as const, content: request.systemPrompt }]
          : []),
        { role: "user" as const, content: request.prompt },
      ],
      max_tokens: request.maxTokens || 4096,
      temperature: request.temperature ?? 0.7,
      stream: request.stream ?? false,
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error?.message || `Groq API error: ${response.status}`);
  }

  const data = await response.json();
  const choice = data.choices?.[0];
  return {
    content: choice?.message?.content || "",
    model: data.model || modelId,
    provider: "groq",
    usage: data.usage
      ? {
          promptTokens: data.usage.prompt_tokens || 0,
          completionTokens: data.usage.completion_tokens || 0,
          totalTokens: data.usage.total_tokens || 0,
        }
      : undefined,
  };
}

async function executeGrok(
  request: AIExecutionRequest,
  modelId: string,
  apiKey: string
): Promise<AIExecutionResponse> {
  const response = await fetch(`${AI_PROVIDERS.grok.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: modelId,
      messages: [
        ...(request.systemPrompt
          ? [{ role: "system" as const, content: request.systemPrompt }]
          : []),
        { role: "user" as const, content: request.prompt },
      ],
      max_tokens: request.maxTokens || 4096,
      temperature: request.temperature ?? 0.7,
      stream: request.stream ?? false,
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error?.message || `Grok API error: ${response.status}`);
  }

  const data = await response.json();
  const choice = data.choices?.[0];
  return {
    content: choice?.message?.content || "",
    model: data.model || modelId,
    provider: "grok",
    usage: data.usage
      ? {
          promptTokens: data.usage.prompt_tokens || 0,
          completionTokens: data.usage.completion_tokens || 0,
          totalTokens: data.usage.total_tokens || 0,
        }
      : undefined,
  };
}

async function executeOllama(
  request: AIExecutionRequest,
  modelId: string
): Promise<AIExecutionResponse> {
  const response = await fetch(`${AI_PROVIDERS.ollama.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: modelId,
      messages: [
        ...(request.systemPrompt
          ? [{ role: "system" as const, content: request.systemPrompt }]
          : []),
        { role: "user" as const, content: request.prompt },
      ],
      max_tokens: request.maxTokens || 4096,
      temperature: request.temperature ?? 0.7,
      stream: request.stream ?? false,
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error?.message || `Ollama API error: ${response.status}`);
  }

  const data = await response.json();
  const choice = data.choices?.[0];
  return {
    content: choice?.message?.content || "",
    model: data.model || modelId,
    provider: "ollama",
    usage: data.usage
      ? {
          promptTokens: data.usage.prompt_tokens || 0,
          completionTokens: data.usage.completion_tokens || 0,
          totalTokens: data.usage.total_tokens || 0,
        }
      : undefined,
  };
}

/**
 * Executa um provider com uma chave explícita (em vez da chave única do
 * localStorage). É o que o `executeWithPool` usa: o pool escolhe a chave.
 */
async function executeChatWithKey(
  provider: AIProvider,
  request: AIExecutionRequest,
  modelId: string,
  apiKey: string | null
): Promise<AIExecutionResponse> {
  if (provider === "openrouter") {
    if (!apiKey) throw new Error("OpenRouter API key not configured");
    return executeOpenRouter(request, modelId, apiKey);
  }

  if (provider === "groq") {
    if (!apiKey) throw new Error("Groq API key not configured");
    return executeGroq(request, modelId, apiKey);
  }

  if (provider === "grok") {
    if (!apiKey) throw new Error("Grok API key not configured");
    return executeGrok(request, modelId, apiKey);
  }

  if (provider === "ollama") {
    return executeOllama(request, modelId);
  }

  throw new Error(`Unknown provider: ${provider}`);
}

export async function executeWithProvider(
  provider: AIProvider,
  request: AIExecutionRequest,
  modelId: string
): Promise<AIExecutionResponse> {
  return executeChatWithKey(provider, request, modelId, getApiKey(provider));
}

export async function executeWithFallback(
  request: AIExecutionRequest,
  config: AIFallbackConfig = DEFAULT_FALLBACK_CONFIG,
  availableModels?: Map<AIProvider, AIModel[]>
): Promise<AIExecutionResponse> {
  const models = availableModels || new Map();
  const errors: Array<{ provider: AIProvider; error: string }> = [];

  for (const provider of config.providers) {
    const providerModels = models.get(provider) || [];
    const freeModels = providerModels.filter((m: AIModel) => m.isFree);
    const modelsToTry = freeModels.length > 0 ? freeModels : providerModels;

    if (modelsToTry.length === 0) {
      errors.push({ provider, error: "No models available" });
      continue;
    }

    for (const model of modelsToTry) {
      for (let attempt = 0; attempt < config.maxRetriesPerProvider; attempt++) {
        try {
          const result = await Promise.race([
            executeWithProvider(provider, request, model.id),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("Timeout")), config.timeoutMs)
            ),
          ]);
          return result;
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : "Unknown error";
          errors.push({ provider, error: errorMsg });
        }
      }
    }
  }

  const errorSummary = errors.map((e) => `${e.provider}: ${e.error}`).join("; ");
  throw new Error(`All providers failed: ${errorSummary}`);
}

export interface ClientPoolExecutionResult extends AIExecutionResponse {
  logs: HubAttemptLog[];
  usedKeyName?: string;
}

function timeoutRace<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Timeout")), timeoutMs)
    ),
  ]);
}

/**
 * Hub de IAs v1 — execução no CLIENTE com rotação do pool de chaves.
 *
 * Para cada provedor (ordem de `config.providers`), tenta os modelos e, para
 * cada modelo, as chaves do pool em ordem (`pickNextKey`: fora de cooldown,
 * menor uso acumulado primeiro). 429 marca cooldown de 60 s e pula para a
 * próxima chave; 401/403 marca a chave como inválida e pula; outro erro
 * também tenta a próxima chave. As marcações são persistidas no pool
 * (`localStorage["nexia_api_keys_config"]`) a cada tentativa.
 *
 * Chaves avulsas legadas (`nexia_*_token_v1`) são migradas para o pool na
 * primeira chamada (ver `migrateLegacySingleKeys`).
 *
 * "Llama" NÃO é um provedor aqui: é um modelo que roda dentro do Groq e do
 * OpenRouter — os modelos Llama chegam via `availableModels`, como antes.
 */
export async function executeWithPool(
  request: AIExecutionRequest,
  config: AIFallbackConfig = DEFAULT_FALLBACK_CONFIG,
  availableModels?: Map<AIProvider, AIModel[]>
): Promise<ClientPoolExecutionResult> {
  migrateLegacySingleKeys();
  const keysConfig = getApiKeysConfig();
  const models = availableModels || new Map();
  const logs: HubAttemptLog[] = [];
  const errors: Array<{ provider: AIProvider; error: string }> = [];

  for (const provider of config.providers) {
    const providerModels = models.get(provider) || [];
    const freeModels = providerModels.filter((m: AIModel) => m.isFree);
    const modelsToTry = freeModels.length > 0 ? freeModels : providerModels;

    if (modelsToTry.length === 0) {
      errors.push({ provider, error: "No models available" });
      continue;
    }

    // Ollama não tem pool de chaves: uma tentativa por modelo, como antes.
    if (provider === "ollama") {
      for (const model of modelsToTry) {
        const startedAt = Date.now();
        try {
          const result = await timeoutRace(
            executeOllama(request, model.id),
            config.timeoutMs
          );
          logs.push(
            buildAttemptLog({
              provider,
              model: result.model,
              keyName: "(local — sem chave)",
              keyIndex: 1,
              totalKeysInPool: 1,
              status: "success",
              durationMs: Date.now() - startedAt,
            })
          );
          return { ...result, logs };
        } catch (err) {
          const classified = classifyError(err);
          logs.push(
            buildAttemptLog({
              provider,
              model: model.id,
              keyName: "(local — sem chave)",
              keyIndex: 1,
              totalKeysInPool: 1,
              status: "failed",
              durationMs: Date.now() - startedAt,
              error: err,
            })
          );
          errors.push({ provider, error: classified.message });
        }
      }
      continue;
    }

    const poolProvider = provider as "groq" | "openrouter" | "grok";
    let pool = [...keysConfig[POOL_FIELD_BY_PROVIDER[poolProvider]]];
    if (pool.length === 0) {
      const legacy = getApiKey(provider);
      if (legacy) pool = normalizeKeyPool([legacy], poolProvider);
    }
    if (pool.length === 0) {
      errors.push({ provider, error: "No API keys configured" });
      continue;
    }

    for (const model of modelsToTry) {
      const triedIds = new Set<string>();
      for (;;) {
        const key = pickNextKey(pool, triedIds);
        if (!key) break; // sem chave usável neste provedor/modelo
        triedIds.add(key.id);
        const keyIndex = pool.findIndex((item) => item.id === key.id) + 1; // 1-based
        const totalKeysInPool = pool.length;
        const startedAt = Date.now();
        try {
          const result = await timeoutRace(
            executeChatWithKey(provider, request, model.id, key.key),
            config.timeoutMs
          );
          const durationMs = Date.now() - startedAt;
          pool = markKeyAttempt(pool, key.id, {
            status: "success",
            usageTotalTokens: result.usage?.totalTokens,
            latencyMs: durationMs,
          });
          setKeyPool(poolProvider, pool);
          logs.push(
            buildAttemptLog({
              provider,
              model: result.model,
              keyName: key.name,
              keyIndex,
              totalKeysInPool,
              status: "success",
              durationMs,
            })
          );
          return { ...result, logs, usedKeyName: key.name };
        } catch (err) {
          const durationMs = Date.now() - startedAt;
          const classified = classifyError(err);
          logs.push(
            buildAttemptLog({
              provider,
              model: model.id,
              keyName: key.name,
              keyIndex,
              totalKeysInPool,
              status: "failed",
              durationMs,
              error: err,
            })
          );
          pool = markKeyAttempt(pool, key.id, {
            status:
              classified.kind === "rate_limit"
                ? "rate_limit"
                : classified.kind === "auth"
                  ? "auth"
                  : "error",
            latencyMs: durationMs,
            error: classified.message,
          });
          setKeyPool(poolProvider, pool);
          errors.push({ provider, error: classified.message });
        }
      }
    }
  }

  const errorSummary = errors.map((e) => `${e.provider}: ${e.error}`).join("; ");
  throw new Error(`All providers failed: ${errorSummary}`);
}

/** Modelo padrão do Grok (xAI) quando nenhum modelo for informado. */
export const GROK_MODEL = GROK_DEFAULT_MODEL;
