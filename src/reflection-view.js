// 대화 돌아보기 탭: 대화 지도, 사실(내용의 양·질문 수·대화 성격), 두 사람의 말하기 관찰과 청유형 제안, 대본, 누적 기록.
// 모델이나 대본에서 온 글자는 모두 textContent로만 넣는다.
import { formatSeconds } from "./metrics.js";
import { BEHAVIORS, QUESTION_DEPTHS, RELATIONS, aggregateRecords, behaviorLabel, depthLabel, labelOfRole } from "./habits.js";
import { formatLabeledLine } from "./transcript.js";
import { sectionNeedsCheck } from "./chunking.js";

const LANE_CLASS = { 평가자: "sp-reviewer", 피평가자: "sp-reviewee", 기타: "sp-unknown" };
const RELATION_CLASS = { "미션 관련": "rel-mission", "미션 밖 탐구": "rel-explore", 잡담: "rel-chat" };
const SVG_NS = "http://www.w3.org/2000/svg";
const CIRCLED = ["①", "②", "③", "④", "⑤", "⑥"];

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const laneOf = (speaker) => (speaker === "평가자" || speaker === "피평가자" ? speaker : "기타");
const pctStr = (x) => `${(Math.min(1, Math.max(0, x)) * 100).toFixed(2)}%`;

/** 줄 번호가 속한 조각의 가운데 위치(0–1). 같은 줄이 없으면 그 줄 앞의 가장 가까운 조각. */
function positionOfLine(segments, line) {
  let best = null;
  for (const seg of segments) {
    if (!Number.isFinite(seg.firstLine) || seg.firstLine > line) continue;
    if (!best || seg.firstLine > best.firstLine) best = seg;
  }
  return best ? best.start + best.width / 2 : null;
}

function timeLabel(timeline, seg) {
  return timeline.basis === "time" && Number.isFinite(seg.startSec) ? `${formatSeconds(seg.startSec)} ` : "";
}

/**
 * 대화 지도. timeline: buildTimeline 결과, chainRole: 사슬을 그릴 역할,
 * chains: [{ length, lines }], scenes: [{ line, kind, missed }], onPin(index)
 */
