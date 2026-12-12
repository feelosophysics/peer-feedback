// '처리에 걸린 시간' 카드 그리기. 계산은 timing.js가 하고 여기서는 표로 보여 주기만 한다.
import { TIMING_KINDS, formatMs, formatTokens, timingHeadline } from "./timing.js";

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function table(headers, rows) {
  const t = makeEl("table", "timing-table");
  const head = makeEl("tr");
  for (const h of headers) head.appendChild(makeEl("th", "", h));
  t.appendChild(makeEl("thead")).appendChild(head);
  const body = t.appendChild(makeEl("tbody"));
  for (const r of rows) {
    const tr = makeEl("tr");
    for (const cell of r) tr.appendChild(makeEl("td", "", cell));
    body.appendChild(tr);
  }
  return t;
}

/**
 * summary: summarizeTiming 결과. headlineEl: 접힌 카드 제목 옆 한 줄 요약을 쓸 요소. body: 표를 채울 요소.
 * 기록이 없으면 안내만 쓴다.
 */
export function renderTimingCard({ headlineEl, body, summary }) {
  body.innerHTML = "";
  if (!summary || (summary.phases.length === 0 && summary.analysisCalls.length === 0)) {
    headlineEl.textContent = "";
    body.appendChild(makeEl("p", "help-text", "이번 정리에는 시간 기록이 없어요(이 기능을 넣기 전에 정리한 대화)."));
    return;
  }
  headlineEl.textContent = timingHeadline(summary);
  for (const n of summary.notes) body.appendChild(makeEl("p", "help-text", `※ ${n}`));

  body.appendChild(makeEl("h3", "timing-subtitle", "단계"));
  const phaseRows = summary.phases.map((p) => [p.label, formatMs(p.ms)]);
  if (summary.earlyCount) phaseRows.push(["녹음 중 미리 받아적기", `조각 ${summary.earlyCount}개 (기다린 시간에 들지 않음)`]);
  body.appendChild(table(["단계", "걸린 시간"], phaseRows));

  body.appendChild(makeEl("h3", "timing-subtitle", "원인별 합계"));
  const kindRows = TIMING_KINDS.map((k) => [k.label, formatMs(summary.byKind.transcribe[k.key]), formatMs(summary.byKind.analysis[k.key]), k.hint]);
  kindRows.push(["대체 모델로 넘어감", `${summary.fallbacks.transcribe}번`, `${summary.fallbacks.analysis}번`, "붐빔·한도가 잦으면 늘어남"]);
  body.appendChild(table(["원인", "받아적기", "초안·분석", "줄일 수 있나"], kindRows));
  if (summary.segments.filter((s) => !s.early).length > 1) {
    body.appendChild(makeEl("p", "help-text", "받아적기는 조각 2개를 동시에 보내서, 원인별 합계가 단계 시간보다 클 수 있어요."));
  }

  if (summary.analysisCalls.length) {
    body.appendChild(makeEl("h3", "timing-subtitle", "초안·분석 호출"));
    body.appendChild(
      table(
        ["모델", "걸린 시간", "결과", "토큰"],
        summary.analysisCalls.map((c) => [c.model, formatMs(c.ms), c.ok ? "성공" : `실패(${c.status || "오류"})`, formatTokens(c.tokens)])
      )
    );
    body.appendChild(makeEl("p", "help-text", "생각 토큰이 출력 토큰보다 훨씬 많으면, 모델이 답을 쓰기 전에 생각하느라 오래 걸린 거예요."));
  }

  if (summary.segments.length) {
    body.appendChild(makeEl("h3", "timing-subtitle", "조각별 받아적기"));
    body.appendChild(
      table(
        ["조각", "모델", "서버 응답", "대기", "업로드"],
        summary.segments.map((s) =>
          s.early
            ? [`조각 ${s.segment + 1}`, s.model || s.tried[0] || "-", `${formatMs(s.earlyMs.server)} (녹음 중)`, "-", "-"]
            : [
                `조각 ${s.segment + 1}`,
                s.tried.length > 1 ? s.tried.join(" → ") : s.model || s.tried[0] || "-",
                formatMs(s.byKind.server),
                formatMs(s.byKind.retryWait + s.byKind.pacerWait),
                formatMs(s.byKind.upload)
              ]
        )
      )
    );
  }
}
