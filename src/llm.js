// 연결 설정({ baseUrl, apiKey, ... })을 보고 공급자를 고른다.
// - Gemini 공식 주소: Gemini 고유 API. 녹음을 직접 받아적을 수 있다.
// - 그 밖의 OpenAI 호환 주소(학습장 게이트웨이 등): 글만 보낸다.
import { buildAudioTranscriptPrompt } from "./prompts.js";
import { isGeminiBaseUrl } from "./utils.js";
import { callGeminiWithFallback, geminiModelCandidates, prepareGeminiAudio, runGeminiDiagnostics } from "./provider-gemini.js";
import { callLLMWithFallback, runGatewayDiagnostics } from "./provider-openai.js";

/** "gemini" | "openai" | "none" */
export function providerOf(config) {
  if (!config?.apiKey) return "none";
  if (isGeminiBaseUrl(config.baseUrl)) return "gemini";
  return config.baseUrl ? "openai" : "none";
}

export function canTranscribeAudio(config) {
  return providerOf(config) === "gemini";
}

/** 프롬프트로 JSON 글을 받는다. 돌려주는 값: { modelId, text } */
export async function generateJson({ config, prompt, signal, onLog, onModelUsed }) {
  const provider = providerOf(config);
  if (provider === "gemini") {
    return await callGeminiWithFallback({
      apiKey: config.apiKey,
      models: geminiModelCandidates(config),
      prompt,
      json: true,
      signal,
      onLog,
      onModelUsed
    });
  }
  if (provider === "openai") {
    return await callLLMWithFallback({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      localProxyAvailable: config.localProxyAvailable,
      selectedModel: config.selectedModel,
      customModel: config.customModel,
      syncedModels: config.syncedModels,
      prompt,
      signal,
      onLog,
      onModelUsed
    });
  }
  throw new Error("API 키가 없습니다. 연결 설정에서 키를 넣어 주세요.");
}

/** 녹음을 Gemini에 보내 "[mm:ss] 화자1: 발언" 형식의 대본을 받는다. */
export async function transcribeRecording({ config, blob, memo = "", mission = null, signal, onLog, onModelUsed }) {
  if (!canTranscribeAudio(config)) throw new Error("녹음 받아적기는 Gemini 키로만 할 수 있습니다.");
  const { audio, cleanup } = await prepareGeminiAudio({ apiKey: config.apiKey, blob, signal, onLog });
  try {
    const { text, modelId } = await callGeminiWithFallback({
      apiKey: config.apiKey,
      models: geminiModelCandidates(config),
      prompt: buildAudioTranscriptPrompt({ memo, mission }),
      audio,
      json: false,
      signal,
      onLog,
      onModelUsed
    });
    return { modelId, text: cleanTranscriptText(text) };
  } finally {
    // 받아적기에 성공하든 실패하든 올린 녹음은 바로 지운다.
    await cleanup();
  }
}

/** 모델이 대본을 코드 블록으로 감싸 보내도 대본만 남긴다. */
export function cleanTranscriptText(text) {
  return String(text || "")
    .replace(/^\s*```[a-z]*\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .trim();
}

export async function runDiagnostics({ config, onProgress, directMode }) {
  if (providerOf(config) === "gemini") return await runGeminiDiagnostics({ apiKey: config.apiKey, onProgress });
  return await runGatewayDiagnostics({ baseUrl: config.baseUrl, apiKey: config.apiKey, onProgress, directMode });
}
