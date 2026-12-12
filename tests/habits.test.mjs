// 대화 돌아보기 지표: 시간 지표는 브라우저가 계산하고, 모델 표시는 대본과 대조해 센다.
import test from "node:test";
import assert from "node:assert/strict";

import {
  buildAnalysis,
  buildObservationRecord,
  computeTimeMetrics,
  currentRecords,
  keptTalkingAfter,
  labelOfRole,
  longestChain,
  pastRate,
  recordsToMarkdown,
  swapRoles
} from "../src/habits.js";
import { analyzeConversation } from "../src/pipeline.js";
import { salvageDraftsFromText } from "../src/utils.js";

const T1 = "gemini-transcribe-1";
const SECTIONS = [{ index: 0, startSec: 0, modelId: T1 }];

// 화자1(평가자)과 화자2가 번갈아 말한 12차례. 5번 줄(화자2)이 가장 길다.
function timedEntries() {
  const spec = [
    ["화자1", 4, "README는 어디까지 보셨어요?"],
    ["화자2", 6, "설치까지만 봤어요"],
    ["화자1", 8, "그 방식을 고른 이유가 있어요? 다른 방법도 있었을 텐데 그냥 궁금해서요"],
    ["화자2", 5, "테스트가 느려서요"],
    ["화자2", 0, ""],
    ["화자1", 6, "왜 테스트가 느렸어요?"],
    ["화자2", 60, "캐시 레이어를 먼저 붙이고 나서 조회를 줄였는데 그거 먼저 하면 테스트가 삼초 넘게 걸려서 결국 나눴어요"],
    ["화자1", 3, "그 두 번째 거요?"],
    ["화자2", 7, "저장해 두는 거요, 조회 결과를 저장해요"],
    ["화자1", 5, "그러니까 저장해 두는 걸 먼저 했다는 거죠?"],
    ["화자2", 4, "네 맞아요"],
    ["화자1", 9, "다음엔 테스트부터 붙여 보면 어때요? 아까 삼초 걸린 장면처럼요"],
    ["화자2", 3, "좋아요 해 볼게요"]
  ].filter(([, d]) => d > 0);
  let t = 0;
  return spec.map(([speaker, dur, text]) => {
    const e = { speaker, text, start: t, end: t + dur, section: 0 };
    t += dur + 1;
    return e;
  });
}

const RAW = {
  roles: [
    { speaker: "화자1", role: "평가자", line: 1, quote: "README는 어디까지 보셨어요" },
    { speaker: "화자2", role: "피평가자", line: 6, quote: "캐시 레이어를 먼저 붙이고" }
  ],
  questions: [
    { line: 1, quote: "README는 어디까지 보셨어요", answered: true, followUpOf: null },
    { line: 3, quote: "그 방식을 고른 이유가 있어요", answered: true, followUpOf: null },
    { line: 5, quote: "왜 테스트가 느렸어요", answered: true, followUpOf: 3 },
    { line: 7, quote: "그 두 번째 거요", answered: true, followUpOf: 5 },
    { line: 9, quote: "없는 인용이에요 대본에 없음", answered: false, followUpOf: null }
  ],
  topicStarts: [{ line: 1, title: "README" }, { line: 11, title: "다음 할 일" }, { line: 99, title: "범위 밖" }],
  confusions: [{ line: 7, quote: "그 두 번째 거요" }],
  paraphrases: [{ line: 9, quote: "그러니까 저장해 두는 걸 먼저 했다는 거죠" }],
  vagueRefs: [{ line: 6, quote: "그거 먼저 하면" }],
  pointFirst: [{ line: 6, first: false }, { line: 2, first: true }],
  terms: [
    { target: "캐시", names: [{ line: 6, name: "캐시 레이어" }, { line: 9, name: "저장해 두는 걸" }], sharedFrom: null },
    { target: "혼자만", names: [{ line: 6, name: "캐시 레이어" }], sharedFrom: null }
  ],
  feedbacks: [
    { line: 11, quote: "다음엔 테스트부터 붙여 보면 어때요", grounded: true, nextAction: true },
    { line: 3, quote: "그냥 궁금해서요", grounded: false, nextAction: false }
  ]
};

