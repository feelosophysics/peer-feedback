// 고친 지시: 지시문 창에서 사용자가 바꾼 구역(말투·표현, 초안 작성 규칙, 형식 예시)의 글.
// - 메모장과 같은 기한을 쓴다: 새로고침·새 녹음에는 남고, 30분 동안 쓰지 않으면 기본으로 돌아간다(녹음·정리 중에는 부르는 쪽이 touch로 미룬다).
// - 기본 글과 같은 구역은 저장하지 않는다: 기본 글이 나중에 바뀌어도 고치지 않은 사람은 새 기본 글을 받는다.
// - 비운 구역도 저장하지 않는다(비우면 기본 글).
// - 시계·저장소를 주입받아 DOM 없이 테스트할 수 있다.
import { PROMPT_EDIT_STORAGE } from "./constants.js";
import { FACT_RULE, PROMPT_EDITABLE, cleanEdit } from "./prompts.js";
import { QR_KEY_IDLE_MS } from "./qr-key.js";

export const PROMPT_EDIT_IDLE_MS = QR_KEY_IDLE_MS;
export const PROMPT_EDIT_KEYS = Object.keys(PROMPT_EDITABLE);

/** 초안 작성 규칙에서 사실 기반 문장이 빠졌는가(화면이 경고하는 조건) */
export function lacksFactRule(rulesText) {
  return !String(rulesText || "").includes(FACT_RULE);
}

export function createPromptOverrides({ storage, now = () => Date.now(), idleMs = PROMPT_EDIT_IDLE_MS } = {}) {
  // 저장소를 못 쓰면 이번 탭에서만 기억한다.
  let fallback = null;
  /** 저장된 글 가운데 지금 기본 글과 다른 구역만 남긴다. */
  const changedOnly = (edits) => {
    const out = {};
    for (const key of PROMPT_EDIT_KEYS) {
      const text = cleanEdit(key, edits?.[key]);
      if (text && text !== PROMPT_EDITABLE[key].default) out[key] = text;
    }
    return out;
  };
  const read = () => {
    let rec = fallback;
    try {
      rec = JSON.parse(storage.getItem(PROMPT_EDIT_STORAGE) || "null") || fallback;
    } catch {
      // 저장소가 막혔거나 값이 깨짐
    }
    return { edits: changedOnly(rec?.edits), touchedAt: Number(rec?.touchedAt) || 0 };
  };
  const write = (edits) => {
    const clean = changedOnly(edits);
    if (!Object.keys(clean).length) {
      overrides.clear();
      return;
    }
    fallback = { edits: clean, touchedAt: now() };
    try {
      storage.setItem(PROMPT_EDIT_STORAGE, JSON.stringify(fallback));
    } catch {
      // 저장소가 막혔거나 가득 참
    }
  };

  const overrides = {
    /** 고친 구역만 담은 객체. 프롬프트 빌더의 edits로 그대로 넘긴다. */
    get: () => read().edits,
    /** 고친 구역 수 */
    count: () => Object.keys(read().edits).length,
    /** 구역 하나를 고친다. 비웠거나 기본 글과 같으면 그 구역은 기본으로 돌아간다. */
    set(key, text) {
      if (!PROMPT_EDITABLE[key]) return;
      write({ ...read().edits, [key]: text });
    },
    reset: (key) => overrides.set(key, ""),
    /** 고친 구역을 통째로 바꾼다(QR에서 불러올 때). 섞지 않는다: 담겨 있지 않은 구역은 기본으로 돌아간다. */
    replace: (edits) => write(edits || {}),
    /** 화면을 쓰는 중이거나 녹음·정리 중. 고친 구역이 없으면 미룰 것도 없다. */
    touch() {
      const { edits } = read();
      if (Object.keys(edits).length) write(edits);
    },
    /** 모두 기본으로(모두 기본으로 버튼·모두 지우기·기한 만료). */
    clear() {
      fallback = null;
      try {
        storage.removeItem(PROMPT_EDIT_STORAGE);
      } catch {
        // 이미 비었거나 막힘
      }
    },
    /** 기본으로 돌아갈 시각. 고친 구역이 없으면 0. */
    expiresAt() {
      const rec = read();
      return Object.keys(rec.edits).length ? rec.touchedAt + idleMs : 0;
    },
    isExpired(at = now()) {
      const t = overrides.expiresAt();
      return t > 0 && at >= t;
    }
  };
  return overrides;
}
