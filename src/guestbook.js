// 방명록 저장·읽기(Firebase Realtime Database REST, SDK 없음).
// - 저장 모양: guestbook/posts/<글 번호> = { name, text, at }, guestbook/gate = { t, last }, guestbook/closed = 글쓰기 멈춤
// - 상한은 "20자리, 18분마다 한 자리 회복"이다. gate.t는 찬 자리가 모두 비는 시각이고, 글 하나가 이 시각을 18분 민다.
//   막는 것은 저장하는 쪽의 규칙(firebase/database.rules.json)이고, 여기서는 규칙에 맞는 값을 계산해 보낸다.
// - 글과 gate를 한 요청으로 함께 보낸다. 여럿이 동시에 쓰면 한 명만 통과하므로 나머지는 새 자리로 다시 보낸다.
import { GUESTBOOK_NAME_MAX, GUESTBOOK_SLOT_MS, GUESTBOOK_SLOTS, GUESTBOOK_TEXT_MAX, USAGE_DB_URL } from "./constants.js";

const TIMEOUT_MS = 8000;
const PAGE = 20;
const MAX_TRIES = 5;
const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const MOODS = ["배고픈", "졸린", "새벽의", "느긋한", "신난", "수줍은", "바쁜", "엉뚱한", "든든한", "궁금한"];
const ANIMALS = ["너구리", "고래", "수달", "펭귄", "거북이", "갈매기", "문어", "해달", "돌고래", "오징어"];

/** 자동 별명. 공용 PC라 기억하지 않고 페이지를 열 때마다 새로 붙인다. */
export function randomName(random = Math.random) {
  const pick = (list) => list[Math.floor(random() * list.length)];
  return `${pick(MOODS)} ${pick(ANIMALS)}`;
}

/** 앞뒤 빈칸을 떼고, 빈 줄이 이어지면 하나만 남긴다. 보이는 글자가 없으면 빈 문자열 */
export function cleanText(text) {
  const t = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return /[^\s\u200b-\u200f\u2060\u3164\ufeff]/.test(t) ? t.slice(0, GUESTBOOK_TEXT_MAX) : "";
}

export function cleanName(name) {
  return cleanText(String(name ?? "").replace(/\s+/g, " ")).slice(0, GUESTBOOK_NAME_MAX).trim();
}

/** 지금 쓸 수 있을 때까지 남은 시간(ms). 0이면 바로 쓸 수 있다. */
export function waitMs(gateT, now) {
  return Math.max(0, (gateT || 0) - (now + (GUESTBOOK_SLOTS - 1) * GUESTBOOK_SLOT_MS));
}

/** 작성 시각을 한국 시각으로: "방금" · "12분 전" · "3시간 전" · "어제 21:40" · "12월 20일" · "2025년 12월 20일" */
export function postTime(at, now) {
  const min = Math.floor((now - at) / 60000);
  if (min < 1) return "방금";
  if (min < 60) return `${min}분 전`;
  const a = new Date(at + KST_OFFSET_MS);
  const n = new Date(now + KST_OFFSET_MS);
  const days = Math.floor((now + KST_OFFSET_MS) / DAY_MS) - Math.floor((at + KST_OFFSET_MS) / DAY_MS);
  if (days === 0) return `${Math.floor(min / 60)}시간 전`;
  if (days === 1) return `어제 ${String(a.getUTCHours()).padStart(2, "0")}:${String(a.getUTCMinutes()).padStart(2, "0")}`;
  const date = `${a.getUTCMonth() + 1}월 ${a.getUTCDate()}일`;
  return a.getUTCFullYear() === n.getUTCFullYear() ? date : `${a.getUTCFullYear()}년 ${date}`;
}

function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => ID_CHARS[b % 64]).join("");
}

/** 저장된 값 → 최근 글부터 [{ id, name, text, at }]. 모양이 이상한 글은 뺀다. */
export function toPosts(raw) {
  return Object.entries(raw || {})
    .filter(([, p]) => p && typeof p.name === "string" && typeof p.text === "string" && Number.isFinite(p.at) && cleanText(p.text))
    .map(([id, { name, text, at }]) => ({ id, name: cleanName(name) || "이름 없음", text, at }))
    .sort((a, b) => b.at - a.at);
}

export function createGuestbook({ baseUrl = USAGE_DB_URL, fetchFn = (...a) => fetch(...a), now = Date.now } = {}) {
  async function request(path, init) {
    const res = await fetchFn(`${baseUrl}/guestbook${path}`, { credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    return res.json();
  }
  const readGate = () => request("/gate.json");

  return {
    enabled: Boolean(baseUrl),
    /** 최근 글부터 20개. before(글의 at)를 주면 그보다 오래된 20개. 돌려주는 값: { posts, more } */
    async load({ before = null } = {}) {
      const until = before === null ? "" : `&endAt=${before - 1}`;
      const raw = await request(`/posts.json?orderBy=%22at%22&limitToLast=${PAGE + 1}${until}`);
      // 하나 더 받아 이전 글이 있는지 본다. 이상한 글을 빼기 전의 수로 세야 이어 보기가 끊기지 않는다.
      return { posts: toPosts(raw).slice(0, PAGE), more: Object.keys(raw || {}).length > PAGE };
    },
    /** 글쓰기 상태: { closed, waitMs } */
    async status() {
      const [gate, closed] = await Promise.all([readGate(), request("/closed.json")]);
      return { closed: closed === true, waitMs: waitMs(gate?.t, now()) };
    },
    /** 글을 올린다. 돌려주는 값: { post } | { full: 남은 ms } | { closed: true }. 그 밖의 실패는 던진다. */
    async add({ name, text }) {
      const post = { id: newId(), name: cleanName(name), text: cleanText(text) };
      if (!post.name || !post.text) throw new Error("별명이나 글이 비어 있어요.");
      let gate = await readGate();
      for (let i = 0; i < MAX_TRIES; i++) {
        const wait = waitMs(gate?.t, now());
        if (wait > 0) return { full: wait };
        const body = {
          gate: { t: Math.max(gate?.t || 0, now()) + GUESTBOOK_SLOT_MS, last: post.id },
          [`posts/${post.id}`]: { name: post.name, text: post.text, at: { ".sv": "timestamp" } }
        };
        let failure;
        try {
          await request(".json", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
          return { post: { ...post, at: now() } };
        } catch (err) {
          failure = err;
        }
        const before = gate?.t;
        gate = await readGate();
        // 답을 받지 못했을 뿐 저장됐을 수 있다. 다시 보내 두 번 올리지 않게 먼저 확인한다.
        if (gate?.last === post.id) return { post: { ...post, at: now() } };
        if (failure.status !== 401) throw failure;
        // 자리가 그대로인데 거절됐으면 다른 사람과 겹친 것이 아니다.
        if (gate?.t === before) {
          if ((await request("/closed.json")) === true) return { closed: true };
          throw new Error("저장소가 글을 받지 않았어요. 컴퓨터 시계가 맞는지 확인해 주세요.");
        }
      }
      throw new Error("여러 명이 함께 쓰고 있어요. 잠시 뒤 다시 올려 주세요.");
    }
  };
}
