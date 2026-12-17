// 대화 데이터(녹음·대본·초안)의 보관 기한. 여러 사람이 쓰는 PC라 키와 같은 기한을 둔다.
// - 30분 동안 아무 조작이 없거나, 녹음을 끝낸 지 5시간이 지나면 만료로 본다.
// - 녹음·정리 중에는 부르는 쪽이 만료를 확인하지 않는다(쓰는 중인 데이터를 지우지 않게).
// - 탭을 닫아도 녹음·대본은 남으므로 기한도 localStorage에 둔다. 시계·저장소를 주입받아 DOM 없이 테스트할 수 있다.
import { QR_KEY_IDLE_MS, QR_KEY_MAX_MS } from "./qr-key.js";
import { DATA_LEASE_STORAGE } from "./constants.js";

export const DATA_IDLE_MS = QR_KEY_IDLE_MS;
export const DATA_MAX_MS = QR_KEY_MAX_MS;

export function createDataLease({ storage, now = () => Date.now(), idleMs = DATA_IDLE_MS, maxMs = DATA_MAX_MS } = {}) {
  const read = () => {
    try {
      const rec = JSON.parse(storage.getItem(DATA_LEASE_STORAGE) || "null");
      if (!rec) return null;
      return { lastActiveAt: Number(rec.lastActiveAt) || 0, endedAt: Number(rec.endedAt) || 0 };
    } catch {
      return null;
    }
  };
  const write = (rec) => {
    try {
      storage.setItem(DATA_LEASE_STORAGE, JSON.stringify(rec));
    } catch {
      // 저장소를 못 쓰면 이번 탭에서만 기한을 잰다
    }
  };

  const lease = {
    /** 새 대화를 시작할 때. 녹음이 끝나기 전이라 endedAt은 비운다. */
    start() {
      write({ lastActiveAt: now(), endedAt: 0 });
    },
    /** 녹음을 끝낸 때(최대 보관 시간을 여기서부터 잰다). */
    markEnded() {
      const rec = read() || { lastActiveAt: now(), endedAt: 0 };
      write({ ...rec, lastActiveAt: now(), endedAt: rec.endedAt || now() });
    },
    /** 화면을 쓰는 중. 기록이 없으면(지킬 데이터가 없으면) 아무것도 하지 않는다. */
    touch() {
      const rec = read();
      if (rec) write({ ...rec, lastActiveAt: now() });
    },
    clear() {
      try {
        storage.removeItem(DATA_LEASE_STORAGE);
      } catch {
        // 이미 비었거나 막힘
      }
    },
    /** 지워질 시각(기록이 없으면 0). */
    expiresAt() {
      const rec = read();
      if (!rec) return 0;
      const idle = rec.lastActiveAt + idleMs;
      return rec.endedAt ? Math.min(idle, rec.endedAt + maxMs) : idle;
    },
    /** 기한이 지났는가. 기록이 없으면 false(지킬 데이터도 기한도 없음). */
    isExpired(at = now()) {
      const t = lease.expiresAt();
      return t > 0 && at >= t;
    }
  };
  return lease;
}
