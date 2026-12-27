// 방명록 앱 쪽: 상한 계산, 겹쳤을 때 다시 보내기, 두 번 올리지 않기, 글 다듬기와 시각 표시.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { GUESTBOOK_EMOJI, GUESTBOOK_EMOJI_PER_POST, GUESTBOOK_EMOJI_SLOT_MS, GUESTBOOK_EMOJI_SLOTS, GUESTBOOK_SLOT_MS, GUESTBOOK_SLOTS, GUESTBOOK_TEXT_MAX } from "../src/constants.js";
import { cleanText, createGuestbook, emojiRoom, nameOf, postTime, randomWho, toPosts, waitMs } from "../src/guestbook.js";
import { createLocalFetch } from "../src/guestbook-local.js";

const NOW = Date.parse("2026-12-27T12:00:00+09:00");
const MIN = 60_000;
const reply = (value, status = 200) => ({ ok: status < 400, status, json: async () => value });

/** gate를 가진 가짜 저장소. onPatch(body, state)가 HTTP 상태를 정한다. */
function store(gate, onPatch, { closed = null } = {}) {
  const state = { gate, patches: [] };
  const fetchFn = async (url, init = {}) => {
    if (init.method === "PATCH") {
      const body = JSON.parse(init.body);
      state.patches.push(body);
      const status = onPatch(body, state);
      if (status === 200) state.gate = body.gate ?? body.emojiGate;
      return reply({}, status);
    }
    return reply(/\/(gate|emojiGate)\.json/.test(url) ? state.gate : url.includes("/closed.json") ? closed : null);
  };
  return { state, book: createGuestbook({ baseUrl: "https://db.example.com", fetchFn, now: () => NOW }) };
}
const hi = { who: 12, text: "안녕하세요" };

test("the app and the stored rules use the same limits", () => {
  const rules = fs.readFileSync(new URL("../firebase/database.rules.json", import.meta.url), "utf8");
  assert.ok(rules.includes(`<= now + ${GUESTBOOK_SLOTS * GUESTBOOK_SLOT_MS} `));
  assert.ok(rules.includes(`data.child('t').val() + ${GUESTBOOK_SLOT_MS})`));
  assert.ok(rules.includes(`length <= ${GUESTBOOK_TEXT_MAX} `));
  assert.ok(rules.includes(`<= now + ${GUESTBOOK_EMOJI_SLOTS * GUESTBOOK_EMOJI_SLOT_MS} `) && rules.includes(` * ${GUESTBOOK_EMOJI_SLOT_MS})`));
  assert.ok(rules.includes(`(${GUESTBOOK_EMOJI.map(([kind]) => kind).join("|")})`) && rules.includes(` <= ${GUESTBOOK_EMOJI_PER_POST} `));
});

test("a full book reports the wait and sends nothing", async () => {
  assert.equal(waitMs(undefined, NOW), 0);
  assert.equal(waitMs(NOW + 19 * GUESTBOOK_SLOT_MS, NOW), 0);
  const { state, book } = store({ t: NOW + 19 * GUESTBOOK_SLOT_MS + 7 * MIN, last: "x" }, () => 200);
  assert.deepEqual(await book.add(hi), { full: 7 * MIN });
  assert.equal(state.patches.length, 0);
});

test("losing a slot to someone else retries with a fresh slot", async () => {
  const { state, book } = store(null, (body, s) => {
    if (s.patches.length > 1) return 200;
    s.gate = { t: NOW + GUESTBOOK_SLOT_MS, last: "다른 사람" };
    return 401;
  });
  assert.equal((await book.add(hi)).post.text, "안녕하세요");
  assert.deepEqual(state.patches.map((p) => p.gate.t), [NOW + GUESTBOOK_SLOT_MS, NOW + 2 * GUESTBOOK_SLOT_MS]);
});

test("a lost reply does not post twice, and other refusals explain themselves", async () => {
  const lost = store(null, (body, s) => ((s.gate = body.gate), 503));
  assert.ok((await lost.book.add(hi)).post);
  assert.equal(lost.state.patches.length, 1);
  assert.deepEqual(await store(null, () => 401, { closed: true }).book.add(hi), { closed: true });
  await assert.rejects(store(null, () => 401).book.add(hi), /시계/);
  await assert.rejects(store(null, () => 500).book.add(hi), /500/);
  await assert.rejects(store(null, () => 200).book.add({ ...hi, text: " \n " }), /비어/);
});

test("every nickname number has its own name, and posts carry their number", async () => {
  assert.equal(new Set(Array.from({ length: 100 }, (_, i) => nameOf(i))).size, 100);
  assert.equal(nameOf(12), "졸린 수달");
  assert.deepEqual([randomWho(() => 0), randomWho(() => 0.9999)], [0, 99]);
  const { state, book } = store({ t: 0, last: "x", n: 41 }, () => 200);
  const { post } = await book.add(hi);
  assert.deepEqual([post.no, post.name, state.patches[0].gate.n], [42, "졸린 수달", 42]);
  assert.deepEqual(Object.keys(state.patches[0][`posts/${post.id}`]).sort(), ["at", "no", "text", "who"]);
});

