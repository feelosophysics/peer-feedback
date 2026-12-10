import { DRAFT_CHAR_LIMIT, GATEWAY_MODEL_CATALOG, GEMINI_ANALYSIS_MODELS, GEMINI_TRANSCRIBE_MODELS } from "./constants.js";
import { formatSeconds } from "./metrics.js";
import { escapeHtml, formatBytes, nowTimeStr } from "./utils.js";

/** 화면의 id 달린 요소를 모두 { id: element }로 모은다. */
export function collectElements() {
  const el = {};
  for (const node of document.querySelectorAll("[id]")) el[node.id] = node;
  return el;
}

/** 지금 화면(home | recording | process | result)만 보이게 한다. */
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
  // Gemini 키는 요청 수를 아끼려고 미리 확인하지 않는다. 첫 요청에서 키가 틀렸으면 경고로 바꾼다.
  if (provider === "gemini" && check === "fail") problem = problem || "Gemini 키 확인 필요 · 연결 설정";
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
      row.appendChild(button("btn-secondary btn-sm", "이 녹음 정리하기", () => handlers.onTranscribe(rec)));
    }
    const ext = (handlers.fileNameOf ? handlers.fileNameOf(rec) : "").split(".").pop() || "webm";
    const parts = rec.segmentCount > 1 ? ` 파일 ${rec.segmentCount}개` : "";
    const down = button("btn-secondary btn-sm", `내려받기(.${ext}${parts})`, () => handlers.onDownload?.(rec));
    down.title = handlers.fileNameOf ? handlers.fileNameOf(rec) : "";
    row.appendChild(down);
    row.appendChild(button("btn-danger-outline btn-sm", "삭제", () => handlers.onDelete?.(rec)));
    container.appendChild(row);
  }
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
    ? `자동: 최신 모델부터 (${GEMINI_TRANSCRIBE_MODELS[0]} → …)`
    : "자동 (가볍고 빠른 모델 우선)";
  el.modelSelect.appendChild(autoOpt);

  const catalog = provider === "gemini"
    ? [...new Set([...GEMINI_TRANSCRIBE_MODELS, ...GEMINI_ANALYSIS_MODELS])].map((id) => ({ id, label: id }))
    : GATEWAY_MODEL_CATALOG;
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

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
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
