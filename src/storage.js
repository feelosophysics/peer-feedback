import {
  DB_NAME,
  DB_VERSION,
  LEGACY_LOCAL_KEYS,
  LEGACY_STORES,
  SESSION_BACKUP_STORAGE,
  STORE_KEPT_AUDIO,
  TRANSCRIPT_BACKUP_STORAGE,
  MISSION_PREF_STORAGE,
  MY_ROLE_PREF_STORAGE
} from "./constants.js";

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
      // 예전 구간 분할 방식의 임시 저장소와 없앤 내 분석 기록은 지운다.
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
// 녹음 하나(recId)는 약 14분짜리 녹음 조각(segment) 여러 개로 이뤄지고, 조각마다 timeslice 단위로 나눠 저장한다.
// 같은 조각(같은 MediaRecorder)의 단위를 순서대로 이으면 재생 가능한 파일 하나가 된다(첫 단위에 머리 정보가 있음).
// 예전 기록에는 segment가 없어 조각 0으로 읽는다. 파기하거나 보관 기한이 지나면 지운다.
export async function saveKeptAudioChunk(db, { recId, seq, segment = 0, segmentStartSec = 0, mime, blob, startedAt, elapsedSec = 0 }) {
  if (!db) return;
  const tx = db.transaction(STORE_KEPT_AUDIO, "readwrite");
  await idbRequest(tx.objectStore(STORE_KEPT_AUDIO).put({
    id: `${recId}_${String(seq).padStart(6, "0")}`,
    recId,
    seq,
    segment,
    segmentStartSec,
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
    const cur = byRec.get(r.recId) || { recId: r.recId, startedAt: r.startedAt || 0, mime: r.mime || "", size: 0, chunkCount: 0, durationSec: 0, segmentCount: 0, _segs: new Set() };
    cur.size += r.size || (r.blob ? r.blob.size : 0);
    cur.chunkCount += 1;
    cur._segs.add(Number(r.segment) || 0);
    cur.segmentCount = cur._segs.size;
    cur.durationSec = Math.max(cur.durationSec, Number(r.elapsedSec) || 0);
    if (!cur.mime && r.mime) cur.mime = r.mime;
    byRec.set(r.recId, cur);
  }
  return [...byRec.values()].map(({ _segs, ...rest }) => rest).sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * 저장 단위들을 녹음 조각별 파일로 묶는다(순수 함수). 돌려주는 값: [{ segment, startSec, mime, blob }] (조각 순)
 */
export function groupKeptSegments(records = []) {
  const bySeg = new Map();
  for (const r of [...records].sort((a, b) => a.seq - b.seq)) {
    const k = Number(r.segment) || 0;
    const cur = bySeg.get(k) || { segment: k, startSec: Number(r.segmentStartSec) || 0, mime: r.mime || "audio/webm", parts: [] };
    cur.parts.push(r.blob);
    bySeg.set(k, cur);
  }
  return [...bySeg.values()]
    .sort((a, b) => a.segment - b.segment)
    .map(({ parts, ...rest }) => ({ ...rest, blob: new Blob(parts, { type: rest.mime }) }));
}

export async function loadKeptSegments(db, recId) {
  const all = (await getAllIdbRecords(db, STORE_KEPT_AUDIO)).filter((r) => r.recId === recId);
  return all.length ? groupKeptSegments(all) : [];
}

export async function listKeptRecordings(db) {
  return summarizeKeptChunks(await getAllIdbRecords(db, STORE_KEPT_AUDIO));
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

/** 녹음 시작 시각으로 파일명을 짓는다. 예: peer-feedback_2026-12-05_14-03.webm, 조각이 여럿이면 _part2 */
export function recordingFileName(startedAt, mime, part = 0) {
  const d = new Date(Number(startedAt) || Date.now());
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
  return `peer-feedback_${stamp}${part > 0 ? `_part${part + 1}` : ""}.${recordingExtension(mime)}`;
}

/** 예전 버전이 남긴 게이트웨이 설정·기억해 둔 키·Chrome 받아적기 설정을 지운다. */
export function clearLegacyLocalKeys() {
  for (const key of LEGACY_LOCAL_KEYS) {
    try {
      localStorage.removeItem(key);
      sessionStorage.removeItem(key);
    } catch {
      // 저장소를 못 쓰면 지울 것도 없다
    }
  }
}

// ── 진행 중인 대화 백업(localStorage) ──
// 조각별 받아적기 결과와 Chrome 받아적기 글을 남겨, 새로고침해도 성공한 조각을 다시 부르지 않게 한다.
// 형식: { recId, startedAt, durationSec, mission, speechText, segments: [{ index, startSec, state, modelId, text }], updatedAt }
export function saveSessionBackup(record) {
  try {
    if (!record) {
      localStorage.removeItem(SESSION_BACKUP_STORAGE);
      return;
    }
    localStorage.setItem(SESSION_BACKUP_STORAGE, JSON.stringify({ ...record, updatedAt: Date.now() }));
  } catch {
    // 저장소가 가득 찼거나 못 쓰면 이번 탭에서만 기억한다
  }
}

export function loadSessionBackup() {
  try {
    const raw = localStorage.getItem(SESSION_BACKUP_STORAGE);
    const data = raw ? JSON.parse(raw) : null;
    return data && Array.isArray(data.segments) ? data : null;
  } catch {
    return null;
  }
}

export function clearSessionBackup() {
  try {
    localStorage.removeItem(SESSION_BACKUP_STORAGE);
    localStorage.removeItem(TRANSCRIPT_BACKUP_STORAGE); // 예전 형식 백업도 지운다
  } catch {
    // ignore storage errors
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
