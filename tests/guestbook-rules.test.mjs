// 방명록 저장 규칙: "20자리, 18분마다 한 자리 회복"과 글 하나에 자리 하나를 규칙이 지키는지 본다.
// Firebase 규칙 가운데 여기서 쓰는 부분만 흉내 낸 작은 평가기로 돌린다. 규칙의 replace는 JS와 달리 모두 바꾼다(공식 문서).
// 빈칸 검사에 matches(/\S/)를 쓰지 않는다. 실제 Firebase에서 빈칸만 있는 글이 통과했다. 줄바꿈만 있는 글은 앱이 거른다.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { rules } = JSON.parse(fs.readFileSync(new URL("../firebase/database.rules.json", import.meta.url), "utf8"));
const MIN = 60_000;
const SLOT = 18 * MIN;
const NOW = Date.parse("2026-12-27T12:00:00+09:00");

const at = (tree, path) => path.reduce((n, k) => (n && typeof n === "object" ? n[k] : undefined), tree) ?? null;
const snap = (tree, path) => ({
  val: () => at(tree, path),
  exists: () => at(tree, path) !== null,
  isString: () => typeof at(tree, path) === "string",
  isNumber: () => typeof at(tree, path) === "number",
  child: (p) => snap(tree, [...path, ...String(p).split("/")]),
  parent: () => snap(tree, path.slice(0, -1)),
  hasChildren: (keys) => keys.every((k) => at(tree, [...path, k]) !== null)
});

function check(expr, vars, before, after, path, now) {
  if (typeof expr === "boolean") return expr;
  const scope = { ...vars, now, data: snap(before, path), newData: snap(after, path) };
  try {
    return Boolean(new Function(...Object.keys(scope), `return ${expr.replaceAll(".matches(", ".match(").replaceAll(".replace(", ".replaceAll(")}`)(...Object.values(scope)));
  } catch {
    return false; // 규칙에서 난 오류는 거절이다
  }
}

function step(node, vars, key) {
  if (node[key]) return [node[key], vars];
  const wild = Object.keys(node).find((k) => k.startsWith("$"));
  return wild ? [node[wild], { ...vars, [wild]: key }] : [{}, vars];
}

/** 여러 자리를 한 번에 쓰는 요청(PATCH). 모두 통과하면 새 저장 상태를, 하나라도 막히면 null을 돌려준다. */
function patch(db, updates, now = NOW) {
  const after = structuredClone(db);
  const paths = Object.entries(updates).map(([p, value]) => {
    const path = p.split("/");
    let n = after;
    for (const k of path.slice(0, -1)) n = n[k] ??= {};
    if (value === null) delete n[path.at(-1)];
    else n[path.at(-1)] = value;
    return path;
  });
  for (const path of paths) {
    let [node, vars, writable] = [rules, {}, check(rules[".write"], {}, db, after, [], now)];
    path.forEach((k, i) => {
      [node, vars] = step(node, vars, k);
      if (node[".write"] !== undefined) writable ||= check(node[".write"], vars, db, after, path.slice(0, i + 1), now);
      if (node[".validate"] !== undefined && at(after, path.slice(0, i + 1)) !== null) writable &&= check(node[".validate"], vars, db, after, path.slice(0, i + 1), now);
    });
    const valid = (n, v, p) =>
      Object.keys(at(after, p) ?? {}).every((k) => {
        if (typeof at(after, p) !== "object") return true;
        const [n2, v2] = step(n, v, k);
        return (n2[".validate"] === undefined || check(n2[".validate"], v2, db, after, [...p, k], now)) && valid(n2, v2, [...p, k]);
      });
    if (!writable || !valid(node, vars, path)) return null;
  }
  return after;
}

let seq = 0;
const newId = () => `post${String(++seq).padStart(16, "0")}`;
const body = (now, over = {}) => ({ who: 12, text: "잘 쓰고 있어요", at: now, ...over });
/** 앱이 보내는 글쓰기 요청 */
function write(db, { now = NOW, over, id = newId(), t, clock = now, n = (db.guestbook?.gate?.n ?? 0) + 1 } = {}) {
  const next = t ?? Math.max(db.guestbook?.gate?.t ?? 0, clock) + SLOT;
  return patch(db, { "guestbook/gate": { t: next, last: id, n }, [`guestbook/posts/${id}`]: body(now, { no: n, ...over }) }, now);
}
const fill = (db, now) => {
  let n = 0;
  for (let next; (next = write(db, { now })); db = next) n++;
  return { db, n };
};

