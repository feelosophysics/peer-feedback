// 대화 돌아보기의 그림: 대화 지도(시간축 위 두 사람의 발언·질문·꼬리질문 사슬·다시 볼 장면)와 코칭 카드.
// 모델이나 대본에서 온 글자는 모두 textContent로만 넣는다.
import { formatSeconds } from "./metrics.js";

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

/** 내 역할의 장면 카드 목록. 카드마다 id를 달아 지도 핀에서 바로 갈 수 있게 한다. */
export function renderSceneCards(scenes, { lineTime = () => null } = {}) {
  const list = makeEl("ol", "scene-list");
  scenes.forEach((scene, i) => {
    const li = makeEl("li", `scene-card${scene.missed ? " is-missed" : " is-good"}`);
    li.id = `scene-${i}`;
    li.tabIndex = -1;
    const head = makeEl("div", "scene-head");
    head.appendChild(makeEl("span", "scene-num", CIRCLED[i] || String(i + 1)));
    head.appendChild(makeEl("span", `scene-kind${scene.missed ? " is-missed" : " is-good"}`, scene.kind));
    const t = lineTime(scene.line);
    head.appendChild(makeEl("span", "help-text", Number.isFinite(t) ? formatSeconds(t) : `${scene.line}번째 줄`));
    li.appendChild(head);
    li.appendChild(makeEl("blockquote", "scene-quote", `“${scene.quote}”`));
    if (scene.note) li.appendChild(makeEl("p", "scene-note", scene.note));
    if (scene.suggestion) {
      const sug = makeEl("p", "scene-suggestion");
      sug.appendChild(makeEl("strong", "", scene.missed ? (scene.kind === "놓친 꼬리질문" ? "이렇게 이어 물어보기 " : "이렇게 덧붙여 보기 ") : "이어서 "));
      sug.appendChild(document.createTextNode(scene.suggestion));
      li.appendChild(sug);
    }
    list.appendChild(li);
  });
  return list;
}
