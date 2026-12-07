/**
 * src/lib/aiHubPool.ts — Hub de IAs v1: lógica PURA do pool de chaves.
 *
 * - Não toca em localStorage / window / fetch: pode ser usado no cliente
 *   (settings) e no servidor (executor).
 * - Nunca recebe, devolve ou registra o valor de uma chave em log: os logs
 *   usam só `keyName` / `keyIndex` (ver `buildAttemptLog`).
 * - Saldo é ESTIMADO: Groq e OpenRouter não expõem saldo real por chave.
 *   A ordenação usa só o que medimos localmente (`tokensUsed`,
 *   `lastLatencyMs`, `last429At`). Ver `ESTIMATED_BALANCE_NOTE`.
 */
import {
  AI_PROVIDERS,
  type ApiKeyItem,
  type ApiKeysConfig,
  type HubAttemptLog,
  type HubPoolKeyInput,
} from "@/types/aiProviders";

/** Provedores que têm pool de chaves (mesmo union de `ApiKeyItem["provider"]`). */
export type PoolProvider = ApiKeyItem["provider"];

/** Cooldown após um 429 antes de tentar a mesma chave de novo. */
export const RATE_LIMIT_COOLDOWN_MS = 60_000;

/** Aviso a exibir na UI junto a qualquer número de "saldo"/uso por chave. */
export const ESTIMATED_BALANCE_NOTE =
  "Saldo estimado: Groq e OpenRouter não expõem o saldo real da chave. " +
  "Os valores abaixo são medidos localmente a partir do uso (tokens " +
  "contabilizados nas respostas) e servem só para ordenar as chaves — " +
  "não são o limite oficial da conta.";

/** Campo do `ApiKeysConfig` que guarda o pool de cada provedor. */
export const POOL_FIELD_BY_PROVIDER: Record<PoolProvider, keyof ApiKeysConfig> = {
  groq: "groqKeyPool",
  openrouter: "openRouterKeyPool",
  grok: "grokKeyPool",
} as const;

// ---------------------------------------------------------------------------
// Normalização
// ---------------------------------------------------------------------------

export type KeyPoolInput =
  | string
  | string[]
  | HubPoolKeyInput
  | HubPoolKeyInput[]
  | ApiKeyItem
  | ApiKeyItem[]
  | { keys?: unknown; pool?: unknown; items?: unknown }
  | null
  | undefined;

function makeKeyId(provider: PoolProvider, index: number): string {
  return (
    `hub-${provider}-${index}-` +
    Date.now().toString(36) +
    "-" +
    Math.random().toString(36).slice(2, 8)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

function toIsoString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  return undefined;
}

/** Extrai chaves brutas (`string`) de `string | string[] | { keys | pool | items }`. */
function splitKeyStrings(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => splitKeyStrings(item));
  }
  if (isRecord(value)) {
    for (const field of ["keys", "pool", "items"] as const) {
      if (field in value) return splitKeyStrings(value[field]);
    }
  }
  return [];
}

/**
 * Normaliza qualquer formato de entrada para `ApiKeyItem[]` do provedor dado.
 * Aceita: string única, string com várias chaves (separadas por vírgula,
 * ponto-e-vírgula, espaço ou quebra de linha), `string[]`, `HubPoolKeyInput`,
 * `HubPoolKeyInput[]`, `ApiKeyItem`, `ApiKeyItem[]` ou objeto `{ keys | pool | items }`.
 * Campos ausentes ganham padrão seguro: `isActive: true`, `addedAt: agora`.
 * Itens sem `key` (vazia) são descartados. Nunca registra a chave em log.
 */
