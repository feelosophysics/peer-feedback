// 이 앱이 쓰인 횟수(1분 이상 녹음한 횟수)를 Firebase Realtime Database에 날짜별 숫자로만 센다.
// - 녹음·대본·메모·키는 보내지 않는다. 보내는 것은 "오늘 +1"뿐이다.
// - 저장 모양: usage/days/d<한국 날짜 번호> = 횟수. total은 따로 두지 않고 모두 더해 구한다(두 값이 어긋나지 않게).
// - 한 번에 +1, 오늘 날짜만, 하루 상한은 저장하는 쪽의 규칙(firebase/database.rules.json)이 지킨다.
// - 실패해도 녹음과 정리를 막지 않는다. 부르는 쪽은 결과를 기다리지 않는다.
import { USAGE_DB_URL, USAGE_MIN_RECORDING_SEC } from "./constants.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const TIMEOUT_MS = 8000;

/** 한국 날짜 번호(1970-01-01부터 며칠째). 규칙의 계산식과 같아야 한다. */
export function kstDayNumber(ms) {
  return Math.floor((ms + KST_OFFSET_MS) / DAY_MS);
}

/** 날짜 번호 → "12월 26일" */
export function dayLabel(day) {
  const d = new Date(day * DAY_MS);
  return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일`;
}

/** 내 PC에서 띄운 화면은 세지 않는다(개발하며 누른 녹음이 섞이지 않게). */
export function isCountedHost(hostname) {
  return !["localhost", "127.0.0.1", "[::1]", ""].includes(hostname);
}

export function shouldCount({ durationSec, hostname }) {
  return durationSec >= USAGE_MIN_RECORDING_SEC && isCountedHost(hostname);
}

/** 한 녹음을 한 번만 세게 한다. 매초 불러도 세야 할 순간에 한 번만 true. 보내다 실패해도 다시 세지 않는다(겹쳐 세지 않게). */
export function createCountGate() {
  let countedRecId = null;
  return ({ recId, durationSec, hostname }) => {
    if (!recId || recId === countedRecId || !shouldCount({ durationSec, hostname })) return false;
    countedRecId = recId;
    return true;
  };
}

/** 저장된 값 → { today, total, days: [{ day, count }] } (days는 오늘까지 span일, 없는 날은 0) */
export function summarizeUsage(raw, now, span = 14) {
  const counts = new Map();
  let total = 0;
  for (const [key, value] of Object.entries(raw || {})) {
    if (!/^d\d+$/.test(key) || !Number.isInteger(value) || value < 0) continue;
    counts.set(Number(key.slice(1)), value);
    total += value;
  }
  const todayNo = kstDayNumber(now);
  const days = Array.from({ length: span }, (_, i) => {
    const day = todayNo - span + 1 + i;
    return { day, count: counts.get(day) || 0 };
  });
  return { today: counts.get(todayNo) || 0, total, days };
}

export function createUsageCounter({ baseUrl = USAGE_DB_URL, fetchFn = (...a) => fetch(...a), now = Date.now } = {}) {
  async function request(path, init) {
    const res = await fetchFn(`${baseUrl}/${path}.json`, { credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  return {
    enabled: Boolean(baseUrl),
    async load() {
      return summarizeUsage(await request("usage/days"), now());
    },
    /** 오늘 횟수를 1 올린다. 서버가 더하므로 여럿이 동시에 세도 빠지지 않는다. */
    async add() {
      await request(`usage/days/d${kstDayNumber(now())}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ".sv": { increment: 1 } }),
        keepalive: true
      });
    }
  };
}
