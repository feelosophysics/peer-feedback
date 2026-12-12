// 대화 돌아보기 지표. 듣는 사람이 덜 애쓰게 말했는지를 몇 갈래로 본다.
// - 시간 지표(말한 시간, 긴 혼자 말하기, 말 빠르기)는 받아적기 전용 모델의 시각으로 브라우저가 계산한다.
// - 모델은 질문·헷갈림·되말하기·지시어·용어·피드백처럼 판단이 필요한 줄만 표시하고, 세는 일은 여기서 한다.
// - 판정 기준 숫자를 박아 두지 않는다: 일어났는지만 보거나, 이 대화 안에서 비교하거나, 내 지난 기록과 비교한다.
// 모두 순수 함수라 DOM 없이 테스트할 수 있다.
import { TRANSCRIBE_MODEL } from "./constants.js";

export const ROLE_NAMES = ["평가자", "피평가자"];
/** 긴 혼자 말하기: 이 대화 발언 길이의 상위 몇 %인가(경계 초는 대화마다 달라진다) */
export const LONG_TURN_TOP = 0.1;
/** 상위 10%를 가르려면 발언이 이만큼은 있어야 한다(그보다 적으면 긴 발언을 고르지 않음) */
const MIN_TURNS_FOR_LONG = 10;
const MAX_LONG_TURNS = 12;
const RECORD_VERSION = 2;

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
    if (ln !== null && ln >= 1 && ln <= lineCount && /^화자\d+$/.test(sp)) out[ln - 1] = sp;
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

/** 질문 뒤 같은 차례에서 말을 더 이었는가: 질문이 끝난 문장 뒤에 그 사람의 말이 더 남아 있으면 이었다고 본다. */
export function keptTalkingAfter(text, quote) {
  const flat = String(text || "");
  const q = stripQuotes(quote);
  let idx = flat.indexOf(q);
  let end;
  if (idx >= 0) end = idx + q.length;
  else {
    // 띄어쓰기가 달라도 찾는다.
    const sq = squash(q);
    const map = [];
    let s = "";
    for (let i = 0; i < flat.length; i++) if (!/\s/.test(flat[i])) {
      map.push(i);
      s += flat[i];
    }
    idx = s.indexOf(sq);
    if (idx < 0) return false;
    end = map[idx + sq.length - 1] + 1;
  }
  const rest = flat.slice(end);
  const stop = rest.search(/[?？.!。]/);
  const after = stop >= 0 ? rest.slice(stop + 1) : "";
  return /[가-힣A-Za-z0-9]/.test(after);
}

/** 꼬리질문 사슬: 질문마다 이어 받은 앞 질문 줄(followUpOf)을 따라가 가장 긴 사슬을 찾는다. */
export function longestChain(questions) {
  const byLine = new Map(questions.map((q) => [q.line, q]));
  const memo = new Map();
  const depth = (q, seen = new Set()) => {
    if (memo.has(q.line)) return memo.get(q.line);
    const prev = Number.isInteger(q.followUpOf) && q.followUpOf < q.line ? byLine.get(q.followUpOf) : null;
    const chain = prev && !seen.has(prev.line) ? [...depth(prev, new Set([...seen, q.line])), q] : [q];
    memo.set(q.line, chain);
    return chain;
  };
  let best = [];
  for (const q of questions) {
    const c = depth(q);
    if (c.length > best.length) best = c;
  }
  return best;
}

/** 용어: 같은 대상을 두 사람이 어떻게 불렀는지. 이름이 그 줄에 실제로 있는 것만 남긴다. */
export function normalizeTerms(rawTerms, lines, speakerOf) {
  const out = [];
  for (const t of Array.isArray(rawTerms) ? rawTerms : []) {
    const names = [];
    for (const n of Array.isArray(t?.names) ? t.names : []) {
      const line = locateQuote(n?.name, lines, toInt(n?.line));
      const speaker = line ? speakerOf(line) : "";
      if (!line || !speaker || names.some((x) => x.speaker === speaker && squash(x.name) === squash(n.name))) continue;
      names.push({ speaker, name: stripQuotes(n.name), line });
    }
    const speakers = [...new Set(names.map((n) => n.speaker))];
    if (speakers.length < 2) continue;
    const sharedFrom = toInt(t?.sharedFrom);
    out.push({ target: String(t?.target || "").trim(), names, shared: sharedFrom !== null, sharedFrom });
  }
  return out;
}

