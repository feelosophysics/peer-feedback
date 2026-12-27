// 연결 설정({ baseUrl, apiKey, ... })을 보고 Gemini API를 부른다. Gemini 공식 주소와 키가 있어야 한다.
import { buildAudioTranscriptPrompt } from "./prompts.js";
import { isGeminiBaseUrl } from "./utils.js";
import { callGeminiWithFallback, geminiModelCandidates, prepareGeminiAudio } from "./provider-gemini.js";
import { createModelSkipMemory } from "./model-limits.js";
import { transcribeWithDedicatedModel } from "./provider-transcribe.js";
import { raceGemini } from "./gemini-race.js";
import { parseLabeledTranscript } from "./transcript.js";
import {
  GEMINI_ANALYSIS_RETRY_BUSY,
  GEMINI_ANALYSIS_THINKING_LEVELS,
  GEMINI_ANALYSIS_TOGETHER,
  GEMINI_ANALYSIS_WAVE,
  GEMINI_ANALYSIS_WAVE_MS,
  TRANSCRIBE_MODEL
} from "./constants.js";

let skipMemory = null;
/** 하루 한도·없는 모델을 건너뛰는 기억(이 브라우저에 하나). 저장소가 없는 환경이면 null */
export function modelSkipMemory() {
  if (!skipMemory && typeof localStorage !== "undefined") skipMemory = createModelSkipMemory({ storage: localStorage });
  return skipMemory;
}

/** "gemini" | "none" */
export function providerOf(config) {
  if (!config?.apiKey) return "none";
  return isGeminiBaseUrl(config.baseUrl) ? "gemini" : "none";
}

export function canTranscribeAudio(config) {
  return providerOf(config) === "gemini";
}

/** 프롬프트로 JSON 글을 받는다. accept: 답이 온전한지 보는 함수(raceGemini 참고). 돌려주는 값: { modelId, text, finishReason } */
export async function generateJson({ config, prompt, accept = null, signal, onLog, onModelUsed, onTiming = null, onPartial = null }) {
  const provider = providerOf(config);
  // 스트리밍으로 받으며 앞 모델들을 먼저 보내고, 45초 안에 끝난 답이 없으면 나머지를 더한다(gemini-race.js).
  if (provider === "gemini") {
    return await raceGemini({
      apiKey: config.apiKey,
      models: geminiModelCandidates({ task: "analysis" }),
      prompt,
      json: true,
      thinkingLevels: GEMINI_ANALYSIS_THINKING_LEVELS,
      together: GEMINI_ANALYSIS_TOGETHER,
      nextWave: GEMINI_ANALYSIS_WAVE,
      nextWaveMs: GEMINI_ANALYSIS_WAVE_MS,
      retryBusyModels: GEMINI_ANALYSIS_RETRY_BUSY,
      firstToFinish: true,
      accept,
      signal,
      onLog,
      onModelUsed,
      onPartial,
      onTiming,
      skipMemory: modelSkipMemory()
    });
  }
  throw new Error("API 키가 없습니다. 연결 설정에서 키를 넣어 주세요.");
}

/**
 * 녹음 조각 하나를 받아적는다. 먼저 받아적기 전용 모델(화자·단어 시각을 소리에서 잼)로 보내고,
 * 붐빔이 이어지거나 한도에 걸리면 일반 Gemini 모델에 프롬프트로 받아적게 한다.
 * 돌려주는 값: { modelId, text, entries? } — 전용 모델이면 entries(단어 시각 포함)를 바로 준다.
 * 말소리가 없는 조각이면 { ..., entries: [], silent: true }. 전용 모델이 "말 없음"이라고 답하고 일반 모델도 말을 찾지 못했을 때만 그렇게 본다
 * (한 모델이 놓친 말을 조용히 버리지 않게). 일반 모델 호출이 붐빔·한도로 실패하면 확인하지 못한 것이라 실패로 남긴다.
 * previousLines: 앞 조각 대본의 마지막 줄들(일반 모델이 화자 라벨을 이어 쓰게 함). 첫 조각이면 빈 배열.
 */
export async function transcribeSegment({ config, blob, mission = null, previousLines = [], overlapSec = 0, signal, onLog, onModelUsed, onTiming = null }) {
  if (!canTranscribeAudio(config)) throw new Error("녹음 받아적기는 Gemini 키로만 할 수 있습니다.");
  // 조각이 시작되자마자 녹음을 끝내면 소리가 거의 없는 파일이 남는다. 보낼 것이 없으니 말 없는 조각으로 본다.
  if (!blob || blob.size < MIN_AUDIO_BYTES) return SILENT_SEGMENT;
  const dedicated = await transcribeWithDedicatedModel({ apiKey: config.apiKey, blob, mission, signal, onLog, onModelUsed, onTiming, skipMemory: modelSkipMemory() });
  if (dedicated && !dedicated.silent) return dedicated;
  const byPrompt = () => transcribeWithPrompt({ config, blob, mission, previousLines, overlapSec, signal, onLog, onModelUsed, onTiming });
  if (!dedicated) return await byPrompt();
  onLog?.(`${TRANSCRIBE_MODEL}: 말소리를 찾지 못해 일반 모델로 한 번 더 확인합니다.`, "info");
  try {
    const second = await byPrompt();
    return hasSpeech(second.text) ? second : SILENT_SEGMENT;
  } catch (err) {
    if (err.emptyText && err.finishReason === "STOP") return SILENT_SEGMENT;
    throw err;
  }
}

/** 이보다 작은 녹음은 머리 정보뿐이라 소리가 없다고 본다. */
const MIN_AUDIO_BYTES = 1024;
const SILENT_SEGMENT = Object.freeze({ modelId: TRANSCRIBE_MODEL, text: "", entries: [], silent: true });

/** 일반 모델이 받아적은 글에 실제 발언이 있는가("(안 들림)"만 있거나 대본 형식이 아니면 없음) */
function hasSpeech(text) {
  const entries = parseLabeledTranscript(text)?.entries || [];
  return entries.some((e) => /[\p{L}\p{N}]/u.test(String(e.text || "").replace(/\(\s*안\s*들림\s*\)/g, "")));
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
  if (res.silent) throw new Error("말소리를 찾지 못해 녹음을 끝낸 뒤 한 번 더 확인해요.");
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
