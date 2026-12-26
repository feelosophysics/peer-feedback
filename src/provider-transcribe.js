// Gemini 받아적기 전용 모델(gemini-transcribe-1)을 Interactions API로 부른다.
// 일반 Gemini(generateContent)와 달리 프롬프트 없이 음성만 보내고, 단어마다 화자(spk:N)와 시작·끝 시각을 받는다.
import {
  GEMINI_INLINE_LIMIT_BYTES,
  SEGMENT_OVERLAP_SECONDS,
  TRANSCRIBE_COOLDOWN_MS,
  TRANSCRIBE_MIN_CALL_GAP_MS,
  TRANSCRIBE_MODEL,
  TRANSCRIBE_RETRY_DELAYS_MS
} from "./constants.js";
import { classifyLimitError } from "./model-limits.js";
import { createCallPacer, deleteGeminiFile, uploadGeminiFile } from "./provider-gemini.js";
import { formatLabeledLine } from "./transcript.js";
import { usageOfInteraction } from "./timing.js";
import { formatBytes, isNetworkOrCorsError, normalizeAudioMimeType } from "./utils.js";

export const INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const POLL_INTERVAL_MS = 3000;
const POLL_TIMEOUT_MS = 10 * 60 * 1000;
// 맞춤 어휘는 요청당 1,000개까지 받는다.
const MAX_VOCABULARY = 1000;

/** 미션 용어와 다른 표기를 맞춤 어휘 목록으로 만든다(중복 제거). */
export function missionVocabulary(mission) {
  const out = [];
  for (const t of mission?.terms || []) {
    for (const word of [t.term, ...(t.variants || [])]) {
      const w = String(word || "").trim();
      if (w && !out.includes(w)) out.push(w);
    }
  }
  return out.slice(0, MAX_VOCABULARY);
}

/** 화자 분리와 단어 시각을 켠 받아적기 요청 본문. audio: { mimeType, base64 } 또는 { mimeType, fileUri } */
export function buildTranscribeRequest({ audio, vocabulary = [], languageCodes = ["ko-KR"] }) {
  const input = audio.fileUri
    ? { type: "audio", uri: audio.fileUri, mime_type: audio.mimeType }
    : { type: "audio", data: audio.base64, mime_type: audio.mimeType };
  const transcription_config = {
    mode: { type: "verbatim", diarization_mode: "speaker", timestamp_granularities: ["word"] }
  };
  if (languageCodes.length) transcription_config.language_codes = languageCodes;
  if (vocabulary.length) transcription_config.custom_vocabulary = vocabulary;
  return { model: TRANSCRIBE_MODEL, input: [input], generation_config: { transcription_config } };
}

/** "1.250s" → 1.25 */
export function parseOffset(value) {
  if (value == null) return null;
  const n = Number.parseFloat(String(value).replace(/s$/, ""));
  return Number.isFinite(n) ? n : null;
}

/**
 * 응답에서 단어 목록을 꺼낸다: [{ text, speaker: "spk:0", start, end }]
 * start_index·end_index는 UTF-8 바이트 위치라 바이트로 잘라야 한글이 깨지지 않는다.
 */
export function extractTranscribeWords(response) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const words = [];
  for (const step of response?.steps || []) {
    for (const c of step.content || []) {
      if (c.type !== "text") continue;
      const bytes = enc.encode(c.text || "");
      for (const a of c.annotations || []) {
        if (a.type !== "word_info") continue;
        const sliced =
          Number.isInteger(a.start_index) && Number.isInteger(a.end_index)
            ? dec.decode(bytes.subarray(a.start_index, a.end_index))
            : null;
        const text = String(sliced ?? a.text ?? "").trim();
        if (!text) continue;
        words.push({ text, speaker: String(a.speaker ?? ""), start: parseOffset(a.start_offset), end: parseOffset(a.end_offset) });
      }
    }
  }
  return words;
}

