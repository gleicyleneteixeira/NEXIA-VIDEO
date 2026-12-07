/**
 * src/lib/server/aiPoolExecutor.ts — Hub de IAs v1: executor no SERVIDOR.
 *
 * - NÃO importar em Client Components: as chaves chegam por parâmetro
 *   (`keysByProvider`) vindas de uma Route Handler / Server Action, e nunca
 *   voltam para o navegador. Não lê `localStorage` nem `window`.
 * - Fluxo (chat): para cada provedor de `providerOrder`, tenta as chaves do
 *   pool em ordem (`pickNextKey`); 429 marca cooldown de 60 s e pula para a
 *   próxima chave; 401/403 marca a chave como `invalid` e pula; outro erro
 *   tenta a próxima chave; esgotado o pool, vai para o próximo provedor.
 *   Ollama não tem chave: uma única tentativa local.
 * - Cada tentativa vira um `HubAttemptLog` (sem chave, sem pedaço de chave).
 * - `onPoolUpdate` é o gancho para persistir as marcações (`markKeyAttempt`):
 *   no servidor não há localStorage — quem chama decide onde guardar.
 *   Se não for passado, as marcações valem só dentro desta execução.
 */
import {
  AI_PROVIDERS,
  GROK_DEFAULT_MODEL,
  type AIProvider,
  type ApiKeyItem,
  type HubAttemptLog,
  type HubExecutionResult,
} from "@/types/aiProviders";
import {
  buildAttemptLog,
  classifyError,
  markKeyAttempt,
  pickNextKey,
  type PoolProvider,
} from "../aiHubPool";

/**
 * Modelo do Whisper no Groq (transcrição). Mesmo id que a rota
 * `/api/transcribe` já usa hoje (`whisper-large-v3`).
 */
export const GROQ_WHISPER_MODEL = "whisper-large-v3";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ExecuteWithPoolOptions {
  /** Ordem de tentativa dos provedores (ex.: `["groq", "openrouter", "grok", "ollama"]`). */
  providerOrder: AIProvider[];
  /** Modelo padrão (usado quando não há `modelsByProvider[provider]`). */
  model: string;
  /** Modelo por provedor, quando o id muda (ex.: grok usa `GROK_DEFAULT_MODEL`). */
  modelsByProvider?: Partial<Record<AIProvider, string>>;
  messages: ChatMessage[];
  /** Pools por provedor (o executor NÃO lê localStorage). */
  keysByProvider: Partial<Record<PoolProvider, ApiKeyItem[]>>;
  /** Timeout por tentativa (ms). Default: 30.000 (igual ao engine atual). */
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
  /** Origem do site p/ o header `HTTP-Referer` do OpenRouter (opcional). */
  siteUrl?: string;
  /** Título do app no header `X-Title` do OpenRouter. Default: "NexIA Video". */
  appTitle?: string;
  /** Chamado após cada tentativa com o pool atualizado (persistir fora). */
  onPoolUpdate?: (provider: PoolProvider, pool: ApiKeyItem[]) => void | Promise<void>;
}

/** Um trecho da transcrição com tempo (em segundos, relativo ao áudio enviado). */
export interface TranscriptionSegment {
  start: number;
  end: number;
  text: string;
}

export interface TranscribeWithPoolOptions {
  /** Áudio (File/Blob vindo de `formData`, ou `Blob` montado no servidor). */
  audio: Blob;
  filename?: string;
  /** Idioma ISO 639-1 (ex.: "pt"). Omitido = detecção automática. */
  language?: string;
  keysByProvider: Partial<Record<"groq", ApiKeyItem[]>>;
  timeoutMs?: number;
  onPoolUpdate?: (provider: "groq", pool: ApiKeyItem[]) => void | Promise<void>;
  /**
   * Se true, pede `verbose_json` ao Groq e devolve `segments` com tempos.
   * Serve para juntar pedaços de áudio longo sem duplicar nem perder a
   * palavra da borda do corte (ver `/api/transcribe`). Default: false.
   */
  segments?: boolean;
}

export interface TranscribeWithPoolResult {
  text: string;
  model: string;
  provider: "groq";
  usedKeyName?: string;
  logs: HubAttemptLog[];
  /** Só quando `options.segments` é true e o Groq devolveu segmentos. */
  segments?: TranscriptionSegment[];
}

/** Erro lançado quando todos os provedores/chaves falham (carrega os logs). */
export class HubExecutionError extends Error {
  logs: HubAttemptLog[];
  constructor(message: string, logs: HubAttemptLog[]) {
    super(message);
    this.name = "HubExecutionError";
    this.logs = logs;
  }
}

