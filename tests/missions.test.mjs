import test from "node:test";
import assert from "node:assert/strict";

import { MISSIONS, findMission } from "../src/missions.js";
import { buildAudioTranscriptPrompt, buildFullAnalysisPrompt, buildWebLlmPrompt, missionSection } from "../src/prompts.js";

test("every mission has an id, a short label, a scope and terms with unique spellings", () => {
  const ids = new Set();
  for (const m of MISSIONS) {
    assert.match(m.id, /^[AB]\d-\d$/);
    assert.ok(!ids.has(m.id), `duplicate ${m.id}`);
    ids.add(m.id);
    assert.ok(m.label.trim().length > 0 && m.label.length <= 30, `${m.id} label`);
    assert.ok(m.scope.trim().length > 0, `${m.id} scope`);
    assert.ok(m.terms.length > 0, `${m.id} terms`);
    for (const t of m.terms) {
      assert.ok(t.term.trim().length > 0);
      assert.ok(Array.isArray(t.variants));
    }
  }
});

test("findMission returns null when nothing is selected", () => {
  assert.equal(findMission(""), null);
  assert.equal(findMission("Z9-9"), null);
  assert.equal(findMission(MISSIONS[0].id), MISSIONS[0]);
});

const sample = {
  id: "A3-1",
  label: "문서 스캔",
  scope: "이미지 처리 파이프라인과 기하 변환",
  terms: [
    { term: "Canny", variants: ["캐니", "케니"] },
    { term: "투시 변환", variants: [] }
  ]
};

test("missionSection lists the scope and every term with its variants", () => {
  const text = missionSection(sample);
  assert.match(text, /A3-1 · 문서 스캔/);
  assert.match(text, /범위: 이미지 처리 파이프라인과 기하 변환/);
  assert.match(text, /- Canny \(캐니, 케니\)/);
  assert.match(text, /- 투시 변환\n?/);
  assert.equal(missionSection(null), "");
});

test("transcription prompt adds the glossary only when a mission is chosen, with a no-invention rule", () => {
  const withMission = buildAudioTranscriptPrompt({ mission: sample });
  assert.match(withMission.user, /\[미션 용어 — A3-1/);
  assert.match(withMission.system, /들리지 않은 용어를 적거나/);
  const without = buildAudioTranscriptPrompt({});
  assert.doesNotMatch(without.user, /미션 용어/);
  assert.doesNotMatch(without.system, /미션 용어/);
});

test("analysis and web prompts use the mission for relation and spelling, not as draft material", () => {
  const full = buildFullAnalysisPrompt({ numberedTranscript: "[1] 캐니로 엣지를 찾았어요", mission: sample });
  assert.match(full.system, /\[미션 참고 쓰는 법\]/);
  assert.match(full.system, /대화에 나오지 않은 용어·개념은 포인트와 초안에 넣지 않습니다/);
  assert.match(full.user, /\[미션 참고 — A3-1/);
  assert.doesNotMatch(buildFullAnalysisPrompt({ numberedTranscript: "[1] 안녕" }).system, /미션 참고 쓰는 법/);

  const web = buildWebLlmPrompt({ numberedTranscript: "[1] 안녕", mission: sample });
  assert.match(web, /\[미션 참고 쓰는 법\]/);
  assert.ok(web.indexOf("[미션 참고 —") > web.indexOf("---"), "mission data sits with the material, below the rules");
});
