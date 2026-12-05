// QR로 받은 API 키를 이 탭에만 잠깐 보관한다.
// - sessionStorage에만 둔다(탭을 닫으면 브라우저가 지움). localStorage에는 절대 쓰지 않는다.
// - 마지막으로 쓴 뒤 일정 시간이 지나면 지운다. 시계·저장소를 주입받아 DOM 없이 테스트할 수 있다.

export const QR_KEY_SESSION_STORAGE = "peer_feedback_qr_key_session_v1";
export const QR_KEY_IDLE_MS = 30 * 60 * 1000; // 30분 동안 쓰지 않으면 지움
export const QR_PAYLOAD_TAG = "pfkey1"; // 다른 QR(웹 주소 등)을 키로 착각하지 않도록 붙이는 표식

/** 폰 페이지가 QR에 담는 문자열. 키는 URL에 넣지 않고 JSON으로만 담는다. */
export function buildKeyQrPayload({ baseUrl, apiKey }) {
  const base = String(baseUrl || "").trim();
  const key = String(apiKey || "").trim();
  if (!base || !key) throw new Error("주소와 키가 모두 필요합니다.");
  return JSON.stringify({ t: QR_PAYLOAD_TAG, base, key });
}

/** QR에서 읽은 문자열을 { baseUrl, apiKey }로 바꾼다. 형식이 다르면 null. */
export function parseKeyQrPayload(text) {
  let data;
  try {
    data = JSON.parse(String(text || ""));
  } catch {
    return null;
  }
  if (!data || data.t !== QR_PAYLOAD_TAG) return null;
  const baseUrl = String(data.base || "").trim();
  const apiKey = String(data.key || "").trim();
  if (!/^https:\/\//i.test(baseUrl) || !apiKey || /\s/.test(apiKey)) return null;
  return { baseUrl, apiKey };
}

/**
 * QR 키 보관함. storage에는 sessionStorage를 넘긴다(테스트에서는 가짜 저장소).
 * 기록 형식: { baseUrl, apiKey, lastUsedAt }
 */
export function createQrKeySession({ storage, now = () => Date.now(), idleMs = QR_KEY_IDLE_MS } = {}) {
  const read = () => {
    try {
      const raw = storage.getItem(QR_KEY_SESSION_STORAGE);
      if (!raw) return null;
      const rec = JSON.parse(raw);
      if (!rec || !rec.apiKey || !rec.baseUrl) return null;
      return { baseUrl: String(rec.baseUrl), apiKey: String(rec.apiKey), lastUsedAt: Number(rec.lastUsedAt) || 0 };
    } catch {
      return null;
    }
  };
  const write = (rec) => storage.setItem(QR_KEY_SESSION_STORAGE, JSON.stringify(rec));

  const session = {
    idleMs,
    save({ baseUrl, apiKey }) {
      const rec = { baseUrl, apiKey, lastUsedAt: now() };
      write(rec);
      return rec;
    },
    clear() {
      try {
        storage.removeItem(QR_KEY_SESSION_STORAGE);
      } catch {
        // 저장소 접근 실패는 무시(이미 비었거나 막힘)
      }
    },
    isExpired(rec, at = now()) {
      return !rec || at - rec.lastUsedAt >= idleMs;
    },
    /** 살아 있는 기록을 돌려준다. 만료됐으면 지우고 null. */
    load() {
      const rec = read();
      if (!rec) return null;
      if (session.isExpired(rec)) {
        session.clear();
        return null;
      }
      return rec;
    },
    /** 사용 시각을 지금으로 미룬다. 만료됐거나 없으면 null. */
    touch() {
      const rec = session.load();
      if (!rec) return null;
      rec.lastUsedAt = now();
      write(rec);
      return rec;
    },
    /** 만료까지 남은 밀리초(없으면 0). */
    remainingMs(at = now()) {
      const rec = read();
      if (!rec) return 0;
      return Math.max(0, rec.lastUsedAt + idleMs - at);
    }
  };
  return session;
}
