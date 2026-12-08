// Gemini 공식 API(generativelanguage.googleapis.com)를 브라우저에서 직접 부른다.
// 녹음(webm 등)을 WAV로 바꾸지 않고 그대로 인라인으로 보내, 화자를 구분한 대본을 받는다.
import { GEMINI_AUTO_MODELS, GEMINI_INLINE_LIMIT_BYTES } from "./constants.js";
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
  // Files API로 올린 녹음은 주소(fileUri)만, 못 올렸으면 base64 본문을 그대로 담는다.
  if (audio?.fileUri) parts.push({ fileData: { mimeType: audio.mimeType, fileUri: audio.fileUri } });
  else if (audio) parts.push({ inlineData: { mimeType: audio.mimeType, data: audio.base64 } });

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

/**
 * 고급 설정의 전체 목록용: 녹음과 글을 generateContent로 처리할 수 있는 Gemini 3 이상 모델만 고른다.
 * 실시간(live)·번역·받아적기 전용·음성 합성 모델은 뺀다. 자동 모델을 맨 앞에, 나머지는 새 버전부터 놓는다.
 */
export function pickGeminiModels(rawModels = []) {
  const ids = rawModels
    .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => String(m.name || m.id || "").replace(/^models\//, ""))
    // "gemini-<버전>-…" 형태의 범용 모델만 남긴다. 버전 없이 이름이 붙는 전용 모델
    // (gemini-nano-banana-*, gemini-omni-*, gemini-robotics-*, gemini-decision-* 등)과 이미지 모델은 뺀다.
    .filter(
      (id) =>
        /^gemini-\d+(\.\d+)?-/i.test(id) &&
        isGatewayChatModelAllowed(id) &&
        !/live|translate|thinking-exp|learnlm|image|robotics|omni/i.test(id)
    );
  const autoRank = (id) => {
    const i = GEMINI_AUTO_MODELS.indexOf(id);
    return i < 0 ? GEMINI_AUTO_MODELS.length : i;
  };
  const version = (id) => {
    const v = parseGeminiVersion(id);
    return v ? v.major * 100 + v.minor : 0;
  };
  return Array.from(new Set(ids)).sort(
    (a, b) =>
      autoRank(a) - autoRank(b) ||
      version(b) - version(a) ||
      Number(/preview|exp/i.test(a)) - Number(/preview|exp/i.test(b)) ||
      a.localeCompare(b)
  );
}

/** 자동이면 기본 → 예비 모델 순서로, 직접 고른 모델이면 그 모델만 쓴다(다른 체급으로 몰래 바꾸지 않는다). */
export function geminiModelCandidates({ selectedModel = "auto", customModel = "", syncedModels = [] }) {
  if (selectedModel === "__custom__") {
    const custom = String(customModel || "").trim().replace(/^models\//, "");
    if (!custom) throw new Error("직접 입력할 모델 ID를 적어주세요.");
    return [custom];
  }
  if (!selectedModel || selectedModel === "auto") {
    // 키의 모델 목록을 받아 두었으면 그 키로 쓸 수 없는 예비 모델은 미리 뺀다(하나도 안 남으면 그대로 둔다).
    const available = Array.isArray(syncedModels) && syncedModels.length
      ? GEMINI_AUTO_MODELS.filter((id) => syncedModels.includes(id))
      : [];
    return available.length ? available : [...GEMINI_AUTO_MODELS];
  }
  return [selectedModel];
}

/** 자동 목록의 3번째 이후(3.6 flash 등) 모델인지: 받아적기 품질이 떨어질 수 있어 화면에 알린다. */
export function isLowerTierGeminiModel(modelId) {
  return GEMINI_AUTO_MODELS.indexOf(modelId) >= 2;
}

async function readError(res) {
  const raw = await res.text();
  let message = raw.slice(0, 260);
  let reason = "";
  let retryAfterMs = parseRetryAfter(res.headers?.get?.("retry-after"));
  try {
    const data = JSON.parse(raw);
    message = data?.error?.message || message;
    const details = data?.error?.details || [];
    reason = details.map((d) => d.reason).filter(Boolean).join(",");
    // 429 본문의 RetryInfo("37s")도 기다릴 시간으로 쓴다.
    const retryInfo = details.find((d) => typeof d.retryDelay === "string");
    if (retryAfterMs == null && retryInfo) retryAfterMs = parseRetryAfter(retryInfo.retryDelay.replace(/s$/, ""));
  } catch {
    // 본문이 JSON이 아니면 앞부분만 쓴다
  }
  const err = new Error(`HTTP ${res.status}: ${message}`);
  err.status = res.status;
  err.reason = reason;
  err.serverMessage = message;
  err.retryAfterMs = retryAfterMs;
  return err;
}

function parseRetryAfter(value) {
  const sec = Number.parseFloat(value);
  return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : null;
}

/** signal로 취소할 수 있는 기다림 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/** 로그에 남길 짧은 서버 오류 설명 (예: "HTTP 503 · The model is overloaded.") */
function describeHttpError(err) {
  const msg = String(err.serverMessage || "").replace(/\s+/g, " ").trim().slice(0, 140);
  return msg ? `HTTP ${err.status} · ${msg}` : `HTTP ${err.status}`;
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

// 붐빔(429·5xx)은 대개 잠깐 뒤 풀리므로 같은 모델로 이 간격을 두고 다시 보낸다.
export const GEMINI_RETRY_DELAYS_MS = [2000, 6000, 15000];
// 서버가 이보다 오래 기다리라고 하면(일일 한도 등) 기다리지 않고 다음 모델로 넘어간다.
const MAX_RETRY_WAIT_MS = 30000;
const RETRYABLE_STATUSES = [429, 500, 502, 503, 504];

/**
 * 후보 모델을 차례로 시도한다. 붐비면(429·5xx) 같은 모델로 잠시 뒤 다시 보내고,
 * 그래도 안 되거나 모델이 없으면(404) 다음 모델로 넘어간다. 키·요청 자체의 문제는 바로 알린다.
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
  retryDelaysMs = GEMINI_RETRY_DELAYS_MS,
  sleepImpl = sleep,
  fetchImpl = fetch
}) {
  if (!apiKey) throw new Error("Gemini 키를 먼저 넣어 주세요.");
  const body = buildGeminiRequest({ prompt, audio, json, maxOutputTokens });
  const errors = [];
  for (const [i, model] of models.entries()) {
    // 첫 모델은 끝까지 기다려 보고, 예비 모델은 한 번만 다시 보내 전체 대기를 줄인다.
    const delays = i === 0 ? retryDelaysMs : retryDelaysMs.slice(0, 1);
    for (let attempt = 0; ; attempt++) {
      try {
        const { text, finishReason } = await geminiGenerate({ apiKey, model, body, signal, fetchImpl });
        if (finishReason === "MAX_TOKENS") onLog?.(`${model}: 응답이 길이 한도에서 잘렸습니다.`, "warn");
        onModelUsed?.(model);
        return { modelId: model, text };
      } catch (rawErr) {
        const err = friendlyGeminiError(rawErr);
        if (err.name === "AbortError" || err !== rawErr) throw err;
        if (RETRYABLE_STATUSES.includes(err.status) && attempt < delays.length) {
          const wait = Math.max(delays[attempt], err.retryAfterMs ?? 0);
          if (wait <= MAX_RETRY_WAIT_MS) {
            onLog?.(
              `${model} 실패(${describeHttpError(err)}) → ${Math.round(wait / 1000)}초 뒤 다시 시도 (${attempt + 1}/${delays.length})`,
              "warn"
            );
            await sleepImpl(wait, signal);
            continue;
          }
        }
        if (err.status === 404 || RETRYABLE_STATUSES.includes(err.status)) {
          errors.push(`${model}: ${describeHttpError(err)}`);
          onLog?.(`${model} 실패(${describeHttpError(err)})${i < models.length - 1 ? " → 다음 모델로 시도" : ""}`, "warn");
          break;
        }
        throw err;
      }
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

export const GEMINI_UPLOAD_ROOT = "https://generativelanguage.googleapis.com/upload/v1beta/files";
const FILE_POLL_INTERVAL_MS = 2000;
const FILE_POLL_TIMEOUT_MS = 120000;

/**
 * 녹음을 Files API에 올리고(재개 가능 업로드: 시작 → 본문 전송), 쓸 수 있는 상태(ACTIVE)가 될 때까지 기다린다.
 * 돌려주는 값: { name: "files/...", uri, mimeType }
 */
export async function uploadGeminiFile({
  apiKey,
  blob,
  mimeType,
  displayName = "peer-feedback-recording",
  signal,
  sleepImpl = sleep,
  fetchImpl = fetch
}) {
  const start = await fetchImpl(GEMINI_UPLOAD_ROOT, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(blob.size),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ file: { display_name: displayName } }),
    signal
  });
  if (!start.ok) throw friendlyGeminiError(await readError(start));
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw new Error("업로드 주소를 받지 못했습니다(브라우저가 응답 헤더를 읽지 못함).");

  const sent = await fetchImpl(uploadUrl, {
    method: "POST",
    headers: { "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" },
    body: blob,
    signal
  });
  if (!sent.ok) throw friendlyGeminiError(await readError(sent));
  let file = (await sent.json())?.file;
  if (!file?.name || !file?.uri) throw new Error("업로드 응답에 파일 정보가 없습니다.");

  // 음성은 올린 직후 PROCESSING일 수 있어 ACTIVE가 될 때까지 기다린다.
  const deadline = Date.now() + FILE_POLL_TIMEOUT_MS;
  while (file.state === "PROCESSING") {
    if (Date.now() > deadline) throw new Error("올린 녹음의 처리가 너무 오래 걸립니다.");
    await sleepImpl(FILE_POLL_INTERVAL_MS, signal);
    const res = await fetchImpl(`${GEMINI_API_ROOT}/${file.name}`, { headers: { "x-goog-api-key": apiKey }, signal });
    if (!res.ok) throw friendlyGeminiError(await readError(res));
    file = await res.json();
  }
  if (file.state === "FAILED") throw new Error("Gemini가 올린 녹음을 처리하지 못했습니다.");
  return { name: file.name, uri: file.uri, mimeType: file.mimeType || mimeType };
}

