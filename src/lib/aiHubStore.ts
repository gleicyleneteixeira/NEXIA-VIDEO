/**
 * src/lib/aiHubStore.ts — Hub de IAs v1: persistência do pool de chaves.
 *
 * Fonte única de verdade: localStorage["nexia_api_keys_config"] — a MESMA
 * chave que `src/app/settings/page.tsx` já usa.
 * Regras:
 * - Nunca faz `console.log` (nem warn/error) com valor de chave.
 * - Tolera `localStorage` ausente/bloqueado (SSR, modo privado) e JSON
 *   corrompido: devolve o default / `false` em vez de lançar.
 * - Só roda no cliente. Não importar em `src/lib/server/*` nem em
 *   Server Components — no servidor, o executor recebe as chaves por
 *   parâmetro (`keysByProvider`, ver `src/lib/server/aiPoolExecutor.ts`).
 */
import {
  AI_PROVIDERS,
  type ApiKeyItem,
  type ApiKeysConfig,
  type HubPoolKeyInput,
} from "@/types/aiProviders";
import {
  normalizeKeyPool,
  POOL_FIELD_BY_PROVIDER,
  type PoolProvider,
} from "./aiHubPool";

/** Chave do localStorage — idêntica à `STORAGE_KEY` de settings/page.tsx. */
export const HUB_STORAGE_KEY = "nexia_api_keys_config";

/**
 * Default completo do `ApiKeysConfig`. Diferente do `DEFAULT_API_KEYS` de
 * `src/app/settings/page.tsx`, este INCLUI `grokApiKey` e `grokKeyPool`
 * (o de settings está sem os dois — ver §5; o ideal é settings importar
 * este default em vez de manter o seu próprio).
 */
export const DEFAULT_API_KEYS_CONFIG: ApiKeysConfig = {
  groqApiKey: "",
  openRouterApiKey: "",
  grokApiKey: "",
  groqKeyPool: [],
  openRouterKeyPool: [],
  grokKeyPool: [],
  autoRotateOnRateLimit: true,
  prioritizeGroq: true,
};

function isStorageAvailable(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
  } catch {
    return false;
  }
}

function ensurePoolArray(value: unknown, provider: PoolProvider): ApiKeyItem[] {
  if (!Array.isArray(value)) return [];
  return normalizeKeyPool(value as ApiKeyItem[], provider);
}

/** Normaliza um objeto cru lido do storage para um `ApiKeysConfig` válido. */
export function normalizeApiKeysConfig(value: unknown): ApiKeysConfig {
  const parsed =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Partial<ApiKeysConfig>)
      : {};
  return {
    ...DEFAULT_API_KEYS_CONFIG,
    ...parsed,
    groqApiKey:
      typeof parsed.groqApiKey === "string" ? parsed.groqApiKey : "",
    openRouterApiKey:
      typeof parsed.openRouterApiKey === "string" ? parsed.openRouterApiKey : "",
    grokApiKey:
      typeof parsed.grokApiKey === "string" ? parsed.grokApiKey : "",
    groqKeyPool: ensurePoolArray(parsed.groqKeyPool, "groq"),
    openRouterKeyPool: ensurePoolArray(parsed.openRouterKeyPool, "openrouter"),
    grokKeyPool: ensurePoolArray(parsed.grokKeyPool, "grok"),
    autoRotateOnRateLimit: parsed.autoRotateOnRateLimit !== false,
    prioritizeGroq: parsed.prioritizeGroq !== false,
  };
}

/** Lê o config inteiro do pool. Nunca lança; sem nada salvo, devolve o default. */
export function getApiKeysConfig(): ApiKeysConfig {
  if (!isStorageAvailable()) return { ...DEFAULT_API_KEYS_CONFIG };
  try {
    const saved = window.localStorage.getItem(HUB_STORAGE_KEY);
    if (!saved) return { ...DEFAULT_API_KEYS_CONFIG };
    return normalizeApiKeysConfig(JSON.parse(saved));
  } catch {
    return { ...DEFAULT_API_KEYS_CONFIG };
  }
}

