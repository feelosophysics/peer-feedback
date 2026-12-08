import test from "node:test";
import assert from "node:assert/strict";

import { computeFollowUpChains, normalizeCoaching, swapCoachingRoles } from "../src/coaching.js";
import { buildLabeledUtterances, buildTimeline, resolveUtterances } from "../src/metrics.js";
import { buildFullAnalysisPrompt } from "../src/prompts.js";
import { salvageDraftsFromText } from "../src/utils.js";

const LINES = [
  "[00:05] 화자1: 캐시는 어떤 구조로 만드셨어요?",
  "[00:12] 화자2: 딕셔너리에 값이랑 만료 시각을 같이 넣었어요.",
  "[00:30] 화자1: 왜 읽을 때 만료를 확인하셨어요?",
  "[00:36] 화자2: 코드가 단순해지거든요. 대신 안 읽히는 값은 메모리에 남아요.",
  "[01:05] 화자1: 테스트는 어떻게 하셨어요?",
  "[01:10] 화자2: 가짜 시계를 주입했어요."
];

test("normalizeCoaching keeps only scenes whose quote is really in the transcript, and fixes a wrong line", () => {
  const c = normalizeCoaching(
    {
      평가자: {
        scenes: [
          { line: 2, kind: "놓친 꼬리질문", quote: "안 읽히는 값은 메모리에 남아요", note: "단점을 말했는데 넘어감", suggestion: "그 값은 언제 지우면 좋을까요?" },
          { line: 3, kind: "잘 판 장면", quote: "대본에 없는 말", note: "x" },
          { line: 3, kind: "엉뚱한 종류", quote: "왜 읽을 때 만료를" }
        ],
        nextStep: "답에서 단점이 나오면 한 번 더 묻기"
      },
      피평가자: { scenes: "깨진 값" }
    },
    LINES
  );
  assert.equal(c.평가자.scenes.length, 2);
  assert.deepEqual(
    c.평가자.scenes.map((s) => [s.line, s.kind, s.missed]),
    [
      [3, "놓친 꼬리질문", true], // 종류가 엉뚱하면 역할의 첫 종류로
      [4, "놓친 꼬리질문", true] // 모델이 준 2번이 아니라 인용이 있는 4번 줄로
    ]
  );
  assert.equal(c.평가자.nextStep, "답에서 단점이 나오면 한 번 더 묻기");
  assert.deepEqual(c.피평가자, { scenes: [], nextStep: "" });
  assert.deepEqual(swapCoachingRoles(c).평가자, c.피평가자);
});

test("computeFollowUpChains counts questions that dig into the previous answer, per role", () => {
  const u = (speaker, isQuestion, followUp, firstLine) => ({ speaker, isQuestion, followUp, firstLine });
  const chains = computeFollowUpChains([
    u("평가자", true, false, 1),
    u("피평가자", false, false, 2),
    u("평가자", true, true, 3), // 이어 물음 → 2단계
    u("평가자", true, false, 4), // 같은 차례 안의 질문은 하나로
    u("피평가자", false, false, 5),
    u("평가자", true, true, 6), // 3단계
    u("피평가자", false, false, 7),
    u("평가자", true, false, 8), // 새 주제 → 새 사슬(1단계라 안 셈)
    u("피평가자", true, false, 9),
    u("평가자", false, false, 10)
  ]);
  assert.equal(chains.평가자.questionTurns, 4);
  assert.equal(chains.평가자.chains.length, 1);
  assert.deepEqual(chains.평가자.longest, { length: 3, lines: [1, 3, 6] });
  assert.equal(chains.평가자.followUps, 2);
  assert.equal(chains.피평가자.questionTurns, 1);
  assert.equal(chains.피평가자.longest, null);
});

test("followUp flows from the model through utterances into the timeline", () => {
  const entries = LINES.map((line, index) => {
    const [, mm, ss, speaker, text] = line.match(/\[(\d+):(\d+)\] (\S+): (.*)/);
    return { index, speaker, text, start: Number(mm) * 60 + Number(ss) };
  });
  const roles = { 화자1: "평가자", 화자2: "피평가자" };
  const labeled = buildLabeledUtterances(entries, roles, [{ from: 3, to: 3, followUp: true, relation: "미션 관련" }]);
  assert.equal(labeled[2].followUp, true);
  assert.equal(labeled[0].followUp, false);
  const tl = buildTimeline(labeled);
  assert.equal(tl.segments[2].followUp, true);
  assert.equal(tl.segments[2].firstLine, 3);
  assert.equal(tl.segments[0].isQuestion, true);

  const resolved = resolveUtterances([{ from: 1, to: 2, speaker: "평가자", question: true, followUp: true }], ["a", "b"], []);
  assert.equal(resolved[0].followUp, true);
});

test("the full prompt asks for coaching and followUp, with drafts first in the JSON", () => {
  const { system } = buildFullAnalysisPrompt({ numberedTranscript: "[1] 화자1: 안녕" });
  assert.match(system, /대화 코칭 규칙/);
  assert.match(system, /followUp: 질문 묶음이/);
  assert.ok(system.indexOf('"reviewerToRevieweeDraft"') < system.indexOf('"inferredRoles"'));
  assert.ok(system.indexOf('"utterances"') < system.indexOf('"coaching"'));
});

test("salvageDraftsFromText rescues the drafts from a truncated JSON reply", () => {
  const cut = '{"reviewerToRevieweeDraft": "지우님,\\n- “맞는 값”이 좋았어요", "revieweeToReviewerDraft": "질문 덕분에\\n정리됐어요", "inferredRoles": {"speakerA": "평';
  assert.deepEqual(salvageDraftsFromText(cut), {
    reviewerToRevieweeDraft: "지우님,\n- “맞는 값”이 좋았어요",
    revieweeToReviewerDraft: "질문 덕분에\n정리됐어요",
    salvaged: true
  });
  assert.equal(salvageDraftsFromText('{"inferredRoles": {'), null);
});
