// 대화 돌아보기 탭: 맨 위에 대화 요약(주제별 회의록)을 두고, 두 사람을 같은 기준으로 나란히 보여 준다(대화 흐름·말한 몫·말 빠르기·질문과 되물음·피드백에 쓸 재료).
// 두 사람은 색만이 아니라 이름 배지·좌우 위치로도 나눈다(색약). ●▲ 같은 기호는 ○/△(잘함/보통)처럼 정도로 읽혀 쓰지 않는다. 숫자는 점수가 아니라 센 값이고, 근거 인용을 앞에 둔다.
// 초안 탭의 '플랫폼 기준에 닿은 문장'도 여기서 그린다. 모델이나 대본에서 온 글자는 모두 textContent로만 넣는다.
import { formatSeconds } from "./metrics.js";
import { labelOfRole } from "./habits.js";
import { formatLabeledLine } from "./transcript.js";
import { transcriptRows } from "./pipeline.js";
import { CRITERIA_KEYS, sentenceForPrefix } from "./utils.js";

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const SIDE = ["a", "b"];
const shortQuote = (q, n = 60) => (q.length > n ? `${q.slice(0, n)}…` : q);

function formatDuration(sec) {
  const s = Math.round(sec);
  return s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`;
}

/** 왼쪽에 평가자, 오른쪽에 피평가자. 역할을 모르면 대본 순서. */
export function sideOrder(analysis, roles) {
  const a = labelOfRole(roles, "평가자");
  const b = labelOfRole(roles, "피평가자");
  if (a && b && analysis.speakers.includes(a) && analysis.speakers.includes(b)) return [a, b];
  return analysis.speakers.slice(0, 2);
}

function lineTime(analysis, line) {
  const e = analysis.entries[line - 1];
  return analysis.time.basis === "time" && Number.isFinite(e?.start) ? formatSeconds(e.start) : `${line}번째 줄`;
}

/** 사람 표시: 사람 색을 채운 이름 배지 */
function badge(i, name) {
  return makeEl("span", `who-badge wb-${SIDE[i]}`, name);
}

/** 말 빠르기 눈금 위에 찍는 사람 색 막대(이름은 옆 배지가 알린다) */
function tick(i) {
  const m = makeEl("i", `mk mk-${SIDE[i]}`);
  m.setAttribute("aria-hidden", "true");
  return m;
}

function card(title, why) {
  const sec = makeEl("section", "rv-card");
  sec.appendChild(makeEl("h3", "rv-title", title));
  if (why) sec.appendChild(makeEl("p", "rv-why", why));
  return sec;
}

function sideName(i, label, roleText, extra = "") {
  const p = makeEl("p", "side-name");
  p.appendChild(badge(i, label));
  const rest = `${roleText ? ` · ${roleText}` : ""}${extra}`;
  if (rest) p.appendChild(document.createTextNode(rest));
  return p;
}

/** 접어 두는 근거 목록. items: [{ line, quote, tag, who: [사람 순번, 이름] }] */
function evidence(analysis, summary, items) {
  if (!items.length) return null;
  const box = makeEl("details", "ev");
  box.appendChild(makeEl("summary", "", summary));
  const ul = makeEl("ul");
  for (const it of items) {
    const li = makeEl("li");
    li.appendChild(makeEl("time", "", lineTime(analysis, it.line)));
    li.appendChild(makeEl("span", "q", `“${shortQuote(it.quote)}”`));
    const tag = makeEl("span", "tag");
    if (it.who && it.who[0] >= 0) tag.appendChild(badge(...it.who));
    tag.appendChild(document.createTextNode(it.tag));
    li.appendChild(tag);
    ul.appendChild(li);
  }
  box.appendChild(ul);
  return box;
}

/** 누르면 대본의 그 줄로 가는 시각(시각을 모르면 줄 번호) */
function jumpButton(analysis, line, onJump) {
  const b = makeEl("button", "sm-time", lineTime(analysis, line));
  b.type = "button";
  b.title = "대본에서 보기";
  b.setAttribute("aria-label", `${lineTime(analysis, line)} 대본에서 보기`);
  b.addEventListener("click", () => onJump?.(line));
  return b;
}

/** 대화 요약: 주제별 한두 줄 → 하기로 한 일 → 답을 못 들은 질문. 이름은 누가 말했는지가 중요한 줄에만 붙는다. */
function summaryCard(analysis, order, onJump) {
  const { summary } = analysis;
  if (!summary) return null;
  const line = (item) => {
    const li = makeEl("li");
    if (order.includes(item.speaker)) li.append(badge(order.indexOf(item.speaker), item.speaker), " ");
    li.append(item.text);
    return li;
  };
  const sec = card("대화 요약", `이야기한 순서대로 정리했어요. ${analysis.time.basis === "time" ? "시각을" : "줄 번호를"} 누르면 대본의 그 부분으로 가요.`);
  if (summary.topics.length) {
    const topics = makeEl("ol", "sm-topics");
    for (const t of summary.topics) {
      const li = makeEl("li");
      const h = makeEl("h4", "", t.title);
      h.append(jumpButton(analysis, t.line, onJump));
      const ul = makeEl("ul");
      ul.append(...t.points.map(line));
      li.append(h, ul);
      topics.appendChild(li);
    }
    sec.appendChild(topics);
  }
  const block = (title, items) => {
    if (!items.length) return;
    const box = makeEl("div", "sm-box");
    const ul = makeEl("ul");
    ul.append(...items);
    box.append(makeEl("h4", "", title), ul);
    sec.appendChild(box);
  };
  const withJump = (item) => {
    const li = line(item);
    if (item.line) li.append(" ", jumpButton(analysis, item.line, onJump));
    return li;
  };
  block("하기로 한 일", summary.todos.map(withJump));
  block(
    "답을 못 들은 질문",
    analysis.questions.filter((q) => !q.answered).map((q) => withJump({ line: q.line, speaker: q.speaker, text: q.ask || `“${shortQuote(q.quote)}”` }))
  );
  return sec;
}

const FLOW_CLASS = { 미션: "flow-m", "칭찬·비판": "flow-f", 스몰톡: "flow-s" };
const FLOW_LABEL = { 미션: "미션 이야기", "칭찬·비판": "칭찬·비판", 스몰톡: "스몰톡" };

function flowCard(analysis, order) {
  const { flow, terms } = analysis;
  if (!flow.segments.length && !terms.length) return null;
  const byTime = flow.basis === "time";
  const sec = card("대화 흐름", byTime ? "" : "말한 글자 수로 나눴어요.");
  if (flow.segments.length) {
    const bar = makeEl("div", "flow-bar");
    bar.setAttribute("role", "img");
    const sums = {};
    for (const g of flow.segments) sums[g.kind] = (sums[g.kind] || 0) + g.size;
    const amount = (v) => (byTime ? formatDuration(v) : `${Math.round((v / (flow.total || 1)) * 100)}%`);
    bar.setAttribute("aria-label", `대화 흐름: ${Object.entries(sums).map(([k, v]) => `${FLOW_LABEL[k]} ${amount(v)}`).join(", ")}`);
    for (const g of flow.segments) {
      const part = makeEl("div", FLOW_CLASS[g.kind]);
      part.style.flex = String(Math.max(g.size, (flow.total || 1) * 0.004));
      const share = g.size / (flow.total || 1);
      if (share >= 0.18) part.textContent = FLOW_LABEL[g.kind];
      part.title = `${FLOW_LABEL[g.kind]} · ${g.fromLine}–${g.toLine}번째 줄${byTime ? ` · ${formatSeconds(g.startSec)}부터 ${formatDuration(g.size)}` : ""}`;
      bar.appendChild(part);
    }
    sec.appendChild(bar);
    if (byTime) {
      const axis = makeEl("div", "flow-axis");
      axis.appendChild(makeEl("span", "", formatSeconds(0)));
      axis.appendChild(makeEl("span", "", formatSeconds(flow.total)));
      sec.appendChild(axis);
    }
    const legend = makeEl("div", "flow-legend");
    for (const kind of Object.keys(FLOW_LABEL)) {
      if (!sums[kind]) continue;
      const item = makeEl("span");
      const sw = makeEl("i", FLOW_CLASS[kind]);
      sw.setAttribute("aria-hidden", "true");
      item.appendChild(sw);
      item.appendChild(document.createTextNode(`${FLOW_LABEL[kind]} `));
      item.appendChild(makeEl("b", "", amount(sums[kind])));
      legend.appendChild(item);
    }
    sec.appendChild(legend);
  }
  if (terms.length) {
    const box = makeEl("div", "flow-terms");
    box.appendChild(makeEl("p", "", "대화에 나온 미션 용어 · 진한 테두리는 왜·어떻게까지 설명한 용어"));
    for (const t of terms) {
      const chip = makeEl("span", `term-chip${t.explainedBy.length ? " is-explained" : ""}`, t.term);
      const em = makeEl("em", "", t.explainedBy.length ? "설명" : "이름만");
      for (const s of t.explainedBy) if (order.includes(s)) em.appendChild(badge(order.indexOf(s), s));
      chip.appendChild(em);
      box.appendChild(chip);
    }
    sec.appendChild(box);
  }
  return sec;
}

function talkCard(analysis, order) {
  const { time } = analysis;
  const byTime = time.basis === "time";
  const sec = card("말한 몫");
  const total = analysis.totalTalk || 1;
  const bar = makeEl("div", "split");
  bar.setAttribute("role", "img");
  const pct = order.map((s) => Math.round(((analysis.per[s]?.talk || 0) / total) * 100));
  bar.setAttribute("aria-label", `말한 몫: ${order.map((s, i) => `${s} ${pct[i]}%`).join(", ")}`);
  order.forEach((s, i) => {
    // 바깥쪽 끝에 이름 배지: 왼쪽 사람은 배지 → 몫, 오른쪽 사람은 몫 → 배지
    const part = makeEl("div", SIDE[i]);
    const share = document.createTextNode(`${pct[i]}%`);
    if (i === 0) part.append(badge(i, s), share);
    else part.append(share, badge(i, s));
    part.style.flex = String(Math.max(1, pct[i]));
    bar.appendChild(part);
  });
  sec.appendChild(bar);
  const legend = makeEl("div", "split-legend");
  if (byTime) {
    legend.appendChild(makeEl("span", "", formatDuration(analysis.per[order[0]]?.talk || 0)));
    legend.appendChild(makeEl("span", "", `둘이 말한 시간 ${formatDuration(total)}`));
    legend.appendChild(makeEl("span", "", formatDuration(analysis.per[order[1]]?.talk || 0)));
  } else {
    legend.appendChild(makeEl("span", "", "말한 글자 수로 쟀어요(시각을 믿을 수 있는 받아적기가 부족해요)"));
  }
  sec.appendChild(legend);
  const longs = order
    .map((s, i) => {
      const line = analysis.per[s]?.longTurns?.slice().sort((x, y) => (time.longTurn.sizeOf?.[y] || 0) - (time.longTurn.sizeOf?.[x] || 0))[0];
      if (!line) return null;
      const size = time.longTurn.sizeOf?.[line] || 0;
      return { line, quote: analysis.entries[line - 1].text, who: [i, s], tag: byTime ? formatDuration(size) : `${Math.round(size)}자` };
    })
    .filter(Boolean);
  const ev = evidence(analysis, "가장 길게 말한 차례", longs);
  if (ev) sec.appendChild(ev);
  return sec;
}

function rateCard(analysis, order) {
  const sec = card("말 빠르기", "초당 한글 음절 수예요. 차례 안의 짧은 쉼은 포함해요.");
  const rates = order.map((s) => analysis.per[s]?.rate);
  if (!rates.some((r) => Number.isFinite(r))) {
    sec.appendChild(makeEl("p", "fine", "말한 시각을 믿을 수 있는 받아적기가 부족하거나 말한 시간이 짧아 재지 못했어요."));
    return sec;
  }
  const lo = 2;
  const hi = 8;
  const at = (v) => `${((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * 100}%`;
  const scale = makeEl("div", "rate-scale");
  scale.setAttribute("role", "img");
  scale.setAttribute("aria-label", `말 빠르기: ${order.map((s, i) => `${s} ${Number.isFinite(rates[i]) ? `초당 ${rates[i].toFixed(1)}음절` : "재지 못함"}`).join(", ")}`);
  scale.appendChild(makeEl("div", "rate-line"));
  const band = makeEl("div", "rate-ref");
  band.style.left = at(4.0);
  band.style.width = `${(0.2 / (hi - lo)) * 100}%`;
  scale.appendChild(band);
  order.forEach((s, i) => {
    if (!Number.isFinite(rates[i])) return;
    const pos = (Math.min(hi, Math.max(lo, rates[i])) - lo) / (hi - lo);
    // 양 끝에 가까우면 이름표를 안쪽으로 붙여 잘리지 않게
    const edge = pos < 0.15 ? " at-start" : pos > 0.85 ? " at-end" : "";
    const m = makeEl("div", `rate-mark is-${SIDE[i]}${edge}`);
    m.style.left = at(rates[i]);
    const label = makeEl("span");
    label.append(badge(i, s), document.createTextNode(rates[i].toFixed(1)));
    m.appendChild(label);
    m.appendChild(tick(i));
    scale.appendChild(m);
  });
  sec.appendChild(scale);
  const ticks = makeEl("div", "rate-ticks");
  for (const t of [2, 4, 6, 8]) ticks.appendChild(makeEl("span", "", String(t)));
  sec.appendChild(ticks);
  sec.appendChild(makeEl("p", "rv-ref", "빗금 띠: 서울 화자 자연 발화(쉼 포함) 초당 약 4.0–4.2음절"));
  return sec;
}

function questionCard(analysis, order, roles) {
  const sec = card("질문과 되물음", "되물음: 잘 안 들리거나 헷갈려 다시 물은 때");
  const pair = makeEl("div", "pair");
  order.forEach((s, i) => {
    const P = analysis.per[s] || {};
    const side = makeEl("div", `side ${SIDE[i]}`);
    side.appendChild(sideName(i, s, roles[s]?.role || ""));
    side.appendChild(makeEl("p", "side-val", `질문 ${P.questions || 0}번 · 답 받음 ${P.answered || 0}`));
    side.appendChild(makeEl("p", "side-sub", P.confusions ? `되물음 ${P.confusions}번` : "되물음 없음"));
    pair.appendChild(side);
  });
  sec.appendChild(pair);
  const items = [
    ...analysis.confusions.map((c) => ({ line: c.line, quote: c.quote, who: [order.indexOf(c.speaker), c.speaker], tag: "되물음" })),
    ...analysis.questions.map((q) => ({ line: q.line, quote: q.quote, who: [order.indexOf(q.speaker), q.speaker], tag: `질문${q.answered ? " · 답 받음" : ""}` }))
  ].sort((x, y) => x.line - y.line);
  const ev = evidence(analysis, `대본에서 보기 (${items.length}줄)`, items);
  if (ev) sec.appendChild(ev);
  return sec;
}

export const CRITERIA = {
  specific: { title: "구체성", what: "어느 코드·장면인지 짚은 말" },
  constructive: { title: "건설성", what: "다음에 해 볼 행동을 말한 순간" },
  technical: { title: "기술적 정확성", what: "개념을 왜·어떻게까지 설명한 순간" }
};

/** 기준마다 대화에서 찾은 재료: 구체성·건설성은 피드백 줄, 기술적 정확성은 개념 설명 줄 */
export function materialsOf(analysis, key, speaker) {
  if (key === "technical") return analysis.explanations.filter((x) => x.speaker === speaker);
  if (key === "specific") return analysis.feedbacks.filter((f) => f.speaker === speaker && f.grounded);
  return analysis.feedbacks.filter((f) => f.speaker === speaker && f.nextAction);
}

function materialCard(analysis, order) {
  const sec = card("피드백에 쓸 재료", "평가 플랫폼의 피드백 품질 기준이에요.");
  for (const key of CRITERIA_KEYS) {
    const box = makeEl("div", "crit");
    const head = makeEl("p", "crit-head");
    head.appendChild(makeEl("b", "", CRITERIA[key].title));
    head.appendChild(makeEl("span", "", CRITERIA[key].what));
    box.appendChild(head);
    const pair = makeEl("div", "pair");
    order.forEach((s, i) => {
      const found = materialsOf(analysis, key, s);
      const side = makeEl("div", `side ${SIDE[i]}`);
      side.appendChild(sideName(i, s, "", found.length > 1 ? ` · ${found.length}곳` : ""));
      if (!found.length) side.appendChild(makeEl("p", "none", "이번 대화에서는 안 나왔어요"));
      for (const f of found.slice(0, 2)) {
        const q = makeEl("p", "quote");
        q.appendChild(makeEl("time", "", lineTime(analysis, f.line)));
        q.appendChild(document.createTextNode(`“${shortQuote(f.quote)}”`));
        side.appendChild(q);
      }
      pair.appendChild(side);
    });
    box.appendChild(pair);
    sec.appendChild(box);
  }
  return sec;
}

/**
 * 돌아보기 탭 전체를 그린다.
 * view = { analysis(buildAnalysis 결과), roles, partial, notice(맨 위에 띄울 주의 한 줄), onJump(대본의 줄 번호로 가기) }
 */
export function renderReflectionView(container, view) {
  container.innerHTML = "";
  const { analysis, roles } = view;
  const order = sideOrder(analysis, roles);
  if (order.length < 2) {
    container.appendChild(makeEl("p", "help-text", "대본에서 두 사람을 찾지 못해 돌아보기를 만들 수 없어요."));
    return;
  }
  const who = makeEl("div", "who-row");
  order.forEach((s, i) => {
    const w = makeEl("div", "who");
    w.appendChild(badge(i, s));
    w.appendChild(makeEl("small", "", roles[s]?.role || ""));
    who.appendChild(w);
  });
  container.appendChild(who);
  if (view.notice) container.appendChild(makeEl("p", "notice-inline", view.notice));
  if (view.partial || !analysis.hasObservations) {
    container.appendChild(makeEl("p", "notice-inline", "이번에는 AI 관찰을 받지 못해 브라우저가 계산한 지표만 보여 드려요."));
  }
  for (const sec of [
    summaryCard(analysis, order, view.onJump),
    flowCard(analysis, order),
    talkCard(analysis, order),
    rateCard(analysis, order),
    analysis.hasObservations ? questionCard(analysis, order, roles) : null,
    analysis.hasObservations ? materialCard(analysis, order) : null
  ]) {
    if (sec) container.appendChild(sec);
  }
  container.appendChild(
    makeEl("p", "rv-foot", "대화 요약은 AI가 썼고, 대화 흐름의 구간과 질문·재료도 AI가 대본에서 골랐어요. 틀릴 수 있어요.")
  );
}

/**
 * 초안 아래 '플랫폼 기준에 닿은 문장'. 모델이 고른 문장 첫머리를 지금 초안 글과 맞춰 보며 그린다(고치면 바로 다시 그림).
 * criteria: 이 초안의 { specific, constructive, technical } 또는 null(표시를 받지 못함)
 * analysis·from·to: 비어 있는 기준에 대화 속 재료를 붙일 때 쓴다(구체성·건설성은 보내는 사람의 말, 기술적 정확성은 받는 사람의 설명).
 */
export function renderDraftCriteria(container, { criteria, text, analysis = null, from = "", to = "" }) {
  container.innerHTML = "";
  if (!String(text || "").trim()) return;
  const box = makeEl("details", "draft-crit");
  box.open = true;
  box.appendChild(makeEl("summary", "", "플랫폼 기준에 닿은 문장"));
  if (!criteria) {
    box.appendChild(makeEl("p", "fine", "이번 초안은 기준 표시를 받지 못했어요. ‘초안 다시 쓰기’를 하면 함께 받아요."));
    container.appendChild(box);
    return;
  }
  for (const key of CRITERIA_KEYS) {
    const row = makeEl("div", "dc-row");
    const sentences = [...new Set(criteria[key].map((p) => sentenceForPrefix(text, p)).filter(Boolean))];
    const label = makeEl("b", "", CRITERIA[key].title);
    label.appendChild(makeEl("small", "", sentences.length ? `${sentences.length}문장` : "없음"));
    row.appendChild(label);
    const body = makeEl("div", "dc-body");
    if (sentences.length) {
      for (const s of sentences.slice(0, 2)) body.appendChild(makeEl("p", "", `“${shortQuote(s, 50)}”`));
      if (sentences.length > 2) body.appendChild(makeEl("p", "dc-more", `외 ${sentences.length - 2}문장`));
    } else {
      const who = key === "technical" ? to : from;
      const found = analysis ? materialsOf(analysis, key, who) : [];
      const gap = makeEl("p", "dc-gap");
      if (criteria[key].length) gap.textContent = "초안을 고쳐 표시하던 문장이 바뀌었어요.";
      else if (found.length) gap.textContent = `대화에서 쓸 재료: “${shortQuote(found[0].quote, 40)}” (${lineTime(analysis, found[0].line)})`;
      else gap.textContent = "대화에서도 찾지 못했어요. 기억나는 장면이 있으면 직접 한 줄 보태 보세요.";
      body.appendChild(gap);
    }
    row.appendChild(body);
    box.appendChild(row);
  }
  container.appendChild(box);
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

/** 처리 화면의 조각 목록. results: transcribeSegments 결과 */
export function renderSegmentList(container, results = []) {
  container.innerHTML = "";
  const STATE_TEXT = { pending: "기다리는 중", working: "받아적는 중…", done: "완료", failed: "실패" };
  for (const r of results) {
    const li = makeEl("li", `seg-item is-${r.state}`);
    const from = Math.round((r.startSec || 0) / 60);
    li.appendChild(makeEl("span", "seg-name", `조각 ${r.index + 1}/${results.length} · ${from}분부터`));
    li.appendChild(makeEl("span", "seg-state", r.state === "done" && r.silent ? "완료 · 말소리 없음" : r.state === "done" && r.modelId ? `완료 · ${r.modelId}` : STATE_TEXT[r.state] || r.state));
    if (r.state === "failed" && r.error) li.appendChild(makeEl("span", "seg-error", r.error.split("\n")[0]));
    container.appendChild(li);
  }
}
