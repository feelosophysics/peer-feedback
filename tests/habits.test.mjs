import test from "node:test";
import assert from "node:assert/strict";

import {
  aggregateRecords,
  buildAnalysis,
  buildObservationRecord,
  computeHabitStats,
  labelOfRole,
  parseLineCodes,
  recordsToMarkdown,
  swapRoles
} from "../src/habits.js";
import { analyzeConversation } from "../src/pipeline.js";
import { normalizeDrafts, salvageDraftsFromText } from "../src/utils.js";

const ENTRIES = [
  { speaker: "화자1", text: "README는 어디까지 보셨어요?" },
  { speaker: "화자2", text: "설치까지만 봤어요" },
  { speaker: "화자1", text: "그 방식을 고른 이유가 있어요? 다른 방법도 있었을 텐데요" },
  { speaker: "화자1", text: "배열 대신 맵을 썼다면 어땠을까요" },
  { speaker: "화자2", text: "테스트가 3초 걸려서 나눴어요. 예를 들어 이름이 비어 있으면 느려져요" },
  { speaker: "화자2", text: "그 경우는 아직 확인 못 했어요" }
];

const RAW = {
  roles: [
    { speaker: "화자1", role: "평가자", line: 1, quote: "README는 어디까지 보셨어요" },
    { speaker: "화자2", role: "피평가자", line: 5, quote: "테스트가 3초 걸려서 나눴어요" }
  ],
  topics: [{ from: 1, to: 5, relation: "미션 관련" }, { from: 6, to: 6, relation: "잡담" }],
  lines: ["1 ?0 S", "3 ?3^", "4 ?4", "5 R E", "6 L", "99 ?1", "2 X Z"],
  examples: [
    { code: "R", line: 5, quote: "테스트가 3초 걸려서 나눴어요" },
    { code: "R", line: 1, quote: "README는 어디까지 보셨어요" }, // 그 줄에 R이 없어 버림
    { code: "?", line: 3, quote: "그 방식을 고른 이유가 있어요" },
    { code: "L", line: 6, quote: "대본에 없는 말" } // 대본에 없어 버림
  ],
  suggestions: [
    { speaker: "화자1", text: "다음엔 질문을 하나씩 나눠 물어보면 어떨까요?", line: 3, quote: "그 방식을 고른 이유가 있어요" },
    { speaker: "화자2", text: "한계를 먼저 말해 보면 어떨까요?", quote: "없는 인용" }
  ]
};

test("parseLineCodes reads question depth, follow-ups, behaviors and labels, ignoring bad lines and unknown codes", () => {
  const marks = parseLineCodes(["1 ?3 R", "2 ^", "3 화자2 ?", "4 xE", "abc", "9 ?2"], 4);
  assert.deepEqual(marks[0], { question: "3", followUp: false, behaviors: ["R"], speaker: "" });
  assert.deepEqual(marks[1], { question: "0", followUp: true, behaviors: [], speaker: "" }); // 꼬리질문은 질문
  assert.deepEqual(marks[2], { question: "0", followUp: false, behaviors: [], speaker: "화자2" });
  assert.deepEqual(marks[3].behaviors, ["X", "E"]);
});

test("buildAnalysis counts in the browser, verifies quotes against the transcript, and keeps suggestions per speaker", () => {
  const a = buildAnalysis(ENTRIES, RAW);
  assert.deepEqual(a.speakers, ["화자1", "화자2"]);
  const s1 = a.stats.bySpeaker.화자1;
  assert.equal(s1.questions, 3);
  assert.equal(s1.turns, 2);
  assert.equal(s1.questionTurns, 2);
  assert.equal(s1.stackedTurns, 1); // 3·4번 줄: 한 차례에 질문 둘
  assert.equal(s1.followUps, 1);
  assert.deepEqual([s1.depth["3"], s1.depth["4"], s1.depth["0"]], [1, 1, 1]);
  assert.equal(s1.behaviors.S, 1);
  const s2 = a.stats.bySpeaker.화자2;
  assert.deepEqual([s2.behaviors.R, s2.behaviors.E, s2.behaviors.L, s2.behaviors.X], [1, 1, 1, 1]);
  assert.equal(s2.questions, 0);
  // 내용의 양은 공백을 뺀 글자 수
  assert.equal(a.stats.totalChars, ENTRIES.reduce((n, e) => n + e.text.replace(/\s+/g, "").length, 0));
  assert.ok(a.stats.relationShare["미션 관련"] > a.stats.relationShare["잡담"]);

  assert.deepEqual(a.examples.map((x) => [x.code, x.speaker, x.line]), [["R", "화자2", 5], ["Q3", "화자1", 3]]);
  assert.equal(a.suggestions.length, 2);
  assert.equal(a.suggestions[0].line, 3);
  assert.equal(a.suggestions[1].quote, ""); // 인용이 대본에 없으면 인용만 비움
  assert.equal(a.roles.화자1.role, "평가자");
  assert.equal(a.roles.화자2.line, 5);
  assert.equal(a.hasCodes, true);
});

