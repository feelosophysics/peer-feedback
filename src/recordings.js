// 녹음 보관함. 녹음은 조각(timeslice) 단위로 IndexedDB에 쌓고, 사용자가 지울 때까지 남긴다.
// IndexedDB를 못 쓰는 환경에서는 이번 탭의 메모리에만 둔다.
import { STORE_KEPT_AUDIO } from "./constants.js";
import {
  clearIdbStore,
  deleteKeptRecording,
  listKeptRecordings,
  loadKeptRecordingBlob,
  saveKeptAudioChunk,
  summarizeKeptChunks
} from "./storage.js";

export function createRecordingStore({ getDb }) {
  const ram = new Map(); // recId → { chunks, mime, startedAt, durationSec }

  /** 조각 하나를 저장한다. 같은 녹음의 조각은 순서대로 이어 붙여야 하므로 호출하는 쪽이 순서를 지킨다. */
  async function saveChunk({ recId, seq, mime, blob, startedAt, elapsedSec }) {
    const entry = ram.get(recId) || { chunks: [], mime, startedAt, durationSec: 0 };
    entry.chunks.push(blob);
    entry.durationSec = Math.max(entry.durationSec, elapsedSec || 0);
    ram.set(recId, entry);
    await saveKeptAudioChunk(getDb(), { recId, seq, mime, blob, startedAt, elapsedSec });
  }

  async function list() {
    if (getDb()) return await listKeptRecordings(getDb());
    const fake = [];
    for (const [recId, r] of ram) {
      r.chunks.forEach((blob, seq) =>
        fake.push({ recId, seq, mime: r.mime, blob, size: blob.size, startedAt: r.startedAt, elapsedSec: r.durationSec })
      );
    }
    return summarizeKeptChunks(fake);
  }

  async function loadBlob(recId) {
    const fromDb = getDb() ? await loadKeptRecordingBlob(getDb(), recId) : null;
    if (fromDb) return fromDb;
    const r = ram.get(recId);
    return r && r.chunks.length ? new Blob(r.chunks, { type: r.mime }) : null;
  }

  async function remove(recId) {
    await deleteKeptRecording(getDb(), recId);
    ram.delete(recId);
  }

  async function clearAll() {
    await clearIdbStore(getDb(), STORE_KEPT_AUDIO);
    ram.clear();
  }

  return { saveChunk, list, loadBlob, remove, clearAll };
}
