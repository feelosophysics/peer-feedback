// 방명록 저장 규칙: "20자리, 18분마다 한 자리 회복"과 글 하나에 자리 하나를 규칙이 지키는지 본다.
// Firebase 규칙 가운데 여기서 쓰는 부분만 흉내 낸 작은 평가기로 돌린다. 실제 Firebase와 다른 점이 있다: 거기서는 빈칸만 있는 글이 통과하므로(/\S/가 기대와 다르게 동작) 빈 글은 앱이 보내기 전에 거른다.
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
    return Boolean(new Function(...Object.keys(scope), `return ${expr.replaceAll(".matches(", ".match(")}`)(...Object.values(scope)));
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
const body = (now, over = {}) => ({ name: "익명의 수달", text: "잘 쓰고 있어요", at: now, ...over });
/** 앱이 보내는 글쓰기 요청 */
function write(db, { now = NOW, over, id = newId(), t, clock = now } = {}) {
  const next = t ?? Math.max(db.guestbook?.gate?.t ?? 0, clock) + SLOT;
  return patch(db, { "guestbook/gate": { t: next, last: id }, [`guestbook/posts/${id}`]: body(now, over) }, now);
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
  const gate = { t: db.guestbook.gate.t + SLOT, last: a };
  assert.equal(patch(db, { "guestbook/gate": gate, [`guestbook/posts/${a}`]: body(NOW), [`guestbook/posts/${b}`]: body(NOW) }), null);
  assert.equal(patch(db, { [`guestbook/posts/${a}`]: body(NOW) }), null); // 자리 없이 글만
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
  for (const over of [{ text: "가".repeat(201) }, { text: 1 }, { name: "" }, { name: "가".repeat(13) }, { at: NOW - 1 }, { html: "x" }]) assert.equal(write(db, { over }), null, JSON.stringify(over));
  assert.equal(write(db, { id: "짧은id" }), null);
  assert.ok(write(db, { over: { text: "가".repeat(200) } }));
});

test("the owner's switch stops writing, and a PC clock a few minutes off still works", () => {
  assert.equal(write({ guestbook: { closed: true } }), null);
  assert.ok(write({ guestbook: { closed: false } }));
  assert.ok(write({}, { clock: NOW - 4 * MIN }));
  assert.ok(write({}, { clock: NOW + 4 * MIN }));
});