export function renderConversationMap({ timeline, chainRole = null, chains = [], scenes = [], onPin = null }) {
  const segments = timeline?.segments || [];
  const wrap = makeEl("div", "cmap");
  if (segments.length === 0) return wrap;

  const lanes = ["평가자", "피평가자"];
  if (segments.some((s) => laneOf(s.speaker) === "기타")) lanes.push("기타");
  const questionCount = segments.filter((s) => s.isQuestion || s.followUp).length;
  wrap.setAttribute("role", "group");
  wrap.setAttribute(
    "aria-label",
    `대화 지도: 발언 ${segments.length}묶음, 질문 ${questionCount}번` +
      (chains.length ? `, ${chainRole} 꼬리질문 사슬 ${chains.length}개` : "") +
      (scenes.length ? `, 다시 볼 장면 ${scenes.length}개` : "")
  );

  // 꼬리질문 사슬: 이어 물은 질문끼리 위쪽 호로 잇는다(가로로 늘어나도 선 두께는 그대로).
  if (chains.length > 0) {
    const row = makeEl("div", "cmap-row cmap-arc-row");
    row.appendChild(makeEl("span", "cmap-label"));
    const track = makeEl("div", "cmap-track cmap-arc-track");
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 1000 24");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    for (const chain of chains) {
      const xs = chain.lines.map((ln) => positionOfLine(segments, ln)).filter((x) => x !== null);
      for (let i = 1; i < xs.length; i++) {
        const x1 = xs[i - 1] * 1000;
        const x2 = xs[i] * 1000;
        const path = document.createElementNS(SVG_NS, "path");
        path.setAttribute("d", `M ${x1} 24 Q ${(x1 + x2) / 2} -6 ${x2} 24`);
        path.setAttribute("class", `cmap-arc ${LANE_CLASS[chainRole] || ""}`);
        path.setAttribute("vector-effect", "non-scaling-stroke");
        svg.appendChild(path);
      }
    }
    track.appendChild(svg);
    row.appendChild(track);
    wrap.appendChild(row);
  }

  for (const lane of lanes) {
    const row = makeEl("div", "cmap-row");
    row.appendChild(makeEl("span", "cmap-label", lane === "기타" ? "그 외" : lane));
    const track = makeEl("div", "cmap-track");
    const laneSegs = segments.filter((s) => laneOf(s.speaker) === lane);
    // 이어지는 같은 사람의 조각은 하나로 합쳐 그린다.
    const merged = [];
    for (const seg of laneSegs) {
      const last = merged[merged.length - 1];
      if (last && Math.abs(last.start + last.width - seg.start) < 1e-6) last.width = seg.start + seg.width - last.start;
      else merged.push({ start: seg.start, width: seg.width, seg });
    }
    for (const m of merged) {
      const bar = makeEl("span", `cmap-seg ${LANE_CLASS[lane]}`);
      bar.style.left = pctStr(m.start);
      bar.style.width = `max(2px, ${pctStr(m.width)})`;
      bar.title = `${timeLabel(timeline, m.seg)}${lane === "기타" ? "그 외" : lane}`;
      track.appendChild(bar);
    }
    for (const seg of laneSegs) {
      if (!(seg.isQuestion || seg.followUp)) continue;
      const dot = makeEl("span", `cmap-dot ${LANE_CLASS[lane]}${seg.followUp ? " is-follow" : ""}`);
      dot.style.left = pctStr(seg.start + seg.width / 2);
      dot.title = `${timeLabel(timeline, seg)}${seg.followUp ? "꼬리질문" : "질문"}`;
      track.appendChild(dot);
    }
    row.appendChild(track);
    wrap.appendChild(row);
  }

  // 대화 성격(모델이 표시했을 때만): 얇은 띠
  if (segments.some((s) => s.relation)) {
    const row = makeEl("div", "cmap-row cmap-rel-row");
    row.appendChild(makeEl("span", "cmap-label cmap-label-sm", "성격"));
    const track = makeEl("div", "cmap-track cmap-rel-track");
    for (const seg of segments) {
      if (!seg.relation) continue;
      const piece = makeEl("span", `cmap-seg ${RELATION_CLASS[seg.relation] || "rel-none"}`);
      piece.style.left = pctStr(seg.start);
      piece.style.width = pctStr(seg.width);
      piece.title = `${timeLabel(timeline, seg)}${seg.relation}`;
      track.appendChild(piece);
    }
    row.appendChild(track);
    wrap.appendChild(row);
  }

  if (scenes.length > 0) {
    const row = makeEl("div", "cmap-row cmap-pin-row");
    row.appendChild(makeEl("span", "cmap-label"));
    const track = makeEl("div", "cmap-track cmap-pin-track");
    scenes.forEach((scene, i) => {
      const x = positionOfLine(segments, scene.line);
      if (x === null) return;
      const pin = makeEl("button", `cmap-pin${scene.missed ? " is-missed" : " is-good"}`, CIRCLED[i] || String(i + 1));
      pin.type = "button";
      pin.style.left = pctStr(x);
      pin.title = `${scene.kind} · ${scene.line}번째 줄`;
      pin.setAttribute("aria-label", `장면 ${i + 1}: ${scene.kind}로 이동`);
      if (onPin) pin.addEventListener("click", () => onPin(i));
      track.appendChild(pin);
    });
    row.appendChild(track);
    wrap.appendChild(row);
  }

  const axis = makeEl("div", "cmap-row cmap-axis");
  axis.appendChild(makeEl("span", "cmap-label"));
  const ticks = makeEl("div", "cmap-track cmap-axis-track");
  if (timeline.basis === "time") {
    const start = timeline.startSec || 0;
    ticks.appendChild(makeEl("span", "", formatSeconds(start)));
    ticks.appendChild(makeEl("span", "", formatSeconds(start + timeline.durationSec / 2)));
    ticks.appendChild(makeEl("span", "", formatSeconds(start + timeline.durationSec)));
  } else {
    ticks.appendChild(makeEl("span", "", "처음"));
    ticks.appendChild(makeEl("span", "", "발언 순서(글자 수 비례)"));
    ticks.appendChild(makeEl("span", "", "끝"));
  }
  axis.appendChild(ticks);
  wrap.appendChild(axis);

  const legend = makeEl("div", "share-legend cmap-legend");
  const item = (cls, text) => {
    const it = makeEl("span", "legend-item");
    it.appendChild(makeEl("span", cls));
    it.appendChild(document.createTextNode(text));
    legend.appendChild(it);
  };
  item("legend-dot", "질문");
  if (chains.length > 0) item(`legend-arc ${LANE_CLASS[chainRole] || ""}`, `꼬리질문 사슬 (${chainRole})`);
  if (scenes.length > 0) item("legend-pin", "다시 볼 장면 (누르면 이동)");
  if (segments.some((s) => s.relation)) {
    for (const [rel, cls] of Object.entries(RELATION_CLASS)) item(`legend-swatch ${cls}`, `성격: ${rel}`);
  }
  wrap.appendChild(legend);
  return wrap;
}

