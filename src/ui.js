import { DRAFT_CHAR_LIMIT, GATEWAY_MODEL_CATALOG, GEMINI_AUTO_CHAIN_TEXT, GEMINI_AUTO_MODELS, GEMINI_DEFAULT_MODEL } from "./constants.js";
import { formatSeconds } from "./metrics.js";
import { renderConversationMap, renderMyRoleToggle, renderSceneCards } from "./reflection-view.js";
import { escapeHtml, formatBytes, nowTimeStr } from "./utils.js";

/** 화면의 id 달린 요소를 모두 { id: element }로 모은다. */
export function collectElements() {
  const el = {};
  for (const node of document.querySelectorAll("[id]")) el[node.id] = node;
  return el;
}

/** 지금 화면(home | recording | review | result)만 보이게 한다. */
export function showScreen(screen) {
  for (const node of document.querySelectorAll("[data-screen]")) {
    node.classList.toggle("hidden", node.dataset.screen !== screen);
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

const PROVIDER_CHIP = {
  gemini: { text: "Gemini 연결됨", cls: "conn-chip ok" },
  openai: { text: "게이트웨이 · 대본으로 초안", cls: "conn-chip ok" },
  none: { text: "키 없음 · 연결 설정", cls: "conn-chip" }
};

/** 머리글의 연결 칩. provider: gemini | openai | none, problem: 문제 설명(있으면 경고색) */
export function renderConnectionChip(el, { provider, problem = "", check = "" }) {
  let chip = PROVIDER_CHIP[provider] || PROVIDER_CHIP.none;
  // Gemini는 키가 있다는 것과 실제로 확인된 것을 구분해 보인다.
  if (provider === "gemini" && check !== "ok") {
    if (check === "fail") problem = problem || "Gemini 확인 실패 · 연결 설정";
    else chip = { text: "Gemini 키 · 확인 전", cls: "conn-chip" };
  }
  el.connectionChip.textContent = problem || chip.text;
  el.connectionChip.className = problem ? "conn-chip warn" : chip.cls;
}

/** 진행 중 표시. text가 비면 숨긴다. */
export function renderBusy(el, text, { cancellable = false } = {}) {
  el.busyBox.classList.toggle("hidden", !text);
  el.busyText.textContent = text || "";
  el.btnCancelBusy.classList.toggle("hidden", !cancellable);
}

function recordingLabel(rec) {
  const started = new Date(rec.startedAt || Date.now());
  const when = `${started.toLocaleDateString("ko-KR")} ${started.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })}`;
  const dur = rec.durationSec > 0 ? ` · 약 ${formatSeconds(rec.durationSec)}` : "";
  return `${when} 녹음${dur} · ${formatBytes(rec.size)}`;
}

/**
 * 보관 중인 녹음 목록을 그린다. recordings: summarizeKeptChunks 결과
 * handlers: { onDownload(rec), onDelete(rec), onTranscribe(rec)?, fileNameOf(rec) }
 * onTranscribe가 있으면 'Gemini로 받아적기' 버튼을 붙인다.
 */
export function renderKeptRecordings(container, recordings = [], handlers = {}) {
  if (!container) return;
  container.innerHTML = "";
  const button = (cls, text, onClick) => {
    const b = makeEl("button", cls, text);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  };
  for (const rec of recordings) {
    const row = makeEl("div", "kept-audio-row");
    row.appendChild(makeEl("span", "kept-audio-meta", recordingLabel(rec)));
    if (handlers.onTranscribe) {
      row.appendChild(button("btn-secondary btn-sm", "이 녹음 받아적기", () => handlers.onTranscribe(rec)));
    }
    const ext = (handlers.fileNameOf ? handlers.fileNameOf(rec) : "").split(".").pop() || "webm";
    const down = button("btn-secondary btn-sm", `내려받기(.${ext})`, () => handlers.onDownload?.(rec));
    down.title = handlers.fileNameOf ? handlers.fileNameOf(rec) : "";
    row.appendChild(down);
    row.appendChild(button("btn-danger-outline btn-sm", "삭제", () => handlers.onDelete?.(rec)));
    container.appendChild(row);
  }
}

const FORMAT_NAMES = {
  A: "구간 시각 · 화자 · 발언 세 줄 묶음",
  B: "[시각] 역할명: 발언 목록",
  C: "화자: 발언 한 줄"
};
const ROLE_CLASS = { 평가자: "sp-reviewer", 피평가자: "sp-reviewee", "그 외": "sp-unknown" };

/**
 * 화자 라벨 대본 카드. view = { parsed, roles, metrics, report, roleOptions }
 * handlers: { onRoleChange(label, role), onSwap() }
 * 대본에서 온 글자는 모두 textContent로만 넣는다.
 */
export function renderLabeledPanel(el, view, handlers = {}) {
  if (!el.labeledCard) return;
  if (!view) {
    el.labeledCard.classList.add("hidden");
    return;
  }
  const { parsed, roles, metrics, report, roleOptions } = view;
  el.labeledCard.classList.remove("hidden");

  el.labeledBasisBadge.textContent = metrics.basis === "time" ? "시간 기준" : "글자 수 기준";
  const issueNote = parsed.timeIssueCount > 0 ? ` · 시각 이상 ${parsed.timeIssueCount}줄` : "";
  el.labeledSummary.textContent =
    `${FORMAT_NAMES[parsed.format] || "화자 라벨"} 형식으로 알아봤습니다 · 화자 ${parsed.speakers.length}명 · 발언 ${parsed.entries.length}줄${issueNote}. ` +
    (metrics.basis === "time"
      ? "비중·길이는 말한 시간(초)으로 셌습니다."
      : "시각이 부족해 비중·길이는 글자 수(공백 제외)로 셌습니다.");

  el.labeledRoleList.innerHTML = "";
  for (const label of parsed.speakers) {
    const row = makeEl("label", "labeled-role-row");
    const chip = makeEl("span", `legend-swatch ${ROLE_CLASS[roles[label]] || "sp-unknown"}`);
    row.appendChild(chip);
    row.appendChild(makeEl("span", "labeled-role-name", label));
    const q = metrics.questions[label]?.count ?? 0;
    const sharePct = Math.round((metrics.balance.share[label] || 0) * 100);
    row.appendChild(makeEl("span", "help-text", `질문 ${q}번 · 발언 ${sharePct}%`));
    const sel = document.createElement("select");
    sel.className = "labeled-role-select";
    sel.setAttribute("aria-label", `${label}의 역할`);
    for (const r of roleOptions) {
      const opt = document.createElement("option");
      opt.value = r;
      opt.textContent = r;
      sel.appendChild(opt);
    }
    sel.value = roles[label] || "그 외";
    sel.addEventListener("change", () => handlers.onRoleChange?.(label, sel.value));
    row.appendChild(sel);
    el.labeledRoleList.appendChild(row);
  }
  el.btnLabeledSwap.classList.toggle("hidden", parsed.speakers.length < 2);

  const issues = parsed.entries.filter((e) => e.timeIssue);
  el.labeledTimeIssues.innerHTML = "";
  el.labeledTimeIssues.classList.toggle("hidden", issues.length === 0);
  if (issues.length > 0) {
    el.labeledTimeIssues.appendChild(
      makeEl("div", "refl-title", `시각 이상 ${issues.length}줄 — 버리지 않고 글자 수·질문에는 넣되, 시간 기준 지표에서만 뺐습니다.`)
    );
    const ul = makeEl("ul", "labeled-issue-list");
    for (const e of issues.slice(0, 6)) {
      const time = `${formatSeconds(e.start)}${Number.isFinite(e.end) ? `–${formatSeconds(e.end)}` : ""}`;
      const preview = e.text.length > 40 ? `${e.text.slice(0, 40)}…` : e.text;
      ul.appendChild(makeEl("li", "", `${e.index + 1}번째 발언 [${time}] ${e.speaker}: ${preview} (${e.timeIssue})`));
    }
    if (issues.length > 6) ul.appendChild(makeEl("li", "help-text", `외 ${issues.length - 6}줄`));
    el.labeledTimeIssues.appendChild(ul);
  }

  el.labeledReport.innerHTML = "";

  // 대화 지도(발언 구간·질문 점)와 발언 비중 막대를 먼저 보이고, 글로 된 수치는 접어 둔다.
  const tl = metrics.timeline;
  if (tl && tl.segments.length > 0) {
    const block = makeEl("div", "refl-block");
    const head = makeEl("div", "refl-head");
    head.appendChild(makeEl("span", "refl-title", "대화 지도"));
    head.appendChild(makeEl("span", "help-text", "막대: 말한 구간 · 점: 질문(물음표) · 꼬리질문 사슬과 다시 볼 장면은 초안을 만들면 나와요"));
    block.appendChild(head);
    block.appendChild(renderConversationMap({ timeline: tl }));
    el.labeledReport.appendChild(block);
  }
  el.labeledReport.appendChild(
    makeShareBar(
      `발언 비중 (${metrics.basis === "time" ? "시간 기준" : "글자 수 기준"})`,
      parsed.speakers.map((label) => ({
        label: `${label} · ${roles[label] || "그 외"}`,
        share: metrics.balance.share[label] || 0,
        cls: ROLE_CLASS[roles[label]] || "sp-unknown"
      }))
    )
  );

  const more = makeEl("details", "refl-more");
  more.appendChild(makeEl("summary", "", "자세한 수치"));
  for (const group of report) {
    const rows = group.rows.filter((row) => !row.unavailable);
    if (rows.length === 0) continue;
    const block = makeEl("div", "refl-block");
    block.appendChild(makeEl("div", "refl-head")).appendChild(makeEl("span", "refl-title", group.title));
    const list = makeEl("div", "metric-rows");
    for (const row of rows) {
      const item = makeEl("div", "metric-row");
      item.appendChild(makeEl("span", "metric-name", row.name));
      item.appendChild(makeEl("strong", "metric-value", row.value));
      if (row.note) item.appendChild(makeEl("span", "help-text metric-note", row.note));
      list.appendChild(item);
    }
    block.appendChild(list);
    more.appendChild(block);
  }
  const hidden = report.flatMap((g) => g.rows).filter((row) => row.unavailable).map((row) => row.name);
  if (hidden.length) more.appendChild(makeEl("p", "help-text", `시각이 없어 계산하지 못한 항목(${hidden.join(", ")})은 뺐어요.`));
  el.labeledReport.appendChild(more);
}

export function addAuditLog(el, message, level = "info") {
  const div = document.createElement("div");
  div.className = `log-entry ${level}`;
  div.textContent = `[${nowTimeStr()}] ${message}`;
  el.auditLog.appendChild(div);
  el.auditLog.scrollTop = el.auditLog.scrollHeight;
  if (el.auditLogCount) {
    el.auditLogCount.textContent = `${el.auditLog.children.length}`;
  }
}

export function showError(el, msg) {
  if (!msg) {
    el.globalError.textContent = "";
    el.globalError.classList.remove("visible");
    return;
  }
  el.globalError.textContent = msg;
  el.globalError.classList.add("visible");
}

export function renderDiagnosticsBox(el, payload) {
  const box = el.diagnosticsResultBox;
  if (!box) return;

  if (!payload) {
    box.className = "diag-box hidden";
    box.innerHTML = "";
    return;
  }

  const {
    variant = "loading",
    stepIndex = 0,
    stepLabels = [],
    title = "",
    detail = "",
    hint = "",
    actionLabel = "",
    onAction = null
  } = payload;

  box.className = `diag-box is-${variant}`;
  box.innerHTML = "";

  if (variant === "loading") {
    const stepsRow = document.createElement("div");
    stepsRow.className = "diag-steps";
    stepLabels.forEach((lbl, idx) => {
      const span = document.createElement("span");
      const num = idx + 1;
      span.className = `diag-step ${num < stepIndex ? "done" : num === stepIndex ? "active" : ""}`;
      span.textContent = lbl;
      stepsRow.appendChild(span);
    });
    box.appendChild(stepsRow);
  }

  const head = document.createElement("div");
  head.className = "diag-head";

  const badge = document.createElement("span");
  badge.className = "diag-badge";
  badge.textContent =
    variant === "loading" ? "확인 중"
      : variant === "success" ? "정상"
        : "확인 필요";

  const titleEl = document.createElement("strong");
  titleEl.className = "diag-title";
  titleEl.textContent = title;

  head.appendChild(badge);
  head.appendChild(titleEl);
  box.appendChild(head);

  if (detail) {
    const detailEl = document.createElement("p");
    detailEl.className = "diag-detail";
    detailEl.textContent = detail;
    box.appendChild(detailEl);
  }

  if (hint || actionLabel) {
    const foot = document.createElement("div");
    foot.className = "diag-foot";

    if (hint) {
      const hintEl = document.createElement("span");
      hintEl.className = "diag-hint";
      hintEl.textContent = hint;
      foot.appendChild(hintEl);
    }

    if (actionLabel && typeof onAction === "function") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = variant === "success" ? "btn-primary btn-sm" : "btn-secondary btn-sm";
      btn.textContent = actionLabel;
      btn.addEventListener("click", onAction);
      foot.appendChild(btn);
    }

    box.appendChild(foot);
  }
}

export function updateStatusBadge(el, mode, text) {
  el.recStatusBadge.className = `status-badge ${mode}`;
  if (mode === "recording") {
    el.recStatusBadge.innerHTML = `<span class="dot"></span>${escapeHtml(text)}`;
  } else {
    el.recStatusBadge.textContent = text;
  }
}

/** 녹음 중 화면의 보조 받아적기에 확정된 줄을 덧붙인다(최근 몇 줄만 보여 준다). */
export function appendLiveLine(el, text) {
  const line = makeEl("div", "live-line", text);
  el.liveTranscript.appendChild(line);
  while (el.liveTranscript.children.length > 6) el.liveTranscript.firstChild.remove();
}

export function setSpeechBadge(el, mode, text) {
  el.speechStatusBadge.className = `speech-badge ${mode}`;
  el.speechStatusBadge.textContent = text;
}

export function updateCharCount(textarea, counterEl) {
  const text = textarea.value || "";
  const withSpaces = text.length;
  const withoutSpaces = text.replace(/\s+/g, "").length;
  const over = withSpaces > DRAFT_CHAR_LIMIT;
  counterEl.textContent = over
    ? `${withSpaces}/${DRAFT_CHAR_LIMIT}자 · ${withSpaces - DRAFT_CHAR_LIMIT}자 초과 — 붙여넣기 전에 줄여 주세요`
    : `${withSpaces}/${DRAFT_CHAR_LIMIT}자 (공백 제외 ${withoutSpaces}자)`;
  counterEl.classList.toggle("char-over", over);
}

/** provider가 "gemini"면 Gemini 모델 목록, 아니면 게이트웨이 카탈로그를 기본으로 보여 준다. */
export function renderModelSelectOptions(el, syncedModels = [], provider = "openai") {
  const prevVal = el.modelSelect.value;
  el.modelSelect.innerHTML = "";

  const autoOpt = document.createElement("option");
  autoOpt.value = "auto";
  autoOpt.textContent = provider === "gemini"
    ? `자동: ${GEMINI_DEFAULT_MODEL} (붐비면 ${GEMINI_AUTO_CHAIN_TEXT})`
    : "자동 (가볍고 빠른 모델 우선)";
  el.modelSelect.appendChild(autoOpt);

  const catalog = provider === "gemini" ? GEMINI_AUTO_MODELS.map((id) => ({ id, label: id })) : GATEWAY_MODEL_CATALOG;
  const catalogMap = new Map(catalog.map((m) => [m.id, m]));
  const listIds = syncedModels.length > 0
    ? Array.from(new Set([...catalog.map((m) => m.id).filter((id) => syncedModels.includes(id)), ...syncedModels]))
    : catalog.map((m) => m.id);

  listIds.forEach((id) => {
    const info = catalogMap.get(id);
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = info ? info.label : id;
    el.modelSelect.appendChild(opt);
  });

  const customOpt = document.createElement("option");
  customOpt.value = "__custom__";
  customOpt.textContent = "직접 모델 ID 입력...";
  el.modelSelect.appendChild(customOpt);

  const exists = Array.from(el.modelSelect.options).some((o) => o.value === prevVal);
  el.modelSelect.value = exists ? prevVal : "auto";
}

export function renderPointsList(el, finalResult) {
  el.pointsList.innerHTML = "";
  const points = finalResult?.conversationPoints || [];
  if (points.length === 0) {
    el.pointsList.innerHTML = `<div class="help-text">추출된 대화 포인트가 없습니다. 아래 입력칸에서 직접 추가할 수 있습니다.</div>`;
    return;
  }

  points.forEach((pt) => {
    const item = document.createElement("label");
    item.className = "point-item";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = pt.checked !== false;
    cb.addEventListener("change", () => {
      pt.checked = cb.checked;
    });

    const body = document.createElement("div");
    body.className = "point-body";

    const tags = document.createElement("div");
    tags.className = "point-tags";

    const spTag = document.createElement("span");
    spTag.className = `tag ${pt.speaker === "평가자" ? "tag-reviewer" : pt.speaker === "피평가자" ? "tag-reviewee" : "tag-common"}`;
    spTag.textContent = pt.speaker;

    tags.appendChild(spTag);
    if (pt.kind) {
      const kindTag = document.createElement("span");
      kindTag.className = "tag tag-cat";
      kindTag.textContent = pt.kind;
      tags.appendChild(kindTag);
    }
    if (pt.relation) {
      const relTag = document.createElement("span");
      relTag.className = `tag ${RELATION_CLASS[pt.relation] || "tag-common"}`;
      relTag.textContent = pt.relation;
      tags.appendChild(relTag);
    }

    body.appendChild(tags);

    if (pt.topic) {
      const topicDiv = document.createElement("strong");
      topicDiv.className = "point-topic";
      topicDiv.textContent = pt.topic;
      body.appendChild(topicDiv);
    }

    const textDiv = document.createElement("div");
    textDiv.textContent = pt.summary;
    body.appendChild(textDiv);

    if (pt.quote) {
      const quoteDiv = document.createElement("div");
      quoteDiv.className = "point-quote";
      quoteDiv.textContent = `“${pt.quote}”`;
      body.appendChild(quoteDiv);
    }

    item.appendChild(cb);
    item.appendChild(body);
    el.pointsList.appendChild(item);
  });
}

const RELATION_CLASS = {
  "미션 관련": "rel-mission",
  "미션 밖 탐구": "rel-explore",
  잡담: "rel-chat"
};
const SPEAKER_CLASS = {
  평가자: "sp-reviewer",
  피평가자: "sp-reviewee",
  불명: "sp-unknown"
};

function pct(share) {
  return `${Math.round((share || 0) * 100)}%`;
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// 비중 막대 한 줄: [{ label, share, cls }]
function makeShareBar(title, parts, note = "") {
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

/**
 * '대화 돌아보기' 영역을 그린다.
 * reflection = { utterances, metrics, checklist, coaching, chains, partial }
 * opts = { myRole, onMyRoleChange }
 * 모델이 준 글자는 모두 textContent로만 넣는다.
 */
export function renderReflection(el, reflection, { myRole = "평가자", onMyRoleChange = null } = {}) {
  if (!el.reflectionBody) return;
  el.reflectionBody.innerHTML = "";
  const metrics = reflection?.metrics;
  const checklist = reflection?.checklist || [];
  const coaching = reflection?.coaching?.[myRole] || null;
  // 꼬리질문 사슬은 대화를 이끄는 평가자 기준으로 센다(피평가자에게는 '내 설명이 얼마나 깊이 파였나').
  const chainInfo = reflection?.chains?.평가자 || null;
  const myQuestions = reflection?.chains?.[myRole]?.questionTurns ?? 0;

  if (reflection?.partial) {
    el.reflectionBody.appendChild(
      makeEl("div", "help-text", "응답이 중간에 끊겨 초안만 받았습니다. '다시 쓰기'로 초안을 다시 만들면 돌아보기도 함께 받아요.")
    );
  }

  if (!metrics || metrics.utteranceCount === 0) {
    el.reflectionBody.appendChild(
      makeEl("div", "help-text", "말 단위 표시를 받지 못해 지표를 계산하지 못했습니다. 초안과 포인트는 그대로 쓸 수 있습니다.")
    );
  } else {
    el.reflectionBody.appendChild(renderMyRoleToggle(myRole, onMyRoleChange));

    // 다음엔 이것 하나
    if (coaching?.nextStep) {
      const next = makeEl("div", "next-step");
      next.appendChild(makeEl("span", "next-step-label", "다음 대화에서 해 볼 것"));
      next.appendChild(makeEl("strong", "next-step-text", coaching.nextStep));
      el.reflectionBody.appendChild(next);
    }

    // 내 역할 기준 핵심 수치 세 개
    const stats = makeEl("div", "refl-stats");
    const addStat = (label, value, sub = "") => {
      const box = makeEl("div", "refl-stat");
      box.appendChild(makeEl("span", "refl-stat-label", label));
      box.appendChild(makeEl("strong", "refl-stat-value", value));
      if (sub) box.appendChild(makeEl("span", "help-text", sub));
      stats.appendChild(box);
    };
    if (chainInfo && myRole === "평가자") {
      addStat(
        "가장 길게 이어 판 주제",
        chainInfo.longest ? `${chainInfo.longest.length}단계` : "없음",
        chainInfo.longest ? "질문 → 답 → 이어 물은 질문의 연쇄" : "답을 받아 이어 물은 질문이 아직 없어요"
      );
      addStat("이어 물은 질문", `${chainInfo.followUps}번`, `내가 질문한 차례 ${chainInfo.questionTurns}번 중`);
    } else if (chainInfo) {
      addStat(
        "내 설명이 파고들어진 깊이",
        chainInfo.longest ? `${chainInfo.longest.length}단계` : "없음",
        chainInfo.longest ? "평가자가 내 답을 받아 이어 물은 가장 긴 연쇄" : "내 답을 받아 이어 물은 질문은 없었어요"
      );
      addStat("내가 한 질문", `${myQuestions}번`, "피평가자도 되물으며 대화를 넓힐 수 있어요");
    }
    const other = myRole === "평가자" ? "피평가자" : "평가자";
    addStat(
      myRole === "평가자" ? "상대가 말한 비중" : "내가 말한 비중",
      pct(metrics.speakerShare[myRole === "평가자" ? other : myRole]),
      myRole === "평가자" ? "평가자는 상대가 말할 공간을 열어 주는 역할이에요" : "글자 수 기준"
    );
    el.reflectionBody.appendChild(stats);

    // 대화 지도
    const scenes = coaching?.scenes || [];
    const mapBlock = makeEl("div", "refl-block");
    const head = makeEl("div", "refl-head");
    head.appendChild(makeEl("span", "refl-title", "대화 지도"));
    head.appendChild(makeEl("span", "help-text", "막대: 말한 구간 · 점: 질문"));
    mapBlock.appendChild(head);
    mapBlock.appendChild(
      renderConversationMap({
        timeline: metrics.timeline,
        chainRole: "평가자",
        chains: chainInfo?.chains || [],
        scenes,
        onPin: (i) => {
          const card = document.getElementById(`scene-${i}`);
          card?.scrollIntoView({ behavior: "smooth", block: "center" });
          card?.focus({ preventScroll: true });
        }
      })
    );
    el.reflectionBody.appendChild(mapBlock);

    // 다시 볼 장면
    if (scenes.length > 0) {
      const block = makeEl("div", "refl-block");
      const h = makeEl("div", "refl-head");
      h.appendChild(makeEl("span", "refl-title", `다시 볼 장면 (${myRole})`));
      h.appendChild(makeEl("span", "help-text", "모델이 고른 장면 · 인용은 대본에서 확인한 것만 남겼어요"));
      block.appendChild(h);
      const lineTime = (line) => {
        let best = null;
        for (const u of reflection.utterances || []) {
          if (Number.isFinite(u.firstLine) && u.firstLine <= line && (!best || u.firstLine > best.firstLine)) best = u;
        }
        return best && Number.isFinite(best.t) ? best.t : null;
      };
      block.appendChild(renderSceneCards(scenes, { lineTime }));
      el.reflectionBody.appendChild(block);
    } else if (reflection?.coaching) {
      el.reflectionBody.appendChild(makeEl("p", "help-text", `${myRole} 쪽에서 대본 근거가 분명한 장면을 찾지 못했어요.`));
    }

    el.reflectionBody.appendChild(
      makeShareBar(
        "발언 비중",
        [
          { label: "평가자", share: metrics.speakerShare.평가자, cls: SPEAKER_CLASS.평가자 },
          { label: "피평가자", share: metrics.speakerShare.피평가자, cls: SPEAKER_CLASS.피평가자 },
          { label: "화자 불명", share: metrics.speakerShare.불명, cls: SPEAKER_CLASS.불명 }
        ].filter((p) => p.label !== "화자 불명" || p.share > 0),
        `글자 수 기준 · 총 ${metrics.totalChars.toLocaleString("ko-KR")}자`
      )
    );
    if (metrics.relationLabeledChars > 0) {
      el.reflectionBody.appendChild(
        makeShareBar(
          "대화 성격",
          [
            { label: "미션 관련", share: metrics.relationShare["미션 관련"], cls: RELATION_CLASS["미션 관련"] },
            { label: "미션 밖 탐구", share: metrics.relationShare["미션 밖 탐구"], cls: RELATION_CLASS["미션 밖 탐구"] },
            { label: "잡담", share: metrics.relationShare.잡담, cls: RELATION_CLASS.잡담 }
          ],
          "글자 수 기준"
        )
      );
    }

    // 나머지 수치는 접어 둔다
    const more = makeEl("details", "refl-more");
    more.appendChild(makeEl("summary", "", "자세한 수치"));
    const moreStats = makeEl("div", "refl-stats");
    const addMore = (label, value, sub = "") => {
      const box = makeEl("div", "refl-stat");
      box.appendChild(makeEl("span", "refl-stat-label", label));
      box.appendChild(makeEl("strong", "refl-stat-value", value));
      if (sub) box.appendChild(makeEl("span", "help-text", sub));
      moreStats.appendChild(box);
    };
    const q = metrics.questionCount;
    addMore("질문", `${q.total}번`, `평가자 ${q.평가자} · 피평가자 ${q.피평가자}${q.불명 ? ` · 불명 ${q.불명}` : ""}`);
    addMore("주고받기", `${metrics.turnCount}번`, "화자가 바뀐 횟수");
    const run = metrics.longestRun;
    if (run) {
      const range = Number.isFinite(run.startT) && Number.isFinite(run.endT)
        ? ` · ${formatSeconds(run.startT)}–${formatSeconds(run.endT)}`
        : "";
      addMore("가장 길게 이어진 설명", `${run.speaker} 약 ${run.chars.toLocaleString("ko-KR")}자`, `말 묶음 ${run.utteranceCount}개${range}`);
    }
    more.appendChild(moreStats);
    el.reflectionBody.appendChild(more);
  }

  if (checklist.length > 0) {
    const block = makeEl("div", "refl-block");
    const head = makeEl("div", "refl-head");
    head.appendChild(makeEl("span", "refl-title", "체크 항목"));
    const coveredCount = checklist.filter((c) => c.covered === true).length;
    head.appendChild(makeEl("span", "help-text", `${checklist.length}개 중 ${coveredCount}개 다룸`));
    block.appendChild(head);
    const list = makeEl("ul", "checklist-result");
    for (const c of checklist) {
      const li = makeEl("li", "checklist-row");
      const badgeText = c.covered === true ? "다룸" : c.covered === false ? "안 다룸" : "확인 못 함";
      const badgeCls = c.covered === true ? "cov-yes" : c.covered === false ? "cov-no" : "cov-unknown";
      li.appendChild(makeEl("span", `cov-badge ${badgeCls}`, badgeText));
      const txt = makeEl("span", "checklist-item");
      txt.textContent = c.item;
      li.appendChild(txt);
      if (c.evidence) li.appendChild(makeEl("span", "help-text checklist-evidence", c.evidence));
      list.appendChild(li);
    }
    block.appendChild(list);
    el.reflectionBody.appendChild(block);
  }
}

export function renderResults(el, finalResult) {
  if (!finalResult) return;
  el.roleSpeakerA.textContent = finalResult.inferredRoles.speakerA || "-";
  el.roleSpeakerB.textContent = finalResult.inferredRoles.speakerB || "-";

  renderPointsList(el, finalResult);
  renderReflection(el, finalResult.reflection);

  el.reviewerDraftTextarea.value = finalResult.reviewerToRevieweeDraft || "";
  el.revieweeDraftTextarea.value = finalResult.revieweeToReviewerDraft || "";
  updateCharCount(el.reviewerDraftTextarea, el.reviewerCharCount);
  updateCharCount(el.revieweeDraftTextarea, el.revieweeCharCount);
}

export async function copyTextToClipboard(text, btn, originalLabel) {
  if (!text) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error("Clipboard API unavailable");
    }
  } catch {
    const temp = document.createElement("textarea");
    temp.value = text;
    temp.style.position = "fixed";
    temp.style.opacity = "0";
    document.body.appendChild(temp);
    temp.select();
    document.execCommand("copy");
    document.body.removeChild(temp);
  }

  btn.textContent = "복사됨";
  setTimeout(() => {
    btn.textContent = originalLabel;
  }, 1600);
}

export function drawIdleWaveform(canvas) {
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#f8fafc";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#cbd5e1";
  ctx.fillRect(12, canvas.height / 2 - 1, canvas.width - 24, 2);
}

export function startWaveform(canvas, stream, getRecordingState) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;

  const audioCtx = new AudioCtx();
  if (audioCtx.state === "suspended") {
    audioCtx.resume().catch(() => {});
  }
  const source = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 64;
  source.connect(analyser);

  const ctx = canvas.getContext("2d");
  const bufferLength = analyser.frequencyBinCount;
  const dataArray = new Uint8Array(bufferLength);
  let animFrameId = null;

  function draw() {
    animFrameId = requestAnimationFrame(draw);
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (getRecordingState() !== "recording") {
      ctx.fillStyle = "#cbd5e1";
      ctx.fillRect(12, canvas.height / 2 - 1, canvas.width - 24, 2);
      return;
    }

    analyser.getByteFrequencyData(dataArray);
    const barWidth = Math.max(4, (canvas.width - 24) / bufferLength - 4);
    let x = 12;
    for (let i = 0; i < bufferLength; i++) {
      const val = dataArray[i] / 255;
      const barHeight = Math.max(3, val * (canvas.height - 14));
      const y = (canvas.height - barHeight) / 2;
      ctx.fillStyle = val > 0.65 ? "#1d4ed8" : val > 0.25 ? "#3b82f6" : "#94a3b8";
      ctx.fillRect(x, y, barWidth, barHeight);
      x += barWidth + 4;
    }
  }
  draw();

  return () => {
    if (animFrameId) {
      cancelAnimationFrame(animFrameId);
      animFrameId = null;
    }
    audioCtx.close().catch(() => {});
    drawIdleWaveform(canvas);
  };
}

/** 상단 미션 선택에 기본·심화 미션을 묶어 채우고, 기억해 둔 미션을 고른다. */
export function renderMissionOptions(el, missions, selectedId = "") {
  const select = el.missionSelect;
  select.length = 1; // 첫 칸 "미션 고르기 (선택)"만 남긴다
  const groups = [
    ["기본", missions.filter((m) => m.id.startsWith("B"))],
    ["심화", missions.filter((m) => m.id.startsWith("A"))]
  ];
  for (const [title, list] of groups) {
    if (list.length === 0) continue;
    const group = document.createElement("optgroup");
    group.label = title;
    for (const m of list) group.append(new Option(`${m.id} · ${m.label}`, m.id));
    select.append(group);
  }
  select.value = missions.some((m) => m.id === selectedId) ? selectedId : "";
}
