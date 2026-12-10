import { GATEWAY_MODEL_CATALOG, GEMINI_HOST } from "./constants.js";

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

export function normalizeGatewayBaseUrl(raw) {
  let val = String(raw || "").trim();
  if (!val) return "";
  if (!/^https?:\/\//i.test(val)) {
    val = `https://${val}`;
  }
  val = val.replace(/\/+$/, "");
  // Gemini의 OpenAI 호환 주소: 끝점까지 붙여 넣었으면 떼고, 호스트만 넣었으면 .../v1beta/openai로 채운다.
  val = val.replace(/(\/openai)\/(?:chat\/completions|models)$/i, "$1");
  if (/^https:\/\/generativelanguage\.googleapis\.com$/i.test(val)) {
    return `${val}/v1beta/openai`;
  }
  val = val.replace(/\/v1\/(?:chat\/completions|messages|models)$/i, "");
  val = val.replace(/\/v1$/i, "");
  val = val.replace(/\/+$/, "");
  return val;
}

/** 주소가 Gemini 공식 API(generativelanguage.googleapis.com)면 true. 이때는 Gemini 고유 API로 부른다. */
export function isGeminiBaseUrl(baseUrl) {
  try {
    return new URL(normalizeGatewayBaseUrl(baseUrl)).hostname.toLowerCase() === GEMINI_HOST;
  } catch {
    return false;
  }
}

export function extractGatewayUrlParam(hashStr = "", searchStr = "") {
  for (const rawSource of [hashStr, searchStr]) {
    if (!rawSource) continue;
    const stripped = String(rawSource).replace(/^[#?]+/, "");
    const params = new URLSearchParams(stripped);
    const candidate = params.get("api") || params.get("url") || params.get("base");
    if (candidate) {
      return normalizeGatewayBaseUrl(candidate);
    }
  }
  return "";
}

export function parseGeminiVersion(modelId) {
  const clean = String(modelId || "").replace(/^models\//, "");
  const match = clean.match(/^gemini-(\d+)(?:\.(\d+))?/i);
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
  return { major, minor, id: clean };
}

export function isGatewayChatModelAllowed(id) {
  if (!id) return false;
  // babbage·davinci·transcribe·search·computer-use: OpenAI에 직접 연결하면 목록에 섞여 오는 채팅용이 아닌 모델
  if (/tts|image|imagen|veo|sora|embedding|whisper|moderation|realtime|audio|babbage|davinci|transcribe|search|computer-use/i.test(id)) {
    return false;
  }
  const gemVer = parseGeminiVersion(id);
  if (gemVer && gemVer.major < 3) return false;
  if (/^claude-3/i.test(id) || /^gpt-[34]/i.test(id)) return false;
  return true;
}

export function sortAllowedGatewayModels(rawIds) {
  const cleaned = (Array.isArray(rawIds) ? rawIds : [])
    .map((id) => String(id || "").replace(/^models\//, "").trim())
    .filter(Boolean);
  const filtered = Array.from(new Set(cleaned.filter(isGatewayChatModelAllowed)));
  const catalogOrder = GATEWAY_MODEL_CATALOG.map((m) => m.id);

  filtered.sort((a, b) => {
    const ia = catalogOrder.indexOf(a);
    const ib = catalogOrder.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });

  return filtered;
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

export function isOpenAiProtocolDisallowedError(err) {
  return Boolean(
    err &&
    err.status === 403 &&
    /not allowed for the openai|use an openai-compatible key|openai-compatible/i.test(err.message || "")
  );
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
  const find = (from, to) => list.find((d) => d.from === from && d.to === to)?.text || "";
  return [
    { from: a, to: b, text: find(a, b) || list[0]?.text || "" },
    { from: b, to: a, text: find(b, a) || (list[1] && list[1].text !== list[0]?.text ? list[1].text : "") }
  ];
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
