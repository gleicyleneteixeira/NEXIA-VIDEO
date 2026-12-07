import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { tmpdir } from "os";
import { join } from "path";
import fs from "fs";
import { execFile } from "child_process";
import { promisify } from "util";
import { transcribeWithPool, type TranscriptionSegment } from "@/lib/server/aiPoolExecutor";
import { classifyError, normalizeKeyPool } from "@/lib/aiHubPool";
import type { ApiKeyItem } from "@/types/aiProviders";

const execFileAsync = promisify(execFile);

const MAX_SIZE = 100 * 1024 * 1024; // 100 MB de entrada
const GROQ_LIMIT = 24 * 1024 * 1024; // 24 MB por chamada Groq
const CHUNK_SECONDS = 600; // 10 min por pedaço
const CHUNK_OVERLAP_SECONDS = 30; // sobreposição p/ não perder a palavra da borda
const CHUNK_STEP_SECONDS = CHUNK_SECONDS - CHUNK_OVERLAP_SECONDS; // 570 s
// Formatos que o Groq Whisper aceita direto, sem ffmpeg (áudio ou vídeo).
const GROQ_DIRECT_FORMATS = ["mp3", "wav", "m4a", "ogg", "flac", "mp4", "m4v", "webm", "mov"];

function getEnhancedPath(): string {
  const extra = [
    join(process.env.USERPROFILE || process.env.HOME || "", ""),
    join(process.env.APPDATA || "", "npm"),
    "/usr/local/bin",
    "/usr/bin",
  ].filter(Boolean);
  const base = process.env.PATH || "";
  return [...extra, base].join(process.platform === "win32" ? ";" : ":");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Erro desconhecido";
}

function isFfmpegMissingError(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  return msg.includes("enoent") || msg.includes("spawn ffmpeg") || msg.includes("ffmpeg: not found");
}

/** Verifica se um binário existe no runtime (a Vercel nem sempre tem ffmpeg). */
async function checkBinary(name: string): Promise<boolean> {
  try {
    await execFileAsync(name, ["-version"], { timeout: 5000, env: { ...process.env, PATH: getEnhancedPath() } });
    return true;
  } catch {
    return false;
  }
}

/**
 * Traduz qualquer falha da transcrição para uma mensagem legível em pt-BR,
 * com o motivo real. Nunca inclui chave nem pedaço de chave.
 * Retorna também o status HTTP da resposta de erro.
 */
function friendlyTranscriptionError(err: unknown): { status: number; message: string } {
  const msg = errorMessage(err);
  const classified = classifyError(err);
  if (isFfmpegMissingError(err)) {
    return {
      status: 503,
      message:
        "O ffmpeg não está disponível neste servidor, então não foi possível extrair o áudio do vídeo. Envie o áudio em MP3 de até 24 MB, que vai direto para a transcrição sem precisar do ffmpeg.",
    };
  }
  if (classified.kind === "rate_limit" || /429/.test(msg)) {
    return {
      status: 502,
      message:
        "A Groq recusou a transcrição por limite atingido (429) em todas as chaves cadastradas. Aguarde alguns minutos ou cadastre outra chave em Configurações > API Keys e tente de novo.",
    };
  }
  if (classified.kind === "auth" || /401|403/.test(msg)) {
    return {
      status: 502,
      message:
        "A chave da Groq foi recusada (401/403) em todas as chaves cadastradas. Confira a chave em Configurações > API Keys — pode estar errada, expirada ou sem permissão.",
    };
  }
  if (/timeout/i.test(msg) || /timed out/i.test(msg)) {
    return {
      status: 502,
      message:
        "A Groq demorou demais para responder (timeout). O áudio pode ser longo demais para uma só chamada — tente um vídeo mais curto ou divida o áudio em partes menores.",
    };
  }
  // `classified.message` já vem higienizada (sem chave, máx. 200 chars).
  return { status: 502, message: `A transcrição falhou: ${classified.message}` };
}

interface TranscribeFileResult {
  text: string;
  segments?: TranscriptionSegment[];
}

async function transcribeFile(
  filePath: string,
  groqPool: ApiKeyItem[],
  opts?: { filename?: string; mimeType?: string; segments?: boolean },
): Promise<TranscribeFileResult> {
  const audioBuffer = fs.readFileSync(filePath);
  const audioBlob = new Blob([audioBuffer], { type: opts?.mimeType ?? "audio/mpeg" });
  const result = await transcribeWithPool({
    audio: audioBlob,
    filename: opts?.filename ?? "audio.mp3",
    language: "pt",
    keysByProvider: { groq: groqPool },
    timeoutMs: 120000,
    segments: opts?.segments ?? false,
  });
  return { text: result.text, segments: result.segments };
}