/** Salva o config inteiro. Devolve `false` se não conseguiu persistir. */
export function saveApiKeysConfig(config: ApiKeysConfig): boolean {
  if (!isStorageAvailable()) return false;
  try {
    window.localStorage.setItem(
      HUB_STORAGE_KEY,
      JSON.stringify(normalizeApiKeysConfig(config)),
    );
    return true;
  } catch {
    return false;
  }
}

/** Pool de um provedor (cópia). Sem nada salvo, `[]`. */
export function getKeyPool(provider: PoolProvider): ApiKeyItem[] {
  return getApiKeysConfig()[POOL_FIELD_BY_PROVIDER[provider]];
}

/** Substitui o pool inteiro de um provedor. Devolve `false` se não persistiu. */
export function setKeyPool(provider: PoolProvider, pool: ApiKeyItem[]): boolean {
  const config = getApiKeysConfig();
  config[POOL_FIELD_BY_PROVIDER[provider]] = normalizeKeyPool(pool, provider);
  return saveApiKeysConfig(config);
}

/**
 * Adiciona UMA chave ao pool (`string` ou `HubPoolKeyInput`). Devolve o item
 * criado (com `id`) ou `null` se a chave estava vazia / não persistiu.
 * Não registra a chave em log.
 */
export function addKeyToPool(
  provider: PoolProvider,
  input: string | HubPoolKeyInput,
): ApiKeyItem | null {
  const [created] = normalizeKeyPool([input], provider);
  if (!created) return null;
  const config = getApiKeysConfig();
  config[POOL_FIELD_BY_PROVIDER[provider]] = [
    ...config[POOL_FIELD_BY_PROVIDER[provider]],
    created,
  ];
  return saveApiKeysConfig(config) ? created : null;
}

/** Remove uma chave do pool por `id`. Devolve `false` se não persistiu. */
export function removeKeyFromPool(provider: PoolProvider, keyId: string): boolean {
  const config = getApiKeysConfig();
  config[POOL_FIELD_BY_PROVIDER[provider]] = config[
    POOL_FIELD_BY_PROVIDER[provider]
  ].filter((item) => item.id !== keyId);
  return saveApiKeysConfig(config);
}

/**
 * Atualiza campos de uma chave (ex.: `isActive`, `name`). O `key` em si só
 * muda se passado explicitamente em `patch`. Nunca registra valores em log.
 */
export function updateKeyInPool(
  provider: PoolProvider,
  keyId: string,
  patch: Partial<ApiKeyItem>,
): boolean {
  const config = getApiKeysConfig();
  const field = POOL_FIELD_BY_PROVIDER[provider];
  config[field] = config[field].map((item) =>
    item.id === keyId ? { ...item, ...patch, id: item.id, provider } : item,
  );
  return saveApiKeysConfig(config);
}

/**
 * Migração única das chaves avulsas legadas (`nexia_groq_token_v1`,
 * `nexia_openrouter_token_v1`, `nexia_grok_token_v1` — as que o
 * `aiExecutionEngine.ts` lê hoje) para dentro do pool: se o pool do provedor
 * está vazio e existe chave legada, ela vira o item `#1` do pool. As chaves
 * legadas NÃO são apagadas (o engine antigo continua funcionando).
 * Devolve `true` se migrou ao menos uma chave.
 */
export function migrateLegacySingleKeys(): boolean {
  if (!isStorageAvailable()) return false;
  const config = getApiKeysConfig();
  let changed = false;
  (Object.keys(POOL_FIELD_BY_PROVIDER) as PoolProvider[]).forEach((provider) => {
    const field = POOL_FIELD_BY_PROVIDER[provider];
    if (config[field].length > 0) return;
    const legacyKey = AI_PROVIDERS[provider].apiKeyLocalStorage
      ? window.localStorage.getItem(AI_PROVIDERS[provider].apiKeyLocalStorage!)
      : null;
    if (!legacyKey || legacyKey.trim() === "") return;
    const [seeded] = normalizeKeyPool([legacyKey.trim()], provider);
    if (!seeded) return;
    config[field] = [seeded];
    changed = true;
  });
  return changed ? saveApiKeysConfig(config) : false;
}
