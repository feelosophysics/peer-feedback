import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PROMPT_EDIT_STORAGE } from "../src/constants.js";
import { createPromptOverrides, lacksFactRule } from "../src/prompt-overrides.js";
import { analyzeConversation } from "../src/pipeline.js";
import {
  DEFAULT_TONE_INSTRUCTION,
  DRAFT_FORMAT_EXAMPLE_HEADING,
  DRAFT_RULES_BODY,
  DRAFT_RULES_HEADING,
  FACT_RULE,
  PROMPT_EDITABLE,
  buildFullAnalysisPrompt,
  buildHabitAnalysisPrompt,
  buildRefinePrompt,
  buildWebLlmPrompt,
  fullAnalysisSections,
  joinSections
} from "../src/prompts.js";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

const MIN = 60 * 1000;
const transcript = "[1] 화자1: 안녕";
const mission = { id: "M1", label: "가짜 미션", scope: "범위", terms: [{ term: "캐시", variants: ["케시"] }] };
const drafts = [
  { from: "화자1", to: "화자2", text: "a" },
  { from: "화자2", to: "화자1", text: "b" }
];

// ── 기본값: 일부러 바꾸지 않는 한 그대로인 글 ──

const hashOf = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

test("the default tone only sets the register; facts are left to the draft rules", () => {
  assert.equal(DEFAULT_TONE_INSTRUCTION, "정중한 해요체로 씁니다.");
  // 감상·감탄을 허용하거나 막는 문장도, 한 줄로 같은 분량 강제도 두지 않는다
  assert.doesNotMatch(DRAFT_RULES_BODY, /감탄|감상이 아니라|한 줄로 (정확히 )?씁니다/);
});

test("the default rules keep the fact rule and drop the lists of banned phrases", () => {
  assert.ok(DRAFT_RULES_BODY.includes(FACT_RULE));
  assert.doesNotMatch(DRAFT_RULES_BODY, /상투어|"인상 깊었어요"|평가 항목 중심으로 쓰지 않습니다/);
  assert.match(DRAFT_RULES_BODY, /평가란은 마크다운을 그리지 못하고/);
  assert.match(DRAFT_RULES_BODY, /"화자1"·"화자2"는 대본을 정리하려고 붙인 표시라/);
});

test("with no edits every builder sends the default text unchanged", () => {
  // 2026-12-27에 대화 요약을 더한 뒤의 출력에서 뜬 해시다(다시 쓰기·웹 LLM용은 12-18 그대로). 지시문을 일부러 바꿨다면 이 값을 새로 떠서 고친다.
  const before = {
    fullDefault: "25bf48d7fc20bedc",
    fullAll: "d7d5c03e85ad219a",
    refineRequest: "c985c2bf13af25de",
    refinePlain: "008c4e71af01cfd0",
    web: "7c72b8d1649cfaf4",
    webPlain: "e0d13776ff40a39d"
  };
  const now = {
    fullDefault: buildFullAnalysisPrompt({ numberedTranscript: transcript }).system,
    fullAll: buildFullAnalysisPrompt({ numberedTranscript: transcript, mission, unlabeled: true, memo: "메모" }).system,
    refineRequest: buildRefinePrompt({ request: "더 담백하게", drafts, roles: { 화자1: "평가자" }, numberedTranscript: transcript, mission, memo: "메모" }).system,
    refinePlain: buildRefinePrompt({ drafts, roles: {}, numberedTranscript: transcript }).system,
    web: buildWebLlmPrompt({ numberedTranscript: transcript, mission, memo: "메모" }),
    webPlain: buildWebLlmPrompt({ numberedTranscript: transcript, unlabeled: true })
  };
  for (const [name, text] of Object.entries(now)) {
    assert.equal(text.split(DEFAULT_TONE_INSTRUCTION).length, 2, `${name}: 말투는 한 번만 들어간다`);
    assert.equal(hashOf(text), before[name], name);
  }
  // 빈 edits, 비운 구역, 기본 글과 같은 구역은 모두 기본과 같다
  for (const edits of [{}, { tone: "   " }, { rules: DRAFT_RULES_BODY, tone: DEFAULT_TONE_INSTRUCTION }]) {
    assert.equal(buildFullAnalysisPrompt({ numberedTranscript: transcript, edits }).system, now.fullDefault);
  }
});

// ── 구역 목록: 창에 보이는 글과 보내는 글의 원천이 같다 ──

test("the section list is exactly what the full prompt sends", () => {
  for (const args of [
    {},
    { mission, unlabeled: true, memo: "메모" },
    { memo: "메모", edits: { tone: "반말로 씁니다.", rules: "- 규칙 하나", example: "예시" } }
  ]) {
    const sections = fullAnalysisSections(args);
    assert.equal(joinSections(sections), buildFullAnalysisPrompt({ numberedTranscript: transcript, ...args }).system);
  }
});

