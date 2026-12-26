// 팀 미션(멘토 1명 + 팀원 여럿): 조각 잇기에서 사람이 합쳐지지 않는지, 멘토/팀 바꿔 넣기와 지시문이 맞는지 본다.
import test from "node:test";
import assert from "node:assert/strict";
import { mergeSegments } from "../src/chunking.js";
import { buildAnalysis } from "../src/habits.js";
import { analyzeConversation, sectionNote } from "../src/pipeline.js";
import { buildFullAnalysisPrompt, buildRefinePrompt, buildWebLlmPrompt, fullAnalysisSections } from "../src/prompts.js";
import { MISSIONS } from "../src/missions.js";
import { mentorGapNotice, pickMentor, sectionsWithoutMentor, toDisplayEntries, toTeamEntries } from "../src/team.js";

const line = (speaker, text) => ({ speaker, start: null, end: null, text });

// 앞 조각: 화자1 = 멘토, 화자2·화자3 = 팀원. 다음 조각은 번호를 새로 매긴다:
// 겹친 구간에서 말한 사람은 팀원 B(앞의 화자3)뿐이고, 다음 조각의 화자2(멘토)와 화자3(팀원 A)은 겹친 구간에서 조용했다.
const first = [
  line("화자1", "오늘 팀 발표 시작해 볼까요"),
  line("화자2", "네 저희는 챗봇 서비스를 만들었습니다"),
  line("화자3", "로그인은 세션 대신 토큰으로 처리했어요 만료 시간은 삼십분입니다")
];
const second = [
  line("화자1", "로그인은 세션 대신 토큰으로 처리했어요 만료 시간은 삼십분입니다"),
  line("화자2", "토큰을 어디에 저장했는지 궁금하네요"),
  line("화자3", "로컬 스토리지에 넣었습니다")
];

test("team mode never merges a silent next-chunk speaker into another person's label", () => {
  const segs = [
    { index: 0, startSec: 0, entries: first },
    { index: 1, startSec: 780, entries: second }
  ];
  const team = mergeSegments(segs, { team: true }).entries;
  // 겹친 구간에서 말한 사람은 이어지고(다음 조각 화자1 → 앞 화자3), 조용했던 두 사람은 새 번호를 받는다.
  const after = team.filter((e) => e.section === 1).map((e) => e.speaker);
  assert.deepEqual(after, ["화자4", "화자5"]);
  assert.equal(team.filter((e) => e.text.startsWith("토큰을 어디에")).length, 1);
  // 1:1 규칙은 그대로다: 같은 번호를 다시 써서 다른 사람(앞 조각 팀원)과 합쳐진다. 팀 모드가 필요한 이유.
  const oneOnOne = mergeSegments(segs).entries.filter((e) => e.section === 1).map((e) => e.speaker);
  assert.ok(oneOnOne.every((s) => ["화자1", "화자2", "화자3"].includes(s)));
});

test("team mode gives fresh labels after a missing chunk", () => {
  const segs = [
    { index: 0, startSec: 0, entries: first },
    { index: 1, startSec: 780, entries: null },
    { index: 2, startSec: 1560, entries: [line("화자1", "다음 질문 드릴게요"), line("화자2", "네")] }
  ];
  const labels = mergeSegments(segs, { team: true }).entries.filter((e) => e.section === 2).map((e) => e.speaker);
  assert.deepEqual(labels, ["화자4", "화자5"]);
});

test("pickMentor keeps only labels in the transcript and falls back to the top asker", () => {
  const entries = [line("화자1", "발표해 주세요"), line("화자2", "네"), line("화자7", "토큰은 어디에 두셨나요")];
  const picked = pickMentor({ mentor: { speakers: ["화자 1", "화자7", "화자9"], line: 1, quote: "발표해 주세요" } }, entries);
  assert.deepEqual(picked.labels, ["화자1", "화자7"]);
  assert.equal(picked.quote, "발표해 주세요");
  assert.equal(picked.guessed, false);
  const fallback = pickMentor({ questions: [{ line: 3 }, { line: 3 }, { line: 2 }] }, entries);
  assert.deepEqual(fallback.labels, ["화자7"]);
  assert.equal(fallback.guessed, true);
});