test("time metrics come only from transcribe-1 sections; long turns are this conversation's top 10%", () => {
  const entries = timedEntries();
  const t = computeTimeMetrics(entries, SECTIONS);
  assert.equal(t.basis, "time");
  assert.deepEqual(t.longTurn.lines, [6]);
  assert.equal(t.longTurn.longest.speaker, "화자2");
  assert.ok(t.bySpeaker.화자2.talk > t.bySpeaker.화자1.talk);
  assert.ok(Number.isFinite(t.bySpeaker.화자2.rate));

  // 일반 모델이 받아적은 구간은 시각이 짐작이라 글자 수로 대신 잰다(말 빠르기는 비움).
  const guessed = computeTimeMetrics(entries, [{ index: 0, startSec: 0, modelId: "gemini-3.8-flash" }]);
  assert.equal(guessed.basis, "chars");
  assert.equal(guessed.bySpeaker.화자1.rate, null);
  assert.deepEqual(guessed.longTurn.lines, [6]);

  // 발언이 적으면 긴 발언을 고르지 않는다.
  assert.deepEqual(computeTimeMetrics(entries.slice(0, 4), SECTIONS).longTurn.lines, []);
});

test("keptTalkingAfter: more words after the question's sentence means the asker kept talking", () => {
  assert.equal(keptTalkingAfter("그 방식을 고른 이유가 있어요? 다른 방법도 있었을 텐데", "그 방식을 고른 이유가 있어요"), true);
  assert.equal(keptTalkingAfter("README는 어디까지 보셨어요?", "README는 어디까지 보셨어요"), false);
  assert.equal(keptTalkingAfter("왜  테스트가 느렸어요?", "왜 테스트가 느렸어요"), false);
});

test("longestChain follows followUpOf back through earlier questions", () => {
  const chain = longestChain([
    { line: 1, followUpOf: null },
    { line: 3, followUpOf: null },
    { line: 5, followUpOf: 3 },
    { line: 7, followUpOf: 5 },
    { line: 9, followUpOf: 9 }
  ]);
  assert.deepEqual(chain.map((q) => q.line), [3, 5, 7]);
});

test("buildAnalysis checks quotes against the transcript and counts per person", () => {
  const a = buildAnalysis(timedEntries(), RAW, SECTIONS);
  assert.equal(a.hasObservations, true);
  assert.equal(a.questions.length, 4); // 대본에 없는 인용은 버림
  const me = a.per.화자1;
  assert.equal(me.questions, 4);
  assert.equal(me.answered, 4);
  assert.equal(me.keptTalking, 1);
  assert.deepEqual(me.chain.map((q) => q.line), [3, 5, 7]);
  assert.equal(me.topicStarts, 2);
  assert.equal(me.feedbacks, 2);
  assert.equal(me.grounded, 1);
  assert.equal(me.nextAction, 1);
  // 6번 줄(화자2의 긴 발언) 바로 다음에 화자1이 되물었다.
  assert.equal(a.confusions[0].afterLong, true);
  assert.equal(a.per.화자2.partnerConfusionsAfterMyLong, 1);
  assert.equal(a.per.화자2.pointChecked, 1);
  assert.equal(a.per.화자2.pointFirst, 0);
  assert.equal(a.per.화자2.vagueRefs.length, 1);
  assert.equal(a.per.화자1.paraphrases, 1);
  // 두 사람이 다르게 부른 용어만 남는다.
  assert.equal(a.terms.length, 1);
  assert.equal(a.terms[0].shared, false);
  assert.deepEqual(a.terms[0].names.map((n) => n.speaker), ["화자2", "화자1"]);
  assert.equal(a.roles.화자1.role, "평가자");
});

