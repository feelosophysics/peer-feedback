// 대화 습관 분석. 모델은 대본 줄마다 짧은 기호만 붙이고, 세고 나누는 일은 모두 여기서(브라우저) 한다.
// 비율·점수를 모델에게 묻지 않는다. 모두 순수 함수라 DOM 없이 테스트할 수 있다.

// 질문의 깊이: 상대에게 무엇을 생각하게 하는 질문인지
export const QUESTION_DEPTHS = [
  { code: "1", label: "뜻 확인", hint: "말이나 용어의 뜻을 묻는다", example: "여기서 말한 캐시는 브라우저 캐시예요?" },
  { code: "2", label: "전제 짚기", hint: "당연하게 둔 가정을 묻는다", example: "요청이 항상 순서대로 온다고 보신 거죠?" },
  { code: "3", label: "근거 요구", hint: "왜 그렇게 했는지, 어떻게 아는지 묻는다", example: "그 방식을 고른 이유가 있어요?" },
  { code: "4", label: "다른 방법 비교", hint: "다른 선택지와 견주게 한다", example: "배열 대신 맵을 썼다면 어땠을까요?" },
  { code: "5", label: "결과·영향 묻기", hint: "그렇게 하면 어떤 일이 생기는지 묻는다", example: "값이 비어 있으면 어떻게 돼요?" },
  { code: "0", label: "그 밖의 질문", hint: "진행 확인·부탁 등 위 다섯에 들지 않는 질문", example: "화면 공유해 주실래요?" }
];

// 소통 원칙에서 가져온 말하기 행동. 좋고 나쁨을 매기지 않고, 했는지만 본다.
export const BEHAVIORS = [
  { code: "S", label: "출발점 확인", hint: "상대가 무엇을 알고 원하는지 먼저 묻거나 확인한다", example: "README는 어디까지 보셨어요?" },
  { code: "K", label: "발언 성격 밝힘", hint: "지금 말이 질문·제안·의견·결정 중 무엇인지 밝힌다", example: "정답은 아니고 제 생각인데요" },
  { code: "T", label: "용어 뜻 맞춤", hint: "용어의 뜻이나 범위를 정하거나 서로 맞춘다", example: "여기서 상태는 화면에 보이는 값만 말해요" },
  { code: "P", label: "요지부터", hint: "결론·요지를 먼저 말하고 설명을 붙인다", example: "결론부터 말하면 캐시를 뺐어요. 이유는…" },
  { code: "E", label: "예시 붙임", hint: "구체적인 예나 상황을 든다", example: "예를 들어 이름이 비어 있으면…" },
  { code: "R", label: "근거 붙임", hint: "왜 그런지 이유·근거를 붙인다", example: "테스트가 3초 걸려서 나눴어요" },
  { code: "L", label: "한계 인정", hint: "모르는 것·약점·확인하지 못한 것을 밝힌다", example: "그 경우는 아직 확인 못 했어요" },
  { code: "C", label: "바꿔 말해 확인", hint: "상대 말을 자기 말로 바꿔 맞게 이해했는지 확인한다", example: "그러니까 순서만 바꾸면 된다는 거죠?" },
  { code: "X", label: "상대 말 대신 마무리", hint: "상대가 말을 끝내기 전에 대신 끝맺거나 끼어든다", example: "(상대가 설명하는 중에) 아 그거 결국 캐시 문제네요" },
  { code: "D", label: "사실·해석·제안 구별", hint: "확인한 사실과 추측·제안을 나눠 말한다", example: "로그로 본 건 여기까지고, 원인은 추측이에요" }
];

export const RELATIONS = ["미션 관련", "미션 밖 탐구", "잡담"];
export const ROLE_NAMES = ["평가자", "피평가자"];

const BEHAVIOR_CODES = BEHAVIORS.map((b) => b.code);
const DEPTH_CODES = QUESTION_DEPTHS.map((d) => d.code);
const MAX_EXAMPLES_PER_CODE = 2;
const MAX_SUGGESTIONS = 3;
const MAX_MY_QUOTES = 2;

