// Gemini 공식 API(generativelanguage.googleapis.com)를 브라우저에서 직접 부른다.
// 녹음(webm 등)을 WAV로 바꾸지 않고 그대로 인라인으로 보내, 화자를 구분한 대본을 받는다.
import { GEMINI_FALLBACK_MODELS, GEMINI_INLINE_LIMIT_BYTES } from "./constants.js";
import { blobToBase64 } from "./audio.js";
import {
  formatBytes,
  isGatewayChatModelAllowed,
  isNetworkOrCorsError,
  normalizeAudioMimeType,
  parseGeminiVersion
} from "./utils.js";

export const GEMINI_API_ROOT = "https://generativelanguage.googleapis.com/v1beta";

/** { system, user } 프롬프트와(있으면) 음성 한 개로 generateContent 요청 본문을 만든다. */
export function buildGeminiRequest({ prompt, audio = null, json = true, temperature = 0.3, maxOutputTokens = 0 }) {
  const isSplit = prompt && typeof prompt === "object";
  const systemText = isSplit ? String(prompt.system || "").trim() : "";
  const userText = isSplit ? String(prompt.user || "").trim() : String(prompt || "");
  const parts = [{ text: userText }];
  if (audio) parts.push({ inlineData: { mimeType: audio.mimeType, data: audio.base64 } });

  const body = {
    contents: [{ role: "user", parts }],
    generationConfig: {
      temperature,
      responseMimeType: json ? "application/json" : "text/plain"
    }
  };
  if (maxOutputTokens > 0) body.generationConfig.maxOutputTokens = maxOutputTokens;
  if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };
  return body;
}

/** 응답에서 글만 모은다(생각 과정 파트는 뺀다). 막혔거나 비었으면 이유를 담아 던진다. */
export function extractGeminiText(json) {
  const blockReason = json?.promptFeedback?.blockReason;
  if (blockReason) throw new Error(`Gemini가 요청을 거절했습니다 (${blockReason}).`);
  const cand = json?.candidates?.[0];
  const text = (cand?.content?.parts || [])
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  const finishReason = cand?.finishReason || "";
  if (!text.trim()) throw new Error(`Gemini 응답에 글이 없습니다 (${finishReason || "empty"}).`);
  return { text, finishReason };
}