test("sections that the current settings leave out stay listed but are not sent", () => {
  const off = fullAnalysisSections({});
  const byKey = (list, key) => list.find((s) => s.key === key);
  assert.equal(byKey(off, "mission").sent, false);
  assert.equal(byKey(off, "memo").sent, false);
  assert.doesNotMatch(joinSections(off), /미션 참고 쓰는 법|메모 쓰는 법/);
  const on = fullAnalysisSections({ mission, memo: "메모" });
  assert.equal(byKey(on, "mission").sent, true);
  assert.equal(byKey(on, "memo").sent, true);
  // 키가 없으면(화자 표시 없는 대본) 자료 읽는 법과 출력 형식이 달라진다
  assert.match(byKey(fullAnalysisSections({ unlabeled: true }), "source").text, /화자 표시가 없습니다/);
  assert.match(byKey(fullAnalysisSections({ unlabeled: true }), "output").text, /"lines"/);
});

test("only tone, rules and example are editable, and their headings are fixed by code", () => {
  const sections = fullAnalysisSections({ edits: { rules: "- 내 규칙", example: "내 예시", tone: "반말" } });
  assert.deepEqual(sections.filter((s) => s.editable).map((s) => s.key).sort(), ["example", "rules", "tone"]);
  const byKey = Object.fromEntries(sections.map((s) => [s.key, s]));
  assert.equal(byKey.rules.text, `${DRAFT_RULES_HEADING}\n- 내 규칙`);
  assert.equal(byKey.example.text, `${DRAFT_FORMAT_EXAMPLE_HEADING}\n내 예시`);
  assert.equal(byKey.tone.text, "- 말투·표현: 반말");
  for (const s of sections) assert.equal(s.text, (s.fixed || "") + (s.editable ? s.body : s.text));
});

// ── 고친 구역이 세 빌더에 들어간다 ──

