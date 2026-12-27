// 방명록 앱 쪽: 상한 계산, 겹쳤을 때 다시 보내기, 두 번 올리지 않기, 글 다듬기와 시각 표시.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { GUESTBOOK_NAME_MAX, GUESTBOOK_SLOT_MS, GUESTBOOK_SLOTS, GUESTBOOK_TEXT_MAX } from "../src/constants.js";
import { cleanName, cleanText, createGuestbook, postTime, randomName, toPosts, waitMs } from "../src/guestbook.js";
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
      if (status === 200) state.gate = body.gate;
      return reply({}, status);
    }
    return reply(url.includes("/gate.json") ? state.gate : url.includes("/closed.json") ? closed : null);
  };
  return { state, book: createGuestbook({ baseUrl: "https://db.example.com", fetchFn, now: () => NOW }) };
}
const hi = { name: "익명의 수달", text: "안녕하세요" };

test("the app and the stored rules use the same limits", () => {
  const rules = fs.readFileSync(new URL("../firebase/database.rules.json", import.meta.url), "utf8");
  assert.ok(rules.includes(`<= now + ${GUESTBOOK_SLOTS * GUESTBOOK_SLOT_MS} `));
  assert.ok(rules.includes(`data.child('t').val() + ${GUESTBOOK_SLOT_MS})`));
  assert.ok(rules.includes(`length <= ${GUESTBOOK_TEXT_MAX} `) && rules.includes(`length <= ${GUESTBOOK_NAME_MAX} `));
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

test("text and names are tidied, and blank or odd posts are left out", () => {
  assert.equal(cleanText("  첫 줄\r\n\n\n\n둘째 줄  "), "첫 줄\n\n둘째 줄");
  assert.equal(cleanText(" \n\u200b\u3164 "), "");
  assert.equal(cleanText("🧊"), "🧊");
  assert.equal(cleanName("  긴\n별명을   아주 길게 적었어요 "), "긴 별명을 아주 길게");
  for (let i = 0; i < 100; i++) assert.ok(randomName().length <= GUESTBOOK_NAME_MAX);
  const posts = toPosts({ a: { name: "가", text: "먼저", at: 1 }, b: { name: "나", text: "나중", at: 2 }, c: { name: "다", text: "  ", at: 3 }, d: null, e: { text: 1 } });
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