/**
 * 화자가 셋 이상일 때, 몇 단어만 말한 화자(앞쪽 잡음, 한 사람이 잠깐 다르게 들린 경우)를 바로 앞(없으면 뒤) 화자에 붙인다.
 * 그래야 1:1 대화가 두 사람으로 유지되어 조각 사이 라벨 잇기와 초안 두 개가 흔들리지 않는다.
 * 돌려주는 값: { words, merged: 붙인 화자 수 }
 */
export function absorbMinorSpeakers(words, { minWords = 6, minShare = 0.015 } = {}) {
  const counts = new Map();
  for (const w of words) counts.set(w.speaker, (counts.get(w.speaker) || 0) + 1);
  if (counts.size <= 2) return { words, merged: 0 };
  const limit = Math.max(minWords, Math.ceil(words.length * minShare));
  const minor = new Set([...counts].filter(([, n]) => n < limit).map(([spk]) => spk));
  // 모두 작은 화자면(아주 짧은 조각) 건드리지 않는다.
  if (minor.size === 0 || minor.size === counts.size) return { words, merged: 0 };
  const major = words.map((w) => (minor.has(w.speaker) ? null : w.speaker));
  const out = words.map((w, i) => {
    if (!minor.has(w.speaker)) return w;
    for (let k = i - 1; k >= 0; k--) if (major[k]) return { ...w, speaker: major[k] };
    for (let k = i + 1; k < words.length; k++) if (major[k]) return { ...w, speaker: major[k] };
    return w;
  });
  return { words: out, merged: minor.size };
}

/**
 * 단어를 대본 줄로 묶는다. 같은 화자가 이어 말한 단어가 한 줄이다.
 * 화자 이름은 이 조각에서 처음 말한 순서대로 화자1, 화자2…로 바꾼다(조각 사이는 chunking.js가 잇는다).
 * 줄마다 words(시각 있는 단어)를 담아 조각 잇기에 쓴다.
 */
export function wordsToEntries(words) {
  const names = new Map();
  const nameOf = (spk) => {
    if (!names.has(spk)) names.set(spk, `화자${names.size + 1}`);
    return names.get(spk);
  };
  const entries = [];
  for (const w of words) {
    const speaker = nameOf(w.speaker || "spk:?");
    const last = entries[entries.length - 1];
    const word = { text: w.text, start: w.start, end: w.end ?? w.start };
    if (last && last.speaker === speaker) {
      last.words.push(word);
      if (Number.isFinite(word.end)) last.end = word.end;
    } else {
      entries.push({ speaker, start: w.start, end: word.end, words: [word] });
    }
  }
  return entries.map((e) => ({ ...e, text: e.words.map((w) => w.text).join(" ") }));
}

/**
 * 작업 백업을 작게 유지하려고, 조각 잇기에 쓰는 앞뒤 구간(windowSec)에 걸친 줄만 단어 시각을 남긴다.
 * 시각은 조각 시작 기준이다.
 */
export function trimEntryWords(entries, windowSec) {
  if (entries.length === 0) return entries;
  const lastEnd = Math.max(...entries.map((e) => (Number.isFinite(e.end) ? e.end : 0)));
  return entries.map((e) => {
    const nearHead = Number.isFinite(e.start) && e.start <= windowSec;
    const nearTail = Number.isFinite(e.end) && e.end >= lastEnd - windowSec;
    if (nearHead || nearTail) return e;
    const { words, ...rest } = e;
    return rest;
  });
}

async function readInteractionsError(res) {
  const raw = await res.text();
  let message = raw.slice(0, 260);
  let quotaIds = [];
  let reason = "";
  try {
    const parsed = JSON.parse(raw);
    // 이 API는 오류를 [{ error }]처럼 배열에 담아 보내기도 한다(브라우저에서 확인).
    const data = Array.isArray(parsed) ? parsed[0] : parsed;
    message = data?.error?.message || message;
    const details = data?.error?.details || [];
    reason = details.map((d) => d.reason).filter(Boolean).join(",");
    quotaIds = details
      .flatMap((d) => (Array.isArray(d.violations) ? d.violations : []))
      .map((v) => [v.quotaId, v.quotaMetric].filter(Boolean).join(" "))
      .filter(Boolean);
  } catch {
    // 본문이 JSON이 아니면 앞부분만 쓴다
  }
  // Interactions API 오류에는 한도 상세가 없을 수 있어, 메시지에 하루 한도가 보이면 그것도 한도 이름으로 본다.
  if (quotaIds.length === 0 && /per[\s_-]*day|daily/i.test(message)) quotaIds = [message];
  const err = new Error(`HTTP ${res.status}: ${message}`);
  err.status = res.status;
  err.reason = reason;
  err.quotaIds = quotaIds;
  err.serverMessage = message;
  return err;
}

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

