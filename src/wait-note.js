// 초안을 기다리는 동안 보여 줄 안내: 보통 얼마나 걸리는지와 지금까지 지난 시간. 늦어지면 이유를 알린다.
// 실측(2026-12-27, 약 20분 분량 대화): 가장 빠른 모델이 약 26초, 붐비는 모델은 몇 분.
export const DRAFT_WAIT_USUAL = "보통 1분 안팎";
export const DRAFT_WAIT_LATE_SEC = 90; // 이만큼 지나면 '평소보다 오래'로 바꾼다

export function draftWaitNote(sec) {
  const s = Math.max(0, Math.floor(sec));
  const passed = s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`;
  const main =
    s < DRAFT_WAIT_LATE_SEC
      ? `초안은 ${DRAFT_WAIT_USUAL} 걸려요. 그동안 대본을 먼저 보거나 다른 탭을 봐도 괜찮아요.`
      : "평소보다 오래 걸리고 있어요. Gemini가 붐비면 몇 분까지 걸리기도 해요. 끊지 않고 계속 기다리고 있어요.";
  return { text: main, passed: `${passed} 지났어요` };
}
