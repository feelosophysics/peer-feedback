// 긴 녹음을 조각으로 받아적은 뒤 하나의 대본으로 잇는다. 모두 순수 함수다.
// 조각 i+1은 조각 i의 끝 약 20초를 함께 담는다. 그 겹친 구간의 글을 맞춰 보고
// - 다음 조각의 화자 라벨을 앞 조각의 라벨로 맞추고(화자1·2가 뒤바뀌어 나와도 바로잡음)
// - 두 번 적힌 줄은 한 번만 남긴다(경계에서 잘린 쪽보다 온전한 쪽을 남김).
import { SEGMENT_OVERLAP_SECONDS, SEGMENT_SECONDS } from "./constants.js";

const HEAD_TAIL_LINES = 15; // 겹침을 찾아볼 앞 조각 끝·다음 조각 앞의 줄 수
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
export function findOverlapPairs(prevEntries, nextEntries) {
  const tailStart = Math.max(0, prevEntries.length - HEAD_TAIL_LINES);
  const headEnd = Math.min(nextEntries.length, HEAD_TAIL_LINES);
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
export function inferLabelMapping(prevEntries, nextEntries, pairs) {
  const nextLabels = [...new Set(nextEntries.map((e) => e.speaker))];
  const prevLabels = [...new Set(prevEntries.map((e) => e.speaker))];
  const identity = Object.fromEntries(nextLabels.map((l) => [l, l]));
  if (pairs.length === 0) return { mapping: identity, status: "unmatched" };

  const votes = {};
  for (const { i, j } of pairs) {
    const from = nextEntries[j].speaker;
    const to = prevEntries[i].speaker;
    votes[from] ||= {};
    votes[from][to] = (votes[from][to] || 0) + 1;
  }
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

/**
 * 앞까지 이어 붙인 줄(prevEntries)에 다음 조각의 줄을 잇는다. next의 시각은 그 조각 시작 기준이라 offsetSec를 더한다.
 * 돌려주는 값: { entries, status, mapping, dropped }
 */
export function appendSegment(prevEntries, nextEntries, { offsetSec = 0, section = 0, afterGap = false } = {}) {
  const shifted = nextEntries.map((e) => ({
    ...e,
    start: Number.isFinite(e.start) ? e.start + offsetSec : null,
    end: Number.isFinite(e.end) ? e.end + offsetSec : null,
    section
  }));
  if (prevEntries.length === 0) return { entries: shifted, status: "first", mapping: {}, dropped: 0 };
  if (afterGap) {
    // 빈 조각 뒤라 겹친 녹음이 없다. 앞 대본 끝줄을 글로 주어 라벨을 이어 쓰게 했으므로 그대로 믿되, 확인 표시를 남긴다.
    return { entries: [...prevEntries, ...shifted], status: "gap", mapping: {}, dropped: 0 };
  }
  const pairs = findOverlapPairs(prevEntries, shifted);
  const { mapping, status } = inferLabelMapping(prevEntries, shifted, pairs);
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
 * status: first | matched | conflict | unmatched | gap | missing — conflict·unmatched·gap은 화면에서 확인을 권한다.
 */
export function mergeSegments(segments = []) {
  const ordered = [...segments].sort((a, b) => a.index - b.index);
  let entries = [];
  const sections = [];
  let afterGap = false;
  for (const seg of ordered) {
    if (!Array.isArray(seg.entries)) {
      sections.push({ index: seg.index, startSec: seg.startSec, status: "missing", missing: true });
      afterGap = entries.length > 0;
      continue;
    }
    const res = appendSegment(entries, seg.entries, { offsetSec: seg.startSec || 0, section: seg.index, afterGap });
    entries = res.entries;
    sections.push({ index: seg.index, startSec: seg.startSec, status: res.status, missing: false, dropped: res.dropped });
    afterGap = false;
  }
  return { entries, sections };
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

/**
 * 길이(초)를 받아적기 조각 구간으로 나눈다. 다음 조각은 겹침만큼 일찍 시작한다.
 * 마지막 조각이 겹침보다 짧게 남으면 앞 조각에 붙인다.
 */
export function planSegments(durationSec, { segmentSec = SEGMENT_SECONDS, overlapSec = SEGMENT_OVERLAP_SECONDS } = {}) {
  const total = Math.max(0, Number(durationSec) || 0);
  if (total <= segmentSec + overlapSec) return [{ index: 0, startSec: 0, endSec: total }];
  const out = [];
  for (let k = 0; ; k++) {
    const startSec = k === 0 ? 0 : k * segmentSec - overlapSec;
    const endSec = Math.min(total, (k + 1) * segmentSec);
    out.push({ index: k, startSec, endSec });
    if (endSec >= total) break;
    if (total - endSec <= overlapSec) {
      out[out.length - 1].endSec = total;
      break;
    }
  }
  return out;
}

/** 처리 전 예고할 호출 수: 조각마다 받아적기 1회 + 초안·분석 1회 */
export function estimateCallCount(segmentCount) {
  return Math.max(1, segmentCount) + 1;
}
