// 대화 돌아보기의 그림·대화 포인트용 도우미. 모두 순수 함수다.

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
 * 분석 표시(habits.js buildLineMarks)를 대화 지도용 띠 조각으로 바꾼다. 시각은 모델이 짐작한 값이라 쓰지 않고,
 * 가로축은 발언 순서·내용의 양(글자 수)에 비례한다. roles: { 화자1: { role } } — 줄의 화자를 역할 이름으로 그린다.
 */
export function buildTimelineFromMarks(marks = [], roles = {}) {
  return buildTimeline(
    marks.map((m) => ({
      speaker: roles[m.speaker]?.role || "불명",
      isQuestion: m.question !== null,
      followUp: m.followUp,
      relation: m.relation,
      chars: m.chars,
      t: null,
      firstLine: m.line
    }))
  );
}

export function formatSeconds(sec) {
  if (!Number.isFinite(sec)) return "";
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** 모델이 준 대화 포인트를 다듬는다(말투·분량 다시 쓰기의 근거로만 씀). speaker는 화자 라벨 또는 "공통". */
export function normalizeConversationPoints(rawPoints) {
  if (!Array.isArray(rawPoints)) return [];
  return rawPoints
    .filter((p) => p && (p.summary || p.topic))
    .map((p) => ({
      speaker: String(p.speaker || "공통").trim() || "공통",
      topic: String(p.topic || "").trim(),
      kind: String(p.kind || "").trim(),
      quote: String(p.quote || "").trim().replace(/^[“"']+|[”"']+$/g, ""),
      summary: String(p.summary || "").trim()
    }));
}