function modelForProvider(
  provider: AIProvider,
  model: string,
  modelsByProvider?: Partial<Record<AIProvider, string>>,
): string {
  const override = modelsByProvider?.[provider];
  if (override) return override;
  // O `model` genérico (ex.: um Llama) não existe no Grok: usa o padrão xAI.
  if (provider === "grok" && !model.toLowerCase().startsWith("grok")) {
    return GROK_DEFAULT_MODEL;
  }
  return model;
}

/** `fetch` com timeout real (AbortController — o engine atual só faz race). */
async function fetchWithTimeout(
  input: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`Timeout após ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Erro com `status` HTTP anexado (p/ `classifyError` não depender só da string). */
function apiError(provider: string, status: number, message: string): Error {
  const error = new Error(message || `${provider} API error: ${status}`);
  (error as Error & { status: number }).status = status;
  return error;
}

async function callChatCompletions(
  provider: AIProvider,
  model: string,
  apiKey: string | null,
  messages: ChatMessage[],
  options: ExecuteWithPoolOptions,
): Promise<{
  content: string;
  model: string;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}> {
  const config = AI_PROVIDERS[provider];
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (provider === "openrouter") {
    if (options.siteUrl) headers["HTTP-Referer"] = options.siteUrl;
    headers["X-Title"] = options.appTitle ?? "NexIA Video";
  }
  const response = await fetchWithTimeout(
    `${config.baseUrl}/chat/completions`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages,
        max_tokens: options.maxTokens ?? 4096,
        temperature: options.temperature ?? 0.7,
        stream: false,
      }),
    },
    options.timeoutMs ?? 30000,
  );
  if (!response.ok) {
    const errorBody = (await response.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    throw apiError(
      config.name,
      response.status,
      errorBody.error?.message ?? `${config.name} API error: ${response.status}`,
    );
  }
  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    model?: string;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  return {
    content: data.choices?.[0]?.message?.content ?? "",
    model: data.model ?? model,
    usage: data.usage
      ? {
          promptTokens: data.usage.prompt_tokens ?? 0,
          completionTokens: data.usage.completion_tokens ?? 0,
          totalTokens: data.usage.total_tokens ?? 0,
        }
      : undefined,
  };
}

/**
 * Chat com rotação de pool. Retorna `HubExecutionResult` com o log de todas
 * as tentativas. Lança `HubExecutionError` (com `.logs`) se nada funcionar.
 */
export async function executeWithPool(
  options: ExecuteWithPoolOptions,
): Promise<HubExecutionResult> {
  const logs: HubAttemptLog[] = [];
  const timeoutMs = options.timeoutMs ?? 30000;

  for (const provider of options.providerOrder) {
    const model = modelForProvider(provider, options.model, options.modelsByProvider);

    // --- Ollama: sem chave, uma única tentativa local ---
    if (provider === "ollama") {
      const startedAt = Date.now();
      try {
        const result = await callChatCompletions(provider, model, null, options.messages, {
          ...options,
          timeoutMs,
        });
        logs.push(
          buildAttemptLog({
            provider,
            model: result.model,
            keyName: "(local — sem chave)",
            keyIndex: 1,
            totalKeysInPool: 1,
            status: "success",
            durationMs: Date.now() - startedAt,
          }),
        );
        return {
          content: result.content,
          model: result.model,
          provider,
          usage: result.usage,
          logs,
        };
      } catch (error) {
        logs.push(
          buildAttemptLog({
            provider,
            model,
            keyName: "(local — sem chave)",
            keyIndex: 1,
            totalKeysInPool: 1,
            status: "failed",
            durationMs: Date.now() - startedAt,
            error,
          }),
        );
        continue;
      }
    }

    // --- Provedores com pool de chaves (groq / openrouter / grok) ---
    const keyedProvider = provider as PoolProvider;
    const originalPool = options.keysByProvider[keyedProvider] ?? [];
    if (originalPool.length === 0) continue; // sem chaves: pula o provedor

    let pool = [...originalPool];
    const triedIds = new Set<string>();

    for (;;) {
      const key = pickNextKey(pool, triedIds);
      if (!key) break; // sem chave usável neste provedor
      triedIds.add(key.id);
      const keyIndex =
        originalPool.findIndex((item) => item.id === key.id) + 1; // 1-based
      const startedAt = Date.now();
      try {
        const result = await callChatCompletions(
          provider,
          model,
          key.key,
          options.messages,
          { ...options, timeoutMs },
        );
        const durationMs = Date.now() - startedAt;
        logs.push(
          buildAttemptLog({
            provider,
            model: result.model,
            keyName: key.name,
            keyIndex,
            totalKeysInPool: originalPool.length,
            status: "success",
            durationMs,
          }),
        );
        pool = markKeyAttempt(pool, key.id, {
          status: "success",
          usageTotalTokens: result.usage?.totalTokens,
          latencyMs: durationMs,
        });
        await options.onPoolUpdate?.(keyedProvider, pool);
        return {
          content: result.content,
          model: result.model,
          provider,
          usedKeyName: key.name,
          usage: result.usage,
          logs,
        };
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        const classified = classifyError(error);
        logs.push(
          buildAttemptLog({
            provider,
            model,
            keyName: key.name,
            keyIndex,
            totalKeysInPool: originalPool.length,
            status: "failed",
            durationMs,
            error,
          }),
        );
        // 429 → cooldown 60 s; 401/403 → descarta a chave; resto → próxima chave.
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
        await options.onPoolUpdate?.(keyedProvider, pool);
        // Continua no MESMO provedor com a próxima chave; se acabar, o `for`
        // externo avança para o próximo provedor.
      }
    }
  }

  const summary = logs
    .filter((log) => log.status === "failed")
    .map((log) => `${log.provider}/${log.model}: ${log.error ?? "falha"}`)
    .join("; ");
  throw new HubExecutionError(
    `Todos os provedores falharam${summary ? `: ${summary}` : ""}`,
    logs,
  );
}

async function callGroqTranscription(
  apiKey: string,
  options: TranscribeWithPoolOptions,
  timeoutMs: number,
): Promise<{ text: string; model: string; segments?: TranscriptionSegment[] }> {
  const form = new FormData();
  form.append("file", options.audio, options.filename ?? "audio.mp3");
  form.append("model", GROQ_WHISPER_MODEL);
  form.append("response_format", options.segments ? "verbose_json" : "json");
  if (options.language) form.append("language", options.language);
  const response = await fetchWithTimeout(
    `${AI_PROVIDERS.groq.baseUrl}/audio/transcriptions`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    },
    timeoutMs,
  );
  if (!response.ok) {
    const errorBody = (await response.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    throw apiError(
      AI_PROVIDERS.groq.name,
      response.status,
      errorBody.error?.message ?? `Groq API error: ${response.status}`,
    );
  }
  const data = (await response.json()) as {
    text?: string;
    segments?: Array<{ start?: number; end?: number; text?: string }>;
  };
  const segments = options.segments
    ? (data.segments ?? [])
        .map((s) => ({
          start: typeof s.start === "number" ? s.start : 0,
          end: typeof s.end === "number" ? s.end : 0,
          text: (s.text ?? "").trim(),
        }))
        .filter((s) => s.text !== "")
    : undefined;
  return { text: data.text ?? "", model: GROQ_WHISPER_MODEL, segments };
}

/**
 * Transcrição (Whisper no Groq) com rotação do pool `groqKeyPool`.
 * Mesmo tratamento de 429 (cooldown, próxima chave) e 401/403 (descarta).
 * Ramo separado do chat: endpoint, método (multipart) e retorno diferem.
 */
export async function transcribeWithPool(
  options: TranscribeWithPoolOptions,
): Promise<TranscribeWithPoolResult> {
  const logs: HubAttemptLog[] = [];
  const timeoutMs = options.timeoutMs ?? 30000;
  const originalPool = options.keysByProvider.groq ?? [];
  let pool = [...originalPool];
  const triedIds = new Set<string>();

  for (;;) {
    const key = pickNextKey(pool, triedIds);
    if (!key) break;
    triedIds.add(key.id);
    const keyIndex = originalPool.findIndex((item) => item.id === key.id) + 1;
    const startedAt = Date.now();
    try {
      const result = await callGroqTranscription(key.key, options, timeoutMs);
      const durationMs = Date.now() - startedAt;
      logs.push(
        buildAttemptLog({
          provider: "groq",
          model: result.model,
          keyName: key.name,
          keyIndex,
          totalKeysInPool: originalPool.length,
          status: "success",
          durationMs,
        }),
      );
      pool = markKeyAttempt(pool, key.id, {
        status: "success",
        latencyMs: durationMs,
      });
      await options.onPoolUpdate?.("groq", pool);
      return {
        text: result.text,
        model: result.model,
        provider: "groq",
        usedKeyName: key.name,
        logs,
        segments: result.segments,
      };
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const classified = classifyError(error);
      logs.push(
        buildAttemptLog({
          provider: "groq",
          model: GROQ_WHISPER_MODEL,
          keyName: key.name,
          keyIndex,
          totalKeysInPool: originalPool.length,
          status: "failed",
          durationMs,
          error,
        }),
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
      await options.onPoolUpdate?.("groq", pool);
    }
  }

  const summary = logs
    .filter((log) => log.status === "failed")
    .map((log) => log.error ?? "falha")
    .join("; ");
  throw new HubExecutionError(
    `Transcrição falhou em todas as chaves Groq${summary ? `: ${summary}` : ""}`,
    logs,
  );
}