test("edits reach the full, refine and web prompts, and nothing else", () => {
  const edits = { tone: "반말로 편하게 씁니다.", rules: "- 내 규칙 하나만 씁니다.", example: "내 형식 예시" };
  const full = buildFullAnalysisPrompt({ numberedTranscript: transcript, edits }).system;
  const refine = buildRefinePrompt({ request: "더 짧게", drafts, roles: {}, numberedTranscript: transcript, edits }).system;
  const web = buildWebLlmPrompt({ numberedTranscript: transcript, edits });
  for (const text of [full, refine, web]) {
    assert.match(text, /- 말투·표현: .*반말로 편하게 씁니다\./);
    assert.ok(text.includes(`${DRAFT_RULES_HEADING}\n- 내 규칙 하나만 씁니다.\n- 말투·표현`));
    assert.ok(text.includes(`${DRAFT_FORMAT_EXAMPLE_HEADING}\n내 형식 예시`));
    assert.doesNotMatch(text, /정중한 해요체/);
    assert.doesNotMatch(text, /확신할 수 없는 설명은 쓰지 않습니다/);
    assert.doesNotMatch(text, /캐시 미션 설명 잘 들었어요/);
    // 잠근 구역은 그대로다
    assert.match(text, /공백 포함 1800자를 넘지 않게/);
    assert.match(text, /입력란 상한은 2000자/);
  }
  // 한 구역만 고치면 나머지는 기본 글
  const toneOnly = buildFullAnalysisPrompt({ numberedTranscript: transcript, edits: { tone: "반말" } }).system;
  assert.match(toneOnly, /확신할 수 없는 설명은 쓰지 않습니다/);
  assert.match(toneOnly, /캐시 미션 설명 잘 들었어요/);
  // 다시 쓰기의 자유 요청은 고친 말투보다 앞선다
  assert.match(refine, /\[사용자 요청\]을 따릅니다\. 요청이 말투를 정하지 않으면 다음 기본 말투로 씁니다\. 반말로 편하게 씁니다\./);
  assert.match(refine, /\[사용자 요청 — [^\n]*\n더 짧게/);
  // 관찰 전용 프롬프트는 고친 지시를 받지 않는다
  assert.doesNotMatch(buildHabitAnalysisPrompt({ numberedTranscript: transcript, edits }).system, /반말|내 규칙/);
});

test("an edit longer than the section limit is cut", () => {
  const long = "가".repeat(PROMPT_EDITABLE.tone.maxChars + 50);
  const { system } = buildFullAnalysisPrompt({ numberedTranscript: transcript, edits: { tone: long } });
  assert.ok(system.includes("가".repeat(PROMPT_EDITABLE.tone.maxChars)));
  assert.ok(!system.includes("가".repeat(PROMPT_EDITABLE.tone.maxChars + 1)));
});

test("analyzeConversation passes the edits to the draft prompt only", async () => {
  const prompts = [];
  const entries = [
    { speaker: "화자1", start: 0, end: 2, text: "캐시는 왜 썼어요?" },
    { speaker: "화자2", start: 2, end: 5, text: "읽기가 많아서요" }
  ];
  // 응답이 잘린 것처럼 돌려줘 관찰 전용 호출까지 일어나게 한다
  await analyzeConversation({
    entries,
    edits: { tone: "반말로 씁니다." },
    generate: async (p) => {
      prompts.push(p);
      return { text: '{"drafts":[{"from":"화자1","to":"화자2","text":"a"},{"from":"화자2","to":"화자1","text":"b"}]', modelId: "m", finishReason: "MAX_TOKENS" };
    }
  });
  assert.equal(prompts.length, 2);
  assert.match(prompts[0].system, /반말로 씁니다\./);
  assert.doesNotMatch(prompts[1].system, /반말로 씁니다\./);
});

// ── 저장과 기한 ──

test("edits survive a reload, and a section equal to the default is not stored", () => {
  const storage = memoryStorage();
  const o = createPromptOverrides({ storage, now: () => 0 });
  assert.deepEqual(o.get(), {});
  assert.equal(o.count(), 0);
  o.set("tone", "  반말로 씁니다.\r\n편하게.  ");
  o.set("rules", `${DRAFT_RULES_BODY}\n`); // 기본 글에 빈 줄만 더한 것은 고친 것이 아니다
  const reopened = createPromptOverrides({ storage, now: () => 0 });
  assert.deepEqual(reopened.get(), { tone: "반말로 씁니다.\n편하게." });
  assert.equal(reopened.count(), 1);
  assert.deepEqual(Object.keys(JSON.parse(storage.getItem(PROMPT_EDIT_STORAGE)).edits), ["tone"]);
  // 기본 글로 되돌리면 저장값 자체가 없어진다
  reopened.set("tone", DEFAULT_TONE_INSTRUCTION);
  assert.equal(storage.getItem(PROMPT_EDIT_STORAGE), null);
  assert.equal(reopened.expiresAt(), 0);
});

test("an emptied section falls back to the default, and unknown sections are ignored", () => {
  const storage = memoryStorage();
  const o = createPromptOverrides({ storage, now: () => 0 });
  o.set("example", "내 예시");
  o.set("tone", "반말");
  o.set("example", "   ");
  o.set("output", "JSON 말고 글로");
  assert.deepEqual(o.get(), { tone: "반말" });
  o.reset("tone");
  assert.deepEqual(o.get(), {});
  // 저장된 글이 나중에 기본 글과 같아지면(기본 글이 바뀌면) 고친 것으로 세지 않는다
  storage.setItem(PROMPT_EDIT_STORAGE, JSON.stringify({ edits: { tone: DEFAULT_TONE_INSTRUCTION, junk: "x" }, touchedAt: 5 }));
  assert.equal(o.count(), 0);
  assert.equal(o.expiresAt(), 0);
});

test("edits go back to the default 30 minutes after the last touch", () => {
  let t = 0;
  const storage = memoryStorage();
  const o = createPromptOverrides({ storage, now: () => t });
  o.touch(); // 고친 구역이 없으면 기한도 없다
  assert.equal(o.expiresAt(), 0);
  assert.equal(o.isExpired(), false);
  o.set("tone", "반말");
  assert.equal(o.expiresAt(), 30 * MIN);
  t = 29 * MIN;
  assert.equal(o.isExpired(), false);
  o.touch(); // 녹음·정리 중이거나 화면을 쓰는 중이면 미뤄진다
  t = 58 * MIN;
  assert.equal(o.isExpired(), false);
  t = 59 * MIN;
  assert.equal(o.isExpired(), true);
  o.clear();
  assert.deepEqual(o.get(), {});
  assert.equal(storage.getItem(PROMPT_EDIT_STORAGE), null);
  assert.equal(buildFullAnalysisPrompt({ numberedTranscript: transcript, edits: o.get() }).system, buildFullAnalysisPrompt({ numberedTranscript: transcript }).system);
});

test("edits still work for this tab when storage is blocked", () => {
  const blocked = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
    removeItem: () => {
      throw new Error("blocked");
    }
  };
  const o = createPromptOverrides({ storage: blocked, now: () => 0 });
  o.set("tone", "반말");
  assert.deepEqual(o.get(), { tone: "반말" });
  o.clear();
  assert.deepEqual(o.get(), {});
});

test("the default rules carry the fact rule, and removing it is detected", () => {
  assert.ok(DRAFT_RULES_BODY.includes(FACT_RULE));
  assert.equal(lacksFactRule(DRAFT_RULES_BODY), false);
  assert.equal(lacksFactRule(DRAFT_RULES_BODY.replace(FACT_RULE, "자유롭게 씁니다")), true);
  assert.equal(lacksFactRule("- 내 규칙"), true);
});
