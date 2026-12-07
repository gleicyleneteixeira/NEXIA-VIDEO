export type AIProvider = "openrouter" | "groq" | "ollama" | "grok";

export interface AIProviderConfig {
  id: AIProvider;
  name: string;
  baseUrl: string;
  requiresApiKey: boolean;
  freeModelsOnly: boolean;
  apiKeyEnvVar?: string;
  apiKeyLocalStorage?: string;
}

export interface AIModel {
  id: string;
  name: string;
  provider: AIProvider;
  isFree: boolean;
  maxTokens: number;
  contextWindow: number;
  supportsStreaming: boolean;
}

export interface AIProviderState {
  provider: AIProvider;
  isEnabled: boolean;
  apiKey: string;
  models: AIModel[];
  selectedModelId: string | null;
  isLoading: boolean;
  error: string | null;
}

export interface AIExecutionRequest {
  prompt: string;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
}

export interface AIExecutionResponse {
  content: string;
  model: string;
  provider: AIProvider;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface AIFallbackConfig {
  providers: AIProvider[];
  maxRetriesPerProvider: number;
  timeoutMs: number;
}

// ---------------------------------------------------------------------------
// Hub de IAs v1
// ---------------------------------------------------------------------------
// IMPORTANTE — Llama NÃO é um provedor. "Llama" é uma família de MODELOS
// (ex.: llama-3.3-70b-versatile) que roda DENTRO do Groq e do OpenRouter.
// Por isso não existe provedor "llama" aqui: para usar Llama, cadastre uma
// conta no Groq ou no OpenRouter e escolha um modelo Llama na hora de chamar.
// O mesmo vale para o Gemini, que aparece como modelo :free no OpenRouter.
// ---------------------------------------------------------------------------

/** Modelo padrão do Grok (xAI). Os ids de modelo da xAI mudam com frequência —
 *  confirme o id atual no console da xAI antes de trocar este valor. */
export const GROK_DEFAULT_MODEL = "grok-4";

export const AI_PROVIDERS: Record<AIProvider, AIProviderConfig> = {
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    requiresApiKey: true,
    freeModelsOnly: false,
    apiKeyLocalStorage: "nexia_openrouter_token_v1",
  },
  groq: {
    id: "groq",
    name: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    requiresApiKey: true,
    freeModelsOnly: true,
    apiKeyLocalStorage: "nexia_groq_token_v1",
  },
  grok: {
    id: "grok",
    name: "Grok (xAI)",
    baseUrl: "https://api.x.ai/v1",
    requiresApiKey: true,
    freeModelsOnly: false,
    apiKeyLocalStorage: "nexia_grok_token_v1",
  },
  ollama: {
    id: "ollama",
    name: "Ollama (Local)",
    baseUrl: "http://localhost:11434/v1",
    requiresApiKey: false,
    freeModelsOnly: true,
  },
};

export const DEFAULT_FALLBACK_CONFIG: AIFallbackConfig = {
  providers: ["groq", "openrouter", "grok", "ollama"],
  maxRetriesPerProvider: 1,
  timeoutMs: 30000,
};

// ==========================================
// OMNIROUTE / AI GATEWAY TYPES
// ==========================================
export type GatewayProvider = "groq" | "openrouter" | "ollama" | "grok";

export interface GatewayModel {
  id: string;
  name: string;
  provider: GatewayProvider;
  isFree: boolean;
  contextLength?: number;
  tokensUsed: number;
  callsCount: number;
  status: "online" | "busy" | "offline";
  description?: string;
  pricingPrompt?: string;
  pricingCompletion?: string;
  sourceConnectionId: string;
  sourceConnectionName: string;
}

export interface GatewayConnection {
  id: string;
  name: string;
  provider: GatewayProvider;
  apiKey: string;
  baseUrl?: string;
  onlyFree: boolean;
  connectedAt: string;
  modelsCount: number;
  models: GatewayModel[];
  isActive: boolean;
}

export type RoutingStrategy =
  | "ai_smart" // A IA do sistema escolhe o melhor modelo para a tarefa
  | "least_used_tokens" // Pega os modelos com mais tokens disponíveis / que usou menos
  | "round_robin" // Rotativo contínuo: usa um, se acabar/der limite vai para o outro de forma contínua
  | "random" // Distribuição aleatória equilibrada
  | "manual"; // Escolha fixa manual do usuário

export interface GatewayConfig {
  connections: GatewayConnection[];
  activeStrategy: RoutingStrategy;
  selectedModelId?: string;
  autoFallbackOnError: boolean;
  totalTokensProcessed: number;
  totalCallsMade: number;
}

// ==========================================
// API KEY POOL TYPES — Hub de IAs v1
// ==========================================
// Fonte única de verdade do pool: localStorage["nexia_api_keys_config"]
// (ver src/lib/aiHubStore.ts e src/app/settings/page.tsx). O OmniGateway
// ainda guarda sua própria cópia de apiKey por conexão — a unificação dele
// com este pool é o próximo passo (v1.1), não desta v1.
export interface ApiKeyItem {
  id: string;
  name: string;
  key: string;
  provider: "groq" | "openrouter" | "grok";
  isActive: boolean;
  addedAt: string;
  lastUsedAt?: string;
  status?: "active" | "rate_limited" | "invalid" | "unknown";
  lastLatencyMs?: number;
  lastError?: string;
  // --- métricas do Hub v1 (uso ESTIMADO, ver src/lib/aiHubPool.ts) ---
  tokensUsed?: number;
  callsCount?: number;
  /** ISO da última vez que esta chave bateu rate limit (429). */
  last429At?: string;
  /** ISO estimada de quando o limite deve resetar (last429At + cooldown). */
  resetAt?: string;
}

export interface ApiKeysConfig {
  groqApiKey?: string; // backwards compatibility single key
  openRouterApiKey?: string; // backwards compatibility single key
  grokApiKey?: string; // backwards compatibility single key
  groqKeyPool: ApiKeyItem[];
  openRouterKeyPool: ApiKeyItem[];
  grokKeyPool: ApiKeyItem[];
  autoRotateOnRateLimit: boolean;
  prioritizeGroq: boolean;
}

// ==========================================
// HUB — LOG DE TENTATIVAS (nunca contém a chave, nem pedaço dela)
// ==========================================
export interface HubAttemptLog {
  provider: AIProvider;
  model: string;
  keyName: string;
  keyIndex: number; // 1-based
  totalKeysInPool: number;
  status: "success" | "failed";
  isRateLimit?: boolean;
  isAuthError?: boolean;
  durationMs: number;
  error?: string; // truncado, sem dados sensíveis
}

export interface HubPoolKeyInput {
  id?: string;
  name?: string;
  key: string;
  tokensUsed?: number;
  callsCount?: number;
  last429At?: string;
}

export interface HubExecutionResult {
  content: string;
  model: string;
  provider: AIProvider;
  usedKeyName?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  logs: HubAttemptLog[];
}
