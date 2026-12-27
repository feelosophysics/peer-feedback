import test from "node:test";
import assert from "node:assert/strict";
import { DRAFT_WAIT_LATE_SEC, draftWaitNote } from "../src/wait-note.js";

test("the wait note tells the usual time first, then says it is running late", () => {
  assert.match(draftWaitNote(0).text, /보통 1분 안팎/);
  assert.equal(draftWaitNote(12.7).passed, "12초 지났어요");
  assert.match(draftWaitNote(DRAFT_WAIT_LATE_SEC - 1).text, /보통 1분 안팎/);
  assert.match(draftWaitNote(DRAFT_WAIT_LATE_SEC).text, /평소보다 오래/);
  assert.equal(draftWaitNote(125).passed, "2분 5초 지났어요");
});
