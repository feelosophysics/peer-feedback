// 녹음 보관함. 녹음은 조각(segment) 파일들로 이뤄지고, 저장 단위(timeslice)로 IndexedDB에 쌓아 사용자가 지울 때까지 남긴다.
// IndexedDB를 못 쓰는 환경에서는 이번 탭의 메모리에만 둔다.
import { STORE_KEPT_AUDIO } from "./constants.js";
import {
  clearIdbStore,
  deleteKeptRecording,
  groupKeptSegments,
  listKeptRecordings,
  loadKeptSegments,
  saveKeptAudioChunk,
  summarizeKeptChunks
} from "./storage.js";

export function createRecordingStore({ getDb }) {
  const ram = new Map(); // recId → 저장 단위 기록 목록

  /** 저장 단위 하나를 저장한다. 같은 조각의 단위는 순서대로 이어 붙여야 하므로 호출하는 쪽이 순서(seq)를 지킨다. */
  async function saveChunk(chunk) {
    const list = ram.get(chunk.recId) || [];
    list.push({ ...chunk, size: chunk.blob.size });
    ram.set(chunk.recId, list);
    await saveKeptAudioChunk(getDb(), chunk);
  }

  async function list() {
    if (getDb()) return await listKeptRecordings(getDb());
    return summarizeKeptChunks([...ram.values()].flat());
  }

  /** 녹음 조각별 파일: [{ segment, startSec, mime, blob }] */
  async function loadSegments(recId) {
    const fromDb = getDb() ? await loadKeptSegments(getDb(), recId) : [];
    if (fromDb.length) return fromDb;
    const records = ram.get(recId);
    return records?.length ? groupKeptSegments(records) : [];
  }

  async function remove(recId) {
    await deleteKeptRecording(getDb(), recId);
    ram.delete(recId);
  }

  async function clearAll() {
    await clearIdbStore(getDb(), STORE_KEPT_AUDIO);
    ram.clear();
  }

  return { saveChunk, list, loadSegments, remove, clearAll };
}
