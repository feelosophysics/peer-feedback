// 연결 설정({ baseUrl, apiKey, ... })을 보고 공급자를 고른다.
// - Gemini 공식 주소: Gemini 고유 API. 녹음을 직접 받아적을 수 있다.
// - 그 밖의 OpenAI 호환 주소(학습장 게이트웨이 등): 글만 보낸다.
import { buildAudioTranscriptPrompt } from "./prompts.js";
import { isGeminiBaseUrl } from "./utils.js";
import { callGeminiWithFallback, geminiModelCandidates, prepareGeminiAudio } from "./provider-gemini.js";
import { callLLMWithFallback, runGatewayDiagnostics } from "./provider-openai.js";
import { createModelSkipMemory } from "./model-limits.js";
import { transcribeWithDedicatedModel } from "./provider-transcribe.js";
import { raceGemini } from "./gemini-race.js";
import { GEMINI_ANALYSIS_THINKING_LEVELS } from "./constants.js";

let skipMemory = null;
/** 하루 한도·없는 모델을 건너뛰는 기억(이 브라우저에 하나). 저장소가 없는 환경이면 null */
export function modelSkipMemory() {
  if (!skipMemory && typeof localStorage !== "undefined") skipMemory = createModelSkipMemory({ storage: localStorage });
  return skipMemory;
}

/** "gemini" | "openai" | "none" */
export function providerOf(config) {
  if (!config?.apiKey) return "none";
  if (isGeminiBaseUrl(config.baseUrl)) return "gemini";
  return config.baseUrl ? "openai" : "none";
}

export function canTranscribeAudio(config) {
  return providerOf(config) === "gemini";
}

/** 프롬프트로 JSON 글을 받는다. 돌려주는 값: { modelId, text, finishReason } */
export async function generateJson({ config, prompt, signal, onLog, onModelUsed, onTiming = null, onPartial = null }) {
  const provider = providerOf(config);
  // 자동 모델이면 스트리밍으로 받으며 늦는 모델을 기다리지 않고 다음 모델도 겹쳐 보낸다(gemini-race.js).
  if (provider === "gemini" && (!config.selectedModel || config.selectedModel === "auto")) {
    return await raceGemini({
      apiKey: config.apiKey,
      models: geminiModelCandidates({ task: "analysis" }),
      prompt,
      json: true,
      thinkingLevels: GEMINI_ANALYSIS_THINKING_LEVELS,
      signal,
      onLog,
      onModelUsed,
      onPartial,
      onTiming,
      skipMemory: modelSkipMemory()
    });
  }
  if (provider === "gemini") {
    return await callGeminiWithFallback({
      apiKey: config.apiKey,
      models: geminiModelCandidates({ ...config, task: "analysis" }),
      prompt,
      json: true,
      thinkingLevels: GEMINI_ANALYSIS_THINKING_LEVELS,
      signal,
      onLog,
      onModelUsed,
      onTiming,
      skipMemory: modelSkipMemory()
    });
  }
  if (provider === "openai") {
    const res = await callLLMWithFallback({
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
    return { finishReason: "", ...res };
  }
  throw new Error("API 키가 없습니다. 연결 설정에서 키를 넣어 주세요.");
}

/**
 * 녹음 조각 하나를 받아적는다. 먼저 받아적기 전용 모델(화자·단어 시각을 소리에서 잼)로 보내고,
 * 붐빔이 이어지거나 한도에 걸리면 일반 Gemini 모델에 프롬프트로 받아적게 한다.
 * 돌려주는 값: { modelId, text, entries? } — 전용 모델이면 entries(단어 시각 포함)를 바로 준다.
 * previousLines: 앞 조각 대본의 마지막 줄들(일반 모델이 화자 라벨을 이어 쓰게 함). 첫 조각이면 빈 배열.
 */
export async function transcribeSegment({ config, blob, mission = null, previousLines = [], overlapSec = 0, signal, onLog, onModelUsed, onTiming = null }) {
  if (!canTranscribeAudio(config)) throw new Error("녹음 받아적기는 Gemini 키로만 할 수 있습니다.");
  const dedicated = await transcribeWithDedicatedModel({ apiKey: config.apiKey, blob, mission, signal, onLog, onModelUsed, onTiming, skipMemory: modelSkipMemory() });
  if (dedicated) return dedicated;
  return await transcribeWithPrompt({ config, blob, mission, previousLines, overlapSec, signal, onLog, onModelUsed, onTiming });
}

/**
 * 녹음하는 동안 끝난 조각을 미리 받아적는다. 받아적기 전용 모델만 쓰고(일반 모델의 하루 한도를 아낌),
 * 실패해도 쉬는 시간을 걸지 않는다. 실패하면 던져서 그 조각을 녹음 뒤 원래 경로로 다시 받아적게 한다.
 */
export async function transcribeSegmentEarly({ config, blob, mission = null, signal, onLog, onModelUsed, onTiming = null }) {
  if (!canTranscribeAudio(config)) throw new Error("녹음 받아적기는 Gemini 키로만 할 수 있습니다.");
  const res = await transcribeWithDedicatedModel({
    apiKey: config.apiKey,
    blob,
    mission,
    signal,
    onLog,
    onModelUsed,
    skipMemory: modelSkipMemory(),
    useCooldown: false,
    onTiming
  });
  if (!res) throw new Error("받아적기 전용 모델이 받아적지 못해 녹음을 끝낸 뒤 다시 받아적어요.");
  return res;
}

async function transcribeWithPrompt({ config, blob, mission, previousLines, overlapSec, signal, onLog, onModelUsed, onTiming }) {
  const { audio, cleanup } = await prepareGeminiAudio({ apiKey: config.apiKey, blob, signal, onLog, onTiming });
  try {
    const { text, modelId } = await callGeminiWithFallback({
      apiKey: config.apiKey,
      // 고른 모델은 초안·분석용이다. 대체 받아적기는 늘 자동 순서로 해서 분석 모델의 하루 한도를 아낀다.
      models: geminiModelCandidates({ task: "transcribe" }),
      prompt: buildAudioTranscriptPrompt({ mission, previousLines, overlapSec }),
      audio,
      json: false,
      signal,
      onLog,
      onModelUsed,
      onTiming,
      skipMemory: modelSkipMemory()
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

/** 게이트웨이 연결 확인. Gemini 키는 요청 수를 아끼려고 미리 확인하지 않는다(첫 호출에서 알게 됨). */
export async function runDiagnostics({ config, onProgress, directMode }) {
  return await runGatewayDiagnostics({ baseUrl: config.baseUrl, apiKey: config.apiKey, onProgress, directMode });
}
