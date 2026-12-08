// '대화 돌아보기' 지표 계산. 모두 순수 함수다.
// 모델은 대본 줄마다 화자·질문 여부·미션 관련도만 표시하고, 숫자는 여기서 센다.

export const SPEAKERS = ["평가자", "피평가자", "불명"];
export const RELATION_KEYS = ["미션 관련", "미션 밖 탐구", "잡담"];

export function splitTranscriptLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function numberTranscriptLines(lines) {
  return lines.map((line, idx) => `[${idx + 1}] ${line}`).join("\n");
}

/**
 * 대본 줄마다 녹음 경과 초를 찾아 붙인다.
 * timedLines는 음성인식이 확정한 순서대로의 { t, text } 목록이다. 사용자가 대본을 고쳤을 수 있으므로
 * 같은 글자의 다음 기록을 앞에서부터 찾아 맞추고, 못 찾은 줄은 null로 둔다.
 */
export function alignTranscriptTimes(lines, timedLines = []) {
  const entries = Array.isArray(timedLines) ? timedLines : [];
  let cursor = 0;
  return lines.map((line) => {
    const target = String(line || "").trim();
    for (let i = cursor; i < entries.length; i++) {
      if (String(entries[i]?.text || "").trim() === target && Number.isFinite(entries[i]?.t)) {
        cursor = i + 1;
        return entries[i].t;
      }
    }
    return null;
  });
}

export function normalizeSpeaker(raw) {
  const s = String(raw || "").trim();
  if (/^피평가자|reviewee/i.test(s)) return "피평가자";
  if (/^평가자|reviewer/i.test(s)) return "평가자";
  return "불명";
}

export function normalizeRelation(raw) {
  const s = String(raw || "").trim();
  if (/잡담|off[-\s]?topic|chit/i.test(s)) return "잡담";
  if (/탐구|밖|explor/i.test(s)) return "미션 밖 탐구";
  if (/미션|관련|mission|related/i.test(s)) return "미션 관련";
  return null;
}

function toBool(v) {
  return v === true || v === "true" || v === 1 || v === "yes";
}

function toLineNo(v) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * 모델이 표시한 말 묶음을 브라우저에서 셀 수 있는 형태로 바꾼다.
 * - 대본 줄이 있으면 from–to 줄 번호로 글자 수와 시작 시각을 구한다. 표시되지 않은 줄은 '불명'으로 채운다.
 * - 대본 줄이 없으면(음성만 보낸 경우) 묶음의 받아적기 text 길이를 쓴다.
 * 결과: [{ speaker, isQuestion, followUp, relation, chars, t, firstLine }]
 */
export function resolveUtterances(rawUtterances, lines = [], times = []) {
  const raw = Array.isArray(rawUtterances) ? rawUtterances : [];

  if (lines.length === 0) {
    return raw
      .map((u) => ({
        speaker: normalizeSpeaker(u?.speaker),
        isQuestion: toBool(u?.question),
        followUp: toBool(u?.followUp),
        relation: normalizeRelation(u?.relation),
        chars: String(u?.text || "").replace(/\s+/g, "").length,
        t: null,
        firstLine: null
      }))
      .filter((u) => u.chars > 0);
  }

  // 줄마다 어느 묶음에 속하는지 표시(먼저 표시된 묶음이 우선)
  const owner = new Array(lines.length).fill(-1);
  raw.forEach((u, idx) => {
    let from = toLineNo(u?.from);
    let to = toLineNo(u?.to ?? u?.from);
    if (from === null || to === null) return;
    if (from > to) [from, to] = [to, from];
    from = Math.max(1, from);
    to = Math.min(lines.length, to);
    for (let ln = from; ln <= to; ln++) {
      if (owner[ln - 1] === -1) owner[ln - 1] = idx;
    }
  });

  // 같은 묶음(또는 표시 안 된 줄끼리)이 이어지는 구간을 하나의 말 묶음으로 만든다
  const result = [];
  let i = 0;
  while (i < lines.length) {
    const ownerIdx = owner[i];
    let j = i;
    while (j + 1 < lines.length && owner[j + 1] === ownerIdx) j++;
    const src = ownerIdx >= 0 ? raw[ownerIdx] : null;
    let chars = 0;
    for (let k = i; k <= j; k++) chars += lines[k].replace(/\s+/g, "").length;
    const startTime = times.slice(i, j + 1).find((t) => Number.isFinite(t));
    result.push({
      speaker: src ? normalizeSpeaker(src.speaker) : "불명",
      isQuestion: src ? toBool(src.question) : false,
      followUp: src ? toBool(src.followUp) : false,
      relation: src ? normalizeRelation(src.relation) : null,
      chars,
      t: Number.isFinite(startTime) ? startTime : null,
      firstLine: i + 1
    });
    i = j + 1;
  }
  return result;
}

