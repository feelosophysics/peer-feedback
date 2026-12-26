import { GEMINI_HOST, MAX_PAUSE_MS, MAX_RECORDING_SEC, RECORDING_CAP_WARN_SEC } from "./constants.js";

/** 녹음한 시간(초)이 상한에 얼마나 가까운가: ok | warn(끝나기 직전) | stop(상한에 닿음) */
export function recordingCapPhase(sec, { maxSec = MAX_RECORDING_SEC, warnSec = RECORDING_CAP_WARN_SEC } = {}) {
  if (sec >= maxSec) return "stop";
  if (sec >= maxSec - warnSec) return "warn";
  return "ok";
}

export function generateId(prefix = "id") {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDuration(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = String(Math.floor(s / 3600)).padStart(2, "0");
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const rem = String(s % 60).padStart(2, "0");
  return `${h}:${m}:${rem}`;
}

export function formatMMSS(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = String(Math.floor(s / 60)).padStart(2, "0");
  const rem = String(s % 60).padStart(2, "0");
  return `${m}:${rem}`;
}

export function nowTimeStr() {
  return new Date().toTimeString().slice(0, 8);
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 주소가 Gemini 공식 API(generativelanguage.googleapis.com)면 true. 이때는 Gemini 고유 API로 부른다. */
export function isGeminiBaseUrl(baseUrl) {
  try {
    const raw = String(baseUrl || "").trim();
    if (!raw) return false;
    return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase() === GEMINI_HOST;
  } catch {
    return false;
  }
}

export function normalizeAudioMimeType(mime) {
  const base = String(mime || "").split(";")[0].trim().toLowerCase();
  if (!base) return "audio/webm";
  if (base === "audio/x-m4a" || base === "audio/m4a") return "audio/mp4";
  if (base === "audio/x-wav") return "audio/wav";
  return base;
}

export function isNetworkOrCorsError(err) {
  if (!err) return false;
  if (err instanceof TypeError) return true;
  return /Failed to fetch|Load failed|NetworkError|CORS/i.test(err.message || "");
}

export function parseModelJson(rawText) {
  let cleaned = String(rawText || "").trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch (firstErr) {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    }
    throw firstErr;
  }
}

/**
 * JSON 전체를 읽지 못했을 때(응답이 길이 한도에서 잘린 경우 등) 맨 앞의 초안만이라도 건진다.
 * 초안 형식: "drafts": [{ "from": "화자1", "to": "화자2", "text": "..." }, ...]. 하나도 없으면 null.
 */
export function salvageDraftsFromText(rawText) {
  const text = String(rawText || "");
  const re = /"from"\s*:\s*"([^"]*)"\s*,\s*"to"\s*:\s*"([^"]*)"\s*,\s*"text"\s*:\s*("(?:\\.|[^"\\])*")/g;
  const drafts = [];
  for (const m of text.matchAll(re)) {
    try {
      drafts.push({ from: m[1], to: m[2], text: JSON.parse(m[3]) });
    } catch {
      // 문자열이 끝나기 전에 잘렸으면 그 초안은 버린다
    }
  }
  return drafts.length ? { drafts, salvaged: true } : null;
}

/**
 * 모델의 답에 초안이 온전히 들어 있는지 본다. 여러 모델에 함께 보낼 때, 먼저 끝났어도 모자란 답이면 다른 모델을 기다리게 한다.
 * need: 있어야 하는 초안 수. 돌려주는 값: { ok, score } — score는 건질 수 있는 초안 수(0이면 쓸 수 없는 답)
 */
export function gradeDraftAnswer({ text, finishReason } = {}, { need = 2 } = {}) {
  let parsed = null;
  try {
    parsed = parseModelJson(text);
  } catch {
    // 아래에서 온전히 끝난 초안만 센다
  }
  // 길이 한도에서 잘린 답은 초안을 건지는 쪽(salvageDraftsFromText)과 같은 방법으로 센다.
  const whole = Array.isArray(parsed?.drafts) && finishReason !== "MAX_TOKENS";
  const drafts = whole ? parsed.drafts : salvageDraftsFromText(text)?.drafts || [];
  const texts = new Set(drafts.map((d) => sanitizeDraftText(d?.text)).filter(Boolean));
  return { ok: whole && texts.size >= need, score: texts.size };
}

export const CRITERIA_KEYS = ["specific", "constructive", "technical"];

/**
 * 초안 점검(세 기준을 채우는 문장의 첫머리)을 초안 순서대로 맞춘다.
 * 모델이 점검을 주지 않았으면(응답이 잘렸거나 예전 결과) null: 화면은 "없음"이 아니라 "표시 못 함"으로 보여 준다.
 * drafts: normalizeDrafts 결과 · 돌려줌: [{ specific: [첫머리…], constructive, technical }] (초안과 같은 순서)
 */
