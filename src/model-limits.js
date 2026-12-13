// 무료 등급 한도 기억: 하루 한도에 걸린 모델은 태평양 자정까지, 이 키로 없는 모델(404)은 계속 건너뛴다.
// 한도 숫자는 코드에 두지 않고, 실제 오류 응답만 보고 기억한다. 저장소는 바꿔 끼울 수 있어 테스트할 수 있다.
import { MODEL_SKIP_STORAGE } from "./constants.js";

const PACIFIC = "America/Los_Angeles";

/** 그 순간 태평양 시간대가 UTC보다 몇 ms 뒤인지(겨울 -8시간, 여름 -7시간) */
function pacificOffsetMs(ms) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - Math.floor(ms / 1000) * 1000;
}

/** now 다음에 오는 태평양 시간 자정(무료 등급 하루 한도가 초기화되는 시각)의 ms */
export function nextPacificMidnight(now = Date.now()) {
  const offset = pacificOffsetMs(now);
  const wall = new Date(now + offset);
  const midnightWall = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() + 1);
  let candidate = midnightWall - offset;
  // 그 사이에 서머타임이 바뀌면 자정 시점의 시차로 한 번 고친다.
  const offsetAtMidnight = pacificOffsetMs(candidate);
  if (offsetAtMidnight !== offset) candidate = midnightWall - offsetAtMidnight;
  return candidate;
}

/**
 * 오류가 모델 건너뛰기와 관련 있는지 가른다.
 * - "daily": 429이고 오류 상세의 한도 이름(quotaId·quotaMetric)이 하루 단위(PerDay)
 * - "missing": 404(이 키로 쓸 수 없는 모델)
 * - "": 그 밖(분당 한도 429·5xx 붐빔 등은 같은 모델로 기다렸다 다시 보낸다)
 */
export function classifyLimitError(err) {
  if (!err) return "";
  if (err.status === 404) return "missing";
  if (err.status === 429) {
    const names = (err.quotaIds || []).join(" ");
    if (/per[\s_-]*day|daily/i.test(names)) return "daily";
  }
  return "";
}

function readMap(storage) {
  try {
    const raw = storage?.getItem(MODEL_SKIP_STORAGE);
    const data = raw ? JSON.parse(raw) : {};
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function writeMap(storage, map) {
  try {
    if (Object.keys(map).length) storage?.setItem(MODEL_SKIP_STORAGE, JSON.stringify(map));
    else storage?.removeItem(MODEL_SKIP_STORAGE);
  } catch {
    // 저장소를 못 쓰면 이번 탭에서만 기억하지 못할 뿐이다
  }
}

/**
 * 건너뛸 모델 기억. 값은 { until: ms | null(계속), reason: "daily" | "missing" }.
 * storage: localStorage와 같은 getItem·setItem·removeItem을 가진 객체
 */
export function createModelSkipMemory({ storage = globalThis.localStorage, now = () => Date.now() } = {}) {
  function active() {
    const map = readMap(storage);
    const t = now();
    let changed = false;
    for (const [model, v] of Object.entries(map)) {
      if (!v || (v.until !== null && !(v.until > t))) {
        delete map[model];
        changed = true;
      }
    }
    if (changed) writeMap(storage, map);
    return map;
  }

  return {
    /** 지금 건너뛸 모델이면 그 기억, 아니면 null */
    get(model) {
      return active()[model] || null;
    },
    isSkipped(model) {
      return Boolean(active()[model]);
    },
    /** 오류를 보고 기억할 일이면 기억한다. 돌려주는 값: classifyLimitError 결과 */
    remember(model, err) {
      const kind = classifyLimitError(err);
      if (!kind) return "";
      const map = active();
      // 없는 모델(404)도 자정까지만 건너뛴다: 화면에 '건너뛰는 모델 잊기'가 없어 영구 기억이면 풀 방법이 없다.
      map[model] = { reason: kind, until: nextPacificMidnight(now()) };
      writeMap(storage, map);
      return kind;
    },
    /** 모델 목록에서 건너뛸 모델을 뺀다. */
    filter(models) {
      const map = active();
      return models.filter((m) => !map[m]);
    },
    /** 가장 먼저 풀리는 하루 한도 시각(ms). 없으면 null */
    earliestRelease(models) {
      const map = active();
      const times = models.map((m) => map[m]?.until).filter((u) => Number.isFinite(u));
      return times.length ? Math.min(...times) : null;
    },
    clear() {
      writeMap(storage, {});
    }
  };
}
