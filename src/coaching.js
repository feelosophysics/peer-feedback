// 대화 돌아보기의 코칭: 모델이 고른 '다시 볼 장면'을 대본과 대조해 다듬고,
// 말 묶음에서 꼬리질문 사슬(답을 받아 이어 물은 질문의 연쇄)을 센다. DOM 없이 테스트할 수 있다.

export const COACH_ROLES = ["평가자", "피평가자"];
export const SCENE_KINDS = {
  평가자: ["놓친 꼬리질문", "잘 판 장면"],
  피평가자: ["더 풀 수 있었던 설명", "잘 설명한 장면"]
};
const MAX_SCENES_PER_ROLE = 3;

const squash = (s) => String(s || "").replace(/\s+/g, "");

/** 인용문이 실제로 있는 줄 번호를 찾는다. 모델이 준 줄 근처(±2)를 먼저 보고, 없으면 대본 전체에서 찾는다. */
function locateQuote(quote, lines, hintLine) {
  const q = squash(quote).replace(/^["“”']+|["“”']+$/g, "");
  if (q.length < 4) return null;
  const has = (ln) => ln >= 1 && ln <= lines.length && squash(lines[ln - 1]).includes(q);
  if (Number.isInteger(hintLine)) {
    for (const d of [0, -1, 1, -2, 2]) if (has(hintLine + d)) return hintLine + d;
  }
  for (let ln = 1; ln <= lines.length; ln++) if (has(ln)) return ln;
  return null;
}

/**
 * 모델의 coaching 값을 { 평가자: { scenes, nextStep }, 피평가자: {...} }로 다듬는다.
 * 인용문이 대본에 없는 장면은 버리고, 장면 종류가 역할에 맞지 않으면 그 역할의 첫 종류로 둔다.
 */
export function normalizeCoaching(raw, lines = []) {
  const out = {};
  for (const role of COACH_ROLES) {
    const src = raw && typeof raw === "object" ? raw[role] : null;
    const kinds = SCENE_KINDS[role];
    const scenes = [];
    for (const s of Array.isArray(src?.scenes) ? src.scenes : []) {
      if (scenes.length >= MAX_SCENES_PER_ROLE) break;
      const quote = String(s?.quote || "").trim();
      const hint = Number.parseInt(s?.line, 10);
      const line = locateQuote(quote, lines, Number.isFinite(hint) ? hint : null);
      if (line === null || scenes.some((x) => x.line === line)) continue;
      const kind = kinds.includes(s?.kind) ? s.kind : kinds[0];
      scenes.push({
        line,
        kind,
        missed: kind === kinds[0],
        quote: quote.replace(/^["“”']+|["“”']+$/g, ""),
        note: String(s?.note || "").trim(),
        suggestion: String(s?.suggestion || "").trim()
      });
    }
    scenes.sort((a, b) => a.line - b.line);
    out[role] = { scenes, nextStep: String(src?.nextStep || "").trim() };
  }
  return out;
}

/** 평가자·피평가자가 서로 바뀌면 코칭도 사람을 따라 맞바꾼다. */
export function swapCoachingRoles(coaching) {
  if (!coaching) return coaching;
  return { 평가자: coaching.피평가자, 피평가자: coaching.평가자 };
}

/**
 * 역할마다 꼬리질문 사슬을 센다. utterances: [{ speaker, isQuestion, followUp, firstLine }]
 * - 그 역할이 질문한 차례마다 본다. 같은 차례 안에서 이어진 질문은 하나로 친다.
 * - 상대가 답한 뒤 followUp(바로 앞 답을 받아 파고든 질문)으로 다시 물으면 사슬이 한 단계 길어진다.
 * - followUp이 아닌 새 질문이 나오면 그 자리에서 새 사슬이 시작된다.
 * 결과: { 평가자: { chains: [{ length, lines }], longest, followUps, questionTurns }, 피평가자: {...} }
 */
export function computeFollowUpChains(utterances = []) {
  const list = Array.isArray(utterances) ? utterances : [];
  const out = {};
  for (const role of COACH_ROLES) {
    const chains = [];
    let cur = null;
    let sawAnswer = false;
    let questionTurns = 0;
    const finish = () => {
      if (cur && cur.length >= 2) chains.push(cur);
      cur = null;
    };
    for (const u of list) {
      if (u.speaker !== role) {
        if (COACH_ROLES.includes(u.speaker)) sawAnswer = true;
        continue;
      }
      if (!(u.isQuestion || u.followUp)) continue;
      if (cur && !sawAnswer) continue; // 같은 차례 안의 이어진 질문
      questionTurns += 1;
      if (cur && u.followUp) {
        cur.length += 1;
        cur.lines.push(u.firstLine);
      } else {
        finish();
        cur = { length: 1, lines: [u.firstLine] };
      }
      sawAnswer = false;
    }
    finish();
    out[role] = {
      chains,
      longest: chains.reduce((best, c) => (!best || c.length > best.length ? c : best), null),
      followUps: chains.reduce((acc, c) => acc + c.length - 1, 0),
      questionTurns
    };
  }
  return out;
}