test("text is tidied, and blank or odd posts are left out", () => {
  assert.equal(cleanText("  첫 줄\r\n\n\n\n둘째 줄  "), "첫 줄\n\n둘째 줄");
  assert.equal(cleanText(" \n\u200b\u3164 "), "");
  assert.equal(cleanText("🧊"), "🧊");
  const posts = toPosts({ a: { no: 1, who: 0, text: "먼저", at: 1 }, b: { no: 2, who: 0, text: "나중", at: 2 }, c: { no: 3, who: 0, text: "  ", at: 3 }, d: null, e: { text: 1 }, f: { no: 4, who: 100, text: "없는 별명", at: 4 }, g: { name: "홍길동", text: "옛 모양", at: 5 } });
  assert.deepEqual(posts.map((p) => p.id), ["b", "a"]);
});

test("times read naturally in Korean time", () => {
  const at = (s) => postTime(Date.parse(s), NOW);
  assert.equal(postTime(NOW + 5000, NOW), "방금");
  assert.equal(postTime(NOW - 12 * MIN, NOW), "12분 전");
  assert.equal(at("2026-12-27T00:05:00+09:00"), "11시간 전");
  assert.equal(at("2026-12-26T21:40:00+09:00"), "어제 21:40");
  assert.equal(at("2026-12-20T09:00:00+09:00"), "12월 20일");
  assert.equal(at("2025-12-20T09:00:00+09:00"), "2025년 12월 20일");
});

test("older pages continue without gaps or repeats", async () => {
  const book = createGuestbook({ baseUrl: "https://db.example.com", fetchFn: createLocalFetch({ now: () => NOW }), now: () => NOW });
  const first = await book.load();
  assert.deepEqual([first.posts.length, first.more], [20, true]);
  const second = await book.load({ before: first.posts.at(-1).at });
  assert.deepEqual([second.posts.length, second.more], [10, false]);
  assert.equal(new Set([...first.posts, ...second.posts].map((p) => p.id)).size, 30);
});

const S = GUESTBOOK_EMOJI_SLOT_MS;
const tap = { id: "post", kind: "laugh", count: 4 };

test("emoji room counts down to the limit and says when one reopens", () => {
  assert.deepEqual(emojiRoom(undefined, NOW), { room: GUESTBOOK_EMOJI_SLOTS, waitMs: 0 });
  assert.deepEqual(emojiRoom(NOW - 9 * S, NOW), { room: GUESTBOOK_EMOJI_SLOTS, waitMs: 0 });
  assert.deepEqual(emojiRoom(NOW + 97.5 * S, NOW), { room: 2, waitMs: 0 });
  assert.deepEqual(emojiRoom(NOW + 100 * S, NOW), { room: 0, waitMs: S });
});

test("emoji taps go out together, and only as many as fit", async () => {
  const empty = store(null, () => 200);
  assert.deepEqual(await empty.book.react(tap), { added: 4, waitMs: 0, closed: false });
  assert.deepEqual(empty.state.patches, [{ emojiGate: { t: NOW + 4 * S, post: "post", kind: "laugh" }, "posts/post/emoji/laugh": { ".sv": { increment: 4 } } }]);
  const nearly = store({ t: NOW + 97 * S }, () => 200);
  assert.deepEqual(await nearly.book.react(tap), { added: 3, waitMs: S, closed: false });
  const full = store({ t: NOW + 100 * S }, () => 200);
  assert.deepEqual(await full.book.react(tap), { added: 0, waitMs: S, closed: false });
  assert.equal(full.state.patches.length, 0);
});

test("emoji retries after a clash, never adds twice, and stops when closed", async () => {
  const clash = store(null, (body, s) => (s.patches.length > 1 ? 200 : ((s.gate = { t: NOW + S, post: "다른 글", kind: "up" }), 401)));
  assert.equal((await clash.book.react(tap)).added, 4);
  assert.deepEqual(clash.state.patches.map((p) => p.emojiGate.t), [NOW + 4 * S, NOW + 5 * S]);
  const lost = store(null, (body, s) => ((s.gate = body.emojiGate), 503));
  assert.equal((await lost.book.react(tap)).added, 4);
  assert.equal(lost.state.patches.length, 1);
  assert.equal((await store(null, () => 401, { closed: true }).book.react(tap)).closed, true);
  await assert.rejects(store(null, () => 401).book.react(tap), /시계/);
  await assert.rejects(store(null, () => 500).book.react(tap), /500/);
});

test("odd emoji counts are left out, and the example store adds them up", async () => {
  const [p] = toPosts({ a: { no: 1, who: 0, text: "글", at: 1, emoji: { laugh: 2, up: 0, sad: -1, wave: "3", poop: 5 } } });
  assert.deepEqual(p.emoji, { laugh: 2 });
  const book = createGuestbook({ baseUrl: "https://db.example.com", fetchFn: createLocalFetch({ now: () => NOW }), now: () => NOW });
  await book.react({ id: "example-0", kind: "laugh", count: 3 });
  await book.react({ id: "example-0", kind: "anchor", count: 1 });
  assert.deepEqual((await book.load()).posts[0].emoji, { laugh: 10, up: 2, wave: 1, anchor: 1 });
});
