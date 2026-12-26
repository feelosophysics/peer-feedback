// 팀 미션(멘토 1명 + 팀원 여럿) 정리.
// - 모델이 원래 화자 라벨 가운데 멘토 라벨(조각 경계에서 갈라졌으면 여러 개)을 고른다.
// - 그 뒤 모든 줄의 화자를 "멘토"·"팀" 두 값으로 바꿔 넣는다. 초안·돌아보기·다시 쓰기는 두 사람용 코드를 그대로 쓴다.
// - 대본 보기는 원래 번호를 남기고 멘토만 "멘토"로 보여 준다(팀원끼리 누가 말했는지 읽을 수 있게).
// 멘토를 잘못 골라도 고치는 기능은 두지 않는다(2026-12-21 결정): 표시만 한다.
import { locateQuote, normalizeLabel } from "./habits.js";

export const MENTOR = "멘토";
export const TEAM = "팀";

export function isTeamMission(mission) {
  return Boolean(mission?.team);
}

/**
 * 모델이 고른 멘토 라벨을 대본에 실제로 있는 라벨만 남겨 돌려준다.
 * 하나도 못 고르면 대화 내용에 관한 질문을 가장 많이 한 라벨을 멘토로 본다(근거 인용은 비움).
 * 돌려주는 값: { labels: ["화자2", ...], line, quote, guessed }
 */
export function pickMentor(raw = {}, entries = []) {
  const speakers = [...new Set(entries.map((e) => e.speaker).filter(Boolean))];
  const lines = entries.map((e) => e.text);
  const m = raw.mentor && typeof raw.mentor === "object" ? raw.mentor : {};
  const wanted = (Array.isArray(m.speakers) ? m.speakers : [m.speakers]).map(normalizeLabel).filter(Boolean);
  const labels = speakers.filter((s) => wanted.includes(s));
  if (labels.length) {
    const hint = Number.parseInt(m.line, 10);
    const line = locateQuote(m.quote, lines, Number.isFinite(hint) ? hint : null);
    return { labels, line, quote: line ? String(m.quote || "").trim().replace(/^["“”'‘’]+|["“”'‘’]+$/g, "") : "", guessed: false };
  }
  if (speakers.length === 0) return { labels: [], line: null, quote: "", guessed: true };
  const asks = Object.fromEntries(speakers.map((s) => [s, 0]));
  for (const q of Array.isArray(raw.questions) ? raw.questions : []) {
    const sp = entries[Number.parseInt(q?.line, 10) - 1]?.speaker;
    if (sp in asks) asks[sp] += 1;
  }
  const top = speakers.reduce((a, b) => (asks[b] > asks[a] ? b : a));
  return { labels: [top], line: null, quote: "", guessed: true };
}

/** 모든 줄의 화자를 멘토/팀으로 바꾼다. 화자 표시가 없는 줄(키 없이 받아적은 글)은 그대로 둔다. */
export function toTeamEntries(entries = [], mentorLabels = []) {
  const mentors = new Set(mentorLabels);
  return entries.map((e) => (e.speaker ? { ...e, speaker: mentors.has(e.speaker) ? MENTOR : TEAM } : { ...e }));
}

/** 대본 보기용: 멘토 라벨만 "멘토"로 바꾸고 팀원은 원래 번호를 둔다. */
export function toDisplayEntries(entries = [], mentorLabels = []) {
  const mentors = new Set(mentorLabels);
  return entries.map((e) => (mentors.has(e.speaker) ? { ...e, speaker: MENTOR } : e));
}

/**
 * 멘토로 본 사람의 말이 한 줄도 없는 구간(조각)의 번호들. 조각마다 화자 번호가 새로 붙어서, 모델이 멘토의 번호 하나를 놓치면
 * 그 구간에서는 멘토의 말이 모두 팀의 말로 잡힌다. 구간 안에서 일부만 놓친 경우는 알 수 없다.
 */
export function sectionsWithoutMentor(entries = [], mentorLabels = []) {
  if (!mentorLabels.length) return [];
  const mentors = new Set(mentorLabels);
  const heard = new Map(); // 구간 → 멘토의 말이 있는가
  for (const e of entries) if (e.speaker) heard.set(e.section, Boolean(heard.get(e.section)) || mentors.has(e.speaker));
  return [...heard].filter(([, has]) => !has).map(([section]) => section);
}

/** 위 구간들을 알리는 한 줄. 없으면 "" */
export function mentorGapNotice(missing = [], sections = []) {
  if (!missing.length) return "";
  const at = sections.filter((s) => missing.includes(s.index)).map((s) => `${Math.round((s.startSec || 0) / 60)}분`);
  return `${at.join("·")}에 시작하는 구간에는 멘토로 본 사람의 말이 없어요. 멘토가 말했다면 돌아보기에서 팀의 말로 잡혔을 수 있으니 대본과 견줘 보세요.`;
}

/** 두 사람용 화면이 쓰는 역할: 멘토 = 평가자, 팀 = 피평가자 */
export function teamRoles(mentor) {
  return {
    [MENTOR]: { role: "평가자", line: mentor?.line ?? null, quote: mentor?.quote || "" },
    [TEAM]: { role: "피평가자", line: null, quote: "" }
  };
}
