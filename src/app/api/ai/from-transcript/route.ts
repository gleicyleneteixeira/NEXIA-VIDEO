import { NextRequest, NextResponse } from "next/server";
import {
  executeWithPool,
  HubExecutionError,
} from "@/lib/server/aiPoolExecutor";
import { normalizeKeyPool } from "@/lib/aiHubPool";

const MAX_TRANSCRIPT_CHARS = 20000;
const DEFAULT_OPENROUTER_MODEL = "google/gemini-2.5-flash:free";
const GROQ_CHAT_MODEL = "llama-3.3-70b-versatile";

type Mode = "roteiro" | "seo";

function buildPrompts(
  mode: Mode,
  transcript: string,
  contextStr: string,
): { system: string; user: string } {
  if (mode === "seo") {
    return {
      system:
        "Você é um especialista em SEO para YouTube, TikTok e Reels. Escreva em português do Brasil, de forma natural, sem inventar informações que não estejam na transcrição.",
      user: `A partir da transcrição abaixo, escreva uma descrição SEO para o vídeo.

Regras:
- 2 a 3 parágrafos curtos, com as palavras-chave do assunto de forma natural.
- Termine com uma chamada para a ação (inscrever-se, comentar ou clicar no link).
- Depois da descrição, numa linha separada, escreva "Hashtags:" seguido de 12 a 15 hashtags em português, sem repetir, só com o que aparece na transcrição.
- Não invente dados, números ou promessas que não estejam na transcrição.
${contextStr}
Transcrição:
"""${transcript}"""`,
    };
  }
  return {
    system:
      "Você é um roteirista profissional especializado em vídeos para YouTube e redes sociais. Use o formato AIDA (Atenção, Interesse, Desejo, Ação). Escreva em português do Brasil, usando só o que está na transcrição — não invente fatos novos.",
    user: `A partir da transcrição abaixo, crie um roteiro completo de vídeo, mantendo o assunto e as falas principais dela.

Estrutura obrigatória:
1. HOOK (Gancho - primeiros 3 segundos): chame a atenção imediatamente
2. DOR (Problema): identifique a dor ou necessidade do público
3. DESEJO (Solução): apresente a solução ou desejo
4. CTA (Chamada para a ação): finalize com uma chamada clara

Formato:
[GANCHO - 0:00-0:03]
...
[INTRODUÇÃO - 0:03-0:15]
...
[DESENVOLVIMENTO - 0:15-1:30]
...
[CONCLUSÃO/CTA - 1:30-1:45]
...
${contextStr}
Transcrição:
"""${transcript}"""`,
  };
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => null)) as {
      transcript?: string;
      mode?: string;
      nicho?: string;
      publico_alvo?: string;
      produto_servico?: string;
      objetivo?: string;
      model?: string;
      apiKeys?: string[];
      apiKey?: string;
      keysByProvider?: {
        groq?: string[];
        openrouter?: string[];
        grok?: string[];
      };
    } | null;

    const transcript = typeof body?.transcript === "string" ? body.transcript.trim() : "";
    if (!transcript) {
      return NextResponse.json(
        { error: "Transcrição vazia. Extraia o áudio ou o vídeo primeiro e tente de novo." },
        { status: 400 },
      );
    }
    const mode: Mode = body?.mode === "seo" ? "seo" : "roteiro";

    // Chaves do Hub: o navegador envia os pools (mesmo padrão do refine-script).
    // Nunca registramos valores de chave em log.
    const openRouterKeys: string[] = [
      ...(Array.isArray(body?.keysByProvider?.openrouter) ? body.keysByProvider.openrouter : []),
      ...(Array.isArray(body?.apiKeys) ? body.apiKeys : []),
      typeof body?.apiKey === "string" ? body.apiKey : "",
    ].filter((k) => k?.trim());
    const groqKeys: string[] = [
      ...(Array.isArray(body?.keysByProvider?.groq) ? body.keysByProvider.groq : []),
      process.env.GROQ_API_KEY || "",
      process.env.NEXT_PUBLIC_GROQ_API_KEY || "",
    ].filter((k) => k?.trim());
    const grokKeys: string[] = [
      ...(Array.isArray(body?.keysByProvider?.grok) ? body.keysByProvider.grok : []),
      process.env.GROK_API_KEY || "",
      process.env.XAI_API_KEY || "",
    ].filter((k) => k?.trim());

    if (openRouterKeys.length === 0 && groqKeys.length === 0 && grokKeys.length === 0) {
      return NextResponse.json(
        { error: "Nenhuma chave de IA configurada. Cadastre uma chave em Configurações > API Keys e tente de novo." },
        { status: 400 },
      );
    }

    const contextParts: string[] = [];
    if (body?.nicho) contextParts.push(`Nicho: ${body.nicho}`);
    if (body?.publico_alvo) contextParts.push(`Público-alvo: ${body.publico_alvo}`);
    if (body?.produto_servico) contextParts.push(`Produto/Serviço: ${body.produto_servico}`);
    if (body?.objetivo) contextParts.push(`Objetivo: ${body.objetivo}`);
    const contextStr =
      contextParts.length > 0
        ? `\n\nContexto adicional:\n${contextParts.join("\n")}\n`
        : "";

    const trimmed =
      transcript.length > MAX_TRANSCRIPT_CHARS
        ? transcript.slice(0, MAX_TRANSCRIPT_CHARS)
        : transcript;
    const { system, user } = buildPrompts(mode, trimmed, contextStr);

    const selectedModel =
      typeof body?.model === "string" && body.model.trim()
        ? body.model.trim()
        : DEFAULT_OPENROUTER_MODEL;
    // Modelo OpenRouter (ex.: "google/...") tenta o OpenRouter primeiro;
    // sem modelo escolhido, o Groq (Llama) vai primeiro, como no Hub.
    const providerOrder = selectedModel.includes("/")
      ? (["openrouter", "groq", "grok"] as const)
      : (["groq", "openrouter", "grok"] as const);

    try {
      const result = await executeWithPool({
        providerOrder: [...providerOrder],
        model: selectedModel,
        modelsByProvider: {
          groq: GROQ_CHAT_MODEL,
          openrouter: selectedModel,
          grok: "grok-4",
        },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        keysByProvider: {
          groq: normalizeKeyPool(groqKeys, "groq"),
          openrouter: normalizeKeyPool(openRouterKeys, "openrouter"),
          grok: normalizeKeyPool(grokKeys, "grok"),
        },
        timeoutMs: 60000,
        maxTokens: 3000,
        temperature: 0.8,
        siteUrl: "https://contenthub.app",
        appTitle: "ContentHub",
      });
      if (!result.content.trim()) {
        return NextResponse.json(
          { error: "A IA respondeu, mas voltou vazia. Tente de novo." },
          { status: 502 },
        );
      }
      return NextResponse.json({
        mode,
        content: result.content,
        provider: result.provider,
        model: result.model,
        usedKeyName: result.usedKeyName,
        truncated: transcript.length > MAX_TRANSCRIPT_CHARS,
      });
    } catch (err) {
      if (err instanceof HubExecutionError) {
        return NextResponse.json(
          {
            error: `Não consegui gerar com nenhuma chave cadastrada: ${err.message.slice(0, 300)}`,
          },
          { status: 502 },
        );
      }
      return NextResponse.json(
        { error: err instanceof Error ? err.message.slice(0, 300) : "Erro desconhecido" },
        { status: 502 },
      );
    }
  } catch {
    return NextResponse.json({ error: "Erro interno ao gerar a partir da transcrição." }, { status: 500 });
  }
}