/** '나는 평가자 / 피평가자' 고르기 */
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

const ROLE_CLASS = { 평가자: "sp-reviewer", 피평가자: "sp-reviewee" };
const REL_CLASS = { "미션 관련": "rel-mission", "미션 밖 탐구": "rel-explore", 잡담: "rel-chat" };
const pct = (x) => `${Math.round((x || 0) * 100)}%`;

/** 비중 막대 한 줄: parts [{ label, share, cls }] */
function shareBar(title, parts, note = "") {
  const wrap = makeEl("div", "refl-block");
  const head = makeEl("div", "refl-head");
  head.appendChild(makeEl("span", "refl-title", title));
  if (note) head.appendChild(makeEl("span", "help-text", note));
  wrap.appendChild(head);
  const bar = makeEl("div", "share-bar");
  bar.setAttribute("role", "img");
  bar.setAttribute("aria-label", `${title}: ${parts.map((p) => `${p.label} ${pct(p.share)}`).join(", ")}`);
  for (const p of parts) {
    if (!(p.share > 0)) continue;
    const seg = makeEl("span", `share-seg ${p.cls}`);
    seg.style.width = `${p.share * 100}%`;
    seg.title = `${p.label} ${pct(p.share)}`;
    bar.appendChild(seg);
  }
  wrap.appendChild(bar);
  const legend = makeEl("div", "share-legend");
  for (const p of parts) {
    const item = makeEl("span", "legend-item");
    item.appendChild(makeEl("span", `legend-swatch ${p.cls}`));
    item.appendChild(document.createTextNode(`${p.label} ${pct(p.share)}`));
    legend.appendChild(item);
  }
  wrap.appendChild(legend);
  return wrap;
}

const personName = (label, roles, me) => `${label === me ? "나" : "상대"} (${roles[label]?.role || "역할 모름"} · ${label})`;

/**
 * 횟수 막대 목록. rows: [{ label, count, hint, quotes: [{ line, quote }] }]
 * 막대 길이는 이 목록 안의 가장 큰 횟수에 비례할 뿐 점수가 아니다.
 */
function countBars(title, rows, { note = "", emptyText = "관찰된 것이 없어요." } = {}) {
  const wrap = makeEl("div", "refl-block");
  const head = makeEl("div", "refl-head");
  head.appendChild(makeEl("span", "refl-title", title));
  if (note) head.appendChild(makeEl("span", "help-text", note));
  wrap.appendChild(head);
  const shown = rows.filter((r) => r.count > 0);
  if (shown.length === 0) {
    wrap.appendChild(makeEl("p", "help-text", emptyText));
    return wrap;
  }
  const max = Math.max(...shown.map((r) => r.count));
  const list = makeEl("ul", "habit-list");
  for (const r of shown) {
    const li = makeEl("li", "habit-row");
    const top = makeEl("div", "habit-top");
    const name = makeEl("span", "habit-name", r.label);
    if (r.hint) name.title = r.hint;
    top.appendChild(name);
    const track = makeEl("span", "habit-track");
    const fill = makeEl("span", "habit-fill");
    fill.style.width = `${(r.count / max) * 100}%`;
    track.appendChild(fill);
    top.appendChild(track);
    top.appendChild(makeEl("span", "habit-count", `${r.count}번`));
    li.appendChild(top);
    for (const q of r.quotes || []) {
      const quote = makeEl("blockquote", "habit-quote", `“${q.quote}”`);
      quote.title = `${q.line}번째 줄`;
      li.appendChild(quote);
    }
    list.appendChild(li);
  }
  wrap.appendChild(list);
  return wrap;
}