export function swapUtteranceSpeakers(utterances = []) {
  return utterances.map((u) => ({
    ...u,
    speaker: u.speaker === "평가자" ? "피평가자" : u.speaker === "피평가자" ? "평가자" : u.speaker
  }));
}

function shareOf(counts, total) {
  const out = {};
  for (const [k, v] of Object.entries(counts)) out[k] = total > 0 ? v / total : 0;
  return out;
}

/**
 * 말 묶음 목록에서 돌아보기 지표를 계산한다.
 * - 발언 비중: 화자별 글자 수(공백 제외)
 * - 질문 수: 화자별 질문 묶음 수
 * - 주고받기: 화자가 알려진 묶음 사이에서 화자가 바뀐 횟수
 * - 가장 길게 이어진 설명: 같은 화자가 끊기지 않고 이어 말한 구간 중 글자 수가 가장 많은 것
 * - 대화 성격: 미션 관련 / 미션 밖 탐구 / 잡담 글자 수 비중(표시 없는 부분은 제외)
 * - 타임라인: 시각 정보가 충분하면 초 단위, 아니면 글자 수 비례의 순서 기반
 */
export function computeConversationMetrics(utterances = []) {
  const list = (Array.isArray(utterances) ? utterances : []).filter((u) => u && u.chars > 0);

  const speakerChars = { 평가자: 0, 피평가자: 0, 불명: 0 };
  const questionCount = { 평가자: 0, 피평가자: 0, 불명: 0 };
  const relationChars = { "미션 관련": 0, "미션 밖 탐구": 0, 잡담: 0 };
  let totalChars = 0;

  for (const u of list) {
    const sp = SPEAKERS.includes(u.speaker) ? u.speaker : "불명";
    speakerChars[sp] += u.chars;
    totalChars += u.chars;
    if (u.isQuestion) questionCount[sp] += 1;
    if (u.relation && relationChars[u.relation] !== undefined) relationChars[u.relation] += u.chars;
  }

  // 주고받기: 불명 묶음은 건너뛰고 알려진 화자끼리 비교
  let turnCount = 0;
  let prevKnown = null;
  for (const u of list) {
    if (u.speaker === "불명") continue;
    if (prevKnown && prevKnown !== u.speaker) turnCount += 1;
    prevKnown = u.speaker;
  }

  // 가장 길게 이어진 설명 구간
  let longestRun = null;
  let runStart = 0;
  for (let i = 0; i <= list.length; i++) {
    const breaks = i === list.length || list[i].speaker !== list[runStart].speaker;
    if (!breaks) continue;
    const run = list.slice(runStart, i);
    const speaker = run[0]?.speaker;
    if (speaker && speaker !== "불명") {
      const chars = run.reduce((acc, u) => acc + u.chars, 0);
      if (!longestRun || chars > longestRun.chars) {
        const nextT = i < list.length ? list[i].t : null;
        longestRun = {
          speaker,
          chars,
          utteranceCount: run.length,
          startT: Number.isFinite(run[0].t) ? run[0].t : null,
          endT: Number.isFinite(nextT) ? nextT : (Number.isFinite(run[run.length - 1].t) ? run[run.length - 1].t : null),
          startIndex: runStart,
          endIndex: i - 1
        };
      }
    }
    runStart = i;
  }

  const relationTotal = Object.values(relationChars).reduce((a, b) => a + b, 0);

  return {
    utteranceCount: list.length,
    totalChars,
    speakerChars,
    speakerShare: shareOf(speakerChars, totalChars),
    questionCount: { ...questionCount, total: questionCount.평가자 + questionCount.피평가자 + questionCount.불명 },
    turnCount,
    longestRun,
    relationChars,
    relationShare: shareOf(relationChars, relationTotal),
    relationLabeledChars: relationTotal,
    timeline: buildTimeline(list)
  };
}

/**
 * 타임라인 띠 조각을 만든다. 각 조각은 0–1 사이의 start·width와 relation·speaker를 가진다.
 * 묶음의 80% 이상에 시각이 있고 전체 길이가 0보다 크면 시간 기반, 아니면 글자 수 비례 순서 기반.
 */
