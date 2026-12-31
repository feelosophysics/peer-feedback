// 둘러보기 예시: 결과 형식이 바뀌거나 예시 글을 고쳤을 때, 빈칸이 생기거나 대본에 없는 말을 인용한 채 배포되지 않게 본다.
import test from "node:test";
import assert from "node:assert/strict";
import { buildAnalysis } from "../src/habits.js";
import { CRITERIA_KEYS, sentenceForPrefix } from "../src/utils.js";
import { TOUR_SAMPLE as S } from "../src/tour-sample.js";
import { draftBullet } from "../src/tour-view.js";

const analysis = buildAnalysis(S.entries, S.analysisRaw, S.sections, S.mission);

test("every observation in the sample survives the real analysis, on the line it names", () => {
  for (const key of ["questions", "confusions", "feedbacks", "explanations"]) {
    assert.deepEqual(analysis[key].map((x) => x.line), S.analysisRaw[key].map((x) => x.line), key);
  }
  assert.equal(analysis.summary.topics.length, S.analysisRaw.summary.topics.length);
  assert.equal(analysis.summary.todos.length, S.analysisRaw.summary.todos.length);
  assert.equal(analysis.terms.length, S.mission.terms.length);
  for (const r of S.analysisRaw.roles) assert.deepEqual([analysis.roles[r.speaker].role, analysis.roles[r.speaker].line], [r.role, r.line]);
});

test("the reflection has no empty card: times are trusted and both speaking rates are measured", () => {
  assert.equal(analysis.time.basis, "time");
  assert.equal(analysis.flow.basis, "time");
  for (const s of analysis.speakers) assert.ok(Number.isFinite(analysis.per[s].rate), s);
});

test("drafts quote only what was said, and every criterion points at a real sentence", () => {
  const talk = S.entries.map((e) => e.text).join("\n");
  S.drafts.forEach((d, i) => {
    for (const [, quote] of d.text.matchAll(/“([^”]+)”/g)) assert.ok(talk.includes(quote), quote);
    for (const key of CRITERIA_KEYS) {
      assert.ok(S.criteria[i][key].length > 0, key);
      for (const p of S.criteria[i][key]) assert.ok(sentenceForPrefix(d.text, p), p);
    }
    assert.ok(draftBullet(d.text, S.glance.bullets[i]), S.glance.bullets[i]);
  });
});