/** 한 사람의 관찰: 질문 깊이, 말하기 행동, 청유형 제안 */
function personSection(label, view, { open }) {
  const { analysis, roles, me } = view;
  const st = analysis.stats.bySpeaker[label];
  const box = makeEl("details", "card-inner person-block");
  box.open = open;
  const summary = makeEl("summary", "person-head");
  summary.appendChild(makeEl("span", `person-dot ${ROLE_CLASS[roles[label]?.role] || "sp-unknown"}`));
  summary.appendChild(document.createTextNode(personName(label, roles, me)));
  box.appendChild(summary);
  if (!st) return box;

  const quotesFor = (code) => analysis.examples.filter((x) => x.speaker === label && x.code === code);
  box.appendChild(
    countBars(
      `질문 ${st.questions}번`,
      QUESTION_DEPTHS.map((d) => ({ label: d.label, hint: d.hint, count: st.depth[d.code], quotes: quotesFor(`Q${d.code}`) })),
      {
        note: `상대 답을 받아 이어 물은 꼬리질문 ${st.followUps}번 · 한 차례에 질문을 둘 이상 몰아 물은 때 ${st.stackedTurns}번`,
        emptyText: "질문이 없었어요."
      }
    )
  );
  box.appendChild(
    countBars(
      "말하기 행동",
      BEHAVIORS.map((b) => ({ label: b.label, hint: b.hint, count: st.behaviors[b.code], quotes: quotesFor(b.code) })),
      { note: "그 행동이 나온 줄 수 · 막대 길이는 이 목록 안에서의 크기일 뿐 점수가 아니에요" }
    )
  );
  const sugs = analysis.suggestions.filter((s) => s.speaker === label);
  if (sugs.length) {
    const block = makeEl("div", "refl-block");
    block.appendChild(makeEl("div", "refl-title", "다음 대화에서 해 볼 만한 것"));
    const list = makeEl("ul", "suggestion-list");
    for (const s of sugs) {
      const li = makeEl("li", "suggestion");
      li.appendChild(makeEl("p", "", s.text));
      if (s.quote) li.appendChild(makeEl("blockquote", "habit-quote", `“${s.quote}”`));
      list.appendChild(li);
    }
    block.appendChild(list);
    box.appendChild(block);
  }
  return box;
}

/**
 * 돌아보기 탭 전체를 그린다.
 * view = { analysis(buildAnalysis 결과), roles, myRole, timeline, partial, onMyRoleChange }
 */
