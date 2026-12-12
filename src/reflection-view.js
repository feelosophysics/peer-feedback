// 대화 돌아보기 탭: 시간·듣는 사람 부담·질문 흐름·용어 맞추기·피드백 질 다섯 갈래의 지표, 대본, 누적 기록.
// 지표마다 무엇과 견준 값인지(일어남·대화 안·내 기록·모델 판단) 꼬리표를 단다. 해석 문장은 사실만 쓴다.
// 모델이나 대본에서 온 글자는 모두 textContent로만 넣는다.
import { formatSeconds } from "./metrics.js";
import { currentRecords, labelOfRole, pastRate, recordSummary } from "./habits.js";
import { formatLabeledLine } from "./transcript.js";
import { transcriptRows } from "./pipeline.js";

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderMyRoleToggle(myRole, onChange) {
  const box = makeEl("div", "myrole-toggle");
  box.setAttribute("role", "radiogroup");
  box.setAttribute("aria-label", "이 대화에서 나의 역할");
  box.appendChild(makeEl("span", "myrole-label", "나는"));
  for (const role of ["평가자", "피평가자"]) {
    const btn = makeEl("button", `myrole-btn${role === myRole ? " is-active" : ""}`, role);
    btn.type = "button";
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", String(role === myRole));
    btn.addEventListener("click", () => {
      if (role !== myRole) onChange?.(role);
    });
    box.appendChild(btn);
  }
  return box;
}


// ── 새 지표 화면 ──

const KIND = {
  event: { cls: "rf-k-event", text: "일어남", title: "기준 숫자 없이 일어났는지만 봐요" },
  within: { cls: "rf-k-within", text: "대화 안", title: "이 대화 안에서 견준 값이에요" },
  mine: { cls: "rf-k-mine", text: "내 기록", title: "내 지난 대화와 견준 값이에요" },
  model: { cls: "rf-k-model", text: "모델 판단", title: "모델이 고른 줄이라 틀릴 수 있어요. 인용으로 확인해 주세요" }
};

function badge(kind) {
  const k = KIND[kind];
  const b = makeEl("span", `rf-k ${k.cls}`, k.text);
  b.title = k.title;
  return b;
}

const shortQuote = (q, n = 28) => (q.length > n ? `${q.slice(0, n)}…` : q);

/** 지표 카드: label, kinds, value, notes(사실 문장), ref(회색 참고) */
function card({ label, kinds = [], value, notes = [], ref = "" }) {
  const box = makeEl("div", "rf-card");
  const head = makeEl("p", "rf-label", label);
  for (const k of kinds) head.appendChild(badge(k));
  box.appendChild(head);
  box.appendChild(makeEl("p", "rf-value", value));
  for (const n of notes.filter(Boolean)) box.appendChild(makeEl("p", "rf-note", n));
  if (ref) box.appendChild(makeEl("p", "rf-ref", ref));
  return box;
}

function section(title) {
  const sec = makeEl("section", "refl-section");
  sec.appendChild(makeEl("h3", "refl-section-title", title));
  const grid = makeEl("div", "rf-grid");
  sec.appendChild(grid);
  return { sec, grid };
}

const fmtSize = (basis, size) => (basis === "time" ? formatDuration(size) : `${Math.round(size)}자`);

