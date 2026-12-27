// 대화 돌아보기 지표. 두 사람이 서로 알아듣기 쉽게 말했는지를 나란히 본다.
// - 시간 지표(말한 몫, 긴 차례, 말 빠르기)와 대화 흐름의 길이, 미션 용어 등장은 브라우저가 계산한다.
// - 모델은 대화 흐름 구간·질문·되물음·피드백·개념 설명처럼 판단이 필요한 줄만 표시하고, 세는 일은 여기서 한다.
// - 판정 기준 숫자를 박아 두지 않는다: 일어났는지만 보거나, 이 대화 안에서 비교한다.
// 모두 순수 함수라 DOM 없이 테스트할 수 있다.
import { SUMMARY_MAX_POINTS, SUMMARY_MAX_TODOS, SUMMARY_MAX_TOPICS, TRANSCRIBE_MODEL } from "./constants.js";

/** 긴 혼자 말하기: 이 대화 발언 길이의 상위 몇 %인가(경계 초는 대화마다 달라진다) */
export const LONG_TURN_TOP = 0.1;
/** 상위 10%를 가르려면 발언이 이만큼은 있어야 한다(그보다 적으면 긴 발언을 고르지 않음) */
const MIN_TURNS_FOR_LONG = 10;
const MAX_LONG_TURNS = 12;

const squash = (s) => String(s || "").replace(/\s+/g, "");
const stripQuotes = (s) => String(s || "").trim().replace(/^["“”'‘’]+|["“”'‘’]+$/g, "");
const toInt = (v) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
};
const hangulSyllables = (s) => (String(s || "").match(/[가-힣]/g) || []).length;

/** 인용문이 실제로 있는 줄 번호를 찾는다. 모델이 준 줄 근처(±2)를 먼저 보고, 없으면 대본 전체에서 찾는다. */
export function locateQuote(quote, lines, hintLine) {
  const q = squash(stripQuotes(quote));
  if (q.length < 2) return null;
  const has = (ln) => ln >= 1 && ln <= lines.length && squash(lines[ln - 1]).includes(q);
  if (Number.isInteger(hintLine)) {
    for (const d of [0, -1, 1, -2, 2]) if (has(hintLine + d)) return hintLine + d;
  }
  if (q.length < 4) return null;
  for (let ln = 1; ln <= lines.length; ln++) if (has(ln)) return ln;
  return null;
}

/** 화자 라벨 표기를 맞춘다: "화자 1", "Speaker 1" → "화자1" */
export function normalizeLabel(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^(?:화자|speaker)\s*(\d+)$/i);
  return m ? `화자${m[1]}` : s;
}

/** 화자 표시가 없는 대본(Chrome 받아적기)에서 모델이 붙인 "12 화자1"을 줄마다의 화자로 읽는다. */
export function parseLineSpeakers(rawLines, lineCount) {
  const out = new Array(lineCount).fill("");
  for (const item of Array.isArray(rawLines) ? rawLines : []) {
    const m = String(item ?? "").trim().match(/^(\d+)[\s,]+(.+)$/);
    const ln = m ? toInt(m[1]) : null;
    const sp = m ? normalizeLabel(m[2]) : "";
    // 팀 미션은 화자 대신 "멘토"·"팀"을 붙인다.
    if (ln !== null && ln >= 1 && ln <= lineCount && /^(?:화자\d+|멘토|팀)$/.test(sp)) out[ln - 1] = sp;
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

// ── 시간 지표(브라우저 계산) ──

/** 받아적기 전용 모델이 받아적어 시각을 믿을 수 있는 줄인가 */
function timedEntry(entry, sections) {
  if (!Number.isFinite(entry?.start) || !Number.isFinite(entry?.end) || entry.end <= entry.start) return false;
  if (!sections?.length) return false;
  const sec = sections.find((s) => s.index === entry.section);
  return Boolean(sec && !sec.missing && sec.modelId === TRANSCRIBE_MODEL);
}

/** 상위 top 비율 경계(이 값 이상이 상위). 적어도 하나는 고른다. */
function upperCut(values, top) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length - Math.max(1, Math.round(sorted.length * top))];
}

/**
 * 시각으로 계산하는 지표. entries는 같은 화자가 이어 말한 묶음(한 차례)이다.
 * 시각을 믿을 수 있는 줄이 부족하면 basis "chars"로 글자 수(공백 제외)를 대신 쓴다(말 빠르기는 비움).
 * 돌려주는 값: { basis, timedSec, bySpeaker: { 라벨: { talk, rate } }, longTurn: { cut, lines, longest } }
 */