export function normalizeKeyPool(
  input: KeyPoolInput,
  provider: PoolProvider,
  now: Date = new Date(),
): ApiKeyItem[] {
  if (input == null) return [];

  // string | string[] | objeto com lista de strings
  if (
    typeof input === "string" ||
    (Array.isArray(input) && input.every((i) => typeof i === "string")) ||
    (isRecord(input) &&
      !("key" in input) &&
      ("keys" in input || "pool" in input || "items" in input))
  ) {
    return splitKeyStrings(input).map((key, index) => ({
      id: makeKeyId(provider, index),
      name: `${AI_PROVIDERS[provider].name} #${index + 1}`,
      key,
      provider,
      isActive: true,
      addedAt: now.toISOString(),
    }));
  }

  const rawItems: unknown[] = Array.isArray(input) ? input : [input];
  const out: ApiKeyItem[] = [];

  rawItems.forEach((raw, index) => {
    if (typeof raw === "string") {
      const key = raw.trim();
      if (!key) return;
      out.push({
        id: makeKeyId(provider, out.length),
        name: `${AI_PROVIDERS[provider].name} #${out.length + 1}`,
        key,
        provider,
        isActive: true,
        addedAt: now.toISOString(),
      });
      return;
    }
    if (!isRecord(raw)) return;
    const key = typeof raw.key === "string" ? raw.key.trim() : "";
    if (!key) return;
    const tokensUsed = toFiniteNumber(raw.tokensUsed);
    const callsCount = toFiniteNumber(raw.callsCount);
    const lastLatencyMs = toFiniteNumber(raw.lastLatencyMs);
    const last429At = toIsoString(raw.last429At);
    const resetAt = toIsoString(raw.resetAt);
    const lastUsedAt = toIsoString(raw.lastUsedAt);
    const lastError =
      typeof raw.lastError === "string" ? raw.lastError : undefined;
    const status =
      raw.status === "active" ||
      raw.status === "rate_limited" ||
      raw.status === "invalid" ||
      raw.status === "unknown"
        ? raw.status
        : undefined;
    out.push({
      id: typeof raw.id === "string" && raw.id ? raw.id : makeKeyId(provider, index),
      name:
        typeof raw.name === "string" && raw.name.trim() !== ""
          ? raw.name
          : `${AI_PROVIDERS[provider].name} #${out.length + 1}`,
      key,
      provider,
      isActive: raw.isActive !== false,
      addedAt: toIsoString(raw.addedAt) ?? now.toISOString(),
      ...(lastUsedAt ? { lastUsedAt } : {}),
      ...(status ? { status } : {}),
      ...(lastLatencyMs !== undefined ? { lastLatencyMs } : {}),
      ...(lastError ? { lastError } : {}),
      ...(tokensUsed !== undefined ? { tokensUsed } : {}),
      ...(callsCount !== undefined ? { callsCount } : {}),
      ...(last429At ? { last429At } : {}),
      ...(resetAt ? { resetAt } : {}),
    });
  });

  return out;
}

// ---------------------------------------------------------------------------
// Classificação de erro (nunca inclui a chave)
// ---------------------------------------------------------------------------

export type HubErrorKind = "rate_limit" | "auth" | "other";

export interface ClassifiedHubError {
  kind: HubErrorKind;
  /** Status HTTP, quando foi possível extrair (do erro ou da mensagem). */
  status?: number;
  /** Mensagem limpa e truncada, sem dados sensíveis. */
  message: string;
}

function extractStatus(error: unknown, message: string): number | undefined {
  if (isRecord(error)) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && Number.isFinite(status)) return status;
    const response = (error as { response?: unknown }).response;
    if (isRecord(response) && typeof response.status === "number") {
      return response.status;
    }
  }
  const match = message.match(/\b(401|403|429|500|502|503)\b/);
  return match ? Number(match[1]) : undefined;
}

/**
 * Classifica um erro de chamada à API. O engine atual (`aiExecutionEngine.ts`)
 * perde o status HTTP dentro da string (`"Groq API error: 429"`), por isso
 * o status também é extraído da mensagem. `rate limit` no texto, mesmo sem
 * status, também classifica como `rate_limit`.
 */
export function classifyError(error: unknown): ClassifiedHubError {
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Unknown error";
  const message = sanitizeErrorMessage(rawMessage);
  const status = extractStatus(error, rawMessage);
  if (status === 429 || /rate[\s_-]?limit|too many requests|429/i.test(rawMessage)) {
    return { kind: "rate_limit", status: status ?? 429, message };
  }
  if (
    status === 401 ||
    status === 403 ||
    /unauthorized|forbidden|invalid api key|incorrect api key|authentication/i.test(
      rawMessage,
    )
  ) {
    return { kind: "auth", status, message };
  }
  return { kind: "other", status, message };
}

/**
 * Remove qualquer coisa que pareça chave/token da mensagem e trunca em 200
 * caracteres. Usar SEMPRE antes de guardar um erro em `lastError` ou log.
 */