test("20 posts fit at once, then one slot reopens every 18 minutes", () => {
  const full = fill({}, NOW);
  assert.equal(full.n, 20);
  assert.equal(write(full.db, { now: NOW + SLOT - 1 }), null);
  assert.equal(fill(full.db, NOW + SLOT).n, 1);
  assert.equal(fill(full.db, NOW + 3 * SLOT).n, 3);
  assert.equal(fill(full.db, NOW + 48 * 60 * MIN).n, 20); // 오래 비어도 20자리를 넘지 않는다
});

test("nonstop posting for a day is held to about 100", () => {
  let db = {};
  let total = 0;
  for (let m = 0; m < 24 * 60; m++) {
    const r = fill(db, NOW + m * MIN);
    db = r.db;
    total += r.n;
  }
  assert.ok(total >= 95 && total <= 100, `${total}`);
});

test("one slot buys exactly one post, and a slot cannot be burned or skipped", () => {
  const db = write({});
  const [a, b] = [newId(), newId()];
  const gate = { t: db.guestbook.gate.t + SLOT, last: a, n: 2 };
  assert.equal(patch(db, { "guestbook/gate": gate, [`guestbook/posts/${a}`]: body(NOW, { no: 2 }), [`guestbook/posts/${b}`]: body(NOW, { no: 2 }) }), null);
  assert.equal(patch(db, { [`guestbook/posts/${a}`]: body(NOW, { no: 2 }) }), null); // 자리 없이 글만
  assert.equal(patch(db, { "guestbook/gate": gate }), null); // 글 없이 자리만
  assert.equal(patch(db, { "guestbook/gate": null }), null);
  assert.equal(write(db, { t: db.guestbook.gate.t }), null); // 시각을 밀지 않음
  assert.equal(write({}, { t: NOW - 1000 * SLOT }), null); // 빈자리를 부풀림
  assert.equal(write({}, { t: NOW + 20 * SLOT }), null); // 글 하나로 20자리를 모두 차지하기
  assert.equal(write(db, { t: db.guestbook.gate.t + 2 * SLOT }), null);
  assert.ok(write(db));
});

test("posts cannot be edited, deleted, or shaped differently", () => {
  const id = newId();
  const db = write({}, { id });
  assert.equal(patch(db, { [`guestbook/posts/${id}`]: null }), null);
  assert.equal(patch(db, { [`guestbook/posts/${id}/text`]: "바꿈" }), null);
  assert.equal(write(db, { id, over: { text: "덮어쓰기" } }), null);
  assert.equal(patch(db, { guestbook: null }), null);
  assert.equal(patch(db, { "guestbook/closed": true }), null);
  for (const over of [{ text: "가".repeat(201) }, { text: 1 }, { text: "   " }, { emoji: { laugh: 99 } }, { at: NOW - 1 }, { html: "x" }]) assert.equal(write(db, { over }), null, JSON.stringify(over));
  assert.equal(write(db, { id: "짧은id" }), null);
  assert.ok(write(db, { over: { text: "가".repeat(200) } }));
});

test("posts are numbered one by one, and nobody can write a name", () => {
  let db = {};
  for (let i = 0; i < 5; i++) db = write(db);
  assert.deepEqual(Object.values(db.guestbook.posts).map((p) => p.no), [1, 2, 3, 4, 5]);
  for (const n of [5, 7, 0, "6"]) assert.equal(write(db, { n }), null, String(n)); // 같은 번호, 건너뛰기, 글자
  assert.equal(write(db, { over: { no: 1 } }), null); // 남의 번호
  for (const over of [{ name: "홍길동" }, { who: "홍길동" }, { who: 100 }, { who: -1 }, { who: 1.5 }, { who: null }]) assert.equal(write(db, { over }), null, JSON.stringify(over));
  assert.ok(write(db, { over: { who: 0 } }) && write(db, { over: { who: 99 } }));
});

