// Gemini 공식 API(generativelanguage.googleapis.com)를 브라우저에서 직접 부른다.
// 녹음(webm 등)을 WAV로 바꾸지 않고 그대로 인라인으로 보내, 화자를 구분한 대본을 받는다.
import {
  GEMINI_ANALYSIS_MODELS,
  GEMINI_INLINE_LIMIT_BYTES,
  GEMINI_MIN_CALL_GAP_MS,
  GEMINI_THINKING_LEVELS,
  GEMINI_TRANSCRIBE_MODELS
} from "./constants.js";
import { classifyLimitError } from "./model-limits.js";
import { usageOfGenerate } from "./timing.js";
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
export function buildGeminiRequest({ prompt, audio = null, json = true, temperature = 0.3, maxOutputTokens = 0, thinkingLevel = "" }) {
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
  if (thinkingLevel) body.generationConfig.thinkingConfig = { thinkingLevel };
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
  const autoList = [...new Set([...GEMINI_ANALYSIS_MODELS, ...GEMINI_TRANSCRIBE_MODELS])];
  const autoRank = (id) => {
    const i = autoList.indexOf(id);
    return i < 0 ? autoList.length : i;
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

/**
 * 자동이면 작업(task: "transcribe" | "analysis")에 맞는 모델 순서를, 직접 고른 모델이면 그 모델만 쓴다
 * (다른 체급으로 몰래 바꾸지 않는다).
 */
export function geminiModelCandidates({ selectedModel = "auto", customModel = "", task = "analysis" } = {}) {
  if (selectedModel === "__custom__") {
    const custom = String(customModel || "").trim().replace(/^models\//, "");
    if (!custom) throw new Error("직접 입력할 모델 ID를 적어주세요.");
    return [custom];
  }
  if (!selectedModel || selectedModel === "auto") {
    return [...(task === "transcribe" ? GEMINI_TRANSCRIBE_MODELS : GEMINI_ANALYSIS_MODELS)];
  }
  return [selectedModel];
}

async function readError(res) {
  const raw = await res.text();
  let message = raw.slice(0, 260);
  let reason = "";
  let quotaIds = [];
  let retryAfterMs = parseRetryAfter(res.headers?.get?.("retry-after"));
  try {
    const data = JSON.parse(raw);
    message = data?.error?.message || message;
    const details = data?.error?.details || [];
    reason = details.map((d) => d.reason).filter(Boolean).join(",");
    // 429 본문의 QuotaFailure에서 걸린 한도 이름(예: ...PerDayPerProjectPerModel-FreeTier)을 모은다.
    quotaIds = details
      .flatMap((d) => (Array.isArray(d.violations) ? d.violations : []))
      .map((v) => [v.quotaId, v.quotaMetric].filter(Boolean).join(" "))
      .filter(Boolean);
    // 429 본문의 RetryInfo("37s")도 기다릴 시간으로 쓴다.
    const retryInfo = details.find((d) => typeof d.retryDelay === "string");
    if (retryAfterMs == null && retryInfo) retryAfterMs = parseRetryAfter(retryInfo.retryDelay.replace(/s$/, ""));
  } catch {
    // 본문이 JSON이 아니면 앞부분만 쓴다
  }
  const err = new Error(`HTTP ${res.status}: ${message}`);
  err.status = res.status;
  err.reason = reason;
  err.quotaIds = quotaIds;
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

/**
 * 키를 연결하는 순간 모델 목록을 한 번 물어 키가 맞는지 본다(틀린 키를 녹음 뒤에야 알지 않도록).
 * 이 조회는 키가 있는지만 본다: 통과해도 생성 호출 권한·한도까지 보장하지는 않는다(Gemini 문제 해결 문서).
 * "ok" | "invalid"(Google이 키를 거절) | "unknown"(인터넷·서버 문제로 판단 못 함)
 */
export async function checkGeminiKey({ apiKey, fetchImpl = fetch, timeoutMs = 8000 }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${GEMINI_API_ROOT}/models?pageSize=1`, {
      headers: { "x-goog-api-key": apiKey },
      signal: ctrl.signal
    });
    if (res.ok) return "ok";
    // 400(API_KEY_INVALID)·401·403은 이 키로는 쓸 수 없다는 뜻. 429·5xx는 키 문제가 아니다.
    return [400, 401, 403].includes(res.status) ? "invalid" : "unknown";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

export async function geminiGenerate({ apiKey, model, body, signal, fetchImpl = fetch }) {
  const res = await fetchImpl(`${GEMINI_API_ROOT}/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal
  });
  if (!res.ok) throw await readError(res);
  const json = await res.json();
  return { ...extractGeminiText(json), usage: usageOfGenerate(json) };
}

/** 응답이 올 때까지 걸린 시간을 onTiming으로 알린다(실패해도 알리고 다시 던진다, 취소는 알리지 않음). */
async function timedServerCall(onTiming, model, call, now = () => Date.now()) {
  const t0 = now();
  try {
    const res = await call();
    onTiming?.({ kind: "server", model, ms: now() - t0, ok: true, tokens: res?.usage || null });
    return res;
  } catch (err) {
    if (err?.name !== "AbortError") onTiming?.({ kind: "server", model, ms: now() - t0, ok: false, status: err?.status ?? "error" });
    throw err;
  }
}

// 붐빔(5xx)과 분당 한도(429)는 대개 잠깐 뒤 풀리므로 같은 모델로 이 간격을 두고 다시 보낸다.
// 다음 모델이 남아 있으면 첫 간격만큼 한 번만 다시 보내고 넘어간다(붐비는 모델에 오래 매달리지 않게).
// 마지막 모델만 간격을 모두 써서 끈질기게 다시 보낸다.
export const GEMINI_RETRY_DELAYS_MS = [5000, 10000, 30000];
const FAST_RETRY_COUNT = 1;
// 분당 한도는 1분 안에 풀리므로 서버가 그만큼 기다리라고 해도 기다린다. 이보다 길면 다음 모델로 넘어간다.
const MAX_RETRY_WAIT_MS = 65000;
// 다음 모델이 남아 있을 때 서버가 이보다 오래 기다리라고 하면 기다리지 않고 넘어간다.
const FAST_MAX_WAIT_MS = 15000;
// generateContent가 생각 수준 설정을 거부한(400) 모델. 이 탭에서는 그 모델에 설정을 빼고 보낸다.
const thinkingRejected = new Set();

/** 생각 수준 설정을 거부한 오류인지(필드 이름이나 값을 모를 때 400) */
function isThinkingConfigRejection(err) {
  return err.status === 400 && /thinking/i.test(String(err.serverMessage || err.message || ""));
}
const RETRYABLE_STATUSES = [429, 500, 502, 503, 504];

/**
 * 같은 모델을 너무 자주 부르지 않게 호출 사이 간격을 둔다(무료 등급 분당 요청 한도).
 * 모델마다 따로 센다. 탭 하나 안에서만 기억한다.
 */
export function createCallPacer({ minGapMs = GEMINI_MIN_CALL_GAP_MS, now = () => Date.now() } = {}) {
  const last = new Map();
  return {
    async wait(model, { signal, sleepImpl = sleep, onWait } = {}) {
      const prev = last.get(model);
      const gap = prev === undefined ? 0 : prev + minGapMs - now();
      if (gap > 0) {
        onWait?.(gap);
        await sleepImpl(gap, signal);
      }
      last.set(model, now());
    }
  };
}

const defaultPacer = createCallPacer();

/** 테스트용: 생각 수준을 거부한 모델 기억을 지운다. */
export function resetThinkingRejections() {
  thinkingRejected.clear();
}

/**
 * 후보 모델을 차례로 시도한다.
 * - 붐비거나 분당 한도(429·5xx)면 같은 모델로 기다렸다 다시 보낸다. 다음 모델이 있으면 한 번만, 마지막 모델은 끝까지.
 * - 생각 수준(thinkingLevels)을 정해 둔 모델은 그 수준으로 보내고, 거부(400)하면 설정을 빼고 다시 보낸다.
 * - 하루 한도(429 PerDay)나 없는 모델(404)이면 skipMemory에 기억하고 바로 다음 모델로 넘어간다.
 * - 키·요청 자체의 문제는 바로 알린다.
 * 돌려주는 값: { modelId, text, finishReason }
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
  skipMemory = null,
  pacer = defaultPacer,
  retryDelaysMs = GEMINI_RETRY_DELAYS_MS,
  thinkingLevels = GEMINI_THINKING_LEVELS,
  // 시간 기록: { kind: server | retryWait | pacerWait, model, ms, ok, status, tokens }
  onTiming = null,
  sleepImpl = sleep,
  fetchImpl = fetch
}) {
  if (!apiKey) throw new Error("Gemini 키를 먼저 넣어 주세요.");
  const bodyFor = (model) =>
    buildGeminiRequest({ prompt, audio, json, maxOutputTokens, thinkingLevel: thinkingRejected.has(model) ? "" : thinkingLevels?.[model] || "" });
  const errors = [];
  const usable = skipMemory ? skipMemory.filter(models) : [...models];
  for (const skipped of models.filter((m) => !usable.includes(m))) {
    const memo = skipMemory.get(skipped);
    errors.push(`${skipped}: ${memo?.reason === "daily" ? "오늘 무료 한도를 다 씀" : "이 키로 쓸 수 없는 모델"} (건너뜀)`);
  }
  for (const [i, model] of usable.entries()) {
    const isLast = i === usable.length - 1;
    // 다음 모델이 남아 있으면 짧게 한 번만 다시 보낸다.
    const delays = isLast ? retryDelaysMs : retryDelaysMs.slice(0, FAST_RETRY_COUNT);
    const maxWait = isLast ? MAX_RETRY_WAIT_MS : FAST_MAX_WAIT_MS;
    for (let attempt = 0; ; attempt++) {
      const body = bodyFor(model);
      try {
        await pacer?.wait(model, {
          signal,
          sleepImpl,
          onWait: (ms) => {
            onLog?.(`${model}: 분당 한도를 넘지 않게 ${Math.ceil(ms / 1000)}초 기다립니다.`, "info");
            onTiming?.({ kind: "pacerWait", model, ms });
          }
        });
        const { text, finishReason } = await timedServerCall(onTiming, model, () => geminiGenerate({ apiKey, model, body, signal, fetchImpl }));
        if (finishReason === "MAX_TOKENS") onLog?.(`${model}: 응답이 길이 한도에서 잘렸습니다.`, "warn");
        onModelUsed?.(model);
        return { modelId: model, text, finishReason };
      } catch (rawErr) {
        const err = friendlyGeminiError(rawErr);
        if (err.name === "AbortError" || err !== rawErr) throw err;
        // 생각 수준 설정을 받지 않으면 설정을 빼고 같은 모델로 바로 다시 보낸다(재시도 횟수에 넣지 않음).
        if (body.generationConfig.thinkingConfig && isThinkingConfigRejection(err)) {
          thinkingRejected.add(model);
          onLog?.(`${model}: 생각 수준 설정을 받지 않아 설정 없이 다시 보냅니다 (${describeHttpError(err)})`, "warn");
          attempt--;
          continue;
        }
        const limit = skipMemory ? skipMemory.remember(model, err) : classifyLimitError(err);
        if (limit) {
          errors.push(`${model}: ${describeHttpError(err)}`);
          const why = limit === "daily" ? "오늘 무료 한도를 다 써서 태평양 자정까지 건너뜀" : "이 키로 쓸 수 없는 모델이라 앞으로 건너뜀";
          onLog?.(`${model}: ${why}${isLast ? "" : " → 다음 모델로"}`, "warn");
          break;
        }
        if (RETRYABLE_STATUSES.includes(err.status) && attempt < delays.length) {
          const wait = Math.max(delays[attempt], err.retryAfterMs ?? 0);
          if (wait <= maxWait) {
            onLog?.(
              `${model} 실패(${describeHttpError(err)}) → ${Math.round(wait / 1000)}초 뒤 같은 모델로 다시 시도 (${attempt + 1}/${delays.length})`,
              "warn"
            );
            await sleepImpl(wait, signal);
            onTiming?.({ kind: "retryWait", model, ms: wait });
            continue;
          }
        }
        if (RETRYABLE_STATUSES.includes(err.status)) {
          errors.push(`${model}: ${describeHttpError(err)}`);
          onLog?.(`${model} 실패(${describeHttpError(err)})${isLast ? "" : " → 다음 모델로 시도"}`, "warn");
          break;
        }
        throw err;
      }
    }
  }
  const release = skipMemory?.earliestRelease(models);
  const err = new Error(
    skipMemory && skipMemory.filter(models).length === 0 && release
      ? `오늘 쓸 수 있는 무료 한도를 모두 썼어요. ${new Date(release).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" })}에 다시 풀려요.\n- ${errors.join("\n- ")}`
      : `Gemini 모델 호출에 모두 실패했습니다.\n- ${errors.join("\n- ")}`
  );
  err.allModelsFailed = true;
  throw err;
}

/** 녹음 Blob을 인라인으로 보낼 수 있는 형태로 바꾼다. 너무 크면 이유를 담아 던진다. */
export async function prepareInlineAudio(blob) {
  if (!blob || blob.size < 1024) throw new Error("보낼 녹음이 비어 있습니다.");
  if (blob.size > GEMINI_INLINE_LIMIT_BYTES) {
    const err = new Error(
      `녹음(${formatBytes(blob.size)})이 한 번에 보낼 수 있는 크기(${formatBytes(GEMINI_INLINE_LIMIT_BYTES)}, 약 75분)를 넘습니다. ` +
        "조각으로 나눠 보내야 합니다."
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
export async function prepareGeminiAudio({ apiKey, blob, signal, onLog, onTiming = null, sleepImpl = sleep, fetchImpl = fetch }) {
  if (!blob || blob.size < 1024) throw new Error("보낼 녹음이 비어 있습니다.");
  const mimeType = normalizeAudioMimeType(blob.type);
  const t0 = Date.now();
  try {
    const file = await uploadGeminiFile({ apiKey, blob, mimeType, signal, sleepImpl, fetchImpl });
    onTiming?.({ kind: "upload", ms: Date.now() - t0, ok: true });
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
    onTiming?.({ kind: "upload", ms: Date.now() - t0, ok: false });
    onLog?.(`Files API 업로드 실패 → 녹음을 요청에 직접 담아 보냅니다: ${err.message}`, "warn");
    return { audio: await prepareInlineAudio(blob), cleanup: async () => {} };
  }
}
