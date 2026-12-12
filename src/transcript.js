// 화자 라벨이 붙은 대본을 알아보고 한 줄 형식으로 정리한다. 모두 순수 함수다.
//
// 지원 형식
// - A (Transcribe 세 줄 묶음): "35:44 - 36:34" 줄 → "Speaker 1" 줄 → 발언 줄(여러 줄 가능)
// - B (목록형): "* **[00:28] 발표자:** 발언" — 시작 시각만 있고 라벨은 자유로운 역할명
// - C (한 줄 형식): "Speaker 1: 발언", "화자1: 발언", "[mm:ss] 이름: 발언"
// 정리된 줄: "[35:44–36:34] 화자1: 발언" (시각이 없으면 "화자1: 발언")

const TIME = String.raw`(?:\d{1,2}:)?\d{1,3}:\d{2}(?:\.\d+)?`;
const DASH = String.raw`\s*[-–—~]\s*`;

const RANGE_LINE_RE = new RegExp(String.raw`^\[?\s*(${TIME})${DASH}(${TIME})\s*\]?$`);
const TIMED_LINE_RE = new RegExp(
  String.raw`^[\[(]\s*(${TIME})(?:${DASH}(${TIME}))?\s*[\])]\s*([^:：\[\]]{1,30}?)\s*[:：]\s*(.*)$`
);
const BARE_TIMED_LINE_RE = new RegExp(String.raw`^(${TIME})\s+([^:：\[\]]{1,30}?)\s*[:：]\s*(.*)$`);
const UNTIMED_LINE_RE = /^([^:：[\]()]{1,20}?)\s*[:：]\s*(.+)$/;
const KNOWN_LABEL_RE = /^(?:speaker|화자|발화자|참가자|참석자|person)\s*[\w가-힣]{1,3}$|^(?:평가자|피평가자|발표자|질문자|답변자|리뷰어|리뷰이)$/i;