export function renderReflectionView(container, view) {
  container.innerHTML = "";
  const { analysis, roles, myRole } = view;
  const me = labelOfRole(roles, myRole);
  const ctx = { ...view, me };

  const top = makeEl("div", "refl-top");
  top.appendChild(renderMyRoleToggle(myRole, view.onMyRoleChange));
  top.appendChild(makeEl("span", "help-text", "나만 보는 참고 · 초안에는 들어가지 않아요"));
  container.appendChild(top);
  if (view.partial) {
    container.appendChild(makeEl("p", "notice-inline", "모델 응답 일부를 받지 못해 관찰이 빠진 줄이 있어요."));
  }
  if (!analysis.hasCodes) {
    container.appendChild(makeEl("p", "notice-inline", "이번에는 말하기 관찰을 받지 못했어요. 아래 사실 수치만 보여 드려요."));
  }

  // 사실
  const facts = makeEl("section", "refl-section");
  facts.appendChild(makeEl("h3", "refl-section-title", "대화에서 있었던 일"));
  facts.appendChild(renderConversationMap({ timeline: view.timeline }));
  const people = analysis.speakers.slice(0, 2);
  const total = analysis.stats.totalChars || 1;
  facts.appendChild(
    shareBar(
      "내용의 양",
      people.map((l) => ({ label: personName(l, roles, me), share: analysis.stats.bySpeaker[l].chars / total, cls: ROLE_CLASS[roles[l]?.role] || "sp-unknown" })),
      "글자 수(공백 제외) 기준이라 말한 시간과는 달라요"
    )
  );
  const qLine = makeEl("p", "refl-fact", people.map((l) => `${personName(l, roles, me)} 질문 ${analysis.stats.bySpeaker[l].questions}번`).join(" · "));
  facts.appendChild(qLine);
  if (analysis.stats.relationLabeledChars > 0) {
    facts.appendChild(
      shareBar(
        "대화 성격",
        RELATIONS.map((r) => ({ label: r, share: analysis.stats.relationShare[r], cls: REL_CLASS[r] })),
        "가벼운 참고용"
      )
    );
  }
  container.appendChild(facts);

  // 관찰과 제안: 나를 먼저 펼쳐 둔다.
  const habits = makeEl("section", "refl-section");
  habits.appendChild(makeEl("h3", "refl-section-title", "말하기 관찰"));
  habits.appendChild(
    makeEl("p", "help-text", "모델이 줄마다 표시한 것을 브라우저가 셌어요. 인용은 대본에서 그대로 찾은 줄만 보여 줘요.")
  );
  const ordered = me ? [me, ...people.filter((l) => l !== me)] : people;
  ordered.forEach((label, i) => habits.appendChild(personSection(label, ctx, { open: i === 0 })));
  container.appendChild(habits);
}

/**
 * 읽기 전용 대본. 확인이 필요한 구간(조각 이음새에서 화자 대응을 확신하지 못한 곳) 앞에는 ⇄ 버튼을 둔다.
 * onSwapSection(sectionIndex)
 */
export function renderTranscriptView(container, { entries, sections = [], onSwapSection }) {
  container.innerHTML = "";
  const list = makeEl("ol", "transcript-view");
  let lastSection = null;
  entries.forEach((e, i) => {
    if (e.section !== undefined && e.section !== lastSection) {
      const sec = sections.find((s) => s.index === e.section);
      if (sec && sectionNeedsCheck(sec)) {
        const note = makeEl("li", "section-check");
        const why = sec.status === "gap" ? "앞 조각을 받아적지 못해 이어진 부분" : "조각 이음새에서 화자를 확실히 맞추지 못한 부분";
        note.appendChild(makeEl("span", "", `${Math.round((sec.startSec || 0) / 60)}분부터: ${why}이에요. 화자가 뒤바뀌었으면 `));
        const btn = makeEl("button", "btn-secondary btn-sm", "⇄ 이 구간 화자 바꾸기");
        btn.type = "button";
        btn.addEventListener("click", () => onSwapSection?.(sec.index));
        note.appendChild(btn);
        list.appendChild(note);
      }
      lastSection = e.section;
    }
    const li = makeEl("li", "transcript-line", formatLabeledLine(e));
    li.value = i + 1;
    list.appendChild(li);
  });
  container.appendChild(list);
}

/** 내 기록 요약: 분석한 대화 N번 중 M번에서 관찰(문턱값 없음) */
export function renderHistory(container, records = []) {
  container.innerHTML = "";
  const agg = aggregateRecords(records);
  if (agg.count === 0) {
    container.appendChild(makeEl("p", "help-text", "아직 저장된 내 분석이 없어요."));
    return;
  }
  container.appendChild(makeEl("p", "refl-fact", `분석한 대화 ${agg.count}번 (평가자 ${agg.byRole.평가자}번 · 피평가자 ${agg.byRole.피평가자}번)`));
  const rows = [
    ...QUESTION_DEPTHS.map((d) => ({ label: `질문: ${depthLabel(d.code)}`, t: agg.depth[d.code] })),
    ...BEHAVIORS.map((b) => ({ label: behaviorLabel(b.code), t: agg.behaviors[b.code] }))
  ]
    .filter((r) => r.t.conversations > 0)
    .sort((a, b) => b.t.conversations - a.t.conversations);
  const list = makeEl("ul", "history-list");
  for (const r of rows) list.appendChild(makeEl("li", "", `${r.label} — ${agg.count}번 중 ${r.t.conversations}번에서 관찰`));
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