export const behaviorLabel = (code) => BEHAVIORS.find((b) => b.code === code)?.label || code;
export const depthLabel = (code) => QUESTION_DEPTHS.find((d) => d.code === code)?.label || "질문";

const squash = (s) => String(s || "").replace(/\s+/g, "");
const charCount = (s) => squash(s).length;
const stripQuotes = (s) => String(s || "").trim().replace(/^["“”'‘’]+|["“”'‘’]+$/g, "");

/** 인용문이 실제로 있는 줄 번호를 찾는다. 모델이 준 줄 근처(±2)를 먼저 보고, 없으면 대본 전체에서 찾는다. */
export function locateQuote(quote, lines, hintLine) {
  const q = squash(stripQuotes(quote));
  if (q.length < 4) return null;
  const has = (ln) => ln >= 1 && ln <= lines.length && squash(lines[ln - 1]).includes(q);
  if (Number.isInteger(hintLine)) {
    for (const d of [0, -1, 1, -2, 2]) if (has(hintLine + d)) return hintLine + d;
  }
  for (let ln = 1; ln <= lines.length; ln++) if (has(ln)) return ln;
  return null;
}

const toInt = (v) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
};

/** 화자 라벨 표기를 맞춘다: "화자 1", "Speaker 1" → "화자1" */
export function normalizeLabel(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^(?:화자|speaker)\s*(\d+)$/i);
  return m ? `화자${m[1]}` : s;
}

/**
 * 줄 기호 목록을 줄 번호별 표시로 읽는다. 한 항목은 "12 ?3^ R E"처럼 줄 번호 뒤에 기호를 띄어 쓴 글이다.
 * - ?숫자: 질문과 그 깊이(숫자가 없으면 그 밖의 질문), ^: 꼬리질문, 영문 대문자: 말하기 행동
 * - 화자 라벨(화자1)이 있으면 그 줄의 화자(대본에 화자 표시가 없을 때만 씀)
 * 돌려주는 값: 길이 lineCount의 배열, 칸마다 { question, followUp, behaviors, speaker } (없으면 빈 표시)
 */