/**
 * 모델 응답과 대본으로 돌아보기 분석을 만든다.
 * entries: 대본 줄, sections: 받아적기 구간, raw: 모델 응답
 */
export function buildAnalysis(entries, raw = {}, sections = []) {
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
  const longSet = new Set(time.longTurn.lines);

  const questions = normalizeQuoted(raw.questions, lines, speakerOf).map((q) => ({
    line: q.line,
    speaker: q.speaker,
    quote: q.quote,
    answered: q.answered === true,
    followUpOf: toInt(q.followUpOf),
    keptTalking: keptTalkingAfter(lines[q.line - 1], q.quote)
  }));
  const confusions = normalizeQuoted(raw.confusions, lines, speakerOf).map((c) => {
    // 바로 앞 차례가 다른 사람의 긴 혼자 말하기였는가
    const prev = c.line - 1;
    return { line: c.line, speaker: c.speaker, quote: c.quote, afterLong: prev >= 1 && longSet.has(prev) && speakerOf(prev) !== c.speaker, start: withSpeakers[c.line - 1].start };
  });
  const paraphrases = normalizeQuoted(raw.paraphrases, lines, speakerOf).map((p) => ({ line: p.line, speaker: p.speaker, quote: p.quote }));
  const vagueRefs = normalizeQuoted(raw.vagueRefs, lines, speakerOf).map((v) => ({ line: v.line, speaker: v.speaker, quote: v.quote }));
  const feedbacks = normalizeQuoted(raw.feedbacks, lines, speakerOf).map((f) => ({
    line: f.line,
    speaker: f.speaker,
    quote: f.quote,
    grounded: f.grounded === true,
    nextAction: f.nextAction === true
  }));
  const topicStarts = [];
  for (const t of Array.isArray(raw.topicStarts) ? raw.topicStarts : []) {
    const line = toInt(t?.line);
    if (line === null || line < 1 || line > lines.length || topicStarts.some((x) => x.line === line)) continue;
    const speaker = speakerOf(line);
    if (speaker) topicStarts.push({ line, speaker, title: String(t?.title || "").trim() });
  }
  topicStarts.sort((a, b) => a.line - b.line);
  const pointFirst = new Map();
  for (const p of Array.isArray(raw.pointFirst) ? raw.pointFirst : []) {
    const line = toInt(p?.line);
    if (longSet.has(line) && !pointFirst.has(line)) pointFirst.set(line, p.first === true);
  }
  const terms = normalizeTerms(raw.terms, lines, speakerOf);

  const per = Object.fromEntries(
    speakers.map((s) => {
      const qs = questions.filter((q) => q.speaker === s);
      const stackedTurns = new Set(qs.map((q) => q.line).filter((ln, i, arr) => arr.indexOf(ln) !== i)).size;
      const myLong = time.longTurn.lines.filter((ln) => speakerOf(ln) === s);
      const fbs = feedbacks.filter((f) => f.speaker === s);
      return [
        s,
        {
          talk: time.bySpeaker[s]?.talk || 0,
          rate: time.bySpeaker[s]?.rate ?? null,
          longTurns: myLong,
          questions: qs.length,
          answered: qs.filter((q) => q.answered).length,
          keptTalking: qs.filter((q) => q.keptTalking).length,
          stackedTurns,
          chain: longestChain(qs),
          topicStarts: topicStarts.filter((t) => t.speaker === s).length,
          // 이 사람의 긴 발언 뒤에 상대가 헷갈린 횟수
          partnerConfusionsAfterMyLong: confusions.filter((c) => c.speaker !== s && c.afterLong && speakerOf(c.line - 1) === s).length,
          confusions: confusions.filter((c) => c.speaker === s).length,
          paraphrases: paraphrases.filter((p) => p.speaker === s).length,
          pointFirst: myLong.filter((ln) => pointFirst.get(ln) === true).length,
          pointChecked: myLong.filter((ln) => pointFirst.has(ln)).length,
          vagueRefs: vagueRefs.filter((v) => v.speaker === s),
          feedbacks: fbs.length,
          grounded: fbs.filter((f) => f.grounded).length,
          nextAction: fbs.filter((f) => f.nextAction).length
        }
      ];
    })
  );
  const totalTalk = speakers.reduce((a, s) => a + per[s].talk, 0);
  const hasObservations = ["questions", "confusions", "feedbacks", "terms", "topicStarts"].some((k) => Array.isArray(raw[k]));
  return {
    speakers,
    entries: withSpeakers,
    time,
    totalTalk,
    per,
    questions,
    confusions,
    paraphrases,
    vagueRefs,
    feedbacks,
    topicStarts,
    terms,
    roles: normalizeRoles(raw.roles, speakers, { lines, questionCounts: Object.fromEntries(speakers.map((s) => [s, per[s].questions])) }),
    hasObservations
  };
}

