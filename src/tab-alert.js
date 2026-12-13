// 탭 알림: 정리를 기다리며 다른 탭에 가 있는 사람에게 탭 제목과 아이콘으로 알린다.
// - 탭이 가려져 있을 때만 바꾸고(보고 있는 사람에게는 화면이 곧 알림이다), 탭으로 돌아오면 원래대로 돌린다.
// - 데스크톱 알림·소리는 쓰지 않는다: 공용 PC에 알림 권한이 남고, 대면 대화 자리에서 소리가 거슬린다.
// - 제목에는 대화 내용을 넣지 않는다(여러 사람이 보는 화면).
// - document를 주입받아 DOM 없이 테스트할 수 있다.

const svgIcon = (body) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${body}</svg>`)}`;

// 기본: 파란 말풍선. 완료: 초록 체크. 확인 필요: 주황 느낌표.
export const TAB_ICONS = {
  base: svgIcon(
    '<rect x="3" y="4" width="26" height="19" rx="6" fill="#3182f6"/><path d="M10 23l-1 6 7-6z" fill="#3182f6"/>' +
      '<circle cx="11" cy="13.5" r="2" fill="#fff"/><circle cx="16" cy="13.5" r="2" fill="#fff"/><circle cx="21" cy="13.5" r="2" fill="#fff"/>'
  ),
  done: svgIcon(
    '<circle cx="16" cy="16" r="14" fill="#00b386"/><path d="M9.5 16.5l4.5 4.5 8.5-9" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  attention: svgIcon(
    '<circle cx="16" cy="16" r="14" fill="#ff8a00"/><rect x="14.4" y="7.5" width="3.2" height="11" rx="1.6" fill="#fff"/><circle cx="16" cy="23" r="2" fill="#fff"/>'
  )
};

export const TAB_ALERTS = {
  done: { prefix: "✅ 초안 완료", icon: "done" },
  redone: { prefix: "✅ 다시 쓴 초안 완료", icon: "done" },
  attention: { prefix: "⚠️ 확인 필요", icon: "attention" }
};

export function createTabAlert({ doc = globalThis.document, iconLink = null } = {}) {
  const baseTitle = doc.title;
  let shown = null;

  const setIcon = (name) => {
    if (iconLink) iconLink.href = TAB_ICONS[name];
  };

  function clear() {
    if (!shown) return;
    shown = null;
    doc.title = baseTitle;
    setIcon("base");
  }

  /** kind: done | redone | attention. 탭이 보이는 중이면 아무것도 하지 않는다. */
  function notify(kind) {
    const alert = TAB_ALERTS[kind];
    if (!alert || doc.visibilityState !== "hidden") return false;
    // 완료 뒤에 멈춤이 오면 멈춤으로 바꾸고, 멈춤을 완료로 덮지 않는다(확인할 일이 남았으므로).
    if (shown === "attention" && kind !== "attention") return false;
    shown = kind;
    doc.title = `${alert.prefix} · ${baseTitle}`;
    setIcon(alert.icon);
    return true;
  }

  setIcon("base");
  doc.addEventListener("visibilitychange", () => {
    if (doc.visibilityState === "visible") clear();
  });

  return { notify, clear, current: () => shown };
}