/**
 * 요청 한 번을 보내고, 처리 중으로 돌아오면 끝날 때까지 확인한다. 돌려주는 값: 완료된 응답 JSON
 * 실패하면 status가 붙은 오류를 던진다(재시도·건너뛰기는 부르는 쪽이 정한다).
 * 번호(id)를 받은 요청은 성공·실패·취소 어느 쪽으로 끝나도 Google 서버에서 지운다.
 * 첫 응답이 오기 전에 취소하면 번호를 몰라 지울 수 없다.
 */
export async function postTranscribe({ apiKey, body, signal, onLog, sleepImpl = sleep, fetchImpl = fetch }) {
  const res = await fetchImpl(INTERACTIONS_URL, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal
  });
  if (!res.ok) throw await readInteractionsError(res);
  let json = await res.json();
  const id = json?.id;
  if (id) openInteractions.set(id, apiKey);
  try {
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    while (["in_progress", "requires_continuation"].includes(json?.status) && id) {
      if (Date.now() > deadline) throw new Error("받아적기 처리가 너무 오래 걸립니다.");
      await sleepImpl(POLL_INTERVAL_MS, signal);
      const poll = await fetchImpl(interactionUrl(id), { headers: { "x-goog-api-key": apiKey }, signal });
      if (!poll.ok) throw await readInteractionsError(poll);
      json = await poll.json();
    }
    if (json?.status && json.status !== "completed") {
      throw new Error(`받아적기가 끝나지 않았습니다 (상태: ${json.status}).`);
    }
    return json;
  } finally {
    // Interactions API는 요청·응답을 기본으로 서버에 보관한다(무료 등급 1일, 유료 55일).
    // 처리 중 상태를 다시 조회해야 해서 보관을 끌 수 없으므로, 끝나는 대로 지운다(기다리지 않고, 실패해도 결과에는 영향 없음).
    if (id) {
      openInteractions.delete(id);
      deleteInteraction({ apiKey, id, onLog, fetchImpl });
    }
  }
}

const openInteractions = new Map(); // 아직 끝나지 않은 요청 번호 → 키

/** 처리 중에 탭을 닫거나 새로고침할 때: 끝나지 않은 요청의 기록을 지운다(다시 열면 그 조각은 새로 보낸다). */
export function deleteOpenInteractions({ fetchImpl = fetch } = {}) {
  for (const [id, apiKey] of openInteractions) deleteInteraction({ apiKey, id, fetchImpl });
  openInteractions.clear();
}

const interactionUrl = (id) => `${INTERACTIONS_URL}/${String(id).replace(/^interactions\//, "")}`;

/** signal을 넘기지 않고 keepalive로 보낸다: 요청을 취소하거나 페이지를 떠나도 지우기 요청은 끝까지 가야 한다. */
async function deleteInteraction({ apiKey, id, onLog, fetchImpl }) {
  try {
    const res = await fetchImpl(interactionUrl(id), { method: "DELETE", headers: { "x-goog-api-key": apiKey }, keepalive: true });
    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    onLog?.(`Google 서버에 남은 받아적기 기록을 지우지 못했습니다(무료 등급은 1일 뒤 자동 삭제): ${err.message}`, "warn");
  }
}

/** 받아적기 모델이 받는 형식 이름으로 바꾼다. 지원 목록에 audio/mp4가 없어 m4a로 보낸다(Safari 녹음). */
export function transcribeMimeOf(blobType) {
  const mime = normalizeAudioMimeType(blobType);
  return mime === "audio/mp4" ? "audio/m4a" : mime;
}