test("without model observations only browser metrics remain; roles fall back to whoever asks more", () => {
  const a = buildAnalysis(timedEntries(), {}, SECTIONS);
  assert.equal(a.hasObservations, false);
  assert.equal(a.questions.length, 0);
  assert.deepEqual(a.time.longTurn.lines, [6]);
  assert.equal(labelOfRole(a.roles, "평가자"), "화자1");
  assert.equal(swapRoles(a.roles).화자1.role, "피평가자");
});

test("unlabeled transcripts take speakers from the model's line labels", () => {
  const entries = [{ text: "왜요?" }, { text: "그냥요" }];
  const a = buildAnalysis(entries, { lines: ["1 화자1", "2 화자 2"] }, []);
  assert.deepEqual(a.speakers, ["화자1", "화자2"]);
});

test("observation records keep only my numbers; old-format records are left out of comparisons", () => {
  const a = buildAnalysis(timedEntries(), RAW, SECTIONS);
  const rec = buildObservationRecord({ id: "c1", date: Date.UTC(2026, 11, 12), mission: "M1", analysis: a, myRole: "평가자" });
  assert.equal(rec.v, 2);
  assert.equal(rec.questions, 4);
  assert.equal(rec.paraphrasesByPartner, 0);
  assert.ok(!JSON.stringify(rec).includes("캐시 레이어")); // 상대 발언은 남기지 않음

  const old = { id: "o1", date: 1, role: "평가자", questions: 3 };
  const records = [old, rec, { ...rec, id: "c0", date: rec.date - 86400000, rate: 4 }, { ...rec, id: "c-1", date: rec.date - 2 * 86400000, rate: 5 }];
  assert.equal(currentRecords(records).length, 3);
  assert.deepEqual(pastRate(records, "c1"), { mean: 4.5, count: 2 });
  const md = recordsToMarkdown(records, { now: Date.UTC(2026, 11, 13) });
  assert.match(md, /대화 3번/);
  assert.match(md, /이전 방식으로 분석한 대화 1번/);
  assert.match(md, /답을 받은 질문 4\/4/);
  assert.ok(md.indexOf("2026-12-12") < md.indexOf("2026-12-11")); // 최근이 위
});

test("analyzeConversation tells the model the long lines; on MAX_TOKENS it keeps the drafts and asks once more", async () => {
  const entries = timedEntries();
  const full = {
    drafts: [{ from: "화자1", to: "화자2", text: "고마워요" }, { from: "화자2", to: "화자1", text: "좋은 질문이었어요" }],
    points: [{ speaker: "화자2", topic: "분리", kind: "설명", quote: "테스트가 느려서요", summary: "이유" }],
    ...RAW
  };
  const prompts = [];
  const one = await analyzeConversation({
    entries,
    sections: SECTIONS,
    generate: async (p) => (prompts.push(p), { text: JSON.stringify(full), modelId: "m1", finishReason: "STOP" })
  });
  assert.equal(one.calls, 1);
  assert.equal(one.partial, false);
  assert.equal(one.points.length, 1);
  assert.match(prompts[0].system, /\[긴 발언\] 6번 줄/);

  const cut = '{"drafts": [{"from": "화자1", "to": "화자2", "text": "첫 줄\\n둘째 줄"}, {"from": "화자2", "to": "화자1", "text": "고마워요"}], "roles": [{"speaker": "화자1", "ro';
  assert.equal(salvageDraftsFromText(cut).drafts[0].text, "첫 줄\n둘째 줄");
  let n = 0;
  const split = await analyzeConversation({
    entries,
    sections: SECTIONS,
    generate: async () =>
      ++n === 1 ? { text: cut, modelId: "m1", finishReason: "MAX_TOKENS" } : { text: JSON.stringify({ questions: RAW.questions }), modelId: "m2", finishReason: "STOP" }
  });
  assert.equal(split.calls, 2);
  assert.equal(split.partial, false);
  assert.deepEqual(split.drafts.map((d) => d.text), ["첫 줄\n둘째 줄", "고마워요"]);
  assert.equal(split.analysisRaw.questions.length, 5);
  assert.deepEqual(split.points, []);
});
