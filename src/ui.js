import { DRAFT_CHAR_LIMIT } from "./constants.js";
import { formatSeconds } from "./metrics.js";
import { escapeHtml, formatBytes, nowTimeStr } from "./utils.js";

/** 화면의 id 달린 요소를 모두 { id: element }로 모은다. */
export function collectElements() {
  const el = {};
  for (const node of document.querySelectorAll("[id]")) el[node.id] = node;
  return el;
}

/** 지금 화면(home | recording | process | result)만 보이게 한다. data-screen에 여럿을 적으면 그 화면들에서 모두 보인다. */
export function showScreen(screen) {
  for (const node of document.querySelectorAll("[data-screen]")) {
    node.classList.toggle("hidden", !node.dataset.screen.split(" ").includes(screen));
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/** 머리글의 연결 칩. connected: 키가 있음, check: "fail"이면 첫 요청에서 키가 틀렸다고 확인됨 */
export function renderConnectionChip(el, { connected, check = "" }) {
  // Gemini 키는 요청 수를 아끼려고 미리 확인하지 않는다. 첫 요청에서 키가 틀렸으면 경고로 바꾼다.
  if (connected && check === "fail") {
    el.connectionChip.textContent = "Gemini API 키 확인 필요";
    el.connectionChip.className = "conn-chip warn";
    return;
  }
  el.connectionChip.textContent = connected ? "Gemini API 키 연결됨" : "Gemini API 키 없음 · 연결하기";
  el.connectionChip.className = connected ? "conn-chip ok" : "conn-chip";
}

/** 진행 중 표시. text가 비면 숨긴다. */
export function renderBusy(el, text) {
  el.busyBox.classList.toggle("hidden", !text);
  el.busyText.textContent = text || "";
}

function recordingLabel(rec) {
  const started = new Date(rec.startedAt || Date.now());
  const when = `${started.toLocaleDateString("ko-KR")} ${started.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })}`;
  const dur = rec.durationSec > 0 ? ` · 약 ${formatSeconds(rec.durationSec)}` : "";
  return `이번 녹음 ${when}${dur} · ${formatBytes(rec.size)}`;
}

/**
 * 지금 대화의 녹음을 내려받기 버튼과 함께 그린다(받아적기가 실패했을 때만 부른다).
 * recordings: summarizeKeptChunks 결과 · handlers: { onDownload(rec), fileNameOf(rec) }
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
    const ext = (handlers.fileNameOf ? handlers.fileNameOf(rec) : "").split(".").pop() || "webm";
    const parts = rec.segmentCount > 1 ? ` 파일 ${rec.segmentCount}개` : "";
    const down = button("btn-secondary btn-sm", `내려받기(.${ext}${parts})`, () => handlers.onDownload?.(rec));
    down.title = handlers.fileNameOf ? handlers.fileNameOf(rec) : "";
    row.appendChild(down);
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

export function updateStatusBadge(el, mode, text) {
  el.recStatusBadge.className = `status-badge ${mode}`;
  if (mode === "recording" || mode === "paused") {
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
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#e5e8eb";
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
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (getRecordingState() !== "recording") {
      ctx.fillStyle = "#e5e8eb";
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
      ctx.fillStyle = val > 0.25 ? "#3182f6" : "#b0d0fc";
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

/** 미션 고르는 칸(처음 화면·미션 시트)에 도구·심화 과정 미션을 묶어 채우고, 기억해 둔 미션을 고른다. */
export function renderMissionOptions(select, missions, selectedId = "") {
  // 첫 칸 "골라 주세요"만 남긴다. length = 1은 option만 지우고 빈 optgroup을 남겨, 시트를 열 때마다 '도구'·'심화' 제목이 쌓였다.
  select.replaceChildren(select.options[0]);
  const groups = [
    ["도구", missions.filter((m) => m.id.startsWith("B"))],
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