// ── 누적: 대화마다 나에 대한 수치만 남긴다(상대의 발언과 대본은 넣지 않음) ──

export function buildObservationRecord({ id, date = Date.now(), mission = "", analysis, myRole }) {
  const me = labelOfRole(analysis.roles, myRole);
  const p = me ? analysis.per[me] : null;
  if (!p) return null;
  return {
    v: RECORD_VERSION,
    id,
    date,
    mission,
    role: myRole,
    basis: analysis.time.basis,
    talkShare: analysis.totalTalk ? p.talk / analysis.totalTalk : null,
    longTurns: p.longTurns.length,
    rate: p.rate,
    questions: p.questions,
    answered: p.answered,
    keptTalking: p.keptTalking,
    stackedTurns: p.stackedTurns,
    chain: p.chain.length,
    partnerConfusionsAfterMyLong: p.partnerConfusionsAfterMyLong,
    paraphrasesByPartner: analysis.speakers.filter((s) => s !== me).reduce((a, s) => a + analysis.per[s].paraphrases, 0),
    pointFirst: p.pointFirst,
    pointChecked: p.pointChecked,
    vagueRefs: p.vagueRefs.length,
    feedbacks: p.feedbacks,
    grounded: p.grounded,
    nextAction: p.nextAction
  };
}

/** 새 방식(v2) 기록만 고른다. 이전 방식 기록은 지표가 달라 비교하지 않는다. */
export function currentRecords(records = []) {
  return records.filter((r) => r?.v === RECORD_VERSION);
}

/** 이 대화를 뺀 최근 기록 n개의 말 빠르기 평균(없으면 null) */
export function pastRate(records = [], excludeId, n = 3) {
  const rates = currentRecords(records)
    .filter((r) => r.id !== excludeId && Number.isFinite(r.rate))
    .sort((a, b) => b.date - a.date)
    .slice(0, n)
    .map((r) => r.rate);
  return rates.length ? { mean: rates.reduce((a, b) => a + b, 0) / rates.length, count: rates.length } : null;
}

const ratio = (a, b) => (b ? `${a}/${b}` : "-");
const pct = (x) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : "-");

function formatDate(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 기록 한 줄 요약(화면·내보내기 공용) */
export function recordSummary(r) {
  return [
    `말한 몫 ${pct(r.talkShare)}`,
    `긴 혼자 말하기 ${r.longTurns}번`,
    Number.isFinite(r.rate) ? `초당 ${r.rate.toFixed(1)}음절` : "",
    `답을 받은 질문 ${ratio(r.answered, r.questions)}`,
    `질문 뒤 말을 이음 ${r.keptTalking}번`,
    `꼬리질문 최장 ${r.chain}단계`,
    `내 긴 발언 뒤 상대가 헷갈림 ${r.partnerConfusionsAfterMyLong}번`,
    r.feedbacks ? `근거를 든 피드백 ${ratio(r.grounded, r.feedbacks)} · 다음 행동까지 ${ratio(r.nextAction, r.feedbacks)}` : ""
  ]
    .filter(Boolean)
    .join(" · ");
}

/** 내 분석 내보내기: 대화별 기록(최근 순). 이전 방식 기록은 개수만 알린다. */
export function recordsToMarkdown(records = [], { now = Date.now() } = {}) {
  const cur = currentRecords(records).sort((a, b) => b.date - a.date);
  const old = records.length - cur.length;
  const out = [`# 내 대화 돌아보기 기록`, "", `내보낸 날: ${formatDate(now)} · 대화 ${cur.length}번`, ""];
  if (old > 0) out.push(`이전 방식으로 분석한 대화 ${old}번은 지표가 달라 여기에 넣지 않았습니다.`, "");
  out.push("판정 기준 숫자 없이, 일어난 횟수와 이 대화 안의 비교만 적었습니다. 긴 혼자 말하기는 그 대화 발언 길이의 상위 10%입니다.", "");
  for (const r of cur) {
    out.push(`## ${formatDate(r.date)} · ${r.role}${r.mission ? ` · ${r.mission}` : ""}`, "", `- ${recordSummary(r)}`, "");
  }
  return out.join("\n").trimEnd() + "\n";
}