export function buildTimeline(utterances = []) {
  const list = utterances.filter((u) => u && u.chars > 0);
  if (list.length === 0) return { basis: "none", segments: [], durationSec: 0 };

  const timedCount = list.filter((u) => Number.isFinite(u.t)).length;
  const firstT = list.find((u) => Number.isFinite(u.t))?.t ?? null;
  const lastT = [...list].reverse().find((u) => Number.isFinite(u.t))?.t ?? null;
  const span = firstT !== null && lastT !== null ? lastT - firstT : 0;

  if (timedCount / list.length >= 0.8 && span > 0) {
    // 시각 없는 묶음은 앞 묶음 시각을 이어받는다. 마지막 묶음 길이는 평균 묶음 길이로 잡는다.
    const filled = [];
    let lastSeen = firstT;
    for (const u of list) {
      if (Number.isFinite(u.t)) lastSeen = Math.max(lastSeen, u.t);
      filled.push({ ...u, t: lastSeen });
    }
    const avgGap = span / Math.max(1, list.length - 1);
    const endT = lastT + avgGap;
    const total = endT - firstT;
    const segments = filled.map((u, idx) => {
      const start = u.t;
      const end = idx + 1 < filled.length ? filled[idx + 1].t : endT;
      return {
        start: (start - firstT) / total,
        width: Math.max(0, end - start) / total,
        startSec: start,
        endSec: end,
        relation: u.relation,
        speaker: u.speaker,
        isQuestion: Boolean(u.isQuestion),
        followUp: Boolean(u.followUp),
        firstLine: u.firstLine ?? null
      };
    }).filter((s) => s.width > 0);
    return { basis: "time", segments, durationSec: total, startSec: firstT };
  }

  const totalChars = list.reduce((acc, u) => acc + u.chars, 0);
  let acc = 0;
  const segments = list.map((u) => {
    const seg = {
      start: acc / totalChars,
      width: u.chars / totalChars,
      startSec: null,
      endSec: null,
      relation: u.relation,
      speaker: u.speaker,
      isQuestion: Boolean(u.isQuestion),
      followUp: Boolean(u.followUp),
      firstLine: u.firstLine ?? null
    };
    acc += u.chars;
    return seg;
  });
  return { basis: "order", segments, durationSec: 0, startSec: null };
}

/**
 * 사용자가 적은 체크 항목과 모델 판정을 맞춘다. 순서가 같으면 순서로, 아니면 글자로 찾는다.
 * covered: true(다룸) | false(안 다룸) | null(모델이 판정하지 않음)
 */
export function mergeChecklistCoverage(items = [], coverage = []) {
  const cov = Array.isArray(coverage) ? coverage : [];
  const norm = (s) => String(s || "").replace(/\s+/g, "").toLowerCase();
  return items.map((item, idx) => {
    const byText = cov.find((c) => norm(c?.item) === norm(item));
    const byIndex = cov[idx] && (!cov[idx].item || norm(cov[idx].item) === norm(item)) ? cov[idx] : null;
    const hit = byText || byIndex;
    const covered = hit ? (hit.covered === true || hit.covered === "true" ? true : hit.covered === false || hit.covered === "false" ? false : null) : null;
    return { item, covered, evidence: hit ? String(hit.evidence || "") : "" };
  });
}

