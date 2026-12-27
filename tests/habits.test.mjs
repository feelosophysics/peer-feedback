// 대화 돌아보기 지표: 시간 지표는 브라우저가 계산하고, 모델 표시는 대본과 대조해 센다.
import test from "node:test";
import assert from "node:assert/strict";

import { buildAnalysis, buildFlow, computeTimeMetrics, labelOfRole, missionTermsInTalk, swapRoles } from "../src/habits.js";
import { analyzeConversation } from "../src/pipeline.js";
import { normalizeCriteria, salvageDraftsFromText, sentenceForPrefix } from "../src/utils.js";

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

const RAW = {
  roles: [
    { speaker: "화자1", role: "평가자", line: 1, quote: "README는 어디까지 보셨어요" },
    { speaker: "화자2", role: "피평가자", line: 6, quote: "캐시 레이어를 먼저 붙이고" }
  ],
  flow: [
    { line: 1, kind: "미션" },
    { line: 3, kind: "미션" },
    { line: 11, kind: "칭찬·비판" },
    { line: 99, kind: "스몰톡" }
  ],
  questions: [
    { line: 1, quote: "README는 어디까지 보셨어요", answered: true },
    { line: 3, quote: "그 방식을 고른 이유가 있어요", answered: true },
    { line: 5, quote: "왜 테스트가 느렸어요", answered: true },
    { line: 7, quote: "그 두 번째 거요", answered: false },
    { line: 9, quote: "없는 인용이에요 대본에 없음", answered: false }
  ],
  confusions: [{ line: 7, quote: "그 두 번째 거요" }],
  feedbacks: [
    { line: 11, quote: "다음엔 테스트부터 붙여 보면 어때요", grounded: true, nextAction: true },
    { line: 3, quote: "그냥 궁금해서요", grounded: false, nextAction: false }
  ],
  explanations: [
    { line: 8, quote: "조회 결과를 저장해요", term: "캐싱" },
    { line: 6, quote: "캐시 레이어를 먼저 붙이고", term: "레이어" }
  ]
};

const MISSION = {
  terms: [
    { term: "캐시", variants: ["캐싱", "cache"] },
    { term: "README", variants: ["리드미"] },
    { term: "JS", variants: [] },
    { term: "메인", variants: [] }
  ]
};

test("buildAnalysis checks quotes against the transcript and counts per person", () => {
  const a = buildAnalysis(timedEntries(), RAW, SECTIONS, MISSION);
  assert.equal(a.hasObservations, true);
  assert.equal(a.questions.length, 4); // 대본에 없는 인용은 버림
  const P1 = a.per.화자1;
  assert.equal(P1.questions, 4);
  assert.equal(P1.answered, 3);
  assert.equal(P1.confusions, 1); // 화자1이 되물었다
  assert.equal(a.per.화자2.confusions, 0);
  assert.equal(P1.feedbacks, 2);
  assert.equal(P1.grounded, 1);
  assert.equal(P1.nextAction, 1);
  assert.equal(a.per.화자2.explanations, 2);
  // 설명한 개념은 미션 용어의 다른 표기여도 대표 표기로 맞춘다.
  assert.deepEqual(a.explanations.map((x) => x.term), ["레이어", "캐시"]);
  assert.equal(a.roles.화자1.role, "평가자");
});