export function computeTimeMetrics(entries = [], sections = []) {
  const timed = entries.map((e) => timedEntry(e, sections));
  const timedCount = timed.filter(Boolean).length;
  const basis = timedCount >= MIN_TURNS_FOR_LONG && timedCount / Math.max(1, entries.length) >= 0.5 ? "time" : "chars";
  const sizeOf = (e, i) => (basis === "time" ? (timed[i] ? e.end - e.start : null) : squash(e.text).length);
  const bySpeaker = {};
  let timedSec = 0;
  entries.forEach((e, i) => {
    const sp = e.speaker || "불명";
    const st = (bySpeaker[sp] ||= { talk: 0, sec: 0, syllables: 0, rate: null });
    const size = sizeOf(e, i);
    if (size !== null) st.talk += size;
    if (timed[i]) {
      st.sec += e.end - e.start;
      st.syllables += hangulSyllables(e.text);
      timedSec += e.end - e.start;
    }
  });
  for (const st of Object.values(bySpeaker)) {
    // 말 빠르기: 말하는 동안(차례 안의 짧은 쉼 포함) 초당 한글 음절 수
    st.rate = basis === "time" && st.sec >= 30 && st.syllables > 0 ? st.syllables / st.sec : null;
  }
  const sized = entries.map((e, i) => ({ line: i + 1, speaker: e.speaker || "불명", size: sizeOf(e, i), start: e.start })).filter((x) => x.size !== null && x.size > 0);
  let longTurn = { cut: null, lines: [], longest: null };
  if (sized.length >= MIN_TURNS_FOR_LONG) {
    const cut = upperCut(sized.map((x) => x.size), LONG_TURN_TOP);
    const long = sized
      .filter((x) => x.size >= cut)
      .sort((a, b) => b.size - a.size)
      .slice(0, MAX_LONG_TURNS);
    longTurn = { cut, lines: long.map((x) => x.line).sort((a, b) => a - b), longest: long[0] || null, sizeOf: Object.fromEntries(long.map((x) => [x.line, x.size])) };
  }
  return { basis, timedSec, bySpeaker, longTurn };
}

// ── 모델 표시 다듬기 ──

function normalizeQuoted(list, lines, speakerOf, { requireSpeaker = true } = {}) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const line = locateQuote(item?.quote, lines, toInt(item?.line));
    if (!line) continue;
    const speaker = speakerOf(line);
    if (requireSpeaker && !speaker) continue;
    if (out.some((x) => x.line === line && squash(x.quote) === squash(item.quote))) continue;
    out.push({ ...item, line, speaker, quote: stripQuotes(item.quote) });
  }
  return out.sort((a, b) => a.line - b.line);
}

// ── 대화 요약(모델이 쓴 주제별 회의록. 누가 말했는지는 줄 번호로 대본에서 찾는다) ──

const summaryText = (v) => String(v || "").replace(/\s+/g, " ").replace(/^[-•·]\s*/, "").trim().replace(/(?<!\.)\.$/, "");

/**
 * 모델의 summary를 다듬는다. 줄 번호가 대본 밖이거나 글이 빈 항목은 버린다.
 * speakerOf(줄): 그 줄을 말한 사람. 구간의 화자를 맞바꾸거나 멘토·팀으로 바꿔도 이름이 따라가게, 이름은 모델에게 받지 않는다.
 * 돌려줌: { topics: [{ line, title, points: [{ line, text, speaker }] }], todos: [{ line, text, speaker }] } · 쓸 것이 없으면 null
 */
export function normalizeSummary(raw, lineCount, speakerOf) {
  const lineIn = (v) => {
    const n = toInt(v);
    return n !== null && n >= 1 && n <= lineCount ? n : null;
  };
  const list = (v) => (Array.isArray(v) ? v : []);
  const topics = list(raw?.topics)
    .map((t) => {
      const points = list(t?.points)
        .map((p) => ({ line: lineIn(p?.line), text: summaryText(p?.text), byName: p?.byName === true }))
        .filter((p) => p.text)
        .slice(0, SUMMARY_MAX_POINTS)
        .map(({ line, text, byName }) => ({ line, text, speaker: byName && line ? speakerOf(line) : "" }));
      return { line: lineIn(t?.line) ?? points.find((p) => p.line)?.line ?? null, title: summaryText(t?.title), points };
    })
    .filter((t) => t.title && t.points.length && t.line)
    .sort((a, b) => a.line - b.line)
    .slice(0, SUMMARY_MAX_TOPICS);
  const todos = list(raw?.todos)
    .map((t) => ({ line: lineIn(t?.line), text: summaryText(t?.text) }))
    .filter((t) => t.text)
    .slice(0, SUMMARY_MAX_TODOS)
    .map((t) => ({ ...t, speaker: t.line ? speakerOf(t.line) : "" }));
  return topics.length || todos.length ? { topics, todos } : null;
}