test("roles fall back to 'whoever asks more is the reviewer', and ⇄ only swaps the labels", () => {
  const a = buildAnalysis(ENTRIES, { ...RAW, roles: [{ speaker: "화자1", role: "피평가자" }, { speaker: "화자2", role: "피평가자" }] });
  assert.equal(a.roles.화자1.role, "평가자");
  assert.equal(a.roles.화자2.role, "피평가자");

  const swapped = swapRoles(a.roles);
  assert.equal(swapped.화자1.role, "피평가자");
  assert.equal(labelOfRole(swapped, "평가자"), "화자2");
  // 초안은 화자 기준이라 역할을 바꿔도 내용·방향이 그대로다.
  const drafts = normalizeDrafts([{ from: "화자1", to: "화자2", text: "A" }, { from: "Speaker 2", to: "화자1", text: "B" }], ["화자1", "화자2"]);
  assert.deepEqual(drafts.map((d) => [d.from, d.to, d.text]), [["화자1", "화자2", "A"], ["화자2", "화자1", "B"]]);
});

test("computeHabitStats leaves unknown speakers out of the per-person counts", () => {
  const stats = computeHabitStats([{ speaker: "불명", chars: 5, question: "1", followUp: false, behaviors: [], relation: null }], ["화자1"]);
  assert.equal(stats.bySpeaker.화자1.lines, 0);
  assert.equal(stats.totalChars, 5);
});

test("an observation record keeps only my counts, at most two of my quotes, and my suggestions", () => {
  const a = buildAnalysis(ENTRIES, RAW);
  const mine = buildObservationRecord({ id: "c1", date: Date.UTC(2026, 11, 10), mission: "M1 캐시", analysis: a, myRole: "평가자" });
  assert.equal(mine.role, "평가자");
  assert.equal(mine.questions, 3);
  assert.deepEqual(mine.depth, { 0: 1, 3: 1, 4: 1 });
  assert.deepEqual(mine.behaviors, { S: 1 });
  assert.deepEqual(mine.quotes, [{ code: "Q3", text: "그 방식을 고른 이유가 있어요" }]);
  assert.deepEqual(mine.suggestions, ["다음엔 질문을 하나씩 나눠 물어보면 어떨까요?"]);
  const json = JSON.stringify(mine);
  assert.doesNotMatch(json, /설치까지만|테스트가 3초/); // 상대 발언은 남기지 않는다

  const other = buildObservationRecord({ id: "c2", date: Date.UTC(2026, 11, 11), analysis: a, myRole: "피평가자" });
  const agg = aggregateRecords([mine, other]);
  assert.equal(agg.count, 2);
  assert.deepEqual(agg.byRole, { 평가자: 1, 피평가자: 1 });
  assert.deepEqual(agg.behaviors.R, { conversations: 1, total: 1 });
  assert.equal(agg.stackedConversations, 1);

  const md = recordsToMarkdown([mine, other], { now: Date.UTC(2026, 11, 11, 12) });
  assert.match(md, /^# 내 대화 습관 기록/);
  assert.match(md, /분석한 대화 2번 \(평가자 1번, 피평가자 1번\)/);
  assert.match(md, /\| 근거 붙임 \| 2번 중 1번 \| 1 \|/);
  assert.match(md, /\| 질문: 근거 요구 \| 2번 중 1번 \| 1 \|/);
  assert.ok(md.indexOf("## 누적 요약") < md.indexOf("## 대화별 기록"));
  assert.ok(md.indexOf("2026-12-11") < md.indexOf("### 2026-12-10")); // 최근 대화가 위
  assert.match(md, /- 내 말 \(근거 요구\): “그 방식을 고른 이유가 있어요”/);
});

test("analyzeConversation: one call normally; on MAX_TOKENS it keeps the drafts and splits only the analysis", async () => {
  const full = {
    drafts: [{ from: "화자1", to: "화자2", text: "고마워요" }, { from: "화자2", to: "화자1", text: "좋은 질문이었어요" }],
    points: [{ speaker: "화자2", topic: "분리", kind: "설명", quote: "테스트가 3초", summary: "이유" }],
    ...RAW
  };
  const prompts = [];
  const one = await analyzeConversation({
    entries: ENTRIES,
    generate: async (p) => (prompts.push(p), { text: JSON.stringify(full), modelId: "m1", finishReason: "STOP" })
  });
  assert.equal(one.calls, 1);
  assert.equal(one.partial, false);
  assert.equal(one.drafts[1].text, "좋은 질문이었어요");
  assert.equal(one.points.length, 1);
  assert.match(prompts[0].user, /\[1\] 화자1: README는 어디까지 보셨어요\?/);

  // 잘린 응답: 초안 JSON은 앞에 있어서 살린다.
  const cut = '{"drafts": [{"from": "화자1", "to": "화자2", "text": "첫 줄\\n둘째 줄"}, {"from": "화자2", "to": "화자1", "text": "고마워요"}], "roles": [{"speaker": "화자1", "ro';
  assert.equal(salvageDraftsFromText(cut).drafts[0].text, "첫 줄\n둘째 줄");
  const ranges = [];
  const split = await analyzeConversation({
    entries: ENTRIES,
    generate: async (p) => {
      if (!ranges.length && !/번 줄만/.test(p.system + p.user)) {
        ranges.push("full");
        return { text: cut, modelId: "m1", finishReason: "MAX_TOKENS" };
      }
      ranges.push("part");
      return { text: JSON.stringify({ lines: ranges.length === 2 ? ["1 ?0"] : ["5 R"] }), modelId: "m2", finishReason: "STOP" };
    }
  });
  assert.equal(split.calls, 3);
  assert.equal(split.partial, false);
  assert.deepEqual(split.drafts.map((d) => d.text), ["첫 줄\n둘째 줄", "고마워요"]);
  assert.deepEqual(split.analysisRaw.lines, ["1 ?0", "5 R"]);
  assert.deepEqual(split.points, []);
});