test("buildFlow joins the model's segment starts and measures them from one start to the next", () => {
  const entries = timedEntries();
  const flow = buildFlow(RAW.flow, entries, SECTIONS);
  assert.equal(flow.basis, "time");
  // 같은 종류가 이어진 시작은 합치고, 범위 밖 줄은 버린다.
  assert.deepEqual(flow.segments.map((g) => [g.kind, g.fromLine, g.toLine]), [["미션", 1, 10], ["칭찬·비판", 11, 12]]);
  assert.equal(flow.segments[0].size + flow.segments[1].size, flow.total);
  assert.equal(flow.segments[1].startSec, entries[10].start - entries[0].start);
  // 첫 구간은 늘 1번 줄에서 시작한다.
  assert.equal(buildFlow([{ line: 4, kind: "스몰톡" }], entries, SECTIONS).segments[0].fromLine, 1);
  // 일반 모델이 받아적은 구간이 있으면 글자 수로 나눈다.
  const guessed = buildFlow(RAW.flow, entries, [{ index: 0, startSec: 0, modelId: "gemini-3.8-flash" }]);
  assert.equal(guessed.basis, "chars");
  assert.equal(guessed.segments[0].startSec, null);
  assert.deepEqual(buildFlow(undefined, entries, SECTIONS).segments, []);
});

test("mission terms are found by their main spelling only; explained terms count even when spelled otherwise", () => {
  const entries = [
    { speaker: "화자1", text: "README 먼저 봤어요. JSON 파일도요" },
    { speaker: "화자2", text: "메인 화면에서 조회 결과를 저장해요" }
  ];
  const explanations = [{ line: 2, speaker: "화자2", quote: "조회 결과를 저장해요", term: "캐시" }];
  const found = missionTermsInTalk(MISSION, entries, explanations);
  assert.deepEqual(found.map((t) => [t.term, t.firstLine, t.explainedBy]), [["README", 1, []], ["캐시", 2, ["화자2"]], ["메인", 2, []]]);
  // "JS"는 "JSON"에 걸리지 않는다.
  assert.ok(!found.some((t) => t.term === "JS"));
  assert.deepEqual(missionTermsInTalk(null, entries, explanations), []);
});

test("without model observations only browser metrics remain; roles fall back to whoever asks more", () => {
  const a = buildAnalysis(timedEntries(), {}, SECTIONS);
  assert.equal(a.hasObservations, false);
  assert.equal(a.questions.length, 0);
  assert.deepEqual(a.flow.segments, []);
  assert.deepEqual(a.terms, []);
  assert.deepEqual(a.time.longTurn.lines, [6]);
  assert.equal(labelOfRole(a.roles, "평가자"), "화자1");
  assert.equal(swapRoles(a.roles).화자1.role, "피평가자");
});

test("unlabeled transcripts take speakers from the model's line labels", () => {
  const entries = [{ text: "왜요?" }, { text: "그냥요" }];
  const a = buildAnalysis(entries, { lines: ["1 화자1", "2 화자 2"] }, []);
  assert.deepEqual(a.speakers, ["화자1", "화자2"]);
});