export function normalizeCriteria(rawCriteria, drafts = []) {
  if (!Array.isArray(rawCriteria)) return null;
  const label = (v) => String(v || "").replace(/^(?:speaker|화자)\s*(\d+)$/i, "화자$1").trim();
  const clean = (list) =>
    (Array.isArray(list) ? list : [])
      .map((x) => String(x || "").replace(/(?:…|\.\.\.)+\s*$/u, "").replace(/^["“”']+|["“”']+$/g, "").trim())
      .filter((x) => x.length >= 4);
  return drafts.map((d, i) => {
    const raw = rawCriteria.find((c) => label(c?.from) === d.from && label(c?.to) === d.to) || rawCriteria[i] || {};
    return Object.fromEntries(CRITERIA_KEYS.map((k) => [k, clean(raw[k])]));
  });
}

/** 첫머리가 지금 초안에 그대로 있으면 그 문장을, 없으면 null(사용자가 고쳐 사라진 문장). 공백 차이는 무시한다. */
export function sentenceForPrefix(draftText, prefix) {
  const text = String(draftText || "");
  const squash = (s) => s.replace(/\s+/g, "");
  const want = squash(String(prefix || ""));
  if (!want) return null;
  // 줄과 문장 단위로 나눠, 공백을 뺀 문장이 첫머리로 시작하는 것을 찾는다.
  const sentences = text.split(/\n+/).flatMap((line) => line.replace(/^\s*-\s*/, "").split(/(?<=[.!?。])\s+/)).map((s) => s.trim()).filter(Boolean);
  return sentences.find((s) => squash(s).startsWith(want)) || sentences.find((s) => squash(s).includes(want)) || null;
}

/**
 * 모델이 준 초안을 화자 쌍마다 하나로 맞춘다. 두 사람이면 a→b, b→a 순서로 두 개를 돌려준다(없는 쪽은 빈 글).
 * speakers: 대본에 나온 화자 라벨(앞의 두 사람만 씀)
 */
export function normalizeDrafts(rawDrafts, speakers = []) {
  const list = (Array.isArray(rawDrafts) ? rawDrafts : []).map((d) => ({
    from: String(d?.from || "").replace(/^(?:speaker|화자)\s*(\d+)$/i, "화자$1").trim(),
    to: String(d?.to || "").replace(/^(?:speaker|화자)\s*(\d+)$/i, "화자$1").trim(),
    text: sanitizeDraftText(d?.text)
  }));
  const [a, b] = speakers.length >= 2 ? speakers : ["화자1", "화자2"];
  const is = (d, from, to) => d?.from === from && d?.to === to;
  const find = (from, to) => list.find((d) => is(d, from, to))?.text || "";
  // 방향이 맞는 초안이 없으면 순서로 맞추되, 반대 방향이라고 적힌 초안은 가져오지 않는다.
  return [
    { from: a, to: b, text: find(a, b) || (is(list[0], b, a) ? "" : list[0]?.text || "") },
    { from: b, to: a, text: find(b, a) || (list[1] && !is(list[1], a, b) && list[1].text !== list[0]?.text ? list[1].text : "") }
  ];
}

/**
 * 다시 쓰기 응답을 지금 초안에 반영한다. 방향(from → to)이 맞는 새 글이 있는 초안만 바꾸고, 빠졌거나 빈 글이면 지금 글을 그대로 둔다
 * (모델이 초안을 하나만 돌려주거나 빠뜨려도 다른 초안을 덮어쓰거나 비우지 않게).
 * 응답에 방향 표시가 하나도 없고 개수가 같을 때만 순서대로 맞춘다.
 * current: [{ from, to, text }] · 돌려줌: { drafts: 같은 순서의 새 초안, received: 새 글을 받은 초안 수 }
 */
export function mergeRefinedDrafts(rawDrafts, current = []) {
  const label = (v) => String(v || "").replace(/^(?:speaker|화자)\s*(\d+)$/i, "화자$1").trim();
  const list = (Array.isArray(rawDrafts) ? rawDrafts : []).map((d) => ({ from: label(d?.from), to: label(d?.to), text: sanitizeDraftText(d?.text) }));
  const labeled = list.some((d) => d.from || d.to);
  let received = 0;
  const drafts = current.map((cur, i) => {
    const hit = labeled ? list.find((d) => d.from === cur.from && d.to === cur.to) : list.length === current.length ? list[i] : null;
    if (!hit?.text) return { ...cur };
    received += 1;
    return { ...cur, text: hit.text };
  });
  return { drafts, received };
}

/** 일시정지가 상한(maxMs)만큼 이어졌는가. pausedAt: 일시정지한 시각(ms), 일시정지 중이 아니면 null */
export function pauseOverLimit(pausedAt, now = Date.now(), maxMs = MAX_PAUSE_MS) {
  return Number.isFinite(pausedAt) && now - pausedAt >= maxMs;
}

/**
 * 피드백 입력란은 마크다운을 렌더링하지 않으므로 남은 서식 기호를 걷어낸다.
 * "- " 목록과 빈 줄은 그대로 두고, *·• 목록 기호는 "- "로 맞춘다.
 */
export function sanitizeDraftText(raw) {
  return String(raw || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^([ \t]*)[*•][ \t]+/gm, "$1- ")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