// ── 대화 흐름(모델이 고른 구간 시작 줄 → 브라우저가 길이를 잰다) ──

export const FLOW_KINDS = ["미션", "칭찬·비판", "스몰톡"];

function flowKind(v) {
  const t = String(v || "").replace(/\s+/g, "");
  if (/칭찬|비판|피드백|조언/.test(t)) return "칭찬·비판";
  if (/스몰|잡담|여담|인사|진행/.test(t)) return "스몰톡";
  if (/미션/.test(t)) return "미션";
  return "";
}

/**
 * 구간 시작 줄과 종류로 이어진 구간을 만든다. 같은 종류가 이어지면 합친다.
 * 길이는 모든 줄의 시각을 믿을 수 있으면 "구간 시작 ~ 다음 구간 시작"(쉼 포함), 아니면 글자 수 비율로 잰다.
 * 돌려줌: { basis: "time" | "chars", total, segments: [{ kind, fromLine, toLine, size, startSec }] } · 구간이 없으면 segments 빈 배열
 */
export function buildFlow(rawFlow, entries = [], sections = []) {
  const n = entries.length;
  const starts = [];
  for (const item of Array.isArray(rawFlow) ? rawFlow : []) {
    const line = toInt(item?.line);
    const kind = flowKind(item?.kind);
    if (line === null || line < 1 || line > n || !kind) continue;
    starts.push({ line, kind });
  }
  starts.sort((a, b) => a.line - b.line);
  if (!starts.length) return { basis: "chars", total: 0, segments: [] };
  starts[0] = { ...starts[0], line: 1 };
  const merged = [];
  for (const st of starts) {
    const last = merged[merged.length - 1];
    if (last && last.line === st.line) last.kind = st.kind;
    else if (!last || last.kind !== st.kind) merged.push({ ...st });
  }
  // 같은 줄에서 종류만 바뀌어 이웃과 같아졌으면 한 번 더 합친다.
  const segsRaw = merged.filter((st, i) => i === 0 || st.kind !== merged[i - 1].kind);
  const segs = segsRaw.map((st, i) => ({ kind: st.kind, fromLine: st.line, toLine: (segsRaw[i + 1]?.line ?? n + 1) - 1 }));
  const allTimed = n > 0 && entries.every((e) => timedEntry(e, sections));
  if (allTimed) {
    const t0 = entries[0].start;
    const endAll = Math.max(...entries.map((e) => e.end));
    const out = segs.map((g, i) => {
      const startSec = entries[g.fromLine - 1].start;
      const next = segs[i + 1] ? entries[segs[i + 1].fromLine - 1].start : endAll;
      return { ...g, startSec: startSec - t0, size: Math.max(0, next - startSec) };
    });
    return { basis: "time", total: endAll - t0, segments: out };
  }
  const chars = (g) => entries.slice(g.fromLine - 1, g.toLine).reduce((a, e) => a + squash(e.text).length, 0);
  const out = segs.map((g) => ({ ...g, startSec: null, size: chars(g) }));
  return { basis: "chars", total: out.reduce((a, g) => a + g.size, 0), segments: out };
}

// ── 미션 용어(브라우저가 대본에서 찾는다. 설명했는지만 모델이 고른다) ──

const ASCII_ONLY = /^[ -~]+$/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 용어가 이 글에 나오는가. 영문·숫자 용어는 단어 경계를 지킨다("JS"가 "JSON"에 걸리지 않게). */
function hasTerm(text, term) {
  const t = String(term || "").trim();
  if (!t) return false;
  if (ASCII_ONLY.test(t)) {
    const body = escapeRe(t).replace(/\s+/g, "\\s*");
    return new RegExp(`(^|[^A-Za-z0-9_])${body}(?=$|[^A-Za-z0-9_])`, "i").test(String(text || ""));
  }
  return squash(text).includes(squash(t));
}

/** 미션 용어 목록에서 이름(또는 다른 표기)이 맞는 용어의 대표 표기. 없으면 null */
function missionTermOf(name, mission) {
  const want = squash(name).toLowerCase();
  if (!want || !mission?.terms) return null;
  return mission.terms.find((t) => [t.term, ...(t.variants || [])].some((v) => squash(v).toLowerCase() === want))?.term || null;
}