export function parseLineCodes(rawLines, lineCount) {
  const out = Array.from({ length: lineCount }, () => ({ question: null, followUp: false, behaviors: [], speaker: "" }));
  for (const item of Array.isArray(rawLines) ? rawLines : []) {
    const tokens = String(item ?? "").trim().split(/[\s,]+/).filter(Boolean);
    const ln = toInt(tokens.shift());
    if (ln === null || ln < 1 || ln > lineCount) continue;
    const mark = out[ln - 1];
    for (const raw of tokens) {
      const tok = raw.replace(/^["'[(]+|["')\]]+$/g, "");
      const label = normalizeLabel(tok);
      if (/^화자\d+$/.test(label)) {
        mark.speaker = label;
        continue;
      }
      const q = tok.match(/^\?(\d)?(\^)?$/);
      if (q) {
        mark.question = DEPTH_CODES.includes(q[1]) ? q[1] : "0";
        if (q[2]) mark.followUp = true;
        continue;
      }
      if (tok === "^") {
        mark.followUp = true;
        continue;
      }
      if (/^[A-Za-z]+$/.test(tok)) {
        for (const ch of tok.toUpperCase()) {
          if (BEHAVIOR_CODES.includes(ch) && !mark.behaviors.includes(ch)) mark.behaviors.push(ch);
        }
      }
    }
    // 꼬리질문은 질문이다.
    if (mark.followUp && mark.question === null) mark.question = "0";
  }
  return out;
}

export function normalizeRelation(raw) {
  const s = String(raw || "").trim();
  if (/잡담|off[-\s]?topic|chit/i.test(s)) return "잡담";
  if (/탐구|밖|explor/i.test(s)) return "미션 밖 탐구";
  if (/미션|관련|mission|related/i.test(s)) return "미션 관련";
  return null;
}

/** 대화 성격 구간 [{ from, to, relation }]을 줄마다의 값으로 편다. 표시 없는 줄은 null. */
export function parseTopicRanges(rawTopics, lineCount) {
  const out = new Array(lineCount).fill(null);
  for (const t of Array.isArray(rawTopics) ? rawTopics : []) {
    let from = toInt(t?.from);
    let to = toInt(t?.to ?? t?.from);
    const rel = normalizeRelation(t?.relation);
    if (from === null || to === null || !rel) continue;
    if (from > to) [from, to] = [to, from];
    for (let ln = Math.max(1, from); ln <= Math.min(lineCount, to); ln++) out[ln - 1] = rel;
  }
  return out;
}

/**
 * 모델이 추정한 역할을 { 화자1: { role, line, quote } }로 다듬는다.
 * 두 사람이 같은 역할이거나 빠졌으면 질문을 더 많이 한 쪽을 평가자로 둔다(근거 인용은 비움).
 */
export function normalizeRoles(rawRoles, speakers, { lines = [], questionCounts = {} } = {}) {
  const list = Array.isArray(rawRoles) ? rawRoles : [];
  const out = {};
  for (const r of list) {
    const label = normalizeLabel(r?.speaker);
    if (!speakers.includes(label) || out[label]) continue;
    const role = /피평가/.test(r?.role) ? "피평가자" : /평가/.test(r?.role) ? "평가자" : "";
    if (!role) continue;
    const line = locateQuote(r?.quote, lines, toInt(r?.line));
    out[label] = { role, line, quote: line ? stripQuotes(r.quote) : "" };
  }
  const main = speakers.slice(0, 2);
  const roles = main.map((s) => out[s]?.role);
  const valid = main.length === 2 && roles[0] && roles[1] && roles[0] !== roles[1];
  if (!valid && main.length === 2) {
    const [a, b] = main;
    const aAsks = (questionCounts[a] || 0) >= (questionCounts[b] || 0);
    const keep = (s, role) => ({ role, line: out[s]?.role === role ? out[s].line : null, quote: out[s]?.role === role ? out[s].quote : "" });
    out[a] = keep(a, aAsks ? "평가자" : "피평가자");
    out[b] = keep(b, aAsks ? "피평가자" : "평가자");
  } else if (main.length === 1 && !out[main[0]]) {
    out[main[0]] = { role: "평가자", line: null, quote: "" };
  }
  for (const s of speakers) if (!out[s]) out[s] = { role: "그 외", line: null, quote: "" };
  return out;
}

/** 두 사람의 역할만 맞바꾼다(대본·초안·분석은 그대로, 이름표만 바뀜). */
export function swapRoles(roles) {
  const out = {};
  for (const [label, info] of Object.entries(roles || {})) {
    const role = info.role === "평가자" ? "피평가자" : info.role === "피평가자" ? "평가자" : info.role;
    out[label] = { ...info, role };
  }
  return out;
}

/** 역할로 화자 라벨을 찾는다. */
export function labelOfRole(roles, role) {
  return Object.keys(roles || {}).find((label) => roles[label].role === role) || null;
}

/**
 * 대본 줄과 모델 표시를 합쳐 줄마다의 분석 표시를 만든다.
 * entries: [{ speaker, text, start }], raw: 모델 응답 { lines, topics }
 * 돌려주는 값: [{ line, speaker, text, chars, t, question, followUp, behaviors, relation }]
 */
export function buildLineMarks(entries, raw = {}) {
  const n = entries.length;
  const codes = parseLineCodes(raw.lines, n);
  const relations = parseTopicRanges(raw.topics, n);
  return entries.map((e, idx) => ({
    line: idx + 1,
    // 대본에 화자 표시가 없을 때(Chrome 받아적기)만 모델이 붙인 화자를 쓴다.
    speaker: e.speaker || codes[idx].speaker || "불명",
    text: e.text,
    chars: charCount(e.text),
    t: Number.isFinite(e.start) ? e.start : null,
    question: codes[idx].question,
    followUp: codes[idx].followUp,
    behaviors: codes[idx].behaviors,
    relation: relations[idx]
  }));
}

/** 대표 인용을 대본과 대조한다. 인용이 대본에 없거나 그 줄에 해당 기호가 없으면 버린다. */
export function normalizeExamples(rawExamples, marks) {
  const lines = marks.map((m) => m.text);
  const out = [];
  for (const ex of Array.isArray(rawExamples) ? rawExamples : []) {
    const code = String(ex?.code || "").trim().toUpperCase().replace(/^\?/, "Q");
    const line = locateQuote(ex?.quote, lines, toInt(ex?.line));
    if (!line) continue;
    const mark = marks[line - 1];
    const isQuestionCode = /^Q\d?$/.test(code);
    const ok = isQuestionCode ? mark.question !== null : BEHAVIOR_CODES.includes(code) && mark.behaviors.includes(code);
    if (!ok) continue;
    const key = isQuestionCode ? `Q${mark.question}` : code;
    const same = out.filter((x) => x.code === key && x.speaker === mark.speaker);
    if (same.length >= MAX_EXAMPLES_PER_CODE || same.some((x) => x.line === line)) continue;
    out.push({ code: key, speaker: mark.speaker, line, quote: stripQuotes(ex.quote) });
  }
  return out;
}

/** 청유형 제안을 화자별 최대 3개로 다듬는다. 근거 인용이 대본에 없으면 인용만 비운다. */
export function normalizeSuggestions(rawSuggestions, marks, speakers) {
  const lines = marks.map((m) => m.text);
  const out = [];
  for (const s of Array.isArray(rawSuggestions) ? rawSuggestions : []) {
    const speaker = normalizeLabel(s?.speaker);
    const text = String(s?.text || "").trim();
    if (!speakers.includes(speaker) || !text) continue;
    if (out.filter((x) => x.speaker === speaker).length >= MAX_SUGGESTIONS) continue;
    const line = locateQuote(s?.quote, lines, toInt(s?.line));
    out.push({ speaker, text, line, quote: line ? stripQuotes(s.quote) : "" });
  }
  return out;
}

function emptyStats() {
  return {
    lines: 0,
    chars: 0,
    turns: 0,
    questions: 0,
    questionTurns: 0,
    stackedTurns: 0,
    followUps: 0,
    depth: Object.fromEntries(DEPTH_CODES.map((c) => [c, 0])),
    behaviors: Object.fromEntries(BEHAVIOR_CODES.map((c) => [c, 0]))
  };
}

/**
 * 화자별 분포를 센다.
 * - 내용의 양: 글자 수(공백 제외). 말한 시간이 아니다.
 * - 질문 묶음: 한 차례(상대가 끼어들기 전까지 이어 말한 줄들) 안에서 질문 줄이 둘 이상이면 몰아 물은 차례로 센다.
 * 돌려주는 값: { bySpeaker: { 라벨: stats }, totalChars, relationChars, relationShare }
 */
export function computeHabitStats(marks, speakers = [...new Set(marks.map((m) => m.speaker))]) {
  const bySpeaker = Object.fromEntries(speakers.map((s) => [s, emptyStats()]));
  const relationChars = Object.fromEntries(RELATIONS.map((r) => [r, 0]));
  let totalChars = 0;
  let turn = null;
  const closeTurn = () => {
    if (!turn) return;
    const st = bySpeaker[turn.speaker];
    if (st) {
      st.turns += 1;
      if (turn.questions > 0) st.questionTurns += 1;
      if (turn.questions > 1) st.stackedTurns += 1;
    }
    turn = null;
  };
  for (const m of marks) {
    totalChars += m.chars;
    if (m.relation) relationChars[m.relation] += m.chars;
    if (!turn || turn.speaker !== m.speaker) {
      closeTurn();
      turn = { speaker: m.speaker, questions: 0 };
    }
    const st = bySpeaker[m.speaker];
    if (!st) continue;
    st.lines += 1;
    st.chars += m.chars;
    if (m.question !== null) {
      st.questions += 1;
      st.depth[m.question] += 1;
      turn.questions += 1;
    }
    if (m.followUp) st.followUps += 1;
    for (const b of m.behaviors) st.behaviors[b] += 1;
  }
  closeTurn();
  const relTotal = Object.values(relationChars).reduce((a, b) => a + b, 0);
  return {
    bySpeaker,
    totalChars,
    relationChars,
    relationShare: Object.fromEntries(RELATIONS.map((r) => [r, relTotal ? relationChars[r] / relTotal : 0])),
    relationLabeledChars: relTotal
  };
}

/**
 * 모델 응답 하나(또는 나눠 받은 응답들을 합친 것)를 화면에 쓸 분석으로 만든다.
 * entries: 대본 줄, raw: { lines, topics, examples, suggestions, roles }
 */
export function buildAnalysis(entries, raw = {}) {
  const marks = buildLineMarks(entries, raw);
  const speakers = [];
  for (const m of marks) if (m.speaker !== "불명" && !speakers.includes(m.speaker)) speakers.push(m.speaker);
  const stats = computeHabitStats(marks, speakers);
  const questionCounts = Object.fromEntries(speakers.map((s) => [s, stats.bySpeaker[s].questions]));
  return {
    marks,
    speakers,
    stats,
    roles: normalizeRoles(raw.roles, speakers, { lines: marks.map((m) => m.text), questionCounts }),
    examples: normalizeExamples(raw.examples, marks),
    suggestions: normalizeSuggestions(raw.suggestions, marks, speakers),
    hasCodes: Array.isArray(raw.lines) && raw.lines.length > 0
  };
}

/** 나눠 받은 분석 응답들을 하나로 합친다. 각 응답의 줄 번호는 이미 전체 대본 기준이어야 한다. */
export function mergeAnalysisParts(parts = []) {
  const list = parts.filter(Boolean);
  return {
    roles: list.find((p) => Array.isArray(p.roles) && p.roles.length)?.roles || [],
    lines: list.flatMap((p) => (Array.isArray(p.lines) ? p.lines : [])),
    topics: list.flatMap((p) => (Array.isArray(p.topics) ? p.topics : [])),
    examples: list.flatMap((p) => (Array.isArray(p.examples) ? p.examples : [])),
    suggestions: list.flatMap((p) => (Array.isArray(p.suggestions) ? p.suggestions : []))
  };
}

// ── 누적: 대화마다 나에 대한 관찰만 남긴다 ──

/**
 * 이 대화에서 나에 대한 관찰 기록을 만든다. 상대의 발언과 대본 전문은 넣지 않는다.
 * 내 인용은 최대 2개(대표 인용 중 앞의 것)만 남긴다.
 */
export function buildObservationRecord({ id, date = Date.now(), mission = "", analysis, myRole }) {
  const me = labelOfRole(analysis.roles, myRole);
  const st = me ? analysis.stats.bySpeaker[me] : null;
  if (!st) return null;
  const pick = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v > 0));
  return {
    id,
    date,
    mission,
    role: myRole,
    lines: st.lines,
    questions: st.questions,
    questionTurns: st.questionTurns,
    stackedTurns: st.stackedTurns,
    followUps: st.followUps,
    depth: pick(st.depth),
    behaviors: pick(st.behaviors),
    quotes: analysis.examples
      .filter((x) => x.speaker === me)
      .slice(0, MAX_MY_QUOTES)
      .map((x) => ({ code: x.code, text: x.quote })),
    suggestions: analysis.suggestions.filter((s) => s.speaker === me).map((s) => s.text)
  };
}

