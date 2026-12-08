import {
  DB_NAME,
  DB_VERSION,
  GATEWAY_BASE_URL_STORAGE,
  GATEWAY_KEY_STORAGE,
  LEGACY_STORES,
  STORE_KEPT_AUDIO,
  TRANSCRIPT_BACKUP_STORAGE,
  WEB_SPEECH_PREF_STORAGE,
  MISSION_PREF_STORAGE,
  MY_ROLE_PREF_STORAGE
} from "./constants.js";
import { extractGatewayUrlParam, normalizeGatewayBaseUrl } from "./utils.js";

export function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      // 예전 구간 분할 방식의 임시 저장소는 지운다.
      for (const name of LEGACY_STORES) {
        if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
      }
      if (!db.objectStoreNames.contains(STORE_KEPT_AUDIO)) {
        db.createObjectStore(STORE_KEPT_AUDIO, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getAllIdbRecords(db, storeName) {
  if (!db) return [];
  const tx = db.transaction(storeName, "readonly");
  return await idbRequest(tx.objectStore(storeName).getAll());
}

export async function clearIdbStore(db, storeName) {
  if (!db) return;
  const tx = db.transaction(storeName, "readwrite");
  await idbRequest(tx.objectStore(storeName).clear());
}

// ── 내려받기용 녹음 보관 ──
// 녹음 하나(recId)를 timeslice 조각으로 나눠 저장한다. 같은 MediaRecorder가 낸 조각을 순서대로 이으면
// 재생 가능한 webm 파일 하나가 된다(첫 조각에 머리 정보가 있음). 사용자가 지울 때까지 남겨 둔다.
export async function saveKeptAudioChunk(db, { recId, seq, mime, blob, startedAt, elapsedSec = 0 }) {
  if (!db) return;
  const tx = db.transaction(STORE_KEPT_AUDIO, "readwrite");
  await idbRequest(tx.objectStore(STORE_KEPT_AUDIO).put({
    id: `${recId}_${String(seq).padStart(6, "0")}`,
    recId,
    seq,
    mime,
    blob,
    size: blob.size,
    startedAt,
    elapsedSec
  }));
}

/** 저장된 조각을 녹음 단위로 묶어 요약한다(최근 녹음이 먼저). 순수 함수. */
export function summarizeKeptChunks(records = []) {
  const byRec = new Map();
  for (const r of records) {
    if (!r || !r.recId) continue;
    const cur = byRec.get(r.recId) || { recId: r.recId, startedAt: r.startedAt || 0, mime: r.mime || "", size: 0, chunkCount: 0, durationSec: 0 };
    cur.size += r.size || (r.blob ? r.blob.size : 0);
    cur.chunkCount += 1;
    cur.durationSec = Math.max(cur.durationSec, Number(r.elapsedSec) || 0);
    if (!cur.mime && r.mime) cur.mime = r.mime;
    byRec.set(r.recId, cur);
  }
  return [...byRec.values()].sort((a, b) => b.startedAt - a.startedAt);
}

export async function listKeptRecordings(db) {
  return summarizeKeptChunks(await getAllIdbRecords(db, STORE_KEPT_AUDIO));
}

export async function loadKeptRecordingBlob(db, recId) {
  const all = (await getAllIdbRecords(db, STORE_KEPT_AUDIO)).filter((r) => r.recId === recId);
  if (all.length === 0) return null;
  all.sort((a, b) => a.seq - b.seq);
  const mime = all[0].mime || "audio/webm";
  return new Blob(all.map((r) => r.blob), { type: mime });
}

export async function deleteKeptRecording(db, recId) {
  if (!db) return;
  const all = await getAllIdbRecords(db, STORE_KEPT_AUDIO);
  const tx = db.transaction(STORE_KEPT_AUDIO, "readwrite");
  const store = tx.objectStore(STORE_KEPT_AUDIO);
  for (const r of all) {
    if (r.recId === recId) await idbRequest(store.delete(r.id));
  }
}

export function recordingExtension(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.includes("mp4") || m.includes("aac")) return "m4a";
  if (m.includes("ogg")) return "ogg";
  return "webm";
}

/** 녹음 시작 시각으로 파일명을 짓는다. 예: peer-feedback_2026-12-05_14-03.webm */
export function recordingFileName(startedAt, mime) {
  const d = new Date(Number(startedAt) || Date.now());
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
  return `peer-feedback_${stamp}.${recordingExtension(mime)}`;
}

export function saveStoredGatewayBaseUrl({ baseUrl, remember }) {
  const clean = normalizeGatewayBaseUrl(baseUrl);
  if (!clean) {
    sessionStorage.removeItem(GATEWAY_BASE_URL_STORAGE);
    localStorage.removeItem(GATEWAY_BASE_URL_STORAGE);
    return;
  }
  if (remember) {
    localStorage.setItem(GATEWAY_BASE_URL_STORAGE, clean);
    sessionStorage.removeItem(GATEWAY_BASE_URL_STORAGE);
  } else {
    sessionStorage.setItem(GATEWAY_BASE_URL_STORAGE, clean);
    localStorage.removeItem(GATEWAY_BASE_URL_STORAGE);
  }
}

export function saveStoredGatewayConfig({ baseUrl, apiKey, remember }) {
  const cleanKey = String(apiKey || "").trim();
  if (!cleanKey) {
    sessionStorage.removeItem(GATEWAY_KEY_STORAGE);
    localStorage.removeItem(GATEWAY_KEY_STORAGE);
  } else if (remember) {
    localStorage.setItem(GATEWAY_KEY_STORAGE, cleanKey);
    sessionStorage.removeItem(GATEWAY_KEY_STORAGE);
  } else {
    sessionStorage.setItem(GATEWAY_KEY_STORAGE, cleanKey);
    localStorage.removeItem(GATEWAY_KEY_STORAGE);
  }
  saveStoredGatewayBaseUrl({ baseUrl, remember });
}

export function loadStoredGatewayConfig({ hash = "", search = "" } = {}) {
  const localKey = localStorage.getItem(GATEWAY_KEY_STORAGE) || "";
  const sessionKey = sessionStorage.getItem(GATEWAY_KEY_STORAGE) || "";
  const localUrl = localStorage.getItem(GATEWAY_BASE_URL_STORAGE) || "";
  const sessionUrl = sessionStorage.getItem(GATEWAY_BASE_URL_STORAGE) || "";

  const remember = localKey ? true : sessionKey ? false : Boolean(localUrl);
  const fromLoc = extractGatewayUrlParam(hash, search);
  const baseUrl = fromLoc || localUrl || sessionUrl || "";
  if (fromLoc) {
    saveStoredGatewayBaseUrl({ baseUrl: fromLoc, remember });
  }

  return {
    baseUrl,
    apiKey: localKey || sessionKey || "",
    remember,
    fromLocation: Boolean(fromLoc),
    fromLocalKey: Boolean(localKey)
  };
}

export function clearStoredGatewayConfig() {
  sessionStorage.removeItem(GATEWAY_KEY_STORAGE);
  localStorage.removeItem(GATEWAY_KEY_STORAGE);
  sessionStorage.removeItem(GATEWAY_BASE_URL_STORAGE);
  localStorage.removeItem(GATEWAY_BASE_URL_STORAGE);
}

export function clearTranscriptBackup() {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(TRANSCRIPT_BACKUP_STORAGE);
    }
  } catch {
    // ignore storage errors
  }
}