/** 녹음 Blob을 요청에 담을 형태로 바꾼다. 인라인 한도를 넘으면 null(부르는 쪽이 Files API로 올린다). */
export async function inlineAudioOf(blob) {
  if (!blob || blob.size < 1024) throw new Error("보낼 녹음이 비어 있습니다.");
  if (blob.size > GEMINI_INLINE_LIMIT_BYTES) return null;
  return { mimeType: transcribeMimeOf(blob.type), base64: await base64Of(blob) };
}

/** Blob 바이트를 base64 글로 바꾼다(한꺼번에 String.fromCharCode에 넘기면 인자 수 한도에 걸려 나눠 바꾼다). */
async function base64Of(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const RETRYABLE_STATUSES = [429, 500, 502, 503, 504];
const defaultPacer = createCallPacer({ minGapMs: TRANSCRIBE_MIN_CALL_GAP_MS });
// 붐빔·연결 문제로 다 실패하면 이 시각까지는 전용 모델을 부르지 않는다(탭 하나 안에서만).
let cooldownUntil = 0;

/** 테스트용: 쉬는 시간 기억을 지운다. */
export function resetTranscribeCooldown() {
  cooldownUntil = 0;
}

/**
 * 받아적기 전용 모델로 조각 하나를 받아적는다. 쓸 수 없으면 null을 돌려줘 부르는 쪽이 일반 모델로 받아적게 한다.
 * - 붐빔(503)·분당 한도(429)는 같은 모델로 기다렸다 다시 보낸다.
 * - 하루 한도는 skipMemory에 기억해 태평양 자정까지 건너뛴다.
 * - 그 밖의 실패(형식 거부·연결 문제 등)는 기록만 남기고 null.
 * 돌려주는 값: { modelId, text, entries } | null — entries에는 조각 앞뒤 구간에만 단어 시각(words)이 남는다.
 * 정상으로 답했는데 말이 하나도 없으면 { ..., entries: [], silent: true }: 부르는 쪽이 일반 모델로 한 번 더 확인한다.
 */
export async function transcribeWithDedicatedModel({
  apiKey,
  blob,
  mission = null,
  signal,
  onLog,
  onModelUsed,
  skipMemory = null,
  pacer = defaultPacer,
  retryDelaysMs = TRANSCRIBE_RETRY_DELAYS_MS,
  sleepImpl = sleep,
  fetchImpl = fetch,
  now = () => Date.now(),
  // false면 쉬는 시간을 읽지도 걸지도 않는다(녹음 중 미리 받아적기의 실패가 녹음 뒤 받아적기를 막지 않게).
  useCooldown = true,
  // 시간 기록: { kind: server | retryWait | pacerWait | upload, model, ms, ok, status, tokens }
  onTiming = null
}) {
  const M = TRANSCRIBE_MODEL;
  if (skipMemory?.isSkipped(TRANSCRIBE_MODEL)) {
    onLog?.(`${TRANSCRIBE_MODEL}: 오늘 무료 한도를 다 써서 일반 모델로 받아적습니다.`, "info");
    return null;
  }
  if (useCooldown && now() < cooldownUntil) {
    onLog?.(`${TRANSCRIBE_MODEL}: 조금 전 계속 실패해서 잠시 일반 모델로 받아적습니다.`, "info");
    return null;
  }

  let audio;
  let cleanup = async () => {};
  try {
    audio = await inlineAudioOf(blob);
    if (!audio) {
      // 불러온 파일 조각(WAV)은 커서 Files API에 올려 주소로 보낸다.
      const mimeType = transcribeMimeOf(blob.type);
      const t0 = now();
      const file = await uploadGeminiFile({ apiKey, blob, mimeType, signal, fetchImpl });
      onTiming?.({ kind: "upload", model: M, ms: now() - t0, ok: true });
      onLog?.(`녹음(${formatBytes(blob.size)})을 Gemini Files API에 올렸습니다.`, "info");
      audio = { mimeType, fileUri: file.uri };
      cleanup = async () => {
        try {
          await deleteGeminiFile({ apiKey, name: file.name, fetchImpl });
        } catch (err) {
          onLog?.(`올린 녹음을 지우지 못했습니다(48시간 뒤 Google이 자동 삭제): ${err.message}`, "warn");
        }
      };
    }
  } catch (err) {
    if (err.name === "AbortError") throw err;
    onLog?.(`${TRANSCRIBE_MODEL}: 녹음을 보낼 준비를 못 해 일반 모델로 받아적습니다 (${err.message})`, "warn");
    return null;
  }

  const body = buildTranscribeRequest({ audio, vocabulary: missionVocabulary(mission) });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await pacer?.wait(TRANSCRIBE_MODEL, { signal, sleepImpl, onWait: (ms) => onTiming?.({ kind: "pacerWait", model: M, ms }) });
        // 처리 중이면 끝날 때까지 확인하는 시간도 서버 응답에 넣는다.
        const t0 = now();
        let json;
        try {
          json = await postTranscribe({ apiKey, body, signal, onLog, sleepImpl, fetchImpl });
        } catch (err) {
          if (err.name !== "AbortError") onTiming?.({ kind: "server", model: M, ms: now() - t0, ok: false, status: err.status ?? "error" });
          throw err;
        }
        onTiming?.({ kind: "server", model: M, ms: now() - t0, ok: true, tokens: usageOfInteraction(json) });
        const raw = extractTranscribeWords(json);
        if (raw.length === 0) {
          return { modelId: TRANSCRIBE_MODEL, text: "", entries: [], silent: true };
        }
        // 팀 미션은 짧게 말한 팀원도 실제 사람이라 옆 화자에 붙이지 않는다.
        const { words, merged } = mission?.team ? { words: raw, merged: 0 } : absorbMinorSpeakers(raw);
        if (merged > 0) onLog?.(`몇 단어만 말한 화자 ${merged}명을 앞뒤 화자에 붙였습니다.`, "info");
        const entries = wordsToEntries(words);
        onModelUsed?.(TRANSCRIBE_MODEL);
        return {
          modelId: TRANSCRIBE_MODEL,
          text: entries.map(formatLabeledLine).join("\n"),
          entries: trimEntryWords(entries, SEGMENT_OVERLAP_SECONDS + 10)
        };
      } catch (err) {
        if (err.name === "AbortError") throw err;
        // 키가 틀렸으면 일반 모델도 실패하므로 바로 알린다.
        if (err.reason?.includes("API_KEY_INVALID")) {
          throw new Error("Gemini 키가 올바르지 않습니다. Google AI Studio에서 받은 키인지 확인해 주세요.");
        }
        const why = err.status ? `HTTP ${err.status} · ${String(err.serverMessage || "").slice(0, 120)}` : err.message;
        // 하루 한도만 기억한다. 404는 주소 실수일 수도 있어 계속 건너뛰지 않고 이번에만 넘긴다.
        if (classifyLimitError(err) === "daily") {
          skipMemory?.remember(TRANSCRIBE_MODEL, err);
          onLog?.(`${TRANSCRIBE_MODEL}: 오늘 무료 한도를 다 써서 태평양 자정까지 일반 모델로 받아적습니다.`, "warn");
          return null;
        }
        if (RETRYABLE_STATUSES.includes(err.status) && attempt < retryDelaysMs.length) {
          const wait = retryDelaysMs[attempt];
          onLog?.(`${TRANSCRIBE_MODEL} 실패(${why}) → ${Math.round(wait / 1000)}초 뒤 다시 시도 (${attempt + 1}/${retryDelaysMs.length})`, "warn");
          await sleepImpl(wait, signal);
          onTiming?.({ kind: "retryWait", model: M, ms: wait });
          continue;
        }
        if (useCooldown && (RETRYABLE_STATUSES.includes(err.status) || isNetworkOrCorsError(err))) cooldownUntil = now() + TRANSCRIBE_COOLDOWN_MS;
        onLog?.(`${TRANSCRIBE_MODEL} 실패(${why}) → ${useCooldown ? "일반 모델로 받아적습니다" : "녹음을 끝낸 뒤 다시 받아적습니다"}.`, "warn");
        return null;
      }
    }
  } finally {
    await cleanup();
  }
}