/** 모델 목록에서 글 생성에 쓸 수 있는 Gemini 3 이상 모델만 고르고, flash → pro → lite 순으로 놓는다. */
export function pickGeminiModels(rawModels = []) {
  const ids = rawModels
    .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => String(m.name || m.id || "").replace(/^models\//, ""))
    .filter((id) => /^gemini-/i.test(id) && isGatewayChatModelAllowed(id) && !/live|thinking-exp|learnlm/i.test(id));
  const rank = (id) => (/lite/i.test(id) ? 2 : /flash/i.test(id) ? 0 : /pro/i.test(id) ? 1 : 3);
  const version = (id) => {
    const v = parseGeminiVersion(id);
    return v ? v.major * 100 + v.minor : 0;
  };
  return Array.from(new Set(ids)).sort(
    (a, b) => rank(a) - rank(b) || version(b) - version(a) || Number(/preview|exp/i.test(a)) - Number(/preview|exp/i.test(b)) || a.localeCompare(b)
  );
}

export function geminiModelCandidates({ selectedModel = "auto", customModel = "", syncedModels = [] }) {
  const pool = syncedModels.length > 0 ? syncedModels : GEMINI_FALLBACK_MODELS;
  if (selectedModel === "__custom__") {
    const custom = String(customModel || "").trim().replace(/^models\//, "");
    if (!custom) throw new Error("직접 입력할 모델 ID를 적어주세요.");
    return Array.from(new Set([custom, ...pool]));
  }
  if (!selectedModel || selectedModel === "auto") return [...pool];
  return Array.from(new Set([selectedModel, ...pool]));
}

async function readError(res) {
  const raw = await res.text();
  let message = raw.slice(0, 260);
  let reason = "";
  try {
    const data = JSON.parse(raw);
    message = data?.error?.message || message;
    reason = (data?.error?.details || []).map((d) => d.reason).filter(Boolean).join(",");
  } catch {
    // 본문이 JSON이 아니면 앞부분만 쓴다
  }
  const err = new Error(`HTTP ${res.status}: ${message}`);
  err.status = res.status;
  err.reason = reason;
  return err;
}

function friendlyGeminiError(err) {
  if (err.name === "AbortError") return err;
  if (err.reason?.includes("API_KEY_INVALID") || (err.status === 400 && /api key/i.test(err.message))) {
    return new Error("Gemini 키가 올바르지 않습니다. Google AI Studio에서 받은 키인지 확인해 주세요.");
  }
  if (err.status === 403) {
    return new Error(`Gemini 키에 이 API 권한이 없습니다. 키의 프로젝트에서 Gemini API가 켜져 있는지 확인해 주세요. (${err.message})`);
  }
  if (isNetworkOrCorsError(err)) {
    return new Error(`Gemini에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요. (${err.message})`);
  }
  return err;
}

export async function listGeminiModels({ apiKey, fetchImpl = fetch }) {
  const res = await fetchImpl(`${GEMINI_API_ROOT}/models?pageSize=200`, {
    headers: { "x-goog-api-key": apiKey }
  });
  if (!res.ok) throw friendlyGeminiError(await readError(res));
  const data = await res.json();
  return pickGeminiModels(data.models || []);
}

export async function geminiGenerate({ apiKey, model, body, signal, fetchImpl = fetch }) {
  const res = await fetchImpl(`${GEMINI_API_ROOT}/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal
  });
  if (!res.ok) throw await readError(res);
  return extractGeminiText(await res.json());
}

/**
 * 후보 모델을 차례로 시도한다. 모델이 없거나(404) 붐비면(429·5xx) 다음 모델로 넘어가고,
 * 키·요청 자체의 문제는 바로 알린다.
 */
export async function callGeminiWithFallback({
  apiKey,
  models,
  prompt,
  audio = null,
  json = true,
  maxOutputTokens = 0,
  signal,
  onLog,
  onModelUsed,
  fetchImpl = fetch
}) {
  if (!apiKey) throw new Error("Gemini 키를 먼저 넣어 주세요.");
  const body = buildGeminiRequest({ prompt, audio, json, maxOutputTokens });
  const errors = [];
  for (const model of models) {
    try {
      const { text, finishReason } = await geminiGenerate({ apiKey, model, body, signal, fetchImpl });
      if (finishReason === "MAX_TOKENS") onLog?.(`${model}: 응답이 길이 한도에서 잘렸습니다.`, "warn");
      onModelUsed?.(model);
      return { modelId: model, text };
    } catch (rawErr) {
      const err = friendlyGeminiError(rawErr);
      if (err.name === "AbortError" || err !== rawErr) throw err;
      if ([404, 429, 500, 502, 503, 504].includes(err.status)) {
        errors.push(`${model}: HTTP ${err.status}`);
        onLog?.(`${model} 실패(HTTP ${err.status}) → 다음 모델로 시도`, "warn");
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Gemini 모델 호출에 모두 실패했습니다.\n- ${errors.join("\n- ")}`);
}

/** 녹음 Blob을 인라인으로 보낼 수 있는 형태로 바꾼다. 너무 크면 이유를 담아 던진다. */
export async function prepareInlineAudio(blob) {
  if (!blob || blob.size < 1024) throw new Error("보낼 녹음이 비어 있습니다.");
  if (blob.size > GEMINI_INLINE_LIMIT_BYTES) {
    const err = new Error(
      `녹음(${formatBytes(blob.size)})이 한 번에 보낼 수 있는 크기(${formatBytes(GEMINI_INLINE_LIMIT_BYTES)}, 약 75분)를 넘습니다. ` +
        "Chrome 받아적기 대본으로 진행하거나, 녹음을 내려받아 Google AI Studio에 직접 올려 받아적은 결과를 붙여넣어 주세요."
    );
    err.isTooLarge = true;
    throw err;
  }
  return { mimeType: normalizeAudioMimeType(blob.type), base64: await blobToBase64(blob) };
}

/**
 * 연결 테스트: 모델 목록으로 키를 확인하고, 짧은 글 생성을 한 번 해 본다.
 * status: text_ready | auth_error | network_error | text_probe_failed
 */
export async function runGeminiDiagnostics({ apiKey, onProgress, fetchImpl = fetch }) {
  onProgress?.({ step: 1, stepText: "1/2 · Gemini 키 확인 중..." });
  let syncedModels = [];
  try {
    syncedModels = await listGeminiModels({ apiKey, fetchImpl });
  } catch (err) {
    const isNet = /연결하지 못했습니다/.test(err.message);
    return {
      status: isNet ? "network_error" : "auth_error",
      syncedModels: [],
      message: isNet ? "Gemini에 연결하지 못했습니다" : "Gemini 키를 확인해 주세요",
      detail: err.message,
      nextAction: isNet ? "인터넷 연결을 확인해 주세요." : "Google AI Studio에서 키를 다시 복사해 붙여넣어 주세요."
    };
  }
  const models = syncedModels.length > 0 ? syncedModels : GEMINI_FALLBACK_MODELS;
  onProgress?.({ step: 2, stepText: `2/2 · 글 생성 점검 중 (${models[0]})...` });
  try {
    const { modelId } = await callGeminiWithFallback({
      apiKey,
      models,
      prompt: 'Reply with JSON: {"ok":true}',
      json: true,
      fetchImpl
    });
    return {
      status: "text_ready",
      syncedModels,
      textProbeModel: modelId,
      message: "Gemini에 연결됐어요",
      detail: `${modelId} · 녹음을 Gemini에 바로 보내 화자를 구분해 받아적습니다.`,
      nextAction: ""
    };
  } catch (err) {
    return {
      status: "text_probe_failed",
      syncedModels,
      message: "Gemini 글 생성 점검 실패",
      detail: err.message,
      nextAction: "잠시 뒤 다시 시도하거나 고급 설정에서 다른 모델을 골라 주세요."
    };
  }
}