export function formatSeconds(sec) {
  if (!Number.isFinite(sec)) return "";
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

const KIND_FROM_OLD_CATEGORY = {
  "질문/검증": "질문",
  구현설명: "설명",
  "칭찬/강점": "설명",
  "개선제안/놓친점": "개선"
};

/** 모델이 준 대화 포인트를 화면용 형태로 맞춘다(옛 category 필드도 kind로 옮김). */
export function normalizeConversationPoints(rawPoints) {
  if (!Array.isArray(rawPoints)) return [];
  return rawPoints
    .filter((p) => p && (p.summary || p.topic))
    .map((p, idx) => {
      const speaker = normalizeSpeaker(p.speaker);
      return {
        id: p.id || `pt_${idx + 1}`,
        speaker: speaker === "불명" ? "공통" : speaker,
        topic: String(p.topic || "").trim(),
        kind: String(p.kind || KIND_FROM_OLD_CATEGORY[p.category] || "").trim(),
        quote: String(p.quote || "").trim().replace(/^[“"']+|[”"']+$/g, ""),
        relation: normalizeRelation(p.relation) || "",
        summary: String(p.summary || "").trim(),
        checked: true
      };
    });
}

// ─────────────────────────────────────────────────────────────
// 화자 라벨 대본의 대화 돌아보기 지표 (키·LLM 없이 브라우저에서 계산)
// 입력 entries는 transcript.js의 parseLabeledTranscript 결과: [{ speaker, start, end, text, timeIssue }]
// ─────────────────────────────────────────────────────────────

export const ROLE_OPTIONS = ["평가자", "피평가자", "그 외"];
export const MONOLOGUE_SECONDS = 30;
// 채움말(말버릇) 목록. 띄어쓰기로 나뉜 낱말이 이 목록과 똑같을 때만 센다.
export const FILLER_WORDS = ["이제", "약간", "그", "어", "음", "좀", "뭔가", "그냥", "막", "아"];

const PHASE_NAMES = ["초반", "중반", "후반"];

export function countQuestionMarks(text) {
  return (String(text || "").match(/[?？]+/g) || []).length;
}

function charCount(text) {
  return String(text || "").replace(/\s+/g, "").length;
}

/**
 * 발언마다 말한 초를 구한다. 시각 이상 줄과 시각 없는 줄은 null.
 * 끝 시각이 없으면(목록형) 다음 정상 줄의 시작까지를 말한 시간으로 본다.
 */
export function entryDurations(entries = []) {
  return entries.map((e, idx) => {
    if (e.timeIssue || !Number.isFinite(e.start)) return null;
    if (Number.isFinite(e.end)) return Math.max(0, e.end - e.start);
    for (let j = idx + 1; j < entries.length; j++) {
      const n = entries[j];
      if (n.timeIssue || !Number.isFinite(n.start)) continue;
      return n.start > e.start ? n.start - e.start : null;
    }
    return null;
  });
}

/** 같은 화자가 이어 말한 줄을 한 차례(turn)로 묶는다. */
export function mergeTurns(entries = [], durations = entryDurations(entries)) {
  const turns = [];
  entries.forEach((e, idx) => {
    const last = turns[turns.length - 1];
    const timeOk = !e.timeIssue && Number.isFinite(e.start) && Number.isFinite(e.end);
    if (last && last.speaker === e.speaker) {
      last.indices.push(idx);
      last.chars += charCount(e.text);
      last.questions += countQuestionMarks(e.text);
      last.seconds = last.seconds !== null && durations[idx] !== null ? last.seconds + durations[idx] : null;
      last.timeOk = last.timeOk && timeOk;
      if (timeOk) last.end = Math.max(last.end ?? e.end, e.end);
    } else {
      turns.push({
        speaker: e.speaker,
        indices: [idx],
        chars: charCount(e.text),
        questions: countQuestionMarks(e.text),
        seconds: durations[idx],
        start: timeOk ? e.start : null,
        end: timeOk ? e.end : null,
        timeOk
      });
    }
  });
  return turns;
}

function emptyBy(speakers, make) {
  const out = {};
  for (const s of speakers) out[s] = make();
  return out;
}

function avg(list) {
  return list.length > 0 ? list.reduce((a, b) => a + b, 0) / list.length : null;
}

function median(list) {
  if (list.length === 0) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function speakerOrder(entries) {
  const out = [];
  for (const e of entries) if (!out.includes(e.speaker)) out.push(e.speaker);
  return out;
}

// 시간 기준은 발언의 80% 이상(또는 한 줄 빼고 전부)에 말한 시간이 있을 때만 쓴다.
// 목록형은 끝 시각이 없어 마지막 줄의 길이를 모르고, 시각 이상 줄도 빠진다.
function chooseBasis(entries, durations) {
  const n = entries.length;
  const known = durations.filter((d) => d !== null).length;
  const total = durations.reduce((a, d) => a + (d || 0), 0);
  const enough = known / Math.max(1, n) >= 0.8 || (n >= 3 && known >= n - 1);
  return n > 0 && enough && total > 0 ? "time" : "chars";
}

/**
 * 화자별 역할을 짐작한다. 질문(물음표)이 가장 많은 사람이 평가자다.
 * - 2명: 나머지가 피평가자. 질문 수가 같으면 덜 말한 쪽을 평가자로 본다.
 * - 3명 이상: 평가자를 뺀 사람 중 가장 오래(시각이 없으면 가장 많이) 말한 사람이 피평가자, 나머지는 '그 외'.
 */
export function guessSpeakerRoles(entries = []) {
  const speakers = speakerOrder(entries);
  const durations = entryDurations(entries);
  const basis = chooseBasis(entries, durations);
  const q = emptyBy(speakers, () => 0);
  const talk = emptyBy(speakers, () => 0);
  entries.forEach((e, idx) => {
    q[e.speaker] += countQuestionMarks(e.text);
    talk[e.speaker] += basis === "time" ? durations[idx] || 0 : charCount(e.text);
  });

  const roles = {};
  if (speakers.length === 0) return roles;
  if (speakers.length === 1) {
    roles[speakers[0]] = "피평가자";
    return roles;
  }
  const byQuestion = [...speakers].sort((a, b) => q[b] - q[a] || talk[a] - talk[b] || speakers.indexOf(a) - speakers.indexOf(b));
  const reviewer = byQuestion[0];
  const others = speakers.filter((s) => s !== reviewer);
  const reviewee = [...others].sort((a, b) => talk[b] - talk[a] || speakers.indexOf(a) - speakers.indexOf(b))[0];
  for (const s of speakers) roles[s] = s === reviewer ? "평가자" : s === reviewee ? "피평가자" : "그 외";
  return roles;
}

/** 평가자 ↔ 피평가자를 맞바꾼다('그 외'는 그대로). */
export function swapSpeakerRoles(roles = {}) {
  const out = {};
  for (const [label, role] of Object.entries(roles)) {
    out[label] = role === "평가자" ? "피평가자" : role === "피평가자" ? "평가자" : role;
  }
  return out;
}

const EDGE_PUNCT_RE = /^[.,!?？…~"'“”‘’()[\]]+|[.,!?？…~"'“”‘’()[\]]+$/g;

function countFillers(text) {
  const words = String(text || "")
    .split(/\s+/)
    .map((w) => w.replace(EDGE_PUNCT_RE, ""))
    .filter(Boolean);
  const counts = {};
  let total = 0;
  for (const w of words) {
    if (FILLER_WORDS.includes(w)) {
      counts[w] = (counts[w] || 0) + 1;
      total++;
    }
  }
  return { words: words.length, total, counts };
}

/**
 * 화자 라벨 대본에서 돌아보기 지표 네 묶음을 계산한다.
 * - 대화 균형: 발언 비중(시간 기준이면 말한 초, 아니면 글자 수), 초반·중반·후반 주도권
 * - 경청·대화 예절: 응답 간격(상대 끝 → 내 시작), 겹침·끼어들기(상대 끝나기 전에 시작) — 끝 시각이 있어야 계산
 * - 설명력: 30초 넘는 발언 비율, 평균 발언 길이, 말 속도(글자/초), 채움말 빈도
 * - 질문력: 물음표 기준 질문 수, 질문 뒤 상대 답변 길이
 * 시각 이상 줄은 시간 기준 지표에서만 빠지고, 글자 수·질문·채움말에는 들어간다.
 */
export function computeDialogueMetrics(entries = [], roles = guessSpeakerRoles(entries)) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && String(e.text || "").trim()) : [];
  const speakers = speakerOrder(list);
  const durations = entryDurations(list);
  const basis = chooseBasis(list, durations);
  const turns = mergeTurns(list, durations);
  const hasEndTimes = list.some((e) => !e.timeIssue && Number.isFinite(e.start) && Number.isFinite(e.end));

  // 대화 균형
  const seconds = emptyBy(speakers, () => 0);
  const chars = emptyBy(speakers, () => 0);
  list.forEach((e, idx) => {
    chars[e.speaker] += charCount(e.text);
    seconds[e.speaker] += durations[idx] || 0;
  });
  const weights = basis === "time" ? seconds : chars;
  const totalWeight = Object.values(weights).reduce((a, b) => a + b, 0);
  const share = {};
  for (const s of speakers) share[s] = totalWeight > 0 ? weights[s] / totalWeight : 0;

  // 초반·중반·후반: 발언의 가운데 지점이 전체 흐름의 어느 3분의 1에 있는지로 나눈다.
  const phases = PHASE_NAMES.map((name) => ({ name, weights: emptyBy(speakers, () => 0), shares: {}, leader: null }));
  if (basis === "time") {
    const timed = list.map((e, idx) => ({ e, d: durations[idx] })).filter((x) => x.d !== null);
    const t0 = Math.min(...timed.map((x) => x.e.start));
    const t1 = Math.max(...timed.map((x) => x.e.start + x.d));
    const span = Math.max(1e-9, t1 - t0);
    for (const { e, d } of timed) {
      const k = Math.min(2, Math.floor(((e.start + d / 2 - t0) / span) * 3));
      phases[k].weights[e.speaker] += d;
    }
  } else {
    const total = list.reduce((a, e) => a + charCount(e.text), 0);
    let acc = 0;
    for (const e of list) {
      const w = charCount(e.text);
      const k = Math.min(2, Math.floor(((acc + w / 2) / Math.max(1, total)) * 3));
      phases[k].weights[e.speaker] += w;
      acc += w;
    }
  }
  for (const ph of phases) {
    const t = Object.values(ph.weights).reduce((a, b) => a + b, 0);
    for (const s of speakers) ph.shares[s] = t > 0 ? ph.weights[s] / t : 0;
    ph.leader = t > 0 ? speakers.reduce((best, s) => (ph.weights[s] > ph.weights[best] ? s : best), speakers[0]) : null;
  }

  // 경청·대화 예절
  const gaps = emptyBy(speakers, () => []);
  const overlaps = emptyBy(speakers, () => 0);
  for (let i = 1; i < turns.length; i++) {
    const prev = turns[i - 1];
    const next = turns[i];
    if (!prev.timeOk || !next.timeOk) continue;
    const gap = next.start - prev.end;
    if (gap < 0) overlaps[next.speaker] += 1;
    else gaps[next.speaker].push(gap);
  }

  // 설명력
  const explaining = {};
  for (const s of speakers) {
    const mine = turns.filter((t) => t.speaker === s);
    const timedTurns = mine.filter((t) => t.seconds !== null);
    const monologues = timedTurns.filter((t) => t.seconds > MONOLOGUE_SECONDS).length;
    let rateChars = 0;
    let rateSec = 0;
    const fillerCounts = {};
    let fillerTotal = 0;
    let words = 0;
    list.forEach((e, idx) => {
      if (e.speaker !== s) return;
      if (durations[idx] !== null && durations[idx] > 0) {
        rateChars += charCount(e.text);
        rateSec += durations[idx];
      }
      const f = countFillers(e.text);
      words += f.words;
      fillerTotal += f.total;
      for (const [w, n] of Object.entries(f.counts)) fillerCounts[w] = (fillerCounts[w] || 0) + n;
    });
    explaining[s] = {
      turns: mine.length,
      avgChars: avg(mine.map((t) => t.chars)),
      avgSeconds: basis === "time" ? avg(timedTurns.map((t) => t.seconds)) : null,
      monologueCount: basis === "time" ? monologues : null,
      monologueRatio: basis === "time" && timedTurns.length > 0 ? monologues / timedTurns.length : null,
      charsPerSecond: basis === "time" && rateSec > 0 ? rateChars / rateSec : null,
      fillerTotal,
      fillerPer100Words: words > 0 ? (fillerTotal / words) * 100 : 0,
      topFillers: Object.entries(fillerCounts).sort((a, b) => b[1] - a[1]).slice(0, 3)
    };
  }

  // 질문력: 질문이 든 차례 바로 다음 차례(다른 사람)를 답변으로 본다.
  const questions = emptyBy(speakers, () => ({ count: 0, answerChars: [], answerSeconds: [] }));
  turns.forEach((t, i) => {
    if (t.questions === 0) return;
    questions[t.speaker].count += t.questions;
    const answer = turns[i + 1];
    if (!answer) return;
    questions[t.speaker].answerChars.push(answer.chars);
    if (answer.seconds !== null) questions[t.speaker].answerSeconds.push(answer.seconds);
  });
  const questionStats = {};
  for (const s of speakers) {
    const q = questions[s];
    questionStats[s] = {
      count: q.count,
      answered: q.answerChars.length,
      avgAnswerChars: avg(q.answerChars),
      avgAnswerSeconds: basis === "time" ? avg(q.answerSeconds) : null
    };
  }

  const timeline = buildTimeline(
    list.map((e) => ({
      chars: charCount(e.text),
      t: e.timeIssue ? null : e.start,
      speaker: roles[e.speaker] || "그 외",
      relation: null,
      isQuestion: countQuestionMarks(e.text) > 0,
      firstLine: e.index + 1
    }))
  );

  return {
    basis,
    hasEndTimes,
    speakers,
    roles: { ...roles },
    entryCount: list.length,
    turnCount: turns.length,
    timeIssueCount: list.filter((e) => e.timeIssue).length,
    balance: { seconds, chars, share, phases },
    listening: {
      available: hasEndTimes,
      responseGap: Object.fromEntries(
        speakers.map((s) => [s, { count: gaps[s].length, avgSec: avg(gaps[s]), medianSec: median(gaps[s]) }])
      ),
      overlaps
    },
    explaining,
    questions: questionStats,
    timeline
  };
}

function fmtNum(n, digits = 0) {
  if (!Number.isFinite(n)) return "-";
  return n.toLocaleString("ko-KR", { maximumFractionDigits: digits, minimumFractionDigits: 0 });
}

function fmtDur(sec) {
  if (!Number.isFinite(sec)) return "-";
  if (sec < 60) return `${fmtNum(sec, sec < 10 ? 1 : 0)}초`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s ? `${m}분 ${s}초` : `${m}분`;
}

function joinBySpeaker(speakers, fn) {
  return speakers.map((s) => `${s} ${fn(s)}`).join(" · ");
}

export const NO_TIME_LABEL = "시각 없음";

/**
 * 지표를 화면용 '숫자 + 한 줄 관찰'로 바꾼다. 좋다·나쁘다는 판단하지 않고 보이는 사실만 적는다.
 * 결과: [{ key, title, rows: [{ name, value, note, unavailable }] }]
 */
export function buildDialogueReport(m) {
  const sp = m.speakers;
  const isTime = m.basis === "time";
  const basisLabel = isTime ? "시간 기준" : "글자 수 기준";
  const top = (obj) => sp.reduce((best, s) => (obj[s] > obj[best] ? s : best), sp[0]);
  const noTime = (name, need = "시각이 있어야 계산합니다.") => ({ name, value: NO_TIME_LABEL, note: need, unavailable: true });

  const lead = top(m.balance.share);
  const balanceRows = [
    {
      name: `발언 비중 (${basisLabel})`,
      value: joinBySpeaker(sp, (s) =>
        isTime
          ? `${Math.round(m.balance.share[s] * 100)}% (${fmtDur(m.balance.seconds[s])})`
          : `${Math.round(m.balance.share[s] * 100)}% (${fmtNum(m.balance.chars[s])}자)`
      ),
      note: sp.length > 0 ? `가장 많이 말한 사람은 ${lead}이고, 전체의 약 ${Math.round(m.balance.share[lead] * 100)}%입니다.` : ""
    },
    {
      name: `초반·중반·후반 주도권 (${basisLabel})`,
      value: m.balance.phases
        .map((p) => `${p.name} ${sp.map((s) => `${s} ${Math.round((p.shares[s] || 0) * 100)}%`).join(" / ")}`)
        .join("  |  "),
      note: `구간마다 가장 많이 말한 사람: ${m.balance.phases.map((p) => `${p.name} ${p.leader || "-"}`).join(" → ")}.`
    }
  ];

  const listeningRows = [];
  if (!m.listening.available) {
    const need = "발언마다 끝 시각이 있어야 계산합니다.";
    listeningRows.push(noTime("응답 간격", need), noTime("겹침·끼어들기", need));
  } else {
    const g = m.listening.responseGap;
    const ov = m.listening.overlaps;
    const totalOv = sp.reduce((a, s) => a + ov[s], 0);
    listeningRows.push(
      {
        name: "응답 간격 (상대 끝 → 내 시작)",
        value: joinBySpeaker(sp, (s) => (g[s].count > 0 ? `평균 ${fmtDur(g[s].avgSec)} (${g[s].count}번)` : "-")),
        note: sp
          .filter((s) => g[s].count > 0)
          .map((s) => `${s}: 상대 말이 끝나고 중간값 약 ${fmtDur(g[s].medianSec)} 뒤에 시작.`)
          .join(" ")
      },
      {
        name: "겹침·끼어들기 (상대 말이 끝나기 전에 시작)",
        value: joinBySpeaker(sp, (s) => `${ov[s]}번`),
        note: totalOv > 0
          ? `차례가 바뀐 ${Math.max(0, m.turnCount - 1)}번 중 ${totalOv}번은 앞사람 말이 끝나기 전에 시작했습니다.`
          : "앞사람 말이 끝나기 전에 시작한 경우는 없었습니다."
      }
    );
  }

  const ex = m.explaining;
  const explainingRows = [];
  explainingRows.push(
    isTime
      ? {
          name: `${MONOLOGUE_SECONDS}초 넘게 이어진 발언`,
          value: joinBySpeaker(sp, (s) => `${ex[s].monologueCount}번 (${Math.round((ex[s].monologueRatio || 0) * 100)}%)`),
          note: `한 사람이 끊기지 않고 ${MONOLOGUE_SECONDS}초 넘게 말한 차례의 수와, 그 사람의 전체 차례 중 비율입니다.`
        }
      : noTime(`${MONOLOGUE_SECONDS}초 넘게 이어진 발언`)
  );
  explainingRows.push({
    name: "평균 발언 길이 (한 차례)",
    value: joinBySpeaker(sp, (s) =>
      isTime && Number.isFinite(ex[s].avgSeconds) ? `${fmtDur(ex[s].avgSeconds)}, ${fmtNum(ex[s].avgChars)}자` : `${fmtNum(ex[s].avgChars)}자`
    ),
    note: `같은 사람이 이어 말한 줄은 한 차례로 묶었습니다(전체 ${m.turnCount}차례).`
  });
  explainingRows.push(
    isTime && sp.some((s) => Number.isFinite(ex[s].charsPerSecond))
      ? {
          name: "말 속도",
          value: joinBySpeaker(sp, (s) => (Number.isFinite(ex[s].charsPerSecond) ? `${fmtNum(ex[s].charsPerSecond, 1)}자/초` : "-")),
          note: "공백을 뺀 글자 수를 말한 시간으로 나눴습니다. 말 사이 쉼도 시간에 들어갑니다."
        }
      : noTime("말 속도")
  );
  explainingRows.push({
    name: "채움말 빈도",
    value: joinBySpeaker(sp, (s) => `100어절당 ${fmtNum(ex[s].fillerPer100Words, 1)}번`),
    note:
      sp
        .filter((s) => ex[s].topFillers.length > 0)
        .map((s) => `${s}: ${ex[s].topFillers.map(([w, n]) => `“${w}” ${n}번`).join(", ")}`)
        .join(" / ") || `목록(${FILLER_WORDS.join(", ")})에 있는 말이 나오지 않았습니다.`
  });

  const q = m.questions;
  const qCounts = Object.fromEntries(sp.map((s) => [s, q[s].count]));
  const totalQ = sp.reduce((a, s) => a + q[s].count, 0);
  const questionRows = [
    {
      name: "질문 수 (물음표 기준)",
      value: joinBySpeaker(sp, (s) => `${q[s].count}번`),
      note: totalQ > 0
        ? `전체 ${totalQ}번 중 ${sp.filter((s) => qCounts[s] === Math.max(...Object.values(qCounts))).join("·")}에게서 가장 많이 나왔습니다.`
        : "물음표가 붙은 문장이 없습니다."
    },
    {
      name: "질문 뒤 상대 답변 길이",
      value: joinBySpeaker(sp, (s) =>
        q[s].answered > 0
          ? `평균 ${fmtNum(q[s].avgAnswerChars)}자${Number.isFinite(q[s].avgAnswerSeconds) ? `, ${fmtDur(q[s].avgAnswerSeconds)}` : ""}`
          : "-"
      ),
      note: "이름 옆 값은 그 사람이 질문한 바로 다음 차례(상대)의 평균 길이입니다."
    }
  ];

  return [
    { key: "balance", title: "대화 균형", rows: balanceRows },
    { key: "listening", title: "경청·대화 예절", rows: listeningRows },
    { key: "explaining", title: "설명력", rows: explainingRows },
    { key: "questions", title: "질문력", rows: questionRows }
  ];
}

/**
 * 라벨 대본을 초안 결과 화면의 돌아보기에 쓸 말 묶음으로 바꾼다.
 * 화자는 라벨의 역할('그 외'는 '불명'), 질문은 물음표 기준, 미션 관련도는 모델 표시(줄 번호)에서 가져온다.
 */
export function buildLabeledUtterances(entries = [], roles = {}, modelUtterances = []) {
  const relationByLine = new Map();
  const followUpLines = new Set();
  for (const u of Array.isArray(modelUtterances) ? modelUtterances : []) {
    let from = toLineNo(u?.from);
    let to = toLineNo(u?.to ?? u?.from);
    if (from === null || to === null) continue;
    if (from > to) [from, to] = [to, from];
    const rel = normalizeRelation(u?.relation);
    for (let ln = from; ln <= to; ln++) if (!relationByLine.has(ln)) relationByLine.set(ln, rel);
    if (toBool(u?.followUp)) for (let ln = from; ln <= to; ln++) followUpLines.add(ln);
  }
  return entries
    .map((e, idx) => {
      const role = roles[e.speaker];
      return {
        speaker: role === "평가자" || role === "피평가자" ? role : "불명",
        isQuestion: countQuestionMarks(e.text) > 0,
        followUp: followUpLines.has(idx + 1),
        relation: relationByLine.get(idx + 1) || null,
        chars: charCount(e.text),
        t: e.timeIssue || !Number.isFinite(e.start) ? null : e.start,
        firstLine: idx + 1
      };
    })
    .filter((u) => u.chars > 0);
}
