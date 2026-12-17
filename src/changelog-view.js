// 업데이트 내역 화면: 첫 화면의 한 줄과, 누르면 열리는 시트의 시간순 목록.
import { CHANGE_KINDS, RELEASES, formatReleaseDate, formatReleaseTime, groupByDate } from "./changelog.js";

// 최근 며칠만 펼쳐 두고 나머지는 접는다.
const OPEN_DAYS = 2;

function node(tag, className, ...children) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  n.append(...children);
  return n;
}

function changeItem({ kind, title, desc }) {
  return node("li", "cl-change", node("span", `cl-tag is-${kind}`, CHANGE_KINDS[kind]), node("b", "cl-title", title), node("p", "cl-desc", desc));
}

function daySection({ date, weekday, releases }) {
  const rows = releases.map((r) => {
    const time = node("time", "cl-time", formatReleaseTime(r.at));
    time.dateTime = r.at;
    return node("div", "cl-release", time, node("ul", "cl-changes", ...r.changes.map(changeItem)));
  });
  return node("section", "cl-day", node("h3", "cl-date", date, node("span", "cl-weekday", `${weekday}요일`)), ...rows);
}

/** el: 화면 요소 모음(btnChangelog, changelogLatest, changelogDate, changelogDialog, changelogList) */
export function setupChangelog(el, releases = RELEASES) {
  const [latest] = releases;
  el.changelogLatest.textContent = latest.changes[0].title;
  el.changelogDate.textContent = formatReleaseDate(latest.at);

  const days = groupByDate(releases).map(daySection);
  const older = days.slice(OPEN_DAYS);
  el.changelogList.replaceChildren(...days.slice(0, OPEN_DAYS));
  if (older.length) el.changelogList.append(node("details", "cl-older", node("summary", "", "이전 업데이트 보기"), ...older));

  el.btnChangelog.addEventListener("click", () => {
    el.changelogDialog.showModal();
    el.changelogList.scrollTop = 0;
  });
  // 읽기만 하는 창이라 바깥을 눌러도 닫는다.
  el.changelogDialog.addEventListener("click", (e) => {
    if (e.target === el.changelogDialog) el.changelogDialog.close();
  });
}