test("analyzeConversation returns the draft criteria; on MAX_TOKENS it keeps the drafts and asks once more", async () => {
  const entries = timedEntries();
  const full = {
    drafts: [{ from: "화자1", to: "화자2", text: "테스트가 느려서 나눴다고 하셨어요. 다음엔 테스트부터 붙여 보세요." }, { from: "화자2", to: "화자1", text: "좋은 질문이었어요" }],
    criteria: [{ from: "화자1", to: "화자2", specific: ["테스트가 느려서 나눴다고…"], constructive: ["다음엔 테스트부터"], technical: [] }],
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
  assert.deepEqual(one.criteria[0], { specific: ["테스트가 느려서 나눴다고"], constructive: ["다음엔 테스트부터"], technical: [] });
  assert.deepEqual(one.criteria[1], { specific: [], constructive: [], technical: [] });
  assert.match(prompts[0].system, /"criteria"/);

  const cut = '{"drafts": [{"from": "화자1", "to": "화자2", "text": "첫 줄\\n둘째 줄"}, {"from": "화자2", "to": "화자1", "text": "고마워요"}], "criteria": [{"from": "화자1", "to": "화';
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
  // 잘려서 점검을 못 받았으면 "없음"이 아니라 null
  assert.equal(split.criteria, null);
});

test("sentenceForPrefix finds the draft sentence a criterion points at, and loses it once the sentence is edited away", () => {
  const draft = "캐시 설계\n- 조회 결과를 저장하도록 구현하셨어요. 테스트가 느려서 나눴다고 하셨어요.\n- 다음엔 테스트부터 붙여 보세요.";
  assert.equal(sentenceForPrefix(draft, "테스트가 느려서나눴다고"), "테스트가 느려서 나눴다고 하셨어요.");
  assert.equal(sentenceForPrefix(draft, "다음엔 테스트부터"), "다음엔 테스트부터 붙여 보세요.");
  assert.equal(sentenceForPrefix(draft.replace("다음엔", "앞으로는"), "다음엔 테스트부터"), null);
  assert.equal(normalizeCriteria(undefined, []), null);
});

const SUMMARY = {
  topics: [
    { line: 5, title: "테스트 속도", points: [{ line: 6, text: "- 캐시를 붙여 줄였다.", byName: true }, { line: 7, text: "둘째", byName: false }, { line: 8, text: "셋째는 버림" }] },
    { line: 1, title: "README", points: [{ line: 999, text: "줄이 틀려도 글은 남긴다", byName: true }] },
    { line: 0, title: "줄 없음", points: [{ text: "버림" }] },
    { line: 3, title: "", points: [{ line: 3, text: "제목 없음" }] },
    { line: 4, title: "내용 없음", points: [] }
  ],
  todos: [{ line: 6, text: "테스트 붙이기" }, { line: 500, text: "줄이 틀린 일" }, { line: 2, text: " " }]
};

test("the summary is ordered, trimmed, and takes names from the transcript line", () => {
  const entries = timedEntries();
  const s = buildAnalysis(entries, { ...RAW, summary: SUMMARY }, SECTIONS, MISSION).summary;
  assert.deepEqual(s.topics.map((t) => [t.title, t.line]), [["README", 1], ["테스트 속도", 5]]);
  assert.deepEqual(s.topics[1].points, [
    { line: 6, text: "캐시를 붙여 줄였다", speaker: entries[5].speaker },
    { line: 7, text: "둘째", speaker: "" }
  ]);
  assert.deepEqual(s.topics[0].points, [{ line: null, text: "줄이 틀려도 글은 남긴다", speaker: "" }]);
  assert.deepEqual(s.todos, [{ line: 6, text: "테스트 붙이기", speaker: entries[5].speaker }, { line: null, text: "줄이 틀린 일", speaker: "" }]);
  // 화자를 바꾸면 이름도 따라간다
  const renamed = entries.map((e) => ({ ...e, speaker: e.speaker === "화자1" ? "멘토" : "팀" }));
  assert.equal(buildAnalysis(renamed, { summary: SUMMARY }, SECTIONS).summary.todos[0].speaker, renamed[5].speaker);
});

test("results without a summary, and long ones, stay safe", () => {
  assert.equal(buildAnalysis(timedEntries(), RAW, SECTIONS, MISSION).summary, null);
  for (const bad of [{}, [], "글", { topics: "x", todos: null }]) assert.equal(buildAnalysis(timedEntries(), { summary: bad }, SECTIONS).summary, null);
  const many = { topics: Array.from({ length: 12 }, (_, i) => ({ line: 1, title: `주제 ${i}`, points: [{ line: 1, text: "글" }] })), todos: Array.from({ length: 12 }, () => ({ line: 1, text: "일" })) };
  const s = buildAnalysis(timedEntries(), { summary: many }, SECTIONS).summary;
  assert.equal(s.topics.length, 8);
  assert.equal(s.todos.length, 8);
});

test("an unanswered question keeps its one-line description, an answered one does not", () => {
  const raw = { questions: [{ line: 7, quote: "그 두 번째 거요", answered: false, ask: "어느 방식을 말하는지" }, { line: 1, quote: "README는 어디까지 보셨어요", answered: true, ask: "남으면 안 됨" }] };
  assert.deepEqual(buildAnalysis(timedEntries(), raw, SECTIONS).questions.map((q) => q.ask), ["", "어느 방식을 말하는지"]);
});
