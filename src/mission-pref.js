// 마지막으로 고른 미션. 같은 사람이 이어서 녹음할 때 다시 고르지 않게 기억한다.
// - 여러 사람이 쓰는 PC라 앞사람의 미션이 다음 사람에게 골라져 있지 않게, 메모장과 같은 기한(30분 미사용)으로 잊는다.
//   녹음·정리 중이거나 화면을 쓰는 중이면 부르는 쪽이 touch로 미루고, '모두 지우기' 때 함께 지운다.
// - 기한을 적지 않은 옛 기록(미션 ID 글자만)은 언제 고른 것인지 몰라 잊는다.
// - 시계·저장소를 주입받아 DOM 없이 테스트할 수 있다.
import { MISSION_PREF_STORAGE } from "./constants.js";
import { QR_KEY_IDLE_MS } from "./qr-key.js";

export const MISSION_PREF_IDLE_MS = QR_KEY_IDLE_MS;

export function createMissionPref({ storage, now = () => Date.now(), idleMs = MISSION_PREF_IDLE_MS } = {}) {
  const read = () => {
    try {
      const rec = JSON.parse(storage.getItem(MISSION_PREF_STORAGE) || "null");
      if (!rec || typeof rec !== "object" || !rec.id) return null;
      return { id: String(rec.id), touchedAt: Number(rec.touchedAt) || 0 };
    } catch {
      return null; // 옛 기록(JSON이 아닌 미션 ID 글자)
    }
  };
  const write = (id) => {
    try {
      if (id) storage.setItem(MISSION_PREF_STORAGE, JSON.stringify({ id, touchedAt: now() }));
      else storage.removeItem(MISSION_PREF_STORAGE);
    } catch {
      // 저장소를 못 쓰면 이번 탭에서만 적용
    }
  };

  const pref = {
    /** 기억해 둔 미션 ID. 없거나 기한이 지났으면 빈 문자열. */
    get() {
      const rec = read();
      return rec && now() < rec.touchedAt + idleMs ? rec.id : "";
    },
    set: (id) => write(String(id || "")),
    /** 쓰는 중이면 기한을 미룬다. */
    touch() {
      const id = pref.get();
      if (id) write(id);
    },
    clear: () => write(""),
    /** 기억해 둔 미션이 있었는데 기한이 지났는가(옛 기록 포함) */
    isExpired() {
      let raw = null;
      try {
        raw = storage.getItem(MISSION_PREF_STORAGE);
      } catch {
        return false;
      }
      return Boolean(raw) && !pref.get();
    }
  };
  return pref;
}