test("team entries become 멘토/팀 for analysis, and display keeps team member numbers", () => {
  const entries = [line("화자1", "a"), line("화자2", "b"), line("화자7", "c"), line("화자3", "d")];
  assert.deepEqual(toTeamEntries(entries, ["화자1", "화자7"]).map((e) => e.speaker), ["멘토", "팀", "멘토", "팀"]);
  assert.deepEqual(toDisplayEntries(entries, ["화자1", "화자7"]).map((e) => e.speaker), ["멘토", "화자2", "멘토", "화자3"]);
});

test("reflection reads 멘토/팀 line labels for an unlabeled team transcript", () => {
  const entries = [line("", "발표 시작할게요"), line("", "좋아요 질문 있어요"), line("", "답변드릴게요")];
  const analysis = buildAnalysis(toTeamEntries(entries, []), { lines: ["1 팀", "2 멘토", "3 팀"] });
  assert.deepEqual(analysis.speakers, ["팀", "멘토"]);
});

test("team prompts ask for the mentor and 멘토→팀 / 팀→멘토 drafts; 1:1 prompts are unchanged", () => {
  const b71 = MISSIONS.find((m) => m.id === "B7-1");
  assert.equal(b71.team, true);
  const teamPrompt = buildFullAnalysisPrompt({ numberedTranscript: "[1] 화자1: 안녕하세요", mission: b71 }).system;
  assert.match(teamPrompt, /\[멘토 찾기 규칙\]/);
  assert.match(teamPrompt, /\[팀 미션 초안/);
  assert.match(teamPrompt, /"mentor": \{ "speakers"/);
  assert.match(teamPrompt, /"from": "멘토", "to": "팀"/);
  const solo = MISSIONS.find((m) => !m.team);
  const soloPrompt = buildFullAnalysisPrompt({ numberedTranscript: "[1] 화자1: 안녕하세요", mission: solo }).system;
  assert.doesNotMatch(soloPrompt, /멘토/);
  assert.ok(!fullAnalysisSections({ mission: solo }).some((s) => s.key === "teamRules"));
  assert.match(buildRefinePrompt({ mission: b71, drafts: [{ from: "멘토", to: "팀", text: "x" }] }).system, /"from": "팀", "to": "멘토"/);
  assert.match(buildWebLlmPrompt({ mission: b71 }), /멘토 찾기/);
});

test("analyzeConversation keeps the team drafts in 멘토→팀, 팀→멘토 order", async () => {
  const b71 = MISSIONS.find((m) => m.id === "B7-1");
  const entries = [line("화자1", "발표해 주세요"), line("화자2", "네"), line("화자3", "저희는")];
  const reply = {
    drafts: [
      { from: "팀", to: "멘토", text: "멘토님 감사합니다" },
      { from: "멘토", to: "팀", text: "발표 잘 들었어요" }
    ],
    mentor: { speakers: ["화자1"], line: 1, quote: "발표해 주세요" }
  };
  const res = await analyzeConversation({ entries, mission: b71, generate: async () => ({ text: JSON.stringify(reply), modelId: "m", finishReason: "STOP" }) });
  assert.deepEqual(res.drafts.map((d) => `${d.from}→${d.to}:${d.text}`), ["멘토→팀:발표 잘 들었어요", "팀→멘토:멘토님 감사합니다"]);
});

test("a section where the picked mentor never speaks is flagged, and only that section", () => {
  const say = (section, speaker, text) => ({ ...line(speaker, text), section });
  const entries = [say(0, "화자1", "평가 시작할게요"), say(0, "화자2", "네"), say(1, "화자6", "README에 적어 두면 좋겠어요"), say(1, "화자7", "추가하겠습니다")];
  const sections = [{ index: 0, startSec: 0, status: "first" }, { index: 1, startSec: 780, status: "matched" }];
  const missing = sectionsWithoutMentor(entries, ["화자1"]);
  assert.deepEqual(missing, [1]);
  assert.match(mentorGapNotice(missing, sections), /^13분에 시작하는 구간에는 멘토로 본 사람의 말이 없어요/);
  assert.match(sectionNote({ ...sections[1], noMentor: true }).text, /멘토로 본 사람의 말이 없어요/);
  // 나뉜 번호까지 모두 골랐거나, 고른 멘토가 없으면 알리지 않는다.
  assert.deepEqual(sectionsWithoutMentor(entries, ["화자1", "화자6"]), []);
  assert.deepEqual(sectionsWithoutMentor(entries, []), []);
  assert.equal(mentorGapNotice([], sections), "");
});