// 대본이 아닌 장식 줄: 구분선, 제목, *(박수)* 같은 상황 표시
const SKIP_LINE_RE = /^(?:-{3,}|_{3,}|\*{3,}|#{1,6}\s.*|\*?\s*[(（].*[)）]\s*\*?)$/;

/** "m:ss", "mm:ss", "h:mm:ss"를 초로 바꾼다. 읽을 수 없으면 null. */
export function parseClock(raw) {
  const parts = String(raw || "").trim().split(":");
  if (parts.length < 2 || parts.length > 3) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const sec = nums[nums.length - 1];
  if (sec >= 60) return null;
  if (nums.length === 3) {
    if (nums[1] >= 60) return null;
    return nums[0] * 3600 + nums[1] * 60 + sec;
  }
  return nums[0] * 60 + sec;
}

/** 초를 "mm:ss"(1시간 이상이면 "h:mm:ss")로 쓴다. */
export function formatClock(sec) {
  if (!Number.isFinite(sec)) return "";
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${String(m).padStart(2, "0")}:${ss}`;
}

/** "Speaker 1" → "화자1", "화자 2" → "화자2". 나머지 라벨은 앞뒤 기호만 정리한다. */
export function normalizeSpeakerLabel(raw) {
  const s = String(raw || "").replace(/\*\*|__/g, "").replace(/[:：]\s*$/, "").trim();
  const numbered = s.match(/^(?:speaker|화자)\s*([\w가-힣]{1,3})$/i);
  if (numbered) return `화자${numbered[1].toUpperCase()}`;
  return s;
}

function cleanMarkdown(line) {
  return line.replace(/^\s*(?:[*\-•]|\d+[.)])\s+/, "").replace(/\*\*|__/g, "").trim();
}

function hasLetter(s) {
  return /[A-Za-z가-힣]/.test(s);
}

function parseFormatA(lines) {
  const entries = [];
  let rangeCount = 0;
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(RANGE_LINE_RE);
    if (!m) {
      i++;
      continue;
    }
    rangeCount++;
    let j = i + 1;
    while (j < lines.length && !lines[j]) j++;
    if (j >= lines.length || RANGE_LINE_RE.test(lines[j]) || lines[j].length > 40) {
      i = j;
      continue;
    }
    const speaker = normalizeSpeakerLabel(lines[j]);
    const textParts = [];
    let k = j + 1;
    while (k < lines.length && !RANGE_LINE_RE.test(lines[k])) {
      if (lines[k]) textParts.push(lines[k]);
      k++;
    }
    const text = textParts.join(" ").trim();
    if (text) {
      entries.push({ speaker, start: parseClock(m[1]), end: parseClock(m[2]), text });
    }
    i = k;
  }
  return { entries, rangeCount };
}

function matchLabeledLine(cleaned) {
  let m = cleaned.match(TIMED_LINE_RE);
  if (m && hasLetter(m[3])) {
    return { timed: true, start: parseClock(m[1]), end: m[2] ? parseClock(m[2]) : null, label: m[3], text: m[4] };
  }
  m = cleaned.match(BARE_TIMED_LINE_RE);
  if (m && hasLetter(m[2])) {
    return { timed: true, start: parseClock(m[1]), end: null, label: m[2], text: m[3] };
  }
  m = cleaned.match(UNTIMED_LINE_RE);
  if (m && hasLetter(m[1]) && m[1].trim().split(/\s+/).length <= 3) {
    return { timed: false, start: null, end: null, label: m[1], text: m[2] };
  }
  return null;
}

function parseLineFormats(lines) {
  const rows = [];
  let timedCount = 0;
  let untimedCount = 0;
  let otherCount = 0;
  for (const line of lines) {
    if (!line || SKIP_LINE_RE.test(line)) continue;
    const cleaned = cleanMarkdown(line);
    if (!cleaned || SKIP_LINE_RE.test(cleaned)) continue;
    const hit = matchLabeledLine(cleaned);
    if (hit?.timed) timedCount++;
    else if (hit) untimedCount++;
    else otherCount++;
    rows.push({ hit, cleaned });
  }

  const timedMode = timedCount >= 2 || (timedCount === 1 && otherCount === 0 && untimedCount === 0);
  const timedLabels = new Set(rows.filter((r) => r.hit?.timed).map((r) => normalizeSpeakerLabel(r.hit.label)));

  if (!timedMode) {
    const labels = new Set(rows.filter((r) => r.hit).map((r) => normalizeSpeakerLabel(r.hit.label)));
    const ratio = untimedCount / Math.max(1, untimedCount + otherCount);
    const anyKnown = [...labels].some((l) => KNOWN_LABEL_RE.test(l));
    if (untimedCount < 2 || ratio < 0.6 || labels.size > 8 || (!anyKnown && labels.size < 2)) {
      return null;
    }
  }

  // 라벨 줄이 아닌 줄은 앞 발언에 이어 붙인다(긴 발언이 여러 줄로 나뉜 경우). 첫 발언 앞의 줄은 버린다.
  const entries = [];
  for (const { hit, cleaned } of rows) {
    const label = hit ? normalizeSpeakerLabel(hit.label) : "";
    const accept = hit && (!timedMode || hit.timed || timedLabels.has(label) || KNOWN_LABEL_RE.test(label));
    if (accept) {
      entries.push({ speaker: label, start: hit.start, end: hit.end, text: hit.text.trim() });
    } else if (entries.length > 0) {
      const last = entries[entries.length - 1];
      last.text = last.text ? `${last.text} ${cleaned}` : cleaned;
    }
  }
  return entries.filter((e) => e.text);
}

/**
 * 시각 이상 표시. 끝이 시작보다 이르거나, 시작 시각이 앞 줄보다 거꾸로 가면 timeIssue에 이유를 적는다.
 * 단, 앞 줄 하나만 튀어 있는 경우(이번 줄과 다음 줄이 모두 앞 줄보다 이르고 순서대로 이어지면)는
 * 뒤따르는 줄을 모두 이상으로 만들지 않도록 튀는 앞 줄을 이상으로 본다.
 */
export function markTimeIssues(entries) {
  const list = entries.map((e) => ({ ...e, timeIssue: "" }));
  let p = -1;
  let pp = -1;
  list.forEach((e, idx) => {
    if (!Number.isFinite(e.start)) return;
    if (Number.isFinite(e.end) && e.end < e.start) {
      e.timeIssue = "끝 시각이 시작보다 이름";
      return;
    }
    if (p >= 0 && e.start < list[p].start) {
      const next = list.slice(idx + 1).find((n) => Number.isFinite(n.start));
      const prevIsOutlier =
        next && next.start >= e.start && next.start < list[p].start && (pp < 0 || list[pp].start <= e.start);
      if (prevIsOutlier) {
        list[p].timeIssue = "다음 줄보다 시각이 늦음";
        p = idx;
      } else {
        e.timeIssue = "앞 줄보다 시각이 거꾸로 감";
      }
      return;
    }
    pp = p;
    p = idx;
  });
  return list;
}

export function formatLabeledLine(entry) {
  const hasStart = Number.isFinite(entry.start);
  const hasEnd = Number.isFinite(entry.end);
  const time = hasStart
    ? `[${formatClock(entry.start)}${hasEnd ? `–${formatClock(entry.end)}` : ""}] `
    : "";
  // 화자가 없는 줄(Chrome 받아적기 글)은 말만 쓴다.
  return `${time}${entry.speaker ? `${entry.speaker}: ` : ""}${entry.text}`;
}

/**
 * 화자 라벨 대본을 알아본다. 라벨이 없는 대본(Chrome 받아적기 등)이면 null.
 * 결과: { format: "A" | "B" | "C", entries: [{ index, speaker, start, end, text, timeIssue }],
 *         speakers: 처음 나온 순서의 라벨 목록, normalizedText, timeIssueCount, hasTimes }
 */
export function parseLabeledTranscript(text) {
  const raw = String(text || "");
  const lines = raw.split(/\r?\n/).map((l) => l.trim());
  const nonEmpty = lines.filter(Boolean);
  if (nonEmpty.length === 0) return null;

  let format = null;
  let entries = null;

  const a = parseFormatA(lines);
  if (a.entries.length >= 2 || (a.entries.length === 1 && nonEmpty.length <= 4)) {
    format = "A";
    entries = a.entries;
  } else {
    const parsed = parseLineFormats(lines);
    if (parsed && parsed.length > 0) {
      entries = parsed;
      format = nonEmpty.some((l) => /^[*\-•]\s+\*\*/.test(l)) ? "B" : "C";
    }
  }
  if (!entries || entries.length === 0) return null;

  const marked = markTimeIssues(entries).map((e, idx) => ({ index: idx, ...e }));
  const speakers = [];
  for (const e of marked) if (!speakers.includes(e.speaker)) speakers.push(e.speaker);

  return {
    format,
    entries: marked,
    speakers,
    normalizedText: marked.map(formatLabeledLine).join("\n"),
    timeIssueCount: marked.filter((e) => e.timeIssue).length,
    hasTimes: marked.some((e) => Number.isFinite(e.start))
  };
}