/** 누적 요약: 행동·질문 깊이마다 "분석한 대화 N번 중 M번에서 관찰"과 전체 횟수 */
export function aggregateRecords(records = []) {
  const count = records.length;
  const tally = (key, codes) =>
    Object.fromEntries(
      codes.map((c) => [
        c,
        {
          conversations: records.filter((r) => (r[key]?.[c] || 0) > 0).length,
          total: records.reduce((a, r) => a + (r[key]?.[c] || 0), 0)
        }
      ])
    );
  return {
    count,
    byRole: Object.fromEntries(ROLE_NAMES.map((role) => [role, records.filter((r) => r.role === role).length])),
    behaviors: tally("behaviors", BEHAVIOR_CODES),
    depth: tally("depth", DEPTH_CODES),
    stackedConversations: records.filter((r) => r.stackedTurns > 0).length,
    followUpConversations: records.filter((r) => r.followUps > 0).length
  };
}

function formatDate(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 내 분석 내보내기: 위에 누적 요약, 아래에 대화별 기록(최근 순) */
export function recordsToMarkdown(records = [], { now = Date.now() } = {}) {
  const sorted = [...records].sort((a, b) => b.date - a.date);
  const agg = aggregateRecords(sorted);
  const out = [`# 내 대화 습관 기록`, "", `내보낸 날: ${formatDate(now)} · 분석한 대화 ${agg.count}번 (평가자 ${agg.byRole.평가자}번, 피평가자 ${agg.byRole.피평가자}번)`, ""];
  out.push("## 누적 요약", "", "횟수는 해당 행동이 나온 줄 수이고, 숫자 기준선이나 점수는 없습니다.", "");
  out.push("| 관찰한 것 | 나온 대화 | 전체 횟수 |", "| --- | --- | --- |");
  for (const d of QUESTION_DEPTHS) {
    const t = agg.depth[d.code];
    if (t.total) out.push(`| 질문: ${d.label} | ${agg.count}번 중 ${t.conversations}번 | ${t.total} |`);
  }
  for (const b of BEHAVIORS) {
    const t = agg.behaviors[b.code];
    if (t.total) out.push(`| ${b.label} | ${agg.count}번 중 ${t.conversations}번 | ${t.total} |`);
  }
  out.push(`| 한 차례에 질문 몰아 묻기 | ${agg.count}번 중 ${agg.stackedConversations}번 | ${sorted.reduce((a, r) => a + (r.stackedTurns || 0), 0)} |`);
  out.push(`| 꼬리질문 | ${agg.count}번 중 ${agg.followUpConversations}번 | ${sorted.reduce((a, r) => a + (r.followUps || 0), 0)} |`);
  out.push("", "## 대화별 기록", "");
  for (const r of sorted) {
    out.push(`### ${formatDate(r.date)} · ${r.role}${r.mission ? ` · ${r.mission}` : ""}`, "");
    const depth = Object.entries(r.depth || {}).map(([c, n]) => `${depthLabel(c)} ${n}`).join(", ");
    const beh = Object.entries(r.behaviors || {}).map(([c, n]) => `${behaviorLabel(c)} ${n}`).join(", ");
    out.push(`- 질문 ${r.questions}번${depth ? ` (${depth})` : ""} · 몰아 물은 차례 ${r.stackedTurns || 0}번 · 꼬리질문 ${r.followUps || 0}번`);
    if (beh) out.push(`- 말하기 행동: ${beh}`);
    for (const q of r.quotes || []) out.push(`- 내 말 (${q.code.startsWith("Q") ? depthLabel(q.code.slice(1)) : behaviorLabel(q.code)}): “${q.text}”`);
    for (const s of r.suggestions || []) out.push(`- 제안: ${s}`);
    out.push("");
  }
  return out.join("\n").trimEnd() + "\n";
}
