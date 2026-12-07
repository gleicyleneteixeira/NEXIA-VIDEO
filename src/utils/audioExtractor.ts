/**
 * Extrator e compressor de áudio no navegador.
 *
 * Origem: caminho de extração do videoooo (src/utils/audioExtractor.ts),
 * adaptado para o NEXIA-VIDEO. A ideia certa de lá: decodificar o áudio no
 * navegador, reamostrar para 16 kHz mono e normalizar o volume ANTES de
 * enviar — um vídeo de 50–100 MB vira um WAV leve (~1–2 MB), sem depender
 * do ffmpeg no servidor e sem estourar o limite de upload.
 *
 * CORREÇÃO do que não funcionava no videoooo: o fallback dele, quando o
 * navegador não conseguia decodificar o arquivo, devolvia o arquivo
 * ORIGINAL como base64 com duração fixa de 45 s — ou seja, mandava o vídeo
 * inteiro para o servidor com uma duração inventada, e a transcrição
 * falhava ou voltava errada. Aqui o fallback NÃO inventa nada: se a
 * decodificação falhar, a função lança um erro claro em pt-BR e quem
 * chama decide o próximo passo (no fluxo de roteiro, é enviar o arquivo
 * original para /api/transcribe, que tem ffmpeg e envio direto ao Groq).
 *
 * Só roda no navegador (usa window / AudioContext).
 */

export interface ExtractedAudioResult {
  audioBase64: string;
  mimeType: string;
  originalSizeMb: number;
  optimizedSizeMb: number;
  durationSeconds: number;
  compressionRatio: string;
  /** O WAV leve pronto para enviar (16 kHz mono). */
  audioBlob: Blob;
}

/**
 * Extrai amostras Float32Array em 16 kHz mono de um vídeo ou áudio.
 * Formato exato que o Whisper local (Transformers.js) precisa.
 */
export async function extractAudioFloat32Mono(
  file: File | Blob,
  targetSampleRate = 16000,
): Promise<{ samples: Float32Array; duration: number }> {
  const arrayBuffer = await file.arrayBuffer();
  const AudioCtxClass =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioCtx = new AudioCtxClass();

  let audioBuffer: AudioBuffer;
  try {
    audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
  } catch {
    audioCtx.close?.();
    throw new Error(
      "O navegador não conseguiu decodificar o áudio deste arquivo. Envie o arquivo original para o servidor (ele usa ffmpeg) ou use MP4/WebM/MOV (vídeo) ou MP3/WAV/M4A (áudio).",
    );
  }
  audioCtx.close?.();

  // Reamostragem com anti-aliasing para 16 kHz mono via OfflineAudioContext.
  const targetLength = Math.max(1, Math.ceil(audioBuffer.duration * targetSampleRate));
  const offlineCtx = new OfflineAudioContext(1, targetLength, targetSampleRate);

  const source = offlineCtx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(offlineCtx.destination);
  source.start(0);

  const renderedBuffer = await offlineCtx.startRendering();
  let samples = renderedBuffer.getChannelData(0);

  // Normalização de pico: áudio baixo faz o Whisper falhar ou alucinar.
  samples = normalizePeak(samples);

  return { samples, duration: audioBuffer.duration };
}

/** Amplifica fala baixa até o pico padrão de 0,95 (ganho máximo 5x). */
function normalizePeak(samples: Float32Array): Float32Array {
  let maxAmp = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > maxAmp) maxAmp = abs;
  }
  if (maxAmp > 0.005 && maxAmp < 0.9) {
    const gain = Math.min(0.95 / maxAmp, 5.0);
    const boosted = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      boosted[i] = samples[i] * gain;
    }
    return boosted;
  }
  return samples;
}

/** Codifica um AudioBuffer em WAV PCM 16 bits, 16 kHz mono. */
async function encodeWav(audioBuffer: AudioBuffer, targetSampleRate = 16000): Promise<Blob> {
  const numChannels = 1; // Mono, para voz/transcrição
  const sampleRate = targetSampleRate;
  const format = 1; // PCM
  const bitDepth = 16;

  const targetLength = Math.max(1, Math.ceil(audioBuffer.duration * targetSampleRate));
  const offlineCtx = new OfflineAudioContext(1, targetLength, targetSampleRate);

  const source = offlineCtx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(offlineCtx.destination);
  source.start(0);

  const rendered = await offlineCtx.startRendering();
  const resampled = normalizePeak(rendered.getChannelData(0));

  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = resampled.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true); // Subchunk1Size (16 para PCM)
  view.setUint16(20, format, true); // AudioFormat
  view.setUint16(22, numChannels, true); // NumChannels
  view.setUint32(24, sampleRate, true); // SampleRate
  view.setUint32(28, sampleRate * blockAlign, true); // ByteRate
  view.setUint16(32, blockAlign, true); // BlockAlign
  view.setUint16(34, bitDepth, true); // BitsPerSample
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < resampled.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, resampled[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }

  return new Blob([buffer], { type: "audio/wav" });
}

/** Converte um Blob para base64 (sem o prefixo data URL). */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64Url = reader.result as string;
      resolve(base64Url.split(",")[1] || "");
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

/**
 * Extrai e otimiza o áudio de um vídeo/áudio: WAV 16 kHz mono leve,
 * pronto para transcrever. Lança erro claro se o navegador não conseguir
 * decodificar — NÃO devolve o arquivo original com duração inventada.
 */
export async function extractAndCompressAudio(
  file: File,
  onProgress?: (status: string) => void,
): Promise<ExtractedAudioResult> {
  const originalSizeMb = Number((file.size / (1024 * 1024)).toFixed(2));

  onProgress?.(`Lendo arquivo de mídia (${originalSizeMb} MB)...`);
  const arrayBuffer = await file.arrayBuffer();

  onProgress?.("Decodificando faixa de áudio original...");
  const AudioCtxClass =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioCtx = new AudioCtxClass();

  let decodedBuffer: AudioBuffer;
  try {
    decodedBuffer = await audioCtx.decodeAudioData(arrayBuffer);
  } catch {
    audioCtx.close?.();
    throw new Error(
      "O navegador não conseguiu extrair o áudio deste arquivo (formato ou codec não suportado). Vou enviar o arquivo original para o servidor.",
    );
  }
  const durationSec = Math.round(decodedBuffer.duration);

  onProgress?.("Otimizando áudio (16 kHz mono) para transcrição...");
  const wavBlob = await encodeWav(decodedBuffer, 16000);
  audioCtx.close?.();
  const optimizedSizeMb = Number((wavBlob.size / (1024 * 1024)).toFixed(2));
  const base64 = await blobToBase64(wavBlob);

  const ratio =
    originalSizeMb > 0
      ? `${Math.max(1, Math.round((1 - optimizedSizeMb / originalSizeMb) * 100))}% menor`
      : "Otimizado";

  return {
    audioBase64: base64,
    mimeType: "audio/wav",
    originalSizeMb,
    optimizedSizeMb,
    durationSeconds: durationSec,
    compressionRatio: ratio,
    audioBlob: wavBlob,
  };
}