async function extractAudio(videoPath: string, audioPath: string): Promise<void> {
  await execFileAsync("ffmpeg", [
    "-i", videoPath,
    "-vn",
    "-acodec", "libmp3lame",
    "-ar", "16000",
    "-ac", "1",
    "-q:a", "4",
    "-y",
    audioPath,
  ], {
    timeout: 90000,
    env: { ...process.env, PATH: getEnhancedPath() },
  });
}

async function cutChunk(audioPath: string, chunkPath: string, start: number, duration: number): Promise<void> {
  await execFileAsync("ffmpeg", [
    "-i", audioPath, "-ss", String(start), "-t", String(duration),
    "-acodec", "libmp3lame", "-q:a", "4", "-y", chunkPath,
  ], { timeout: 60000, env: { ...process.env, PATH: getEnhancedPath() } });
}

/** Duração do MP3 extraído (16 kHz mono, q:a 4 ≈ 128 kbps ≈ 16 KB/s). */
async function getAudioDurationSeconds(audioPath: string, ffprobeOk: boolean): Promise<number | null> {
  if (ffprobeOk) {
    try {
      const { stdout } = await execFileAsync("ffprobe", [
        "-v", "error", "-show_entries", "format=duration",
        "-of", "csv=p=0", audioPath,
      ], { timeout: 15000, env: { ...process.env, PATH: getEnhancedPath() } });
      const seconds = parseFloat(String(stdout).trim());
      if (Number.isFinite(seconds) && seconds > 0) return seconds;
    } catch {
      // cai para a estimativa por tamanho abaixo
    }
  }
  try {
    const size = fs.statSync(audioPath).size;
    const estimated = size / 16000;
    return estimated > 0 ? estimated : null;
  } catch {
    return null;
  }
}

function cleanupDir(dir: string) {
  try {
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        try { fs.unlinkSync(join(dir, f)); } catch {}
      }
      try { fs.rmSync(dir); } catch {}
    }
  } catch {}
}

export const maxDuration = 120;