test("the owner's switch stops writing, and a PC clock a few minutes off still works", () => {
  assert.equal(write({ guestbook: { closed: true } }), null);
  assert.ok(write({ guestbook: { closed: false } }));
  assert.ok(write({}, { clock: NOW - 4 * MIN }));
  assert.ok(write({}, { clock: NOW + 4 * MIN }));
});

/** 앱이 보내는 이모지 요청 */
function react(db, id, n, { kind = "laugh", now = NOW, t, clock = now, extra = {} } = {}) {
  const old = db.guestbook.posts[id]?.emoji?.[kind] ?? 0;
  const next = t ?? Math.max(db.guestbook.emojiGate?.t ?? 0, clock) + n * MIN;
  return patch(db, { "guestbook/emojiGate": { t: next, post: id, kind }, [`guestbook/posts/${id}/emoji/${kind}`]: old + n, ...extra }, now);
}
const twoPosts = () => {
  const ids = [newId(), newId()];
  return { ids, db: write(write({}, { id: ids[0] }), { id: ids[1] }) };
};

test("100 emoji taps fit at once, then one reopens every minute", () => {
  let { ids: [a, b], db } = twoPosts();
  const fillEmoji = (now) => {
    let n = 0;
    for (let next; (next = react(db, a, 1, { now })); db = next) n++;
    return n;
  };
  for (let i = 0; i < 9; i++) db = react(db, b, 10);
  assert.equal(fillEmoji(NOW), 10);
  assert.equal(fillEmoji(NOW + MIN - 1), 0);
  assert.equal(fillEmoji(NOW + 10 * MIN), 10);
  assert.equal(fillEmoji(NOW + 48 * 60 * MIN), 100);
  assert.equal(db.guestbook.posts[b].emoji.laugh, 90);
  assert.ok(write(db), "이모지가 다 차도 글은 쓸 수 있다");
});

test("emoji counts only grow by what the limit was charged", () => {
  const { ids: [a, b], db } = twoPosts();
  for (const kind of ["laugh", "heart", "up", "sad", "wave", "whale", "anchor"]) assert.ok(react(db, a, 10, { kind }), kind);
  for (const n of [11, 0, -1, 1.5]) assert.equal(react(db, a, n), null, String(n));
  assert.equal(react(db, a, 1, { kind: "poop" }), null);
  assert.equal(react(db, newId(), 1), null); // 없는 글
  assert.equal(react(db, a, 1, { extra: { [`guestbook/posts/${b}/emoji/laugh`]: 5 } }), null); // 다른 글에 덤
  assert.equal(react(db, a, 1, { extra: { [`guestbook/posts/${a}/emoji/heart`]: 5 } }), null); // 다른 이모지에 덤
  assert.equal(patch(db, { [`guestbook/posts/${a}/emoji/laugh`]: 1 }), null); // 상한을 쓰지 않고 수만
  assert.equal(patch(db, { "guestbook/emojiGate": { t: NOW + MIN, post: a, kind: "laugh" } }), null); // 수 없이 상한만
  assert.equal(react(db, a, 1, { t: NOW + 50 * MIN }), null); // 한 번 누르고 50번을 차지하기
  assert.equal(react(db, a, 1, { t: NOW - 60 * MIN }), null); // 빈자리를 부풀림
  const once = react(db, a, 3);
  assert.equal(patch(once, { [`guestbook/posts/${a}/emoji/laugh`]: 9 }), null);
  assert.equal(patch(once, { [`guestbook/posts/${a}/emoji/laugh`]: null }), null);
  assert.equal(patch(once, { [`guestbook/posts/${a}/emoji`]: { laugh: 99 } }), null);
  assert.equal(patch(once, { [`guestbook/posts/${a}/text`]: "바꿈" }), null);
  assert.equal(patch(once, { "guestbook/emojiGate": null }), null);
});

test("the owner's switch stops emoji too, and a PC clock a few minutes off still works", () => {
  const { ids: [a], db } = twoPosts();
  assert.equal(react({ guestbook: { ...db.guestbook, closed: true } }, a, 1), null);
  assert.ok(react(db, a, 1, { clock: NOW - 4 * MIN }));
  assert.ok(react(db, a, 1, { clock: NOW + 4 * MIN }));
});