export function sanitizeErrorMessage(message: string, maxLength = 200): string {
  return message
    .replace(
      /\b(sk-or-v1-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,})\b/g,
      "[CHAVE REMOVIDA]",
    )
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [CHAVE REMOVIDA]")
    .slice(0, maxLength)
    .trim();
}

// ---------------------------------------------------------------------------
// Cooldown de 429
// ---------------------------------------------------------------------------

/** ISO de quando a chave volta a poder ser usada (`last429At + cooldown`). */
export function resetAtFor(last429At: string | Date): string {
  const at = last429At instanceof Date ? last429At : new Date(last429At);
  return new Date(at.getTime() + RATE_LIMIT_COOLDOWN_MS).toISOString();
}

/** `true` se a chave ainda está no cooldown de 60 s após um 429. */
export function isInCooldown(item: ApiKeyItem, now: Date = new Date()): boolean {
  const nowMs = now.getTime();
  if (item.resetAt) {
    const resetMs = new Date(item.resetAt).getTime();
    if (Number.isFinite(resetMs) && resetMs > nowMs) return true;
  }
  if (item.last429At) {
    const last429Ms = new Date(item.last429At).getTime();
    if (
      Number.isFinite(last429Ms) &&
      nowMs - last429Ms < RATE_LIMIT_COOLDOWN_MS
    ) {
      return true;
    }
  }
  return false;
}