export async function POST(request: NextRequest) {
  const tempDir = join(tmpdir(), `nexia-transcribe-${Date.now()}`);
  try {
    // Hub de IAs v1: lista de chaves Groq (rotação em 429/401/403).
    // Precedência mantida: header avulso, lista via header, envs.
    const groqKeys: string[] = [
      request.headers.get("x-groq-key") || "",
      ...(request.headers.get("x-groq-keys") || "").split(",").map((k) => k.trim()),
      process.env.GROQ_API_KEY || "",
      process.env.NEXT_PUBLIC_GROQ_API_KEY || "",
    ].filter((k) => k?.trim());
    console.log("[Transcribe] groq keys disponiveis:", groqKeys.length);
    const groqPool = normalizeKeyPool(groqKeys, "groq");

    if (groqKeys.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Nenhuma chave da Groq configurada. Cadastre uma chave em Configurações > API Keys (ou defina GROQ_API_KEY no servidor) e tente de novo.",
        },
        { status: 400 },
      );
    }

    let supabase;
    try {
      supabase = await createClient();
    } catch (e) {
      console.error("[Transcribe] Supabase client creation failed:", e);
      return NextResponse.json(
        { success: false, error: "Falha ao conectar com o Supabase. Confira NEXT_PUBLIC_SUPABASE_URL e NEXT_PUBLIC_SUPABASE_ANON_KEY." },
        { status: 500 },
      );
    }

    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      console.error("[Transcribe] Auth error:", authError);
      return NextResponse.json(
        { success: false, error: "Você precisa estar logado para transcrever. Faça login e tente novamente." },
        { status: 401 },
      );
    }
    console.log("[Transcribe] user:", user.id);

    const formData = await request.formData();
    const file = formData.get("file") as File | null;
    if (!file) {
      return NextResponse.json({ success: false, error: "Nenhum arquivo enviado. Escolha um vídeo ou áudio e tente de novo." }, { status: 400 });
    }
    console.log("[Transcribe] file:", file.name, "size:", file.size, "type:", file.type);

    if (file.size > MAX_SIZE) {
      const mb = (file.size / (1024 * 1024)).toFixed(1);
      return NextResponse.json(
        { success: false, error: `Arquivo muito grande (${mb} MB). O limite é 100 MB — comprima o vídeo ou corte em partes menores e tente de novo.` },
        { status: 400 },
      );
    }

    const ext = file.name.split(".").pop()?.toLowerCase() || "mp4";
    const isAudio = ["mp3", "wav", "m4a", "ogg", "flac"].includes(ext);
    const contentType = file.type || (isAudio ? "audio/mpeg" : "video/mp4");

    fs.mkdirSync(tempDir, { recursive: true });
    const filePath = join(tempDir, `upload.${ext}`);
    const arrayBuffer = await file.arrayBuffer();
    fs.writeFileSync(filePath, Buffer.from(arrayBuffer));
    console.log("[Transcribe] file saved to:", filePath);

    // --- Transcrição: NUNCA devolve success:true com texto vazio. ---
    // Qualquer falha aqui vira `transcriptionError` e a resposta final é
    // success:false com o motivo — o arquivo ainda é salvo na galeria,
    // mas a tela mostra o erro em vez de um "ok" sem texto.
    let transcript = "";
    let method = "none";
    let transcriptionError: { status: number; message: string } | null = null;
    const warnings: string[] = [];
    const chunksFailed: number[] = [];

    // ffmpeg só é necessário para extrair/converter/cortar. MP3 vai direto.
    const needsFfmpeg = !(isAudio && ext === "mp3");
    const ffmpegOk = needsFfmpeg ? await checkBinary("ffmpeg") : true;
    const ffprobeOk = ffmpegOk ? await checkBinary("ffprobe") : false;
    if (needsFfmpeg && !ffmpegOk) {
      console.error("[Transcribe] ffmpeg ausente no runtime");
    }

    const audioPath = join(tempDir, "audio.mp3");
    try {
      if (!ffmpegOk) {
        // Sem ffmpeg: tenta o envio direto do arquivo original ao Groq
        // (o Whisper aceita mp4/m4a/webm/wav etc. como entrada de áudio).
        if (file.size <= GROQ_LIMIT && GROQ_DIRECT_FORMATS.includes(ext)) {
          console.log("[Transcribe] sem ffmpeg: envio direto do arquivo ao Groq Whisper...");
          const direct = await transcribeFile(filePath, groqPool, {
            filename: file.name,
            mimeType: contentType,
          });
          transcript = direct.text;
          method = "groq_whisper_direct";
        } else {
          const mb = (file.size / (1024 * 1024)).toFixed(1);
          transcriptionError = {
            status: 503,
            message:
              `O ffmpeg não está disponível neste servidor e o arquivo tem ${mb} MB (o envio direto ao Groq aceita até 24 MB). ` +
              `Envie o áudio em MP3 de até 24 MB, ou um vídeo menor, e tente de novo.`,
          };
        }
      } else {
        if (isAudio) {
          if (ext !== "mp3") {
            console.log("[Transcribe] converting audio to mp3...");
            await extractAudio(filePath, audioPath);
          } else {
            fs.writeFileSync(audioPath, fs.readFileSync(filePath));
          }
        } else {
          console.log("[Transcribe] extracting audio from video...");
          await extractAudio(filePath, audioPath);
        }

        if (!fs.existsSync(audioPath)) {
          transcriptionError = {
            status: 502,
            message: "O ffmpeg rodou mas não gerou o arquivo de áudio. O vídeo pode estar corrompido ou num formato que o ffmpeg não lê — tente outro arquivo.",
          };
        } else {
          const audioStats = fs.statSync(audioPath);
          console.log("[Transcribe] audio extracted, size:", audioStats.size);

          if (audioStats.size > GROQ_LIMIT) {
            // Áudio longo: corta em pedaços de 10 min com 30 s de sobreposição.
            // Os tempos dos segmentos (verbose_json) decidem o que fica de
            // cada pedaço, sem duplicar nem perder a palavra da borda.
            const duration = await getAudioDurationSeconds(audioPath, ffprobeOk);
            const totalDuration = duration ?? Math.ceil(audioStats.size / 16000);
            const chunks = Math.max(1, Math.ceil(totalDuration / CHUNK_STEP_SECONDS));
            console.log("[Transcribe] audio longo, chunks:", chunks, "duracao estimada (s):", totalDuration);
            const texts: string[] = [];
            for (let i = 0; i < chunks; i++) {
              const start = i * CHUNK_STEP_SECONDS;
              const remaining = totalDuration - start;
              const chunkLen = Math.min(CHUNK_SECONDS, remaining);
              if (chunkLen <= 0) break;
              const isLast = i === chunks - 1;
              const chunkPath = join(tempDir, `chunk_${i}.mp3`);
              try {
                await cutChunk(audioPath, chunkPath, start, chunkLen);
                const chunk = await transcribeFile(chunkPath, groqPool, { segments: true });
                if (chunk.segments && chunk.segments.length > 0) {
                  // Fica só o trecho deste pedaço: até 570 s (o resto, de
                  // 570 a 600 s, é a sobreposição e vem no próximo pedaço).
                  const kept = chunk.segments
                    .filter((s) => isLast || s.start < CHUNK_STEP_SECONDS)
                    .map((s) => s.text);
                  if (kept.length > 0) texts.push(kept.join(" "));
                } else if (chunk.text.trim()) {
                  texts.push(chunk.text.trim());
                  warnings.push(
                    `Pedaço ${i + 1}/${chunks}: o Groq não devolveu os tempos das falas, então a borda desse pedaço pode ter uma palavra repetida ou perdida.`,
                  );
                }
              } catch (e) {
                const friendly = friendlyTranscriptionError(e);
                console.error(`[Transcribe] chunk ${i} failed:`, e);
                chunksFailed.push(i + 1);
                texts.push(""); // mantém a ordem dos pedaços
                if (!transcriptionError) transcriptionError = friendly;
              } finally {
                try { fs.unlinkSync(chunkPath); } catch {}
              }
            }
            transcript = texts.filter(Boolean).join("\n\n");
          } else {
            console.log("[Transcribe] sending audio to Groq Whisper...");
            const single = await transcribeFile(audioPath, groqPool);
            transcript = single.text;
            console.log("[Transcribe] transcript length:", transcript.length);
          }
          method = "groq_whisper";
        }
      }

      if (!transcriptionError && !transcript.trim()) {
        transcriptionError = {
          status: 502,
          message:
            "A Groq respondeu, mas a transcrição voltou vazia. Pode ser um áudio sem fala, muito baixo ou com ruído — confira se o vídeo tem áudio e tente de novo.",
        };
      }
      if (chunksFailed.length > 0 && !transcriptionError) {
        transcriptionError = {
          status: 502,
          message: `A transcrição falhou nos pedaços ${chunksFailed.join(", ")} do áudio. O texto abaixo está incompleto — tente de novo para completar.`,
        };
      }
    } catch (err) {
      console.error("[Transcribe] transcription step failed:", err);
      transcriptionError = friendlyTranscriptionError(err);
      method = "none";
    }

    const cleanFileName = file.name.replace(/[^a-zA-Z0-9.-]/g, "_");
    const storagePath = `${user.id}/${Date.now()}_${cleanFileName}`;
    const fileBuffer = fs.readFileSync(filePath);

    console.log("[Transcribe] uploading to storage:", storagePath);
    const { data: uploadData, error: uploadError } = await supabase.storage
      .from("rendered-videos")
      .upload(storagePath, fileBuffer, { cacheControl: "3600", contentType, upsert: true });

    if (uploadError) {
      console.error("[Transcribe] storage upload error:", uploadError);
      return NextResponse.json(
        { success: false, error: `Falha ao salvar o arquivo: ${uploadError.message}` },
        { status: 500 },
      );
    }
    console.log("[Transcribe] storage upload OK");

    const { data: urlData } = supabase.storage.from("rendered-videos").getPublicUrl(storagePath);

    console.log("[Transcribe] inserting into media_gallery...");
    const { error: dbError } = await supabase.from("media_gallery").insert({
      user_id: user.id,
      title: file.name.replace(/\.[^.]+$/, ""),
      media_url: urlData.publicUrl,
      original_url: null,
      media_type: isAudio ? "audio" : "video",
      is_favorite: false,
      transcription: transcript.trim() ? transcript : null,
    });

    if (dbError) {
      console.error("[Transcribe] DB insert error:", dbError);
    } else {
      console.log("[Transcribe] DB insert OK");
    }

    cleanupDir(tempDir);

    if (transcriptionError) {
      return NextResponse.json(
        {
          success: false,
          error: transcriptionError.message,
          url: urlData.publicUrl,
          transcript: transcript || "",
          method,
          filename: file.name,
          ...(chunksFailed.length > 0 ? { chunksFailed } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        },
        { status: transcriptionError.status },
      );
    }

    return NextResponse.json({
      success: true,
      url: urlData.publicUrl,
      transcript: transcript || "",
      method,
      filename: file.name,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  } catch (error) {
    console.error("[Transcribe] FATAL:", error);
    cleanupDir(tempDir);
    const msg = error instanceof Error ? error.message : "Erro desconhecido";
    return NextResponse.json({ success: false, error: msg.slice(0, 300) }, { status: 500 });
  }
}
