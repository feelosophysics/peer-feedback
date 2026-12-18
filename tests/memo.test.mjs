import test from "node:test";
import assert from "node:assert/strict";
import { MEMO_MAX_CHARS, createMemo, insertStamp, memoStamp } from "../src/memo.js";
import { buildFullAnalysisPrompt, buildHabitAnalysisPrompt, buildRefinePrompt, buildWebLlmPrompt } from "../src/prompts.js";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

const MIN = 60 * 1000;

test("memo survives a reload and keeps the switches (use off, stamp on by default)", () => {
  const storage = memoryStorage();
  const memo = createMemo({ storage, now: () => 0 });
  assert.deepEqual(memo.get(), { text: "", use: true, stamp: true, touchedAt: 0 });
  memo.setText("변수 이름 설명이 좋았음");
  memo.setUse(true);
  memo.setStamp(false);
  const reopened = createMemo({ storage, now: () => 0 });
  assert.equal(reopened.get().text, "변수 이름 설명이 좋았음");
  assert.equal(reopened.get().use, true);
  assert.equal(reopened.get().stamp, false);
});

test("memo expires 30 minutes after the last touch, and only when there is text", () => {
  let t = 0;
  const memo = createMemo({ storage: memoryStorage(), now: () => t });
  assert.equal(memo.expiresAt(), 0);
  memo.setUse(true); // 글이 없으면 스위치만으로는 기한이 생기지 않는다
  assert.equal(memo.expiresAt(), 0);
  memo.setText("메모");
  assert.equal(memo.expiresAt(), 30 * MIN);
  t = 29 * MIN;
  assert.equal(memo.isExpired(), false);
  memo.touch(); // 녹음·정리 중이거나 화면을 쓰는 중이면 미뤄진다
  t = 58 * MIN;
  assert.equal(memo.isExpired(), false);
  t = 59 * MIN;
  assert.equal(memo.isExpired(), true);
});

test("clearText keeps the switches, clear resets everything", () => {
  const memo = createMemo({ storage: memoryStorage(), now: () => 0 });
  memo.setText("a");
  memo.setUse(true);
  memo.clearText();
  assert.equal(memo.get().text, "");
  assert.equal(memo.get().use, true);
  assert.equal(memo.expiresAt(), 0);
  memo.setText("b");
  memo.clear();
  assert.deepEqual(memo.get(), { text: "", use: true, stamp: true, touchedAt: 0 });
});

test("forDraft returns the memo only while the switch is on", () => {
  const memo = createMemo({ storage: memoryStorage(), now: () => 0 });
  memo.setText("  화면 공유 때 구조도가 깔끔했음  ");
  // 스위치는 처음부터 켜져 있다
  assert.equal(memo.forDraft(), "화면 공유 때 구조도가 깔끔했음");
  memo.setUse(false);
  assert.equal(memo.forDraft(), "");
  memo.setUse(true);
  assert.equal(memo.forDraft(), "화면 공유 때 구조도가 깔끔했음");
  memo.setText("   ");
  assert.equal(memo.forDraft(), "");
});

test("memo is capped and still works when storage is blocked", () => {
  const memo = createMemo({ storage: memoryStorage(), now: () => 0 });
  memo.setText("가".repeat(MEMO_MAX_CHARS + 10));
  assert.equal(memo.get().text.length, MEMO_MAX_CHARS);

  const blocked = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
  const tabOnly = createMemo({ storage: blocked, now: () => 0 });
  tabOnly.setText("이 탭에서만");
  assert.equal(tabOnly.get().text, "이 탭에서만");
  tabOnly.clear();
  assert.equal(tabOnly.get().text, "");
});

test("memoStamp and insertStamp write the recording clock in front of a new line", () => {
  assert.equal(memoStamp(0), "[00:00] ");
  assert.equal(memoStamp(750), "[12:30] ");
  assert.equal(memoStamp(3723.9), "[1:02:03] ");
  assert.deepEqual(insertStamp("첫 줄", 3, 3, 65), { text: "첫 줄\n[01:05] ", caret: 12 });
  // 고른 글은 새 줄로 바뀐다
  assert.deepEqual(insertStamp("abcd", 1, 3, 5), { text: "a\n[00:05] d", caret: 10 });
  // 빈 메모에서 처음 적을 때는 줄바꿈 없이 시각만
  assert.deepEqual(insertStamp("", 0, 0, 5, { newline: false }), { text: "[00:05] ", caret: 8 });
});

test("prompts carry the memo as a separate source only when given", () => {
  const transcript = "[1] 화자1: 안녕하세요";
  const without = buildFullAnalysisPrompt({ numberedTranscript: transcript });
  assert.doesNotMatch(without.system, /\[메모 쓰는 법\]/);
  assert.doesNotMatch(without.user, /\[사용자 메모\]/);

  const withMemo = buildFullAnalysisPrompt({ numberedTranscript: transcript, memo: "[12:30] 구조도가 깔끔했음" });
  assert.match(withMemo.system, /\[메모 쓰는 법\]/);
  assert.match(withMemo.system, /대본과 별개의 근거/);
  assert.match(withMemo.user, /\[사용자 메모\]\n\[12:30\] 구조도가 깔끔했음/);
  // 대본이 맨 뒤에 온다
  assert.ok(withMemo.user.indexOf("[사용자 메모]") < withMemo.user.indexOf("[대화 대본"));

  const drafts = [{ from: "화자1", to: "화자2", text: "a" }, { from: "화자2", to: "화자1", text: "b" }];
  const refine = buildRefinePrompt({ drafts, roles: {}, numberedTranscript: transcript, memo: "구조도" });
  assert.match(refine.system, /근거는 \[대화 대본\]과 \[사용자 메모\]입니다/);
  assert.match(refine.user, /\[사용자 메모\]\n구조도/);
  const refinePlain = buildRefinePrompt({ drafts, roles: {}, numberedTranscript: transcript });
  assert.match(refinePlain.system, /근거는 \[대화 대본\]에 있는 내용뿐입니다/);

  const web = buildWebLlmPrompt({ numberedTranscript: transcript, memo: "구조도" });
  assert.match(web, /\[메모 쓰는 법\]/);
  assert.match(web, /\[사용자 메모\]\n구조도/);
  assert.doesNotMatch(buildWebLlmPrompt({ numberedTranscript: transcript }), /메모/);

  // 돌아보기 관찰 전용 호출에는 메모를 보내지 않는다
  assert.doesNotMatch(buildHabitAnalysisPrompt({ numberedTranscript: transcript }).user, /메모/);
});
