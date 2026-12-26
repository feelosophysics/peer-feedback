// 첫 화면의 사용 횟수 카드: 오늘·전체 숫자와 최근 14일 막대.
// 마우스를 올리지 않아도 알 수 있게 막대마다 횟수를 적는다(0번인 날은 바닥선만).
import { USAGE_DAILY_CAP } from "./constants.js";
import { dayLabel } from "./usage-count.js";

const BAR_MAX_PX = 34;

/** 상한에 닿은 날은 그 뒤를 세지 못했으므로 "이상"으로 알린다. */
const unitOf = (n) => (n >= USAGE_DAILY_CAP ? "번 이상" : "번");

/** el: usageCard, usageToday, usageTodayUnit, usageTotal, usageBars, usageFrom */
export function renderUsage(el, { today, total, days }) {
  el.usageToday.textContent = today.toLocaleString("ko-KR");
  el.usageTodayUnit.textContent = unitOf(today);
  el.usageTotal.textContent = total.toLocaleString("ko-KR");
  el.usageFrom.textContent = dayLabel(days[0].day);
  const max = Math.max(1, ...days.map((d) => d.count));
  el.usageBars.replaceChildren(
    ...days.map(({ day, count }, i) => {
      const item = document.createElement("li");
      item.title = `${i === days.length - 1 ? "오늘" : dayLabel(day)} ${count}${unitOf(count)}`;
      item.setAttribute("aria-label", item.title);
      const num = document.createElement("span");
      num.textContent = count || "";
      const bar = document.createElement("i");
      bar.style.height = `${count ? Math.max(3, Math.round((count / max) * BAR_MAX_PX)) : 2}px`;
      if (!count) bar.className = "is-zero";
      item.append(num, bar);
      return item;
    })
  );
  el.usageCard.classList.remove("hidden");
}