function cleanTimedLines(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && Number.isFinite(Number(x.t)) && String(x.text || "").trim())
    .map((x) => ({ t: Math.round(Number(x.t) * 10) / 10, text: String(x.text).trim() }));
}

// 백업 형식: { transcriptText, missionMemo, totalActiveSeconds, updatedAt }
// 추가 필드(없어도 됨): timedLines [{ t: 녹음 경과 초, text }], checklistText
export function saveTranscriptBackup({
  transcriptText = "",
  missionMemo = "",
  totalActiveSeconds = 0,
  timedLines = [],
  checklistText = ""
} = {}) {
  const cleanText = String(transcriptText || "").trim();
  if (!cleanText) {
    clearTranscriptBackup();
    return null;
  }
  const record = {
    transcriptText: cleanText,
    missionMemo: String(missionMemo || ""),
    totalActiveSeconds: Number(totalActiveSeconds) || 0,
    timedLines: cleanTimedLines(timedLines),
    checklistText: String(checklistText || ""),
    updatedAt: Date.now()
  };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(TRANSCRIPT_BACKUP_STORAGE, JSON.stringify(record));
    }
  } catch {
    // ignore storage errors
  }
  return record;
}

export function loadTranscriptBackup() {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(TRANSCRIPT_BACKUP_STORAGE);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const cleanText = String(parsed?.transcriptText || "").trim();
    if (!cleanText) return null;
    return {
      transcriptText: cleanText,
      missionMemo: String(parsed?.missionMemo || ""),
      totalActiveSeconds: Number(parsed?.totalActiveSeconds) || 0,
      timedLines: cleanTimedLines(parsed?.timedLines),
      checklistText: String(parsed?.checklistText || ""),
      updatedAt: Number(parsed?.updatedAt) || 0
    };
  } catch {
    return null;
  }
}

/** 녹음 중 Chrome 받아적기를 함께 켤지. 기본은 켬. */
export function loadWebSpeechPref() {
  try {
    return localStorage.getItem(WEB_SPEECH_PREF_STORAGE) !== "off";
  } catch {
    return true;
  }
}

export function saveWebSpeechPref(enabled) {
  try {
    localStorage.setItem(WEB_SPEECH_PREF_STORAGE, enabled ? "on" : "off");
  } catch {
    // 저장소를 못 쓰면 이번 탭에서만 적용
  }
}

/** 마지막으로 고른 미션 ID. 다음 대화도 같은 미션일 때가 많아 기억해 둔다. */
export function loadMissionPref() {
  try {
    return localStorage.getItem(MISSION_PREF_STORAGE) || "";
  } catch {
    return "";
  }
}

export function saveMissionPref(missionId) {
  try {
    if (missionId) localStorage.setItem(MISSION_PREF_STORAGE, missionId);
    else localStorage.removeItem(MISSION_PREF_STORAGE);
  } catch {
    // 저장소를 못 쓰면 이번 탭에서만 적용
  }
}

/** 대화 돌아보기의 '나는' 역할. 고른 적이 없으면 평가자. */
export function loadMyRolePref() {
  try {
    return localStorage.getItem(MY_ROLE_PREF_STORAGE) === "피평가자" ? "피평가자" : "평가자";
  } catch {
    return "평가자";
  }
}

export function saveMyRolePref(role) {
  try {
    localStorage.setItem(MY_ROLE_PREF_STORAGE, role === "피평가자" ? "피평가자" : "평가자");
  } catch {
    // 저장소를 못 쓰면 이번 탭에서만 적용
  }
}
