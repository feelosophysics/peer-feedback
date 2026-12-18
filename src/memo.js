// 메모장: 대화하면서 직접 적어 두는 글. 화면을 옮기거나 새로고침하거나 새 녹음을 시작해도 남는다.
// - 여러 사람이 쓰는 PC라 30분 동안 쓰지 않으면 지운다(녹음·정리 중에는 부르는 쪽이 touch로 미룬다).
// - use: 초안을 쓸 때 메모를 대본과 함께 모델에 보낼지(기본 켜짐: 적어 둔 메모가 초안에 반영되는 것이 기대하는 동작이라서). stamp: 녹음 중 새 줄에 녹음 시각을 붙일지(기본 켜짐).
// - 시계·저장소를 주입받아 DOM 없이 테스트할 수 있다.
import { MEMO_STORAGE } from "./constants.js";
import { QR_KEY_IDLE_MS } from "./qr-key.js";

export const MEMO_IDLE_MS = QR_KEY_IDLE_MS;
export const MEMO_MAX_CHARS = 4000;

const EMPTY = { text: "", use: true, stamp: true, touchedAt: 0 };

export function createMemo({ storage, now = () => Date.now(), idleMs = MEMO_IDLE_MS } = {}) {
  // 저장소를 못 쓰면 이번 탭에서만 기억한다.
  let fallback = null;
  const read = () => {
    try {
      const rec = JSON.parse(storage.getItem(MEMO_STORAGE) || "null");
      if (!rec) return fallback ? { ...fallback } : { ...EMPTY };
      return { text: String(rec.text || ""), use: rec.use !== false, stamp: rec.stamp !== false, touchedAt: Number(rec.touchedAt) || 0 };
    } catch {
      return fallback ? { ...fallback } : { ...EMPTY };
    }
  };
  const write = (patch) => {
    const rec = { ...read(), ...patch, touchedAt: now() };
    rec.text = rec.text.slice(0, MEMO_MAX_CHARS);
    fallback = rec;
    try {
      storage.setItem(MEMO_STORAGE, JSON.stringify(rec));
    } catch {
      // 저장소가 막혔거나 가득 참
    }
  };

  const memo = {
    get: read,
    setText: (text) => write({ text: String(text || "") }),
    setUse: (use) => write({ use: Boolean(use) }),
    setStamp: (stamp) => write({ stamp: Boolean(stamp) }),
    /** 화면을 쓰는 중이거나 녹음·정리 중. 적어 둔 글이 없으면 미룰 것도 없다. */
    touch() {
      if (read().text) write({});
    },
    /** 글만 지운다(스위치는 남긴다). */
    clearText: () => write({ text: "" }),
    /** 글과 스위치를 모두 처음으로(모두 지우기·기한 만료). */
    clear() {
      fallback = null;
      try {
        storage.removeItem(MEMO_STORAGE);
      } catch {
        // 이미 비었거나 막힘
      }
    },
    /** 지워질 시각. 적어 둔 글이 없으면 0. */
    expiresAt() {
      const rec = read();
      return rec.text ? rec.touchedAt + idleMs : 0;
    },
    isExpired(at = now()) {
      const t = memo.expiresAt();
      return t > 0 && at >= t;
    },
    /** 초안에 보낼 글. 스위치가 꺼졌거나 비었으면 빈 문자열. */
    forDraft() {
      const rec = read();
      return rec.use ? rec.text.trim() : "";
    }
  };
  return memo;
}

/** 메모 줄 앞에 붙이는 녹음 시각: "[12:30] ", 한 시간이 넘으면 "[1:02:03] " */
export function memoStamp(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `[${h}:${mm}:${ss}] ` : `[${mm}:${ss}] `;
}

/**
 * Enter를 눌렀을 때의 새 글과 커서 위치. 고른 글은 새 줄로 바뀌고, 새 줄 앞에 시각이 붙는다.
 * 빈 메모에서 처음 적기 시작할 때는 줄바꿈 없이 시각만 넣으려고 newline을 끌 수 있다.
 */
export function insertStamp(text, start, end, sec, { newline = true } = {}) {
  const add = `${newline ? "\n" : ""}${memoStamp(sec)}`;
  return { text: text.slice(0, start) + add + text.slice(end), caret: start + add.length };
}