/** Ms restantes de cooldown (0 se a chave já pode ser usada). */
export function cooldownRemainingMs(
  item: ApiKeyItem,
  now: Date = new Date(),
): number {
  if (!isInCooldown(item, now)) return 0;
  if (item.resetAt) {
    return Math.max(0, new Date(item.resetAt).getTime() - now.getTime());
  }
  if (item.last429At) {
    return Math.max(
      0,
      new Date(item.last429At).getTime() + RATE_LIMIT_COOLDOWN_MS - now.getTime(),
    );
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Ordenação e escolha da próxima chave
// ---------------------------------------------------------------------------

/**
 * Ordena o pool para escolha, SEM remover nada (cópia nova):
 *  1. chaves usáveis primeiro (ativas, não inválidas, fora do cooldown);
 *  2. dentro de cada grupo, menor `tokensUsed` primeiro (saldo ESTIMADO maior);
 *  3. desempate: menor `lastLatencyMs` (sem medição = por último);
 *  4. chaves em cooldown depois, com `resetAt` mais próximo primeiro;
 *  5. chaves `invalid` por último (só para exibição — `pickNextKey` nunca as usa).
 */
export function sortPoolKeys(
  pool: readonly ApiKeyItem[],
  now: Date = new Date(),
): ApiKeyItem[] {
  const groupOf = (item: ApiKeyItem): number => {
    if (item.isActive === false || item.status === "invalid") return 3;
    if (isInCooldown(item, now)) return 2;
    return 0;
  };
  return [...pool].sort((a, b) => {
    const groupDiff = groupOf(a) - groupOf(b);
    if (groupDiff !== 0) return groupDiff;
    const tokensDiff = (a.tokensUsed ?? 0) - (b.tokensUsed ?? 0);
    if (tokensDiff !== 0) return tokensDiff;
    const latencyA = a.lastLatencyMs ?? Number.POSITIVE_INFINITY;
    const latencyB = b.lastLatencyMs ?? Number.POSITIVE_INFINITY;
    if (latencyA !== latencyB) return latencyA - latencyB;
    const resetA = a.resetAt ? new Date(a.resetAt).getTime() : 0;
    const resetB = b.resetAt ? new Date(b.resetAt).getTime() : 0;
    if (resetA !== resetB) return resetA - resetB;
    return a.addedAt.localeCompare(b.addedAt);
  });
}

/**
 * Devolve a próxima chave usável (ou `null` se nenhuma):
 * ativa, não `invalid` e fora do cooldown de 429. `excludeIds` pula chaves
 * que já falharam nesta mesma execução.
 */
export function pickNextKey(
  pool: readonly ApiKeyItem[],
  excludeIds: ReadonlySet<string> = new Set<string>(),
  now: Date = new Date(),
): ApiKeyItem | null {
  for (const item of sortPoolKeys(pool, now)) {
    if (excludeIds.has(item.id)) continue;
    if (item.isActive === false) continue;
    if (item.status === "invalid") continue;
    if (isInCooldown(item, now)) continue;
    return item;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Marcação de tentativa (imutável: devolve um pool novo)
// ---------------------------------------------------------------------------

export type MarkKeyAttemptOutcome =
  | { status: "success"; usageTotalTokens?: number; latencyMs?: number }
  | { status: "rate_limit"; latencyMs?: number; error?: string }
  | { status: "auth"; latencyMs?: number; error?: string }
  | { status: "error"; latencyMs?: number; error?: string };

/**
 * Aplica o resultado de uma tentativa à chave e devolve o pool atualizado
 * (não muta o original). Efeitos:
 * - sempre: `lastUsedAt = agora`, `callsCount + 1`, `lastLatencyMs` (se dada),
 *   `tokensUsed += usageTotalTokens` (se dado, só em sucesso);
 * - sucesso: `status = "active"`, limpa `lastError`;
 * - 429: `status = "rate_limited"`, `last429At = agora`,
 *   `resetAt = agora + 60 s`;
 * - 401/403: `status = "invalid"` (a chave é descartada das próximas
 *   escolhas até o usuário corrigi-la), `lastError` sanitizado;
 * - outro erro: mantém o `status`, só grava `lastError` sanitizado.
 * Persistir o retorno com `aiHubStore.setKeyPool` / `saveApiKeysConfig`.
 */
export function markKeyAttempt(
  pool: readonly ApiKeyItem[],
  keyId: string,
  outcome: MarkKeyAttemptOutcome,
  now: Date = new Date(),
): ApiKeyItem[] {
  const atIso = now.toISOString();
  return pool.map((item) => {
    if (item.id !== keyId) return item;
    const next: ApiKeyItem = {
      ...item,
      lastUsedAt: atIso,
      callsCount: (item.callsCount ?? 0) + 1,
      ...(outcome.latencyMs !== undefined
        ? { lastLatencyMs: outcome.latencyMs }
        : {}),
    };
    if (outcome.status === "success") {
      next.status = "active";
      next.lastError = undefined;
      if (outcome.usageTotalTokens !== undefined) {
        next.tokensUsed = (item.tokensUsed ?? 0) + outcome.usageTotalTokens;
      }
      return next;
    }
    if (outcome.status === "rate_limit") {
      next.status = "rate_limited";
      next.last429At = atIso;
      next.resetAt = new Date(now.getTime() + RATE_LIMIT_COOLDOWN_MS).toISOString();
      if (outcome.error) next.lastError = sanitizeErrorMessage(outcome.error);
      return next;
    }
    if (outcome.status === "auth") {
      next.status = "invalid";
      if (outcome.error) next.lastError = sanitizeErrorMessage(outcome.error);
      return next;
    }
    if (outcome.error) next.lastError = sanitizeErrorMessage(outcome.error);
    return next;
  });
}

// ---------------------------------------------------------------------------
// Log de tentativa (sem chave, sem pedaço de chave)
// ---------------------------------------------------------------------------

/**
 * Monta um `HubAttemptLog` para uma tentativa. `keyIndex` é 1-based dentro do
 * pool original do provedor; `totalKeysInPool` é o tamanho desse pool.
 * `error` é sanitizado e truncado — nunca recebe o valor da chave.
 */
export function buildAttemptLog(args: {
  provider: ApiKeyItem["provider"] | "ollama";
  model: string;
  keyName: string;
  keyIndex: number;
  totalKeysInPool: number;
  status: "success" | "failed";
  durationMs: number;
  error?: unknown;
}): HubAttemptLog {
  const classified = args.error !== undefined ? classifyError(args.error) : null;
  return {
    provider: args.provider,
    model: args.model,
    keyName: args.keyName,
    keyIndex: args.keyIndex,
    totalKeysInPool: args.totalKeysInPool,
    status: args.status,
    ...(classified?.kind === "rate_limit" ? { isRateLimit: true } : {}),
    ...(classified?.kind === "auth" ? { isAuthError: true } : {}),
    durationMs: Math.max(0, Math.round(args.durationMs)),
    ...(classified ? { error: classified.message } : {}),
  };
}
