// QR로 받은 API 키를 이 탭에만 잠깐 보관한다.
// - sessionStorage에만 둔다(탭을 닫으면 브라우저가 지움). localStorage에는 절대 쓰지 않는다.
// - 마지막으로 쓴 뒤 일정 시간이 지나거나, 받은 뒤 최대 보관 시간이 지나면 지운다.
// - 녹음·정리 중에는 최대 보관 시간이 되어도 지우지 않고, 일이 끝난 뒤로 미룬다(touchWhileWorking).
// - 시계·저장소를 주입받아 DOM 없이 테스트할 수 있다.

export const QR_KEY_SESSION_STORAGE = "peer_feedback_qr_key_session_v1";
export const QR_KEY_IDLE_MS = 30 * 60 * 1000; // 30분 동안 쓰지 않으면 지움
export const QR_KEY_MAX_MS = 5 * 60 * 60 * 1000; // 받은 뒤 5시간이 지나면 화면을 쓰는 중이어도 지움(녹음·정리 중은 예외)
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

const GEMINI_KEY_RE = /AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/;

/**
 * 붙여넣은 글에서 키만 꺼낸다. 드래그를 넓게 잡아 따옴표·`KEY=`·앞뒤 문장이 섞여도 Gemini 키 모양(AIza + 35자)을 찾는다.
 * 그 모양이 없으면 앞뒤 따옴표·이름표만 벗긴 한 덩어리를 돌려준다(키 형식이 바뀌어도 막지 않고 서버 확인에 맡김).
 * 돌려줌: { key, hint } · hint: "" | "short"(AIza로 시작하는데 짧음) | "space"(공백이 섞임) · key가 ""면 쓸 수 없음
 */
export function extractApiKey(text) {
  const raw = String(text || "");
  const found = raw.match(GEMINI_KEY_RE);
  if (found) return { key: found[0], hint: "" };
  const cleaned = raw
    .trim()
    .replace(/^[A-Za-z_]*(?:api[_-]?key|key)\s*[:=]\s*/i, "")
    .replace(/^["'`“”‘’]+|["'`“”‘’,;]+$/g, "")
    .trim();
  if (!cleaned) return { key: "", hint: "" };
  if (/\s/.test(cleaned)) return { key: "", hint: "space" };
  if (/^AIza/.test(cleaned) && cleaned.length < 39) return { key: "", hint: "short" };
  return { key: cleaned, hint: "" };
}

/**
 * QR 키 보관함. storage에는 sessionStorage를 넘긴다(테스트에서는 가짜 저장소).
 * 기록 형식: { baseUrl, apiKey, receivedAt, lastUsedAt }
 */
export function createQrKeySession({ storage, now = () => Date.now(), idleMs = QR_KEY_IDLE_MS, maxMs = QR_KEY_MAX_MS } = {}) {
  const read = () => {
    try {
      const raw = storage.getItem(QR_KEY_SESSION_STORAGE);
      if (!raw) return null;
      const rec = JSON.parse(raw);
      if (!rec || !rec.apiKey || !rec.baseUrl) return null;
      // receivedAt이 없는 옛 기록은 0으로 읽혀 바로 만료된다.
      return {
        baseUrl: String(rec.baseUrl),
        apiKey: String(rec.apiKey),
        receivedAt: Number(rec.receivedAt) || 0,
        lastUsedAt: Number(rec.lastUsedAt) || 0
      };
    } catch {
      return null;
    }
  };
  const write = (rec) => storage.setItem(QR_KEY_SESSION_STORAGE, JSON.stringify(rec));

  const session = {
    idleMs,
    maxMs,
    save({ baseUrl, apiKey }) {
      const at = now();
      const rec = { baseUrl, apiKey, receivedAt: at, lastUsedAt: at };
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
      return !rec || at >= session.expiresAt(rec);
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
    /**
     * 녹음·정리 중에 부른다. 사용 시각을 미루고, 최대 보관 기한이 idleMs 안으로 다가왔으면 지금부터 idleMs 뒤로 민다.
     * 일이 끝나면 더 밀리지 않으므로 늦어도 idleMs 뒤에는 지워진다.
     */
    touchWhileWorking() {
      const rec = session.load();
      if (!rec) return null;
      const at = now();
      rec.lastUsedAt = at;
      rec.receivedAt = Math.max(rec.receivedAt, at + idleMs - maxMs);
      write(rec);
      return rec;
    },
    /** 지워질 시각: 미사용 기한과 최대 보관 기한 중 이른 쪽. */
    expiresAt(rec) {
      return Math.min(rec.lastUsedAt + idleMs, rec.receivedAt + maxMs);
    },
    /** 화면을 쓰는 중이어도 지워지는 시각(받은 시각 + 최대 보관 시간, 녹음·정리 중에 밀렸으면 밀린 시각). 없으면 0. */
    hardExpiresAt() {
      const rec = read();
      return rec ? rec.receivedAt + maxMs : 0;
    },
    /** 만료까지 남은 밀리초(없으면 0). */
    remainingMs(at = now()) {
      const rec = read();
      if (!rec) return 0;
      return Math.max(0, session.expiresAt(rec) - at);
    }
  };
  return session;
}