export async function deleteGeminiFile({ apiKey, name, fetchImpl = fetch }) {
  const res = await fetchImpl(`${GEMINI_API_ROOT}/${name}`, { method: "DELETE", headers: { "x-goog-api-key": apiKey } });
  if (!res.ok && res.status !== 404) throw await readError(res);
}

/**
 * 받아적기에 보낼 녹음을 준비한다. Files API로 올리고, 올리지 못하면 한 요청에 담는 방식(인라인)으로 돌아간다.
 * 돌려주는 값: { audio, cleanup } — cleanup()은 올린 파일을 지운다(인라인이면 할 일 없음).
 */
export async function prepareGeminiAudio({ apiKey, blob, signal, onLog, sleepImpl = sleep, fetchImpl = fetch }) {
  if (!blob || blob.size < 1024) throw new Error("보낼 녹음이 비어 있습니다.");
  const mimeType = normalizeAudioMimeType(blob.type);
  try {
    const file = await uploadGeminiFile({ apiKey, blob, mimeType, signal, sleepImpl, fetchImpl });
    onLog?.(`녹음(${formatBytes(blob.size)})을 Gemini Files API에 올렸습니다.`, "info");
    return {
      audio: { mimeType: file.mimeType, fileUri: file.uri },
      cleanup: async () => {
        try {
          await deleteGeminiFile({ apiKey, name: file.name, fetchImpl });
        } catch (err) {
          onLog?.(`올린 녹음을 지우지 못했습니다(48시간 뒤 Google이 자동 삭제): ${err.message}`, "warn");
        }
      }
    };
  } catch (err) {
    if (err.name === "AbortError" || /Gemini 키가 올바르지 않습니다/.test(err.message)) throw err;
    onLog?.(`Files API 업로드 실패 → 녹음을 요청에 직접 담아 보냅니다: ${err.message}`, "warn");
    return { audio: await prepareInlineAudio(blob), cleanup: async () => {} };
  }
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
  const models = [...GEMINI_AUTO_MODELS];
  onProgress?.({ step: 2, stepText: `2/2 · 글 생성 점검 중 (${models[0]})...` });
  try {
    const { modelId } = await callGeminiWithFallback({
      apiKey,
      models,
      prompt: 'Reply with JSON: {"ok":true}',
      json: true,
      // 연결 점검은 분당 요청 수를 아끼려고 기다렸다 다시 보내지 않는다(모델마다 한 번씩만).
      retryDelaysMs: [],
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
      nextAction: "잠시 뒤 다시 시도해 주세요. 무료 키는 분당·일일 사용량 한도에 걸렸을 수 있어요."
    };
  }
}