function formatDuration(sec) {
  const s = Math.round(sec);
  return s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`;
}

/** 줄의 시각("12:40") — 시각을 믿을 수 있을 때만 */
function at(analysis, line) {
  const e = analysis.entries[line - 1];
  return analysis.time.basis === "time" && Number.isFinite(e?.start) ? formatSeconds(e.start) : `${line}번째 줄`;
}

/** 헷갈림 지도: 긴 혼자 말하기 구간(띠)과 헷갈림(핀)을 같은 축에 놓는다. */
function confusionMap(analysis, me) {
  const { entries, time } = analysis;
  const byTime = time.basis === "time";
  const t0 = byTime ? Math.min(...entries.filter((e) => Number.isFinite(e.start)).map((e) => e.start)) : 0;
  const t1 = byTime ? Math.max(...entries.filter((e) => Number.isFinite(e.end)).map((e) => e.end)) : entries.length;
  const span = t1 - t0 || 1;
  const pos = (line, edge = "start") => {
    if (!byTime) return (line - (edge === "start" ? 1 : 0)) / span;
    const e = entries[line - 1];
    const v = edge === "start" ? e.start : e.end;
    return Number.isFinite(v) ? (v - t0) / span : null;
  };
  const wrap = makeEl("div", "rf-map");
  const track = makeEl("div", "rf-track");
  track.setAttribute("role", "img");
  const partnerConf = analysis.confusions.filter((c) => c.speaker !== me);
  track.setAttribute("aria-label", `헷갈림 지도: 긴 혼자 말하기 ${time.longTurn.lines.length}번, 되묻거나 다시 확인한 때 ${analysis.confusions.length}번`);
  for (const ln of time.longTurn.lines) {
    const a = pos(ln, "start");
    const b = pos(ln, "end");
    if (a === null || b === null) continue;
    const seg = makeEl("span", `rf-seg${analysis.entries[ln - 1].speaker === me ? " is-me" : ""}`);
    seg.style.left = `${a * 100}%`;
    seg.style.width = `${Math.max(0.6, (b - a) * 100)}%`;
    seg.title = `${analysis.entries[ln - 1].speaker === me ? "나" : "상대"}의 긴 혼자 말하기 · ${at(analysis, ln)}`;
    track.appendChild(seg);
  }
  for (const c of analysis.confusions) {
    const x = pos(c.line, "start");
    if (x === null) continue;
    const pin = makeEl("span", `rf-pin${c.speaker === me ? " is-me" : ""}`);
    pin.style.left = `${x * 100}%`;
    pin.title = `${c.speaker === me ? "내가" : "상대가"} 되물음 · ${at(analysis, c.line)} “${c.quote}”`;
    track.appendChild(pin);
  }
  wrap.appendChild(track);
  const axis = makeEl("div", "rf-axis");
  axis.appendChild(makeEl("span", "", byTime ? formatSeconds(0) : "처음"));
  axis.appendChild(makeEl("span", "", "보라 띠 = 내 긴 혼자 말하기(옅으면 상대) · 주황 핀 = 상대가 되묻거나 다시 확인함(회색이면 나)"));
  axis.appendChild(makeEl("span", "", byTime ? formatSeconds(span) : "끝"));
  wrap.appendChild(axis);
  const after = partnerConf.filter((c) => c.afterLong && analysis.entries[c.line - 2]?.speaker === me).length;
  const first = partnerConf[0];
  const facts = [
    partnerConf.length
      ? `상대가 되묻거나 다시 확인한 ${partnerConf.length}번 중 ${after}번이 내 긴 혼자 말하기 바로 다음 차례`
      : "상대가 되묻거나 다시 확인한 때가 없었어요",
    first ? `${at(analysis, first.line)} “${first.quote}”` : ""
  ];
  for (const f of facts.filter(Boolean)) wrap.appendChild(makeEl("p", "rf-note", f));
  wrap.appendChild(makeEl("p", "rf-ref", "참고: 12개 언어 일상 대화에서 되묻기는 평균 약 1.4분에 한 번 나와요(Dingemanse 외 2015). 되묻기 자체는 자연스러운 일이에요."));
  return wrap;
}

/**
 * 돌아보기 탭 전체를 그린다.
 * view = { analysis(buildAnalysis 결과), roles, myRole, records(내 기록), jobId, partial, onMyRoleChange }
 */
export function renderReflectionView(container, view) {
  container.innerHTML = "";
  const { analysis, roles, myRole } = view;
  const me = labelOfRole(roles, myRole) || analysis.speakers[0];
  const other = analysis.speakers.find((s) => s !== me);
  const P = analysis.per[me];

  const top = makeEl("div", "refl-top");
  top.appendChild(renderMyRoleToggle(myRole, view.onMyRoleChange));
  top.appendChild(makeEl("span", "help-text", "나만 보는 참고 · 초안에는 들어가지 않아요"));
  container.appendChild(top);
  const legend = makeEl("div", "rf-legend");
  for (const k of Object.keys(KIND)) {
    const item = makeEl("span", "");
    item.appendChild(badge(k));
    item.appendChild(document.createTextNode(` ${KIND[k].title}`));
    legend.appendChild(item);
  }
  container.appendChild(legend);
  if (!P) {
    container.appendChild(makeEl("p", "help-text", "대본에서 두 사람을 찾지 못해 지표를 만들 수 없어요."));
    return;
  }
  if (view.partial || !analysis.hasObservations) {
    container.appendChild(makeEl("p", "notice-inline", "이번에는 모델 관찰을 받지 못해 브라우저가 계산한 지표만 보여 드려요."));
  }
  const O = other ? analysis.per[other] : null;
  const { time } = analysis;

  // 1. 시간
  const s1 = section("시간");
  const total = analysis.totalTalk || 1;
  const shareCard = card({
    label: "말한 몫",
    kinds: ["within"],
    value: O ? `나 ${Math.round((P.talk / total) * 100)} : 상대 ${Math.round((O.talk / total) * 100)}` : "-",
    notes: [time.basis === "time" ? `받아적기 전용 모델이 받아적은 ${formatDuration(time.timedSec)} 기준` : "시각을 믿을 수 있는 구간이 부족해 글자 수(공백 제외) 기준"]
  });
  if (O) {
    const bar = makeEl("div", "rf-bar");
    const a = makeEl("span", "rf-bar-me");
    a.style.width = `${(P.talk / total) * 100}%`;
    const b = makeEl("span", "rf-bar-other");
    b.style.width = `${(O.talk / total) * 100}%`;
    bar.append(a, b);
    shareCard.insertBefore(bar, shareCard.children[2]);
  }
  s1.grid.appendChild(shareCard);
  const lt = time.longTurn;
  s1.grid.appendChild(
    card({
      label: "긴 혼자 말하기",
      kinds: ["within"],
      value: lt.lines.length ? `나 ${P.longTurns.length}번 · 상대 ${O?.longTurns.length ?? 0}번` : "-",
      notes: lt.lines.length
        ? [
            `이 대화 발언 길이 상위 10%(${fmtSize(time.basis, lt.cut)} 이상)에 든 발언`,
            lt.longest ? `가장 긴 것 ${fmtSize(time.basis, lt.longest.size)} · ${lt.longest.speaker === me ? "나" : "상대"} · ${at(analysis, lt.longest.line)}` : ""
          ]
        : ["발언이 적어 긴 발언을 고르지 않았어요"]
    })
  );
  container.appendChild(s1.sec);

  // 2. 듣는 사람 부담
  const s2 = section("듣는 사람 부담");
  if (analysis.hasObservations) s2.sec.insertBefore(confusionMap(analysis, me), s2.grid);
  s2.grid.appendChild(
    card({
      label: "질문 뒤 기다림",
      kinds: ["event"],
      value: P.questions ? `${P.keptTalking} / ${P.questions}` : "-",
      notes: [P.questions ? "상대가 답하기 전에 같은 차례에서 내가 말을 더 이은 질문" : "이번 대화에 내 질문이 없었어요"]
    })
  );
  const past = pastRate(view.records, view.jobId);
  s2.grid.appendChild(
    card({
      label: "말 빠르기",
      kinds: ["mine"],
      value: Number.isFinite(P.rate) ? `초당 ${P.rate.toFixed(1)}음절` : "-",
      notes: [
        !Number.isFinite(P.rate)
          ? "시각을 믿을 수 있는 구간이 부족해 계산하지 않았어요"
          : past
            ? `내 지난 ${past.count}번 평균 ${past.mean.toFixed(1)}음절${P.rate > past.mean ? "보다 빠름" : P.rate < past.mean ? "보다 느림" : "과 같음"}`
            : "비교할 내 지난 기록이 아직 없어요",
        Number.isFinite(P.rate) ? "한글 음절만 세고, 차례 안의 짧은 쉼은 포함해요" : ""
      ],
      ref: "참고: 서울 화자 자연 발화는 쉼 포함 초당 약 4.0–4.2음절, 쉼 빼면 약 4.5–4.8음절이에요(세대마다 달라요)."
    })
  );
  if (analysis.hasObservations) {
    s2.grid.appendChild(
      card({
        label: "요지를 앞에 둔 긴 발언",
        kinds: ["model"],
        value: P.pointChecked ? `${P.pointFirst} / ${P.pointChecked}` : "-",
        notes: [P.pointChecked ? "내 긴 혼자 말하기 중 첫 문장에 요지가 나온 것" : "판단할 내 긴 발언이 없었어요"]
      })
    );
    const v = P.vagueRefs[0];
    s2.grid.appendChild(
      card({
        label: "대상이 불분명한 지시어",
        kinds: ["model"],
        value: `${P.vagueRefs.length}번`,
        notes: [v ? `${at(analysis, v.line)} “${shortQuote(v.quote)}”` : "앞에 가리킬 말이 없는 지시어는 없었어요"]
      })
    );
    s2.grid.appendChild(
      card({
        label: "상대가 내 말을 되말한 때",
        kinds: ["model"],
        value: `${O?.paraphrases ?? 0}번`,
        notes: ["상대가 내 말을 자기 말로 다시 정리해 이해했는지 확인한 순간"]
      })
    );
  }
  container.appendChild(s2.sec);

  if (!analysis.hasObservations) return;

  // 3. 질문 흐름
  const s3 = section("질문 흐름");
  const mine = analysis.questions.filter((q) => q.speaker === me);
  const stackedLines = new Set(mine.map((q) => q.line).filter((ln, i, arr) => arr.indexOf(ln) !== i));
  const unanswered = mine.filter((q) => !q.answered);
  s3.grid.appendChild(
    card({
      label: "답을 받은 질문",
      kinds: ["model"],
      value: P.questions ? `${P.answered} / ${P.questions}` : "-",
      notes: [unanswered.length ? `답을 못 받은 ${unanswered.length}개 중 ${unanswered.filter((q) => stackedLines.has(q.line)).length}개는 한 차례에 몰아 물은 질문` : ""]
    })
  );
  s3.grid.appendChild(
    card({
      label: "가장 깊이 판 꼬리질문 사슬",
      kinds: ["event"],
      value: P.chain.length ? `${P.chain.length}단계` : "-",
      notes: [P.chain.length > 1 ? P.chain.map((q) => shortQuote(q.quote, 14)).join(" → ") : "상대 답을 받아 이어 물은 질문이 없었어요"]
    })
  );
  s3.grid.appendChild(card({ label: "새 화제를 꺼낸 사람", kinds: ["within"], value: `나 ${P.topicStarts} : 상대 ${O?.topicStarts ?? 0}` }));
  container.appendChild(s3.sec);

  // 4. 용어 맞추기
  const s4 = section("용어 맞추기");
  s4.grid.classList.add("rf-grid-one");
  const termBox = makeEl("div", "rf-card");
  const head = makeEl("p", "rf-label", "같은 대상을 부른 이름");
  head.append(badge("model"), badge("event"));
  termBox.appendChild(head);
  if (analysis.terms.length === 0) termBox.appendChild(makeEl("p", "rf-note", "서로 다른 이름으로 부른 대상이 없었어요."));
  else {
    const tbl = makeEl("div", "rf-terms");
    for (const t of analysis.terms) {
      const nameOf = (sp) => t.names.filter((n) => n.speaker === sp).map((n) => n.name).join(", ") || "-";
      const row = makeEl("div", `rf-term${t.shared ? "" : " is-apart"}`);
      row.appendChild(makeEl("span", "", nameOf(me)));
      row.appendChild(makeEl("span", "rf-term-sign", t.shared ? "=" : "≠"));
      row.appendChild(makeEl("span", "", `${nameOf(other)}${t.shared ? ` → ${at(analysis, t.sharedFrom)}부터 같은 이름` : " (끝까지)"}`));
      tbl.appendChild(row);
    }
    termBox.appendChild(tbl);
    termBox.appendChild(makeEl("p", "rf-note", `끝까지 다른 이름으로 부른 대상 ${analysis.terms.filter((t) => !t.shared).length}개 · 이름이 같아도 뜻이 다를 수 있어요`));
  }
  s4.grid.appendChild(termBox);
  container.appendChild(s4.sec);

  // 5. 피드백 질
  const s5 = section("피드백 질");
  const fbs = analysis.feedbacks.filter((f) => f.speaker === me);
  const loose = fbs.find((f) => !f.grounded);
  const act = fbs.find((f) => f.nextAction);
  s5.grid.appendChild(
    card({
      label: "장면을 근거로 든 피드백",
      kinds: ["model"],
      value: P.feedbacks ? `${P.grounded} / ${P.feedbacks}` : "-",
      notes: [P.feedbacks ? (loose ? `근거 없이 끝난 말: “${shortQuote(loose.quote)}”` : "") : "대화 중 내가 한 평가·조언이 없었어요"]
    })
  );
  s5.grid.appendChild(
    card({
      label: "다음 행동까지 말한 피드백",
      kinds: ["model"],
      value: P.feedbacks ? `${P.nextAction} / ${P.feedbacks}` : "-",
      notes: [act ? `“${shortQuote(act.quote)}”` : ""]
    })
  );
  container.appendChild(s5.sec);
}

/**
 * 대본 보기. 안내가 필요한 구간(받아적지 못함·일반 모델이 받아적음·이음새 확인) 앞에 안내 줄을 넣는다.
 * onSwapSection을 주면 이음새 확인 구간에 '이 구간 화자 바꾸기' 버튼을 단다(받아적는 중에는 주지 않는다).
 */
export function renderTranscriptView(container, { entries, sections = [], onSwapSection = null, emptyText = "" }) {
  container.innerHTML = "";
  if (!entries.length && emptyText) {
    container.appendChild(makeEl("p", "help-text", emptyText));
    return;
  }
  const list = makeEl("ol", "transcript-view");
  for (const row of transcriptRows({ entries, sections })) {
    if (row.note) {
      const note = makeEl("li", "section-check");
      note.appendChild(makeEl("span", "", row.note.text));
      if (row.note.canSwap && onSwapSection) {
        note.appendChild(makeEl("span", "", " 화자가 뒤바뀌었으면 "));
        const btn = makeEl("button", "btn-secondary btn-sm", "⇄ 이 구간 화자 바꾸기");
        btn.type = "button";
        btn.addEventListener("click", () => onSwapSection(row.note.section));
        note.appendChild(btn);
      }
      list.appendChild(note);
      continue;
    }
    const li = makeEl("li", "transcript-line", formatLabeledLine(row.entry));
    li.value = row.number;
    list.appendChild(li);
  }
  container.appendChild(list);
}

/** 내 기록: 새 방식 기록을 대화마다 한 줄로(최근 순). 이전 방식 기록은 개수만 알린다. */
export function renderHistory(container, records = []) {
  container.innerHTML = "";
  const cur = currentRecords(records).sort((a, b) => b.date - a.date);
  const old = records.length - cur.length;
  if (cur.length === 0) {
    container.appendChild(makeEl("p", "help-text", old ? `이전 방식으로 분석한 대화 ${old}번은 지표가 달라 보여 드리지 않아요.` : "아직 저장된 내 분석이 없어요."));
    return;
  }
  container.appendChild(makeEl("p", "refl-fact", `분석한 대화 ${cur.length}번${old ? ` (이전 방식 ${old}번은 빼고)` : ""}`));
  const list = makeEl("ul", "history-list");
  for (const r of cur.slice(0, 10)) {
    const d = new Date(r.date);
    list.appendChild(makeEl("li", "", `${d.getMonth() + 1}/${d.getDate()} ${r.role} — ${recordSummary(r)}`));
  }
  container.appendChild(list);
}

/** 처리 화면의 조각 목록. results: transcribeSegments 결과 */
export function renderSegmentList(container, results = []) {
  container.innerHTML = "";
  const STATE_TEXT = { pending: "기다리는 중", working: "받아적는 중…", done: "완료", failed: "실패" };
  for (const r of results) {
    const li = makeEl("li", `seg-item is-${r.state}`);
    const from = Math.round((r.startSec || 0) / 60);
    li.appendChild(makeEl("span", "seg-name", `조각 ${r.index + 1}/${results.length} · ${from}분부터`));
    li.appendChild(makeEl("span", "seg-state", r.state === "done" && r.modelId ? `완료 · ${r.modelId}` : STATE_TEXT[r.state] || r.state));
    if (r.state === "failed" && r.error) li.appendChild(makeEl("span", "seg-error", r.error.split("\n")[0]));
    container.appendChild(li);
  }
}