/**
 * 대화에 나온 미션 용어와 그 용어를 설명한 사람.
 * - 나왔는지는 용어의 대표 표기로만 찾는다: 다른 표기("메인", "루트" 등)는 일상어와 겹쳐 잘못 걸리기 쉽다.
 *   받아적기가 표기를 목록에 맞추므로 대표 표기로 충분하다.
 * - 모델이 설명했다고 고른 용어는 대표 표기가 대본에 없어도 나온 것으로 본다.
 * 돌려줌: [{ term, firstLine, explainedBy: [화자…] }] (처음 나온 순서)
 */
export function missionTermsInTalk(mission, entries = [], explanations = []) {
  if (!mission?.terms?.length) return [];
  const out = [];
  for (const t of mission.terms) {
    const mine = explanations.filter((x) => x.term === t.term);
    const idx = entries.findIndex((e) => hasTerm(e.text, t.term));
    const firstLine = idx >= 0 ? idx + 1 : mine.length ? Math.min(...mine.map((x) => x.line)) : null;
    if (firstLine !== null) out.push({ term: t.term, firstLine, explainedBy: [...new Set(mine.map((x) => x.speaker))] });
  }
  return out.sort((a, b) => a.firstLine - b.firstLine);
}

/**
 * 모델 응답과 대본으로 돌아보기 분석을 만든다.
 * entries: 대본 줄, raw: 모델 응답, sections: 받아적기 구간, mission: 고른 미션(없으면 null)
 */
export function buildAnalysis(entries, raw = {}, sections = [], mission = null) {
  const lineSpeakers = parseLineSpeakers(raw.lines, entries.length);
  const withSpeakers = entries.map((e, i) => ({ ...e, speaker: e.speaker || lineSpeakers[i] || "불명" }));
  const lines = withSpeakers.map((e) => e.text);
  const speakerOf = (line) => {
    const sp = withSpeakers[line - 1]?.speaker;
    return sp && sp !== "불명" ? sp : "";
  };
  const speakers = [];
  for (const e of withSpeakers) if (e.speaker !== "불명" && !speakers.includes(e.speaker)) speakers.push(e.speaker);

  const time = computeTimeMetrics(withSpeakers, sections);
  const questions = normalizeQuoted(raw.questions, lines, speakerOf).map((q) => ({ line: q.line, speaker: q.speaker, quote: q.quote, answered: q.answered === true, ask: q.answered === true ? "" : summaryText(q.ask) }));
  const confusions = normalizeQuoted(raw.confusions, lines, speakerOf).map((c) => ({ line: c.line, speaker: c.speaker, quote: c.quote }));
  const feedbacks = normalizeQuoted(raw.feedbacks, lines, speakerOf).map((f) => ({
    line: f.line,
    speaker: f.speaker,
    quote: f.quote,
    grounded: f.grounded === true,
    nextAction: f.nextAction === true
  }));
  const explanations = normalizeQuoted(raw.explanations, lines, speakerOf).map((x) => {
    const name = String(x.term || "").trim();
    return { line: x.line, speaker: x.speaker, quote: x.quote, term: missionTermOf(name, mission) || name };
  });
  const flow = buildFlow(raw.flow, withSpeakers, sections);
  const summary = normalizeSummary(raw.summary, entries.length, speakerOf);
  const terms = missionTermsInTalk(mission, withSpeakers, explanations);

  const per = Object.fromEntries(
    speakers.map((s) => {
      const qs = questions.filter((q) => q.speaker === s);
      const fbs = feedbacks.filter((f) => f.speaker === s);
      return [
        s,
        {
          talk: time.bySpeaker[s]?.talk || 0,
          rate: time.bySpeaker[s]?.rate ?? null,
          longTurns: time.longTurn.lines.filter((ln) => speakerOf(ln) === s),
          questions: qs.length,
          answered: qs.filter((q) => q.answered).length,
          confusions: confusions.filter((c) => c.speaker === s).length,
          feedbacks: fbs.length,
          grounded: fbs.filter((f) => f.grounded).length,
          nextAction: fbs.filter((f) => f.nextAction).length,
          explanations: explanations.filter((x) => x.speaker === s).length
        }
      ];
    })
  );
  const totalTalk = speakers.reduce((a, s) => a + per[s].talk, 0);
  const hasObservations = ["questions", "confusions", "feedbacks", "flow", "explanations"].some((k) => Array.isArray(raw[k]));
  return {
    speakers,
    entries: withSpeakers,
    time,
    totalTalk,
    per,
    questions,
    confusions,
    feedbacks,
    explanations,
    flow,
    summary,
    terms,
    roles: normalizeRoles(raw.roles, speakers, { lines, questionCounts: Object.fromEntries(speakers.map((s) => [s, per[s].questions])) }),
    hasObservations
  };
}
