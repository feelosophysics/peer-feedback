// 긴 녹음을 조각으로 받아적은 뒤 하나의 대본으로 잇는다. 모두 순수 함수다.
// 조각 i+1은 조각 i의 끝 약 30초를 함께 담는다. 그 겹친 구간의 단어 시각(없으면 글)을 맞춰 보고
// - 다음 조각의 화자 라벨을 앞 조각의 라벨로 맞추고(화자1·2가 뒤바뀌어 나와도 바로잡음)
// - 두 번 적힌 줄은 한 번만 남긴다(경계에서 잘린 쪽보다 온전한 쪽을 남김).
import { SEGMENT_OVERLAP_SECONDS } from "./constants.js";

const HEAD_TAIL_LINES = 15; // 겹침을 찾아볼 앞 조각 끝·다음 조각 앞의 줄 수
// 일반 모델이 적은 시각은 짐작이라 겹친 구간 앞뒤로 이만큼 넓혀 견준다.
const TEXT_WINDOW_MARGIN_SEC = 15;
const MATCH_THRESHOLD = 0.6;

/** 비교용 글: 공백·문장부호를 빼고 소문자로 */
export function normalizeForMatch(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s.,!?？！…~·'"“”‘’()[\]{}:;\-–—]/g, "");
}

function bigrams(s) {
  const out = new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

/**
 * 두 발언이 같은 말인지의 정도(0–1). 한쪽이 경계에서 잘려 다른 쪽에 통째로 들어 있으면 1.
 * 그 밖에는 두 글자씩 묶은 조각이 얼마나 겹치는지(Dice 계수)로 본다.
 */
export function textSimilarity(a, b) {
  const x = normalizeForMatch(a);
  const y = normalizeForMatch(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length >= 6 && long.includes(short)) return 1;
  if (short.length < 2) return 0;
  const A = bigrams(x);
  const B = bigrams(y);
  let common = 0;
  for (const [g, n] of A) common += Math.min(n, B.get(g) || 0);
  return (2 * common) / (x.length - 1 + (y.length - 1));
}

/** 겹친 구간에서 같은 말끼리 짝을 찾는다(순서를 지키는 짝만). 돌려주는 값: [{ i, j, score }] (i: 앞 조각, j: 다음 조각) */
export function findOverlapPairs(prevEntries, nextEntries, { windowStart = null, windowEnd = null } = {}) {
  let tailStart = Math.max(0, prevEntries.length - HEAD_TAIL_LINES);
  let headEnd = Math.min(nextEntries.length, HEAD_TAIL_LINES);
  // 겹침이 길면 겹친 줄이 HEAD_TAIL_LINES보다 많다. 시각이 있으면 겹친 구간의 줄을 모두 견준다(빠뜨리면 같은 말이 두 번 남는다).
  if (Number.isFinite(windowStart) && Number.isFinite(windowEnd)) {
    const from = prevEntries.findIndex((e) => Number.isFinite(e.start) && (e.end ?? e.start) >= windowStart - TEXT_WINDOW_MARGIN_SEC);
    if (from >= 0) tailStart = Math.min(tailStart, from);
    const to = nextEntries.findLastIndex((e) => Number.isFinite(e.start) && e.start <= windowEnd + TEXT_WINDOW_MARGIN_SEC);
    headEnd = Math.max(headEnd, to + 1);
  }
  const pairs = [];
  let minI = tailStart;
  for (let j = 0; j < headEnd; j++) {
    let best = null;
    for (let i = minI; i < prevEntries.length; i++) {
      const score = textSimilarity(prevEntries[i].text, nextEntries[j].text);
      if (score >= MATCH_THRESHOLD && (!best || score > best.score)) best = { i, j, score };
    }
    if (best) {
      pairs.push(best);
      minI = best.i + 1;
    }
  }
  return pairs;
}

/**
 * 짝지은 줄의 화자 라벨로 다음 조각 라벨 → 앞 조각 라벨 대응을 정한다.
 * status: "matched"(짝이 있고 대응이 한결같음) | "conflict"(짝끼리 대응이 어긋남) | "unmatched"(짝 없음: 라벨을 그대로 둠)
 */
export function inferLabelMapping(prevEntries, nextEntries, pairs, { team = false } = {}) {
  const nextLabels = [...new Set(nextEntries.map((e) => e.speaker))];
  const prevLabels = [...new Set(prevEntries.map((e) => e.speaker))];
  const identity = Object.fromEntries(nextLabels.map((l) => [l, l]));
  if (pairs.length === 0) return { mapping: team ? teamFreshMapping(prevLabels, nextLabels) : identity, status: "unmatched" };

  const votes = {};
  for (const { i, j } of pairs) {
    const from = nextEntries[j].speaker;
    const to = prevEntries[i].speaker;
    votes[from] ||= {};
    votes[from][to] = (votes[from][to] || 0) + 1;
  }
  return mappingFromVotes(votes, prevLabels, nextLabels, { team });
}

/** 앞까지 쓰인 "화자N"과 겹치지 않는 새 라벨을 차례로 내준다. */
function freshLabelMaker(prevLabels) {
  let n = Math.max(0, ...prevLabels.map((l) => Number(String(l).match(/^화자(\d+)$/)?.[1] || 0)));
  return () => `화자${++n}`;
}

/**
 * 팀 모드의 라벨 대응: 이어지지 않은 다음 조각 라벨은 늘 새 번호를 받는다.
 * 여러 사람이 말하면 겹친 구간에서 침묵한 사람이 많아, "같은 번호 그대로"나 "남은 라벨끼리"로 이으면 다른 사람끼리 합쳐진다.
 * 같은 사람이 두 번호로 갈라지는 것은 감수한다(멘토 번호는 모델이 여러 개 고른다). 합쳐진 사람은 되돌릴 수 없다.
 * 한 앞 라벨에 다음 라벨 둘이 표를 던지면 표가 많은 쪽만 잇는다.
 */
function teamMappingFromVotes(votes, prevLabels, nextLabels) {
  const fresh = freshLabelMaker(prevLabels);
  const ranked = Object.entries(votes)
    .map(([from, counts]) => {
      const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
      return { from, to: sorted[0][0], n: sorted[0][1], mixed: sorted.length > 1 };
    })
    .sort((a, b) => b.n - a.n);
  const mapping = {};
  const taken = new Set();
  let conflict = false;
  for (const { from, to, mixed } of ranked) {
    if (mixed) conflict = true;
    if (taken.has(to)) {
      conflict = true;
      mapping[from] = fresh();
    } else {
      mapping[from] = to;
      taken.add(to);
    }
  }
  for (const l of nextLabels) if (!(l in mapping)) mapping[l] = fresh();
  return { mapping, status: conflict ? "conflict" : "matched" };
}

/** 이어 볼 근거가 없을 때(짝 없음·앞 조각 빠짐) 팀 모드에서는 모든 라벨에 새 번호를 준다. */
function teamFreshMapping(prevLabels, nextLabels) {
  const fresh = freshLabelMaker(prevLabels);
  return Object.fromEntries(nextLabels.map((l) => [l, fresh()]));
}

/** 짝의 투표(votes[다음 라벨][앞 라벨] = 표 수)로 라벨 대응을 정한다. 겹친 구간에서 말하지 않은 라벨은 두 사람 대화면 남은 라벨끼리 잇는다. */
function mappingFromVotes(votes, prevLabels, nextLabels, { team = false } = {}) {
  if (team) return teamMappingFromVotes(votes, prevLabels, nextLabels);
  const mapping = {};
  let conflict = false;
  for (const [from, counts] of Object.entries(votes)) {
    const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    mapping[from] = ranked[0][0];
    if (ranked.length > 1) conflict = true;
  }
  const used = Object.values(mapping);
  if (new Set(used).size !== used.length) conflict = true;
  // 겹친 구간에서 말하지 않은 라벨: 두 사람 대화면 남은 라벨끼리 잇고, 아니면 그대로 둔다.
  const leftNext = nextLabels.filter((l) => !(l in mapping));
  const leftPrev = prevLabels.filter((l) => !used.includes(l));
  for (const l of leftNext) {
    const taken = Object.values(mapping);
    if (leftNext.length === 1 && leftPrev.length === 1) mapping[l] = leftPrev[0];
    else if (!taken.includes(l)) mapping[l] = l;
    else mapping[l] = leftPrev.find((p) => !taken.includes(p)) || l;
  }
  return { mapping, status: conflict ? "conflict" : "matched" };
}

// 두 조각에서 같은 단어로 볼 시작 시각 차이(초). 시험에서 같은 단어의 차이는 최대 0.22초였다.
const WORD_MATCH_TOLERANCE_SEC = 0.5;
// 시각으로 잇기에 필요한 최소 짝 수. 이보다 적으면 글 비교로 잇는다.
const MIN_WORD_PAIRS = 3;

/** [from, to) 구간에서 시작한 단어를 줄의 화자와 함께 시각 순으로 모은다. */
function wordsInWindow(entries, from, to) {
  const out = [];
  for (const e of entries) {
    for (const w of e.words || []) {
      if (Number.isFinite(w.start) && w.start >= from && w.start < to) out.push({ ...w, speaker: e.speaker });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** 겹친 구간에서 글자가 같고 시작 시각이 가까운 단어끼리 순서대로 짝짓는다. */
export function matchWordsByTime(prevWords, nextWords, tolerance = WORD_MATCH_TOLERANCE_SEC) {
  const pairs = [];
  let j = 0;
  for (const p of prevWords) {
    while (j < nextWords.length && nextWords[j].start < p.start - tolerance) j++;
    const key = normalizeForMatch(p.text);
    if (!key) continue;
    for (let k = j; k < nextWords.length && nextWords[k].start <= p.start + tolerance; k++) {
      if (normalizeForMatch(nextWords[k].text) === key) {
        pairs.push({ prev: p, next: nextWords[k] });
        j = k + 1;
        break;
      }
    }
  }
  return pairs;
}

/** 겹친 구간 안에서 앞 조각 단어 사이가 가장 오래 빈 곳의 가운데 시각. 단어가 없으면 구간 가운데 */
export function chooseCutTime(words, windowStart, windowEnd) {
  let best = { gap: -1, at: (windowStart + windowEnd) / 2 };
  for (let i = 1; i < words.length; i++) {
    const prevEnd = Number.isFinite(words[i - 1].end) ? words[i - 1].end : words[i - 1].start;
    const gap = words[i].start - prevEnd;
    if (gap > best.gap) best = { gap, at: (prevEnd + words[i].start) / 2 };
  }
  return best.at;
}

// 조각 시작 시각이 이만큼까지 어긋나도 보정한다.
const MAX_DRIFT_SEC = 4;

/**
 * 다음 조각이 앞 조각보다 몇 초 늦게(+) 또는 이르게(-) 적혔는지 추정한다.
 * 글자가 같은 단어끼리 MAX_DRIFT_SEC 안의 시각 차이를 모두 모아, 가장 많이 몰린 값 근처의 중앙값을 쓴다.
 * 근거가 모자라면 0
 */
export function estimateDrift(prevWords, nextWords) {
  const diffs = [];
  for (const p of prevWords) {
    const key = normalizeForMatch(p.text);
    if (key.length < 2) continue; // 한 글자 말(네, 음)은 어디에나 있어 근거로 약하다
    for (const n of nextWords) {
      const d = n.start - p.start;
      if (Math.abs(d) <= MAX_DRIFT_SEC && normalizeForMatch(n.text) === key) diffs.push(d);
    }
  }
  if (diffs.length < MIN_WORD_PAIRS) return 0;
  // 우연히 같은 단어가 섞여도 흔들리지 않게, 0.5초 폭 안에 가장 많은 차이가 모인 곳을 고른다.
  let best = [];
  for (const d of diffs) {
    const near = diffs.filter((x) => Math.abs(x - d) <= WORD_MATCH_TOLERANCE_SEC / 2);
    if (near.length > best.length) best = near;
  }
  if (best.length < MIN_WORD_PAIRS) return 0;
  const sorted = [...best].sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1];
  return Math.abs(median) < 0.05 ? 0 : median;
}

function shiftEntries(entries, by) {
  const move = (t) => (Number.isFinite(t) ? t + by : t);
  return entries.map((e) => ({
    ...e,
    start: move(e.start),
    end: move(e.end),
    ...(Array.isArray(e.words) ? { words: e.words.map((w) => ({ ...w, start: move(w.start), end: move(w.end) })) } : {})
  }));
}

/** 줄에서 조건에 맞는 단어만 남긴다. 단어가 하나도 안 남으면 null */
function keepWords(entry, test) {
  const words = entry.words.filter(test);
  if (words.length === 0) return null;
  if (words.length === entry.words.length) return entry;
  return { ...entry, words, start: words[0].start, end: words.at(-1).end ?? words.at(-1).start, text: words.map((w) => w.text).join(" ") };
}

/**
 * 단어 시각으로 다음 조각을 잇는다: 겹친 구간의 같은 단어로 화자 라벨을 맞추고, 그 구간에서 가장 오래 쉰 곳을 잘라
 * 앞은 앞 조각, 뒤는 다음 조각의 단어를 쓴다. 짝이 모자라면 null(글 비교로 잇게 함).
 */
function appendByWordTime(prevEntries, rawShifted, { windowStart, windowEnd, team = false }) {
  const prevWindow = wordsInWindow(prevEntries, windowStart, windowEnd);
  if (prevWindow.length === 0) return null;
  // 녹음 조각의 시작 시각은 1초 단위로 재고 녹음기 시작 지연도 있어 몇 초 어긋날 수 있다. 같은 글자 단어의 시각 차이로 먼저 보정한다.
  const drift = estimateDrift(prevWindow, wordsInWindow(rawShifted, windowStart - MAX_DRIFT_SEC, windowEnd + MAX_DRIFT_SEC));
  const shifted = drift ? shiftEntries(rawShifted, -drift) : rawShifted;
  const nextWindow = wordsInWindow(shifted, windowStart, windowEnd);
  if (nextWindow.length === 0) return null;
  const pairs = matchWordsByTime(prevWindow, nextWindow);
  if (pairs.length < MIN_WORD_PAIRS) return null;

  const votes = {};
  for (const { prev, next } of pairs) {
    votes[next.speaker] ||= {};
    votes[next.speaker][prev.speaker] = (votes[next.speaker][prev.speaker] || 0) + 1;
  }
  const prevLabels = [...new Set(prevEntries.map((e) => e.speaker))];
  const nextLabels = [...new Set(shifted.map((e) => e.speaker))];
  const { mapping, status } = mappingFromVotes(votes, prevLabels, nextLabels, { team });

  const cutAt = chooseCutTime(prevWindow, windowStart, windowEnd);
  const kept = [];
  for (const e of prevEntries) {
    if (Array.isArray(e.words) && e.words.length) {
      const part = keepWords(e, (w) => !Number.isFinite(w.start) || w.start < cutAt);
      if (part) kept.push(part);
    } else if (!Number.isFinite(e.start) || e.start < cutAt) {
      kept.push(e);
    }
  }
  const added = [];
  let dropped = 0;
  for (const e of shifted) {
    const relabeled = { ...e, speaker: mapping[e.speaker] || e.speaker };
    const part = Array.isArray(e.words) && e.words.length
      ? keepWords(relabeled, (w) => Number.isFinite(w.start) && w.start >= cutAt)
      : Number.isFinite(e.start) && e.start >= cutAt ? relabeled : null;
    if (part) added.push(part);
    else dropped += 1;
  }
  // 자른 곳 앞뒤가 같은 화자면 한 줄로 합친다.
  const last = kept.at(-1);
  if (last && added[0] && last.speaker === added[0].speaker && Array.isArray(last.words) && Array.isArray(added[0].words)) {
    const first = added.shift();
    kept[kept.length - 1] = { ...last, words: [...last.words, ...first.words], end: first.end, text: `${last.text} ${first.text}` };
  }
  return { entries: [...kept, ...added], status, mapping, dropped };
}

/**
 * 앞까지 이어 붙인 줄(prevEntries)에 다음 조각의 줄을 잇는다. next의 시각은 그 조각 시작 기준이라 offsetSec를 더한다.
 * 돌려주는 값: { entries, status, mapping, dropped }
 */
export function appendSegment(prevEntries, nextEntries, { offsetSec = 0, section = 0, afterGap = false, overlapSec = SEGMENT_OVERLAP_SECONDS, team = false } = {}) {
  const shift = (t) => (Number.isFinite(t) ? t + offsetSec : null);
  const shifted = nextEntries.map((e) => ({
    ...e,
    start: shift(e.start),
    end: shift(e.end),
    ...(Array.isArray(e.words) ? { words: e.words.map((w) => ({ ...w, start: shift(w.start), end: shift(w.end) })) } : {}),
    section
  }));
  if (prevEntries.length === 0) return { entries: shifted, status: "first", mapping: {}, dropped: 0 };
  if (afterGap) {
    // 빈 조각 뒤라 겹친 녹음이 없다. 앞 대본 끝줄을 글로 주어 라벨을 이어 쓰게 했으므로 그대로 믿되, 확인 표시를 남긴다.
    if (team) {
      // 팀 모드: 받아적기 전용 모델은 조각마다 번호를 새로 매기므로, 근거 없이 같은 번호로 이으면 다른 사람이 합쳐진다.
      const mapping = teamFreshMapping([...new Set(prevEntries.map((e) => e.speaker))], [...new Set(shifted.map((e) => e.speaker))]);
      return { entries: [...prevEntries, ...shifted.map((e) => ({ ...e, speaker: mapping[e.speaker] || e.speaker }))], status: "gap", mapping, dropped: 0 };
    }
    return { entries: [...prevEntries, ...shifted], status: "gap", mapping: {}, dropped: 0 };
  }
  // 두 조각 모두 단어 시각이 있으면(받아적기 전용 모델) 시각으로 잇는다. 짝이 너무 적으면 글 비교로 돌아간다.
  const byTime = appendByWordTime(prevEntries, shifted, { windowStart: offsetSec, windowEnd: offsetSec + overlapSec, team });
  if (byTime) return byTime;
  const pairs = findOverlapPairs(prevEntries, shifted, { windowStart: offsetSec, windowEnd: offsetSec + overlapSec });
  const { mapping, status } = inferLabelMapping(prevEntries, shifted, pairs, { team });
  const relabeled = shifted.map((e) => ({ ...e, speaker: mapping[e.speaker] || e.speaker }));
  const merged = prevEntries.map((e) => ({ ...e }));
  let cut = 0;
  for (const { i, j } of pairs) {
    // 경계에서 잘린 쪽보다 더 길게 적힌 쪽을 남긴다.
    if (normalizeForMatch(relabeled[j].text).length > normalizeForMatch(merged[i].text).length) {
      merged[i] = { ...merged[i], text: relabeled[j].text };
    }
    cut = Math.max(cut, j + 1);
  }
  return { entries: [...merged, ...relabeled.slice(cut)], status, mapping, dropped: cut };
}

/**
 * 조각별 받아적기 결과를 하나로 잇는다. segments: [{ index, startSec, entries | null(실패·미완) }]
 * 돌려주는 값: { entries: [{ speaker, start, end, text, section }], sections: [{ index, startSec, status, missing }] }
 * status: first | matched | conflict | unmatched | gap | missing | silent — conflict·unmatched·gap은 화면에서 확인을 권한다.
 * silent: 받아적었지만 말소리가 없는 조각(entries가 빈 배열).
 * team: 팀 미션이면 이어지지 않은 라벨에 새 번호를 준다(teamMappingFromVotes).
 */
export function mergeSegments(segments = [], { team = false } = {}) {
  const ordered = [...segments].sort((a, b) => a.index - b.index);
  let entries = [];
  const sections = [];
  let afterGap = false;
  let afterSilent = false;
  for (const seg of ordered) {
    if (!Array.isArray(seg.entries)) {
      sections.push({ index: seg.index, startSec: seg.startSec, status: "missing", missing: true });
      afterGap = entries.length > 0;
      afterSilent = false;
      continue;
    }
    if (seg.entries.length === 0) {
      // 겹친 구간에도 말이 없으니 다음 조각은 빠진 조각 뒤처럼 잇는다(앞쪽의 비슷한 말과 잘못 짝짓지 않게).
      sections.push({ index: seg.index, startSec: seg.startSec, status: "silent", missing: false });
      afterSilent = !afterGap;
      afterGap = entries.length > 0;
      continue;
    }
    const res = appendSegment(entries, seg.entries, { offsetSec: seg.startSec || 0, section: seg.index, afterGap, team });
    entries = res.entries;
    sections.push({ index: seg.index, startSec: seg.startSec, status: res.status === "gap" && afterSilent ? "unmatched" : res.status, missing: false, dropped: res.dropped });
    afterGap = false;
    afterSilent = false;
  }
  // 단어 시각은 조각 잇기에만 쓰므로 이은 대본에는 남기지 않는다.
  return { entries: entries.map(({ words, ...e }) => e), sections };
}

/** 확인이 필요한 구간인지 */
export function sectionNeedsCheck(section) {
  return ["conflict", "unmatched", "gap"].includes(section?.status);
}

/** 한 구간(section)에서만 두 화자 라벨을 맞바꾼다(모델 호출 없음). */
export function swapSectionLabels(entries, section, [a, b] = ["화자1", "화자2"]) {
  return entries.map((e) => {
    if (e.section !== section) return e;
    if (e.speaker === a) return { ...e, speaker: b };
    if (e.speaker === b) return { ...e, speaker: a };
    return e;
  });
}

/** 처리 전 예고할 호출 수: 조각마다 받아적기 1회 + 초안·분석 1회 */
export function estimateCallCount(segmentCount) {
  return Math.max(1, segmentCount) + 1;
}
