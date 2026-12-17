// 화면 흐름: 처음(home) → 녹음 중(recording) → 정리 중(process) → 결과(result: 초안 / 대화 돌아보기 / 대본 탭)
// - 녹음은 약 14분짜리 조각 파일로 보관함(recordings.js)에 남고, 조각마다 받아적기 전용 모델(gemini-transcribe-1)이 화자를 구분해 받아적는다.
// - 녹음하는 동안 닫힌 조각은 바로 받아적어 두고(미리 받아적기), 녹음을 끝내면 남은 조각만 받아적는다.
// - 받아적은 대본은 초안·분석을 기다리지 않고 처리 화면에 바로 보인다.
// - 조각 대본을 하나로 이은 뒤 한 번의 호출로 초안 두 개(화자 기준)와 두 사람의 말하기 관찰을 받는다.
// - 키가 없으면 Chrome 음성인식으로 받아적고, 결과는 화자 구분 없는 대본과 웹 LLM용 메시지다.
// - 여러 사람이 쓰는 PC라 대화 데이터는 한 번에 하나만 두고, 파기 버튼이나 보관 기한(data-lease.js)으로 지운다.
// - 탭 전환·역할 바꾸기·'나는' 고르기는 모델을 부르지 않고 브라우저에서 다시 그린다.
import { GEMINI_DEFAULT_BASE_URL, TRANSCRIBE_CONCURRENCY } from "./constants.js";
import { estimateCallCount, swapSectionLabels } from "./chunking.js";
import { buildAnalysis, swapRoles } from "./habits.js";
import {
  analyzeConversation,
  assembleTranscript,
  numberedTranscriptOf,
  reconcileSegmentResults,
  transcribeSegments,
  transcriptToText
} from "./pipeline.js";
import { buildRefinePrompt, buildWebLlmPrompt } from "./prompts.js";
import { formatDuration, generateId, normalizeDrafts, parseModelJson } from "./utils.js";
import {
  clearLegacyLocalKeys,
  clearSessionBackup,
  loadMissionPref,
  loadMyRolePref,
  loadSessionBackup,
  openDb,
  recordingFileName,
  saveMissionPref,
  saveMyRolePref,
  saveSessionBackup
} from "./storage.js";
import { MISSIONS, findMission } from "./missions.js";
import { canTranscribeAudio, generateJson, modelSkipMemory, transcribeSegment, transcribeSegmentEarly } from "./llm.js";
import { addTimingNote, createTiming, markPhase, summarizeTiming, timingToText } from "./timing.js";
import { renderTimingCard } from "./timing-view.js";
import { createRecordingStore } from "./recordings.js";
import { createRecorder } from "./recorder.js";
import { createQrKeySession } from "./qr-key.js";
import { createQrKeyController } from "./qr-key-ui.js";
import { createDataLease } from "./data-lease.js";
import { createTabAlert } from "./tab-alert.js";
import { partialDraftTexts } from "./gemini-race.js";
import { setupChangelog } from "./changelog-view.js";
import { renderReflectionView, renderSegmentList, renderTranscriptView } from "./reflection-view.js";
import {
  addAuditLog,
  appendLiveLine,
  collectElements,
  copyTextToClipboard,
  drawIdleWaveform,
  renderBusy,
  renderConnectionChip,
  renderKeptRecordings,
  renderMissionOptions,
  setSpeechBadge,
  showError,
  showScreen,
  updateCharCount,
  updateStatusBadge
} from "./ui.js";

const el = collectElements();
const LEASE_TICK_MS = 15 * 1000;
const ACTIVITY_THROTTLE_MS = 10 * 1000;

const state = {
  screen: "home",
  tab: "drafts", // 결과 화면 탭: drafts | reflection | transcript
  db: null,
  myRole: loadMyRolePref(), // 대화 돌아보기의 '나는 평가자/피평가자'
  connectionCheck: "", // "" 모름 | fail 키가 틀렸다고 확인됨
  speechLines: [], // 녹음 중 Chrome 받아적기가 확정한 줄(화자 표시 없음). 키가 없을 때만 쓴다.
  // 이번 대화의 정리 작업. 새로고침해도 이어 가도록 localStorage에 남긴다.
  // { id, recId, startedAt, durationSec, missionId, speechText, segments: [조각 결과], result, recording, interrupted }
  // recording: 녹음 중에 만든 작업(녹음을 끝내면 false). interrupted: 녹음 중 탭이 닫혀 녹음이 중간에 끊김.
  // result: 초안·분석 결과, 키 없이 녹음했으면 { speechOnly: true }
  job: null,
  // 녹음 중 미리 받아적기: { jobId, controller, accepting, results: Map(조각 index → Promise) }
  // accepting이 false가 되면(녹음 끝·파기) 늦게 온 결과를 작업에 쓰지 않고, 녹음 뒤 받아적기가 results를 기다려 넘겨받는다.
  early: null,
  stoppedAt: null, // 녹음을 끝낸 시각(performance.now). 결과까지 걸린 시간을 남기는 데 쓴다.
  transcript: null, // { entries, sections, unlabeled }
  view: null, // { analysis, roles } 결과 화면 계산 값
  busy: null, // { controller } 진행 중인 모델 호출
  afterSettings: null, // 키 연결 창을 닫은 뒤 이어서 할 일
  lastActivity: 0
};

const log = (msg, level) => addAuditLog(el, msg, level);
const store = createRecordingStore({ getDb: () => state.db });
const lease = createDataLease({ storage: window.localStorage });
// 다른 탭에서 기다리는 사람에게 완료·멈춤을 탭 제목과 아이콘으로 알린다.
const tabAlert = createTabAlert({ doc: document, iconLink: document.getElementById("appIcon") });

// ── 미션 ──
/** 처음 화면에서 고른 미션(범용 용어·범위). 고르지 않았으면 null. */
function selectedMission() {
  return findMission(el.missionSelect.value);
}

/** 이 대화를 시작할 때 고른 미션 */
function jobMission() {
  return findMission(state.job?.missionId || "") || null;
}

/** 녹음 중에는 미션을 바꾸지 못하게 한다(조각마다 다른 용어로 받아적지 않게). */
function setMissionLocked(locked) {
  el.missionSelect.disabled = locked;
}

// ── 화면 ──
function goTo(screen) {
  state.screen = screen;
  showScreen(screen);
}

// ── 키 연결 ──
// 키는 QR로 받든 붙여넣든 이 탭(sessionStorage)에만 두고 같은 기한으로 지운다.
function hasKey() {
  return qrKey.isActive();
}

/** 모델을 부를 때 쓰는 설정. 키를 쓸 때마다 키의 미사용 기한을 미룬다. */
function getConfig() {
  return { baseUrl: GEMINI_DEFAULT_BASE_URL, apiKey: qrKey.useKey() };
}

function syncConnectionUi() {
  const connected = hasKey();
  renderConnectionChip(el, { connected, check: state.connectionCheck });
  el.heroSub.textContent = connected
    ? "끝나면 초안 두 개와 대화 돌아보기까지 자동으로 나와요."
    : "키가 없어도 녹음하면 대본을 받아 웹 LLM에서 초안을 쓸 수 있어요. 키를 연결하면 화자까지 나눠 초안과 돌아보기를 바로 만들어요.";
  el.consentNote.textContent = connected
    ? "녹음 전에 상대에게 알리고 동의를 받아 주세요. 녹음은 약 14분마다 Google(Gemini)로 보내 받아적어요. 한 번 보낸 부분은 지워도 되돌릴 수 없어요."
    : "녹음 전에 상대에게 알리고 동의를 받아 주세요. 키가 없어 녹음하는 동안 음성이 Google 음성인식 서버로 가서 받아적혀요(Chrome 기능). 화자는 구분하지 않아요.";
}

function resetConnectionState() {
  state.connectionCheck = "";
  syncConnectionUi();
}

/** 키 연결 창을 연다. reason을 주면 맨 위에 왜 열렸는지 보여 주고, 닫을 때 키가 있으면 after를 이어 한다. */
function openSettings(reason = "", after = null) {
  el.settingsReason.textContent = reason;
  el.settingsReason.classList.toggle("hidden", !reason);
  el.keyPasteBox.classList.add("hidden");
  el.qrKeyStatus.textContent = "";
  state.afterSettings = after;
  if (!el.settingsDialog.open) el.settingsDialog.showModal();
}

const qrKey = createQrKeyController({
  el,
  session: createQrKeySession({ storage: window.sessionStorage }),
  isRecording: () => recorder.isActive(),
  onLog: (msg, level) => log(msg, level),
  onApply: (rec, { restored }) => {
    // 다른 키(다른 프로젝트)는 한도가 따로라 건너뛰던 모델 기억을 지운다.
    if (!restored) modelSkipMemory()?.clear();
    el.apiKeyInput.value = "";
    resetConnectionState();
  },
  onEnd: (reason) => {
    resetConnectionState();
    // 키가 기한으로 지워지면 대화 데이터도 함께 지운다(쓰는 중이면 그 일이 끝난 뒤 보관 기한이 처리).
    if (reason === "expired" && !isWorking()) expireData("키 보관 시간이 지나");
  }
});

// ── 녹음 ──
const recorder = createRecorder({
  store,
  // 키가 없을 때만 Chrome 받아적기를 켠다: 그때는 이것이 유일한 대본이다.
  speechEnabled: () => !hasKey(),
  waveformCanvas: el.waveformCanvas,
  onLog: (msg, level) => log(msg, level),
  onTick: (sec) => {
    el.timerDisplay.textContent = formatDuration(sec);
  },
  onLine: (txt) => {
    state.speechLines.push(txt);
    appendLiveLine(el, txt);
    // 탭이 닫혀도 남도록 받아적는 대로 저장한다.
    if (state.job?.recording) {
      state.job.speechText = state.speechLines.join("\n");
      persistJob();
    }
  },
  onInterim: (interim) => {
    el.speechInterimLine.textContent = interim ? `인식 중: ${interim}` : "";
  },
  onSpeechStatus: (mode, text) => setSpeechBadge(el, mode, text),
  onSegmentComplete: (seg) => transcribeEarly(seg)
});

function isWorking() {
  return recorder.isActive() || Boolean(state.busy);
}

/** 이 브라우저에 지난 대화 데이터(정리 작업·녹음)가 있는가 */
async function hasLeftoverData() {
  if (loadSessionBackup()) return true;
  return (await store.list()).length > 0;
}

async function startRecording() {
  showError(el, "");
  if (state.busy) return;
  // 대화 데이터는 하나만 둔다: 새로 녹음하면 지난 대화를 지운다.
  if (await hasLeftoverData()) {
    if (!window.confirm("지난 대화 데이터(녹음·대본·초안)를 지우고 새로 녹음할까요? 되돌릴 수 없어요.")) return;
    await discardConversation();
  }
  resetSession();
  const speech = !hasKey();
  el.liveBox.classList.toggle("hidden", !speech);
  try {
    await recorder.start();
  } catch (err) {
    showError(el, `마이크를 켜지 못했어요: ${err.message}\n주소창 왼쪽 아이콘에서 마이크 권한을 확인해 주세요.`);
    log(`마이크 시작 실패: ${err.message}`, "err");
    return;
  }
  lease.start();
  // 작업은 녹음을 시작할 때 만든다: 미션을 고정하고, 녹음 중 미리 받아적은 조각을 담는다.
  startJob({ recId: recorder.activeRecId(), startedAt: recorder.activeStartedAt() || Date.now(), durationSec: 0, recording: true });
  // 녹음 중 미리 받아적기도 기록하도록 지금 만들고, 기다림의 시작(origin)은 녹음을 끝낼 때 적는다.
  state.job.timing = createTiming({ origin: null, originLabel: "녹음 끝" });
  state.early = { jobId: state.job.id, controller: new AbortController(), accepting: true, results: new Map() };
  setMissionLocked(true);
  renderEarlyStatus();
  el.timerDisplay.textContent = formatDuration(0);
  el.btnPauseRec.textContent = "일시정지";
  updateStatusBadge(el, "recording", "녹음 중");
  el.resumeBanner.classList.add("hidden");
  goTo("recording");
}

function togglePause() {
  if (recorder.status() === "recording") {
    recorder.pause();
    el.btnPauseRec.textContent = "이어서 녹음";
    updateStatusBadge(el, "paused", "일시정지");
  } else if (recorder.status() === "paused") {
    recorder.resume();
    el.btnPauseRec.textContent = "일시정지";
    updateStatusBadge(el, "recording", "녹음 중");
  }
}

async function stopRecording() {
  el.btnStopRec.disabled = true;
  // 이제부터 미리 받아적은 결과는 녹음 뒤 받아적기가 넘겨받는다(같은 조각을 두 번 보내지 않게).
  if (state.early) state.early.accepting = false;
  try {
    const rec = await recorder.stop();
    // 작업에 미션을 고정해 두었으므로 녹음이 끝나면 바로 풀어 준다.
    setMissionLocked(false);
    el.speechInterimLine.textContent = "";
    if (!rec) {
      showError(el, "녹음 파일을 만들지 못했어요.");
      goTo("home");
      return;
    }
    lease.markEnded();
    state.stoppedAt = performance.now();
    log(`녹음 끝 (${formatDuration(rec.durationSec)} · 조각 ${rec.segmentCount}개)`, "ok");
    const job = state.job;
    if (job && job.recId === rec.recId) {
      Object.assign(job, { durationSec: rec.durationSec, speechText: state.speechLines.join("\n"), recording: false });
      if (job.timing) job.timing.origin = Date.now();
      persistJob();
    } else {
      startJob({ recId: rec.recId, startedAt: rec.startedAt, durationSec: rec.durationSec });
    }
    await processJob();
  } finally {
    el.btnStopRec.disabled = false;
  }
}

// ── 녹음 중 미리 받아적기 ──
/** 작업의 조각 결과 하나를 넣거나 바꾼다(조각 순서 유지). */
function upsertSegment(job, rec) {
  const others = job.segments.filter((r) => r.index !== rec.index);
  job.segments = [...others, rec].sort((a, b) => a.index - b.index);
}

/**
 * 녹음 중에 닫힌 조각 하나를 받아적기 전용 모델로 바로 받아적는다. 녹음은 멈추지 않는다.
 * 실패한 조각은 녹음을 끝낸 뒤 원래 경로(일반 모델 대체 포함)로 다시 받아적는다.
 */
function transcribeEarly({ recId, index, startSec, blob }) {
  const job = state.job;
  const early = state.early;
  if (!early?.accepting || !job || job.id !== early.jobId || job.recId !== recId) return;
  if (!hasKey()) {
    renderEarlyStatus();
    return;
  }
  const config = getConfig();
  upsertSegment(job, { index, startSec, state: "working" });
  persistJob();
  renderEarlyStatus();
  const t0 = performance.now();
  const promise = transcribeSegmentEarly({
    config,
    blob,
    mission: jobMission(),
    signal: early.controller.signal,
    onLog: (msg, level) => log(`[미리 받아적기] ${msg}`, level),
    onModelUsed: () => {},
    onTiming: (e) => recordTiming(job, { ...e, phase: "early", segment: index })
  });
  early.results.set(index, promise);
  // 아직 녹음 중이고 같은 작업일 때만 결과를 쓴다. 녹음을 끝낸 뒤 온 결과는 녹음 뒤 받아적기가 results에서 넘겨받는다.
  const stillMine = () => early.accepting && state.early === early && state.job === job;
  promise.then(
    (res) => {
      log(`조각 ${index + 1} 미리 받아적음 · ${secondsSince(t0)}초 (${res.modelId})`, "ok");
      if (!stillMine()) return;
      upsertSegment(job, { index, startSec, state: "done", modelId: res.modelId, text: res.text, entries: res.entries });
      persistJob();
      renderEarlyStatus();
    },
    (err) => {
      if (err.name === "AbortError") return;
      log(`조각 ${index + 1} 미리 받아적기 실패 · ${secondsSince(t0)}초: ${err.message}`, "warn");
      if (!stillMine()) return;
      upsertSegment(job, { index, startSec, state: "failed", error: err.message });
      persistJob();
      renderEarlyStatus();
    }
  );
}

/** 이 작업의 미리 받아적기 결과(녹음 뒤 받아적기에 넘김). 다른 작업이면 null */
function earlyResultsFor(job) {
  return state.early && state.early.jobId === job.id ? state.early.results : null;
}

function stopEarly() {
  state.early?.controller.abort();
  state.early = null;
}

/** 녹음 화면의 미리 받아적기 상태 한 줄 */
function renderEarlyStatus() {
  const job = state.job;
  if (!job?.recording) return;
  if (!hasKey()) {
    el.earlyStatus.textContent = "키가 없어 Chrome 음성인식으로 받아적고 있어요. 받아적은 글은 아래에 쌓여요.";
    return;
  }
  const count = (st) => job.segments.filter((r) => r.state === st).length;
  const done = count("done");
  const working = count("working");
  const failed = count("failed");
  if (done + working + failed === 0) {
    el.earlyStatus.textContent = "약 14분마다 지난 부분을 미리 받아적어 둬요. 끝내면 마지막 부분만 남아요.";
    return;
  }
  const parts = [];
  if (done) parts.push(`${done}개 받아적음`);
  if (working) parts.push(`${working}개 받아적는 중`);
  if (failed) parts.push(`${failed}개는 녹음 뒤 다시`);
  el.earlyStatus.textContent = `미리 받아적기: 조각 ${parts.join(" · ")}`;
}

function secondsSince(t0) {
  return Math.round((performance.now() - t0) / 1000);
}

/** 화면과 메모리의 지난 대화 상태를 비운다(저장된 녹음은 discardConversation이 지운다). */
function resetSession() {
  stopEarly();
  state.stoppedAt = null;
  state.speechLines = [];
  state.job = null;
  state.transcript = null;
  state.view = null;
  el.liveTranscript.innerHTML = "";
  el.speechInterimLine.textContent = "";
  el.resultModelNote.textContent = "";
  el.refineInput.value = "";
  el.earlyStatus.textContent = "";
  el.currentRecordingBox.innerHTML = "";
  renderTranscriptView(el.processTranscriptBox, { entries: [] });
  el.processTranscriptCard.classList.add("hidden");
  clearSessionBackup();
  showError(el, "");
}

// ── 정리 작업 ──
function startJob({ recId, startedAt, durationSec, recording = false }) {
  el.resumeBanner.classList.add("hidden");
  state.job = {
    id: generateId("conv"),
    recId,
    startedAt,
    durationSec,
    missionId: selectedMission()?.id || "",
    speechText: state.speechLines.join("\n"),
    segments: [],
    result: null,
    recording
  };
  persistJob();
}

/** 정리 작업을 남긴다. 녹음 파일(Blob)은 보관함에 따로 있으므로 글만 남긴다. */
function persistJob() {
  const j = state.job;
  if (!j) return;
  saveSessionBackup({
    ...j,
    segments: j.segments.map(({ index, startSec, state: st, modelId, text, entries, error }) => ({ index, startSec, state: st, modelId, text, entries, error })),
    transcript: state.transcript
  });
}

// ── 모델 호출 공통: 진행 표시와 취소 ──
async function runBusy(label, task) {
  if (state.busy) return undefined;
  const controller = new AbortController();
  state.busy = { controller };
  renderBusy(el, label, { cancellable: true });
  showError(el, "");
  try {
    return await task(controller.signal);
  } catch (err) {
    if (err.name === "AbortError") {
      log("요청을 취소했어요.", "info");
      return undefined;
    }
    throw err;
  } finally {
    state.busy = null;
    renderBusy(el, "");
  }
}

function setBusyText(text) {
  if (state.busy) el.busyText.textContent = text;
}

/** 모델 호출 공통 훅. tag({ phase, segment })를 주면 그 호출의 시간을 이 작업의 기록에 남긴다. */
function llmHooks(signal, tag = null) {
  const job = state.job;
  return {
    signal,
    onLog: (msg, level) => {
      log(msg, level);
      if (level === "info" || level === "warn") setBusyText(msg);
    },
    onModelUsed: () => {},
    onTiming: tag ? (e) => recordTiming(job, { ...e, ...tag }) : null
  };
}

// ── 처리에 걸린 시간 ──
/** 그 작업이 아직 지금 작업일 때만 사건을 남긴다(파기·새 대화 뒤 늦게 온 기록은 버림). */
function recordTiming(job, event) {
  if (state.job !== job || !job?.timing) return;
  job.timing.events.push(event);
}

/** 정리를 시작할 때 기록을 준비한다. 녹음 중에 끊긴 대화면 정리를 시작한 때부터 잰다. */
function ensureTiming(job) {
  if (!job.timing) job.timing = createTiming({ origin: Date.now(), originLabel: "정리 시작" });
  else if (!Number.isFinite(job.timing.origin)) {
    job.timing.origin = Date.now();
    job.timing.originLabel = "정리 시작";
  }
  return job.timing;
}

function currentTimingSummary() {
  return summarizeTiming(state.job?.timing);
}

/** 결과 화면과 처리 화면의 '처리에 걸린 시간' 카드를 그린다. 처리 화면 카드는 멈췄을 때(showOnProcess)만 보인다. */
function renderTiming({ showOnProcess = false } = {}) {
  const summary = currentTimingSummary();
  renderTimingCard({ headlineEl: el.timingHeadline, body: el.timingBody, summary });
  renderTimingCard({ headlineEl: el.processTimingHeadline, body: el.processTimingBody, summary });
  el.processTimingCard.classList.toggle("hidden", !(showOnProcess && summary));
}

async function copyTiming(btn) {
  const text = timingToText(currentTimingSummary());
  if (!text) return;
  await copyTextToClipboard(text, btn, btn.textContent);
  log(`처리 시간 요약 복사 (${text.length}자)`, "ok");
}

function noteKeyProblem(err) {
  if (/키가 올바르지 않습니다|API 권한이 없습니다/.test(err.message)) {
    state.connectionCheck = "fail";
    syncConnectionUi();
  }
}

/** 처리 화면의 버튼들. 지금 할 수 있는 다음 행동만 보인다. */
function showProcessActions({ retryFailed = false, continuePartial = false, retryAnalysis = false, settings = false, webLlm = false } = {}) {
  el.btnRetryFailed.classList.toggle("hidden", !retryFailed);
  el.btnContinuePartial.classList.toggle("hidden", !continuePartial);
  el.btnRetryAnalysis.classList.toggle("hidden", !retryAnalysis);
  el.btnHintSettings.classList.toggle("hidden", !settings);
  el.processActions.classList.toggle("hidden", !(retryFailed || continuePartial || retryAnalysis || settings));
  el.webLlmFallback.classList.toggle("hidden", !webLlm);
}

function renderProcessSummary(segmentCount, earlyDone = 0) {
  const calls = estimateCallCount(segmentCount);
  const minutes = Math.max(1, Math.round((state.job?.durationSec || 0) / 60));
  const early = earlyDone > 0 ? ` 녹음 중에 조각 ${earlyDone}개를 미리 받아적었어요.` : "";
  const cut = state.job?.interrupted ? " 녹음이 중간에 끊겨 남은 부분까지만 정리해요." : "";
  el.processSummary.textContent =
    `녹음 약 ${minutes}분 · 조각 ${segmentCount}개 · 모델 호출 약 ${calls}번(받아적기 ${segmentCount} + 초안·분석 1).${early}${cut} ` +
    "대본이 나오면 초안을 기다리지 않고 먼저 볼 수 있어요.";
}

/** 지금까지 받아적은 대본: 초안·분석에 넘긴 대본이 있으면 그것, 없으면 끝난 조각을 이은 것. 없으면 null */
function currentTranscript() {
  if (state.transcript) return state.transcript;
  const job = state.job;
  if (!job?.segments.some((r) => r.state === "done")) return null;
  return { ...assembleTranscript(job.segments), unlabeled: false };
}

/** 처리 화면의 대본: 조각을 받아적을 때마다 채운다(초안·분석을 기다리지 않음). */
function renderProcessTranscript() {
  const t = currentTranscript();
  el.processTranscriptCard.classList.toggle("hidden", !t);
  if (!t) return;
  const segs = state.job?.segments || [];
  const done = segs.filter((r) => r.state === "done").length;
  el.processTranscriptMeta.textContent = t.unlabeled
    ? `Chrome 음성인식 · ${t.entries.length}줄`
    : `조각 ${segs.length}개 중 ${done}개 · ${t.entries.length}줄`;
  renderTranscriptView(el.processTranscriptBox, { entries: t.entries, sections: t.sections });
}

/** 대본을 복사·내려받기용 글로. 없으면 "" */
function transcriptTextNow() {
  const t = currentTranscript();
  return t?.entries.length ? transcriptToText({ entries: t.entries, sections: t.sections, startedAt: state.job?.startedAt }) : "";
}

async function copyTranscript(btn) {
  const text = transcriptTextNow();
  if (!text) return;
  await copyTextToClipboard(text, btn, btn.textContent);
  log(`대본 복사 (${text.length}자)`, "ok");
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function downloadTranscript() {
  const text = transcriptTextNow();
  if (!text) return;
  const d = new Date(state.job?.startedAt || Date.now());
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  const name = `conversation-transcript_${stamp}.txt`;
  downloadBlob(new Blob([text], { type: "text/plain;charset=utf-8" }), name);
  log(`대본 내려받기: ${name}`, "ok");
}

function setAnalysisStep(text, cls = "") {
  el.analysisStep.textContent = text ? `초안·분석: ${text}` : "";
  el.analysisStep.className = `seg-item ${cls}`;
}

/** 받아적기가 막혔을 때 지금 녹음을 파일로 받아 둘 수 있게 보여 준다. */
async function showCurrentRecordingDownload(show) {
  const job = state.job;
  const list = show && job ? (await store.list()).filter((r) => r.recId === job.recId) : [];
  renderKeptRecordings(el.currentRecordingBox, list, {
    onDownload: downloadRecording,
    fileNameOf: (rec) => recordingFileName(rec.startedAt, rec.mime)
  });
}

/** 녹음을 조각별로 받아적고, 다 되면 초안·분석으로 넘어간다. 이미 받아적은 조각은 다시 부르지 않는다. */
async function processJob({ allowMissing = false } = {}) {
  const job = state.job;
  if (!job) return;
  goTo("process");
  showError(el, "");
  showProcessActions();
  el.processTimingCard.classList.add("hidden");
  el.processSummary.textContent = "";
  await showCurrentRecordingDownload(false);

  if (!hasKey()) {
    // 키 없이 녹음했으면 Chrome 받아적기 글이 결과다.
    renderSegmentList(el.segmentList, []);
    setAnalysisStep("");
    if (job.speechText) {
      showSpeechOnlyResult();
      return;
    }
    el.processSummary.textContent = "받아적은 글이 없어요. Chrome 음성인식이 꺼져 있었거나 소리를 알아듣지 못했을 수 있어요.";
    showProcessActions({ settings: true });
    return;
  }

  const segments = (await store.loadSegments(job.recId)).map((s) => ({ index: s.segment, startSec: s.startSec, blob: s.blob }));
  if (segments.length === 0) {
    showError(el, "이 브라우저에서 녹음을 찾지 못했어요. 이미 지워졌을 수 있어요.");
    tabAlert.notify("attention");
    return;
  }
  // 녹음을 끝낸 뒤에야 생긴 조각(마지막 조각)과 끊긴 조각도 받아적도록 보관함의 조각 목록과 맞춘다.
  job.segments = reconcileSegmentResults(job.segments, segments);
  renderProcessSummary(segments.length, job.segments.filter((r) => r.state === "done").length);
  renderSegmentList(el.segmentList, job.segments);
  setAnalysisStep("받아적기가 끝나면 시작해요");

  const todo = job.segments.filter((r) => r.state !== "done").length;
  // 받아적을 조각이 남았으면 지난번에 이은 대본은 낡았다: 조각에서 다시 이어 보여 준다.
  if (todo > 0) state.transcript = null;
  renderProcessTranscript();
  const timing = ensureTiming(job);
  if (todo > 0 && !allowMissing) {
    const t0 = performance.now();
    markPhase(timing, "transcribe", "start");
    try {
      await runBusy(`조각 ${todo}개를 받아적는 중… 조각마다 20초–1분쯤 걸려요`, async (signal) => {
        job.segments = await transcribeSegments({
          segments,
          results: job.segments,
          signal,
          concurrency: TRANSCRIBE_CONCURRENCY,
          early: earlyResultsFor(job),
          transcribe: async ({ blob, previousLines, overlapSec, index }) => {
            const t1 = performance.now();
            const res = await transcribeSegment({
              config: getConfig(),
              blob,
              mission: jobMission(),
              previousLines,
              overlapSec,
              ...llmHooks(signal, { phase: "transcribe", segment: index })
            });
            log(`조각 ${index + 1} 받아적기 · ${secondsSince(t1)}초 (${res.modelId})`, "info");
            return res;
          },
          onProgress: (results) => {
            // 조각을 동시에 받아적으므로, 다른 작업으로 바뀐 뒤 늦게 끝난 조각은 화면에 쓰지 않는다.
            if (state.job !== job) return;
            job.segments = results;
            renderSegmentList(el.segmentList, results);
            renderProcessTranscript();
            persistJob();
            const doneCount = results.filter((r) => r.state === "done").length;
            setBusyText(`조각 ${segments.length}개 중 ${doneCount}개 받아적음…`);
          }
        });
      });
    } catch (err) {
      noteKeyProblem(err);
      showError(el, `받아적기에 실패했어요: ${err.message}`);
      log(`받아적기 실패: ${err.message}`, "err");
    }
    if (state.job !== job) return;
    markPhase(timing, "transcribe", "end");
    persistJob();
    log(`받아적기 단계 · ${secondsSince(t0)}초 (조각 ${todo}개)`, "info");
    for (const r of job.segments) {
      if (r.state === "failed") {
        noteKeyProblem(new Error(r.error));
        log(`조각 ${r.index + 1} 받아적기 실패: ${r.error}`, "err");
      }
    }
  }

  const done = job.segments.filter((r) => r.state === "done").length;
  const failed = job.segments.length - done;
  if (failed > 0 && !allowMissing) {
    setAnalysisStep("빠진 조각이 있어 멈췄어요", "is-failed");
    if (done === 0) showError(el, "녹음을 받아적지 못했어요. 녹음은 이 브라우저에 그대로 있으니 잠시 뒤 다시 시도할 수 있어요.");
    showProcessActions({ retryFailed: true, continuePartial: done > 0 });
    tabAlert.notify("attention");
    await showCurrentRecordingDownload(true);
    renderTiming({ showOnProcess: true });
    return;
  }
  await runAnalysis();
}

/** 조각 대본을 이어 초안·분석을 받는다(호출 1번, 응답이 잘리면 관찰만 1번 더). */
async function runAnalysis() {
  const job = state.job;
  if (!job.segments.some((r) => r.state === "done")) return;
  state.transcript = { ...assembleTranscript(job.segments), unlabeled: false };
  renderProcessTranscript();
  await analyzeAndShow();
}

async function analyzeAndShow() {
  const job = state.job;
  const { entries, unlabeled } = state.transcript;
  showProcessActions();
  setAnalysisStep(`대본 ${entries.length}줄로 쓰는 중…`, "is-working");
  showDraftPreview();
  const timing = ensureTiming(job);
  markPhase(timing, "analysis", "start");
  persistJob();
  const t0 = performance.now();
  try {
    await runBusy("초안과 대화 분석을 쓰는 중… 보통 20–90초 걸려요. 받아적은 대본은 아래에서 먼저 볼 수 있어요", async (signal) => {
      const hooks = llmHooks(signal, { phase: "analysis" });
      const res = await analyzeConversation({
        entries,
        sections: state.transcript.sections || [],
        unlabeled,
        mission: jobMission(),
        onLog: hooks.onLog,
        generate: (prompt) => generateJson({ config: getConfig(), prompt, ...hooks, onPartial: showDraftPreview })
      });
      job.result = { ...res, createdAt: Date.now() };
      markPhase(timing, "analysis", "end", Date.now(), { ok: true });
      timing.doneAt = Date.now();
      setAnalysisStep(`완료 · ${res.modelId}${res.calls > 1 ? ` · 호출 ${res.calls}번` : ""}`, "is-done");
      log(`초안·분석 완료 · ${secondsSince(t0)}초 (${res.modelId}, 호출 ${res.calls}번)`, "ok");
      if (state.stoppedAt !== null) {
        log(`녹음을 끝내고 결과까지 · ${secondsSince(state.stoppedAt)}초`, "ok");
        state.stoppedAt = null;
      }
      persistJob();
      showDraftPreview();
      showResult({ fresh: true });
      tabAlert.notify("done");
    });
  } catch (err) {
    noteKeyProblem(err);
    setAnalysisStep("실패", "is-failed");
    showError(el, `초안·분석을 만들지 못했어요:\n${err.message}`);
    log(`초안·분석 실패 · ${secondsSince(t0)}초: ${err.message}`, "err");
    if (state.job === job) {
      markPhase(timing, "analysis", "end", Date.now(), { ok: false });
      persistJob();
    }
    showDraftPreview();
    showProcessActions({ retryAnalysis: true, webLlm: true });
    tabAlert.notify("attention");
    renderTiming({ showOnProcess: true });
  }
}

/** 초안을 쓰는 동안 흘러온 글을 처리 화면에 보여 준다. 빈 값이면 감춘다. */
function showDraftPreview(raw = "") {
  const texts = raw ? partialDraftTexts(raw) : [];
  el.draftPreview.classList.toggle("hidden", texts.length === 0);
  el.draftPreview.replaceChildren(
    ...texts.map((t, i) => {
      const sec = document.createElement("section");
      const h = document.createElement("h4");
      h.textContent = `초안 ${i + 1} 쓰는 중`;
      const p = document.createElement("div");
      p.textContent = t;
      sec.append(h, p);
      return sec;
    })
  );
}

// ── 결과 화면 ──
/** 결과 화면에서 보여 줄 것을 고른다. speechOnly면 대본과 웹 LLM 안내만. */
function setResultMode(speechOnly) {
  el.speechOnlyCard.classList.toggle("hidden", !speechOnly);
  // 대본 하나뿐이면 탭 줄을 감춘다.
  el.tabDrafts.closest(".nav-row").classList.toggle("hidden", speechOnly);
  el.timingCard.classList.toggle("hidden", speechOnly);
}

/** 키 없이 녹음한 대화: Chrome 받아적기 글을 대본으로 보여 주고, 웹 LLM용 메시지를 주 행동으로 둔다. */
function showSpeechOnlyResult() {
  const job = state.job;
  const lines = String(job.speechText || "").split(/\n+/).map((t) => t.trim()).filter(Boolean);
  state.transcript = { entries: lines.map((text) => ({ speaker: "", start: null, end: null, text })), sections: [], unlabeled: true };
  job.result = { speechOnly: true, createdAt: Date.now() };
  persistJob();
  setResultMode(true);
  el.transcriptMeta.textContent = "Chrome 음성인식 · 화자·시각 없음";
  renderTranscript();
  renderLeaseNote();
  goTo("result");
  selectTab("transcript");
  log(`키 없이 받아적은 대본 ${lines.length}줄`, "info");
}

/**
 * 결과를 그린다(모델 호출 없음). fresh: 방금 받은 결과라 초안 탭부터 보인다.
 * fillDrafts: 초안 칸을 결과 값으로 채운다(사용자가 고친 글을 덮지 않도록 처음 그릴 때만).
 */
function showResult({ fresh = false, fillDrafts = fresh } = {}) {
  const res = state.job?.result;
  if (!res || !state.transcript) return;
  if (res.speechOnly) {
    showSpeechOnlyResult();
    return;
  }
  setResultMode(false);
  el.transcriptMeta.textContent = "[시작–끝]은 녹음을 시작한 때부터 잰 시각";
  const analysis = buildAnalysis(state.transcript.entries, res.analysisRaw || {}, state.transcript.sections || []);
  // 사용자가 바꾼 역할은 결과에 남겨 둔 값을 쓴다.
  res.roles ||= analysis.roles;
  state.view = { analysis, roles: res.roles };
  if (fillDrafts) {
    el.draftTextareaA.value = res.drafts[0]?.text || "";
    el.draftTextareaB.value = res.drafts[1]?.text || "";
    updateCharCount(el.draftTextareaA, el.draftCountA);
    updateCharCount(el.draftTextareaB, el.draftCountB);
  }
  el.resultModelNote.textContent = `· 사용한 모델: ${res.modelId}`;
  renderRoleLabels();
  renderReflection();
  renderTranscript();
  renderTiming();
  renderLeaseNote();
  if (state.screen !== "result") goTo("result");
  selectTab(fresh ? "drafts" : state.tab);
}

const roleOf = (label) => state.view?.roles[label]?.role || "역할 모름";

function renderRoleLabels() {
  const [a, b] = state.job.result.drafts;
  el.draftTitleA.textContent = `${roleOf(a.from)} → ${roleOf(a.to)} (${a.from} → ${a.to})`;
  el.draftTitleB.textContent = `${roleOf(b.from)} → ${roleOf(b.to)} (${b.from} → ${b.to})`;
  const line = (label) => {
    const info = state.view.roles[label];
    return `${label}: ${info?.role || "역할 모름"}${info?.quote ? ` — 근거 “${info.quote}”` : ""}`;
  };
  el.roleLineA.textContent = line(a.from);
  el.roleLineB.textContent = line(b.from);
}

function renderReflection() {
  const { analysis, roles } = state.view;
  renderReflectionView(el.reflectionBody, {
    analysis,
    roles,
    myRole: state.myRole,
    partial: state.job.result.partial,
    onMyRoleChange: (role) => {
      state.myRole = role;
      saveMyRolePref(role);
      renderReflection();
    }
  });
}

function renderTranscript() {
  renderTranscriptView(el.transcriptBox, {
    entries: state.transcript.entries,
    sections: state.transcript.sections,
    onSwapSection: state.transcript.unlabeled
      ? null
      : (section) => {
          state.transcript.entries = swapSectionLabels(state.transcript.entries, section);
          persistJob();
          log(`${section + 1}번째 조각의 화자1·화자2를 맞바꿨어요(초안은 그대로).`, "info");
          showResult();
        }
  });
}

const RESULT_TABS = [
  { key: "drafts", tab: "tabDrafts", panel: "panelDrafts" },
  { key: "reflection", tab: "tabReflection", panel: "panelReflection" },
  { key: "transcript", tab: "tabTranscript", panel: "panelTranscript" }
];

function selectTab(tab) {
  state.tab = RESULT_TABS.some((t) => t.key === tab) ? tab : "drafts";
  for (const t of RESULT_TABS) {
    const on = t.key === state.tab;
    el[t.panel].classList.toggle("hidden", !on);
    el[t.tab].classList.toggle("is-active", on);
    el[t.tab].setAttribute("aria-selected", String(on));
  }
}

/** 역할 이름표만 바꾼다. 초안·분석은 화자 기준이라 그대로 맞다(모델 호출 없음). */
function swapResultRoles() {
  const res = state.job?.result;
  if (!res?.roles) return;
  res.roles = swapRoles(res.roles);
  state.view.roles = res.roles;
  persistJob();
  renderRoleLabels();
  renderReflection();
  log("평가자 ↔ 피평가자 이름표를 바꿨어요(모델 호출 없음).", "info");
}

/** 사용자의 자유 요청대로, 대본을 근거로 지금 초안을 고쳐 쓴다(호출 1번). */
async function regenerateDrafts() {
  const res = state.job?.result;
  const t = state.transcript;
  if (!res?.drafts?.length || !t?.entries.length || state.busy) return;
  if (!hasKey()) {
    openSettings("초안을 다시 쓰려면 Gemini 키가 필요해요.", () => regenerateDrafts());
    return;
  }
  showError(el, "");
  el.btnRegenerateDrafts.disabled = true;
  el.btnRegenerateDrafts.textContent = "다시 쓰는 중…";
  const controller = new AbortController();
  state.busy = { controller };
  try {
    const roles = Object.fromEntries(Object.entries(state.view.roles).map(([label, info]) => [label, info.role]));
    // 사용자가 칸에서 고친 글을 현재 초안으로 넘긴다.
    const drafts = res.drafts.map((d, i) => ({ ...d, text: (i === 0 ? el.draftTextareaA : el.draftTextareaB).value }));
    const prompt = buildRefinePrompt({
      request: el.refineInput.value,
      drafts,
      roles,
      numberedTranscript: numberedTranscriptOf(t.entries, { unlabeled: t.unlabeled }),
      mission: jobMission(),
      unlabeled: t.unlabeled
    });
    const { text, modelId } = await generateJson({ config: getConfig(), prompt, ...llmHooks(controller.signal) });
    const next = normalizeDrafts(parseModelJson(text).drafts, res.drafts.map((d) => d.from));
    res.drafts = next;
    el.draftTextareaA.value = next[0].text;
    el.draftTextareaB.value = next[1].text;
    updateCharCount(el.draftTextareaA, el.draftCountA);
    updateCharCount(el.draftTextareaB, el.draftCountB);
    persistJob();
    log(`요청대로 초안을 다시 썼어요 (${modelId})`, "ok");
    tabAlert.notify("redone");
  } catch (err) {
    noteKeyProblem(err);
    showError(el, `초안을 다시 쓰지 못했어요:\n${err.message}`);
    log(`초안 다시 쓰기 실패: ${err.message}`, "err");
    tabAlert.notify("attention");
  } finally {
    state.busy = null;
    el.btnRegenerateDrafts.disabled = false;
    el.btnRegenerateDrafts.textContent = "이 요청으로 다시 쓰기";
  }
}

/** 대본과 작성 규칙을 합친 웹 LLM용 메시지를 복사한다(API로는 보내지 않음). */
async function copyWebLlmPrompt(btn) {
  const t = state.transcript;
  if (!t?.entries.length) return;
  const message = buildWebLlmPrompt({
    numberedTranscript: numberedTranscriptOf(t.entries, { unlabeled: t.unlabeled }),
    mission: jobMission(),
    unlabeled: t.unlabeled
  });
  await copyTextToClipboard(message, btn, btn.textContent);
  log(`웹 LLM용 메시지 복사(${message.length}자, 대본 ${t.entries.length}줄) · API로는 보내지 않음`, "ok");
}

// ── 지금 녹음 내려받기(받아적기가 막혔을 때) ──
async function downloadRecording(rec) {
  const segments = await store.loadSegments(rec.recId);
  if (!segments.length) {
    showError(el, "녹음 파일을 찾지 못했어요. 이미 지워졌을 수 있어요.");
    return;
  }
  // 조각마다 독립된 파일이라 따로 내려받는다(이어 붙이면 재생기가 첫 조각만 틀 수 있음).
  for (const seg of segments) {
    const name = recordingFileName(rec.startedAt, seg.mime, segments.length > 1 ? seg.segment : 0);
    downloadBlob(seg.blob, name);
    log(`녹음 내려받기: ${name}`, "ok");
  }
}

// ── 지난 대화 ──
const clock = (ms) => new Date(ms).toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });

/** 남은 보관 시간 한 줄(결과 화면·처음 화면 배너) */
function leaseText() {
  const t = lease.expiresAt();
  return t ? `30분 동안 쓰지 않거나 ${clock(t)}이 되면 자동으로 지워져요.` : "";
}

function renderLeaseNote() {
  el.leaseNote.textContent = leaseText();
}

async function checkResumeOnLoad() {
  const backup = loadSessionBackup();
  const recordings = await store.list();
  if (!backup && recordings.length === 0) {
    el.resumeBanner.classList.add("hidden");
    return;
  }
  let what = "녹음이";
  let action = "";
  if (backup?.result?.speechOnly) [what, action] = ["받아적은 대본이", "결과 다시 보기"];
  else if (backup?.result) [what, action] = ["정리한 결과가", "결과 다시 보기"];
  else if (backup?.recording) [what, action] = ["녹음 중에 끊긴 대화가", "끊긴 녹음 정리하기"];
  else if (backup) [what, action] = ["정리하다 만 대화가", "정리 이어 하기"];
  el.resumeDesc.textContent = `${what} 있어요. 다 썼으면 지워 주세요. ${leaseText()}`;
  el.btnResume.textContent = action || "결과 다시 보기";
  el.btnResume.classList.toggle("hidden", !action);
  el.resumeBanner.classList.remove("hidden");
}

async function resumeLastSession() {
  el.resumeBanner.classList.add("hidden");
  const backup = loadSessionBackup();
  if (!backup) return;
  const { transcript, updatedAt, ...job } = backup;
  state.job = job;
  state.transcript = transcript || null;
  state.speechLines = String(job.speechText || "").split("\n").filter(Boolean);
  if (job.result?.speechOnly) {
    showSpeechOnlyResult();
    return;
  }
  if (job.result && state.transcript) {
    log("지난 결과를 불러왔어요.", "info");
    showResult({ fillDrafts: true });
    return;
  }
  if (job.recording) {
    // 녹음 중에 탭이 닫혔다: 보관함에 남은 데까지를 녹음으로 보고 정리한다.
    const rec = (await store.list()).find((r) => r.recId === job.recId);
    Object.assign(job, { recording: false, interrupted: true, durationSec: rec?.durationSec || job.durationSec || 0 });
    lease.markEnded();
    log("녹음이 중간에 끊겼어요. 남은 데까지 정리해요.", "warn");
  }
  if (job.timing && !job.timing.doneAt && Number.isFinite(job.timing.origin)) {
    addTimingNote(job.timing, "새로고침 뒤 이어서 정리해, 전체 시간에 쉰 시간이 들어 있어요.");
  }
  log("정리하다 만 대화를 이어 가요. 받아적은 조각은 다시 부르지 않아요.", "info");
  await processJob();
}

// ── 파기 ──
/** 이 대화의 데이터(녹음·대본·초안)를 지운다. 키는 남긴다. */
async function discardConversation() {
  showError(el, "");
  state.busy?.controller.abort();
  stopEarly();
  if (recorder.isActive()) await recorder.stop();
  setMissionLocked(false);
  resetSession();
  await store.clearAll();
  lease.clear();
  el.resumeBanner.classList.add("hidden");
  drawIdleWaveform(el.waveformCanvas);
  goTo("home");
}

/** 대화 데이터와 연결한 키를 모두 지운다. */
async function purgeAll() {
  await discardConversation();
  qrKey.end("purge");
  log("대화 데이터와 키를 모두 지웠어요.", "ok");
}

/** 보관 기한이 지났을 때: 쓰는 중이 아니면 대화 데이터와 키를 함께 지운다. */
async function expireData(why) {
  if (isWorking()) return;
  const had = await hasLeftoverData();
  await discardConversation();
  if (qrKey.isActive()) qrKey.end("purge");
  if (had) {
    showError(el, `${why} 대화 데이터와 키를 지웠어요.`);
    log(`${why} 대화 데이터와 키를 지웠어요.`, "warn");
  }
}

function confirmPurge() {
  if (window.confirm("녹음·대본·초안과 연결한 키를 모두 지울까요? 되돌릴 수 없어요.")) purgeAll();
}

/** 화면을 쓰는 중이면 보관 기한을 미룬다(너무 자주 쓰지 않게 10초에 한 번). */
function onActivity() {
  const now = Date.now();
  if (now - state.lastActivity < ACTIVITY_THROTTLE_MS) return;
  state.lastActivity = now;
  lease.touch();
}

function leaseTick() {
  // 녹음·정리 중에는 쓰는 중으로 보고 지우지 않는다.
  if (isWorking()) {
    lease.touch();
    return;
  }
  if (lease.isExpired()) {
    expireData("보관 시간이 지나");
    return;
  }
  if (state.screen === "result") renderLeaseNote();
}

// ── 이벤트 ──
function bindEvents() {
  el.btnHome.addEventListener("click", () => {
    if (isWorking()) return;
    goTo("home");
    checkResumeOnLoad();
  });
  el.connectionChip.addEventListener("click", () => openSettings());
  el.missionSelect.addEventListener("change", () => saveMissionPref(el.missionSelect.value));

  // 키 연결
  el.btnPasteKey.addEventListener("click", () => {
    el.keyPasteBox.classList.remove("hidden");
    el.apiKeyInput.focus();
  });
  const applyPasted = async () => {
    if (await qrKey.applyManual(el.apiKeyInput.value)) el.apiKeyInput.value = "";
  };
  el.btnApplyKey.addEventListener("click", applyPasted);
  el.apiKeyInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") applyPasted();
  });
  el.btnToggleKey.addEventListener("click", () => {
    const isPw = el.apiKeyInput.type === "password";
    el.apiKeyInput.type = isPw ? "text" : "password";
    el.btnToggleKey.textContent = isPw ? "숨기기" : "보기";
  });
  el.btnKeyDone.addEventListener("click", () => el.settingsDialog.close());
  el.settingsDialog.addEventListener("close", () => {
    qrKey.stopScan();
    el.apiKeyInput.value = "";
    syncConnectionUi();
    const after = state.afterSettings;
    state.afterSettings = null;
    if (after && hasKey()) after();
  });
  qrKey.bind();

  // 처음 화면
  el.btnStartRec.addEventListener("click", startRecording);
  setupChangelog(el);

  // 녹음 중: 끝내기는 확인을 받는다(끝내면 이어 녹음할 수 없고 바로 정리가 시작된다).
  el.btnPauseRec.addEventListener("click", togglePause);
  el.btnStopRec.addEventListener("click", () => el.stopDialog.showModal());
  el.btnStopCancel.addEventListener("click", () => el.stopDialog.close());
  el.btnStopConfirm.addEventListener("click", () => {
    el.stopDialog.close();
    stopRecording();
  });

  // 정리 중
  el.btnCancelBusy.addEventListener("click", () => state.busy?.controller.abort());
  // 다시 시도하면 누르기 전까지 기다린 시간이 전체 시간에 섞인다고 기록에 남긴다.
  const noteRetry = () => addTimingNote(state.job?.timing, "다시 시도 버튼으로 이어서 정리해, 전체 시간에 누르기 전까지 기다린 시간이 들어 있어요.");
  el.btnRetryFailed.addEventListener("click", () => {
    noteRetry();
    for (const r of state.job?.segments || []) if (r.state === "failed") r.state = "pending";
    processJob();
  });
  el.btnContinuePartial.addEventListener("click", () => {
    noteRetry();
    processJob({ allowMissing: true });
  });
  el.btnRetryAnalysis.addEventListener("click", () => {
    noteRetry();
    return state.transcript ? analyzeAndShow() : processJob();
  });
  el.btnCopyTiming.addEventListener("click", () => copyTiming(el.btnCopyTiming));
  el.btnCopyTimingProcess.addEventListener("click", () => copyTiming(el.btnCopyTimingProcess));
  el.btnHintSettings.addEventListener("click", () => openSettings("녹음을 정리하려면 Gemini 키가 필요해요.", () => processJob()));
  el.btnCopyWebLlmPrompt.addEventListener("click", () => copyWebLlmPrompt(el.btnCopyWebLlmPrompt));

  // 결과 (탭 전환은 그리기만 한다)
  el.tabDrafts.addEventListener("click", () => selectTab("drafts"));
  el.tabReflection.addEventListener("click", () => selectTab("reflection"));
  el.tabTranscript.addEventListener("click", () => selectTab("transcript"));
  el.btnCopyTranscript.addEventListener("click", () => copyTranscript(el.btnCopyTranscript));
  el.btnDownloadTranscript.addEventListener("click", downloadTranscript);
  el.btnCopyTranscriptLive.addEventListener("click", () => copyTranscript(el.btnCopyTranscriptLive));
  el.btnDownloadTranscriptLive.addEventListener("click", downloadTranscript);
  el.btnCopyWebLlmSpeech.addEventListener("click", () => copyWebLlmPrompt(el.btnCopyWebLlmSpeech));
  el.btnUpgradeWithKey.addEventListener("click", () => {
    // 녹음은 남아 있으니 키를 넣으면 화자를 나눠 처음부터 정리한다.
    const reprocess = () => {
      if (!state.job) return;
      state.job.result = null;
      state.transcript = null;
      persistJob();
      processJob();
    };
    if (hasKey()) reprocess();
    else openSettings("키를 연결하면 남아 있는 녹음을 화자까지 나눠 다시 정리해요.", reprocess);
  });
  el.btnNewSession.addEventListener("click", () => {
    goTo("home");
    checkResumeOnLoad();
  });
  el.btnSwapRoles.addEventListener("click", swapResultRoles);
  el.btnRegenerateDrafts.addEventListener("click", regenerateDrafts);
  for (const chip of document.querySelectorAll("[data-refine]")) {
    chip.addEventListener("click", () => {
      const cur = el.refineInput.value.trim();
      el.refineInput.value = cur ? `${cur}, ${chip.dataset.refine}` : chip.dataset.refine;
      el.refineInput.focus();
    });
  }
  const syncDraft = (idx, textarea, counter) => () => {
    updateCharCount(textarea, counter);
    const d = state.job?.result?.drafts?.[idx];
    if (d) {
      d.text = textarea.value;
      persistJob();
    }
  };
  el.draftTextareaA.addEventListener("input", syncDraft(0, el.draftTextareaA, el.draftCountA));
  el.draftTextareaB.addEventListener("input", syncDraft(1, el.draftTextareaB, el.draftCountB));
  el.btnCopyDraftA.addEventListener("click", () => copyTextToClipboard(el.draftTextareaA.value, el.btnCopyDraftA, "복사"));
  el.btnCopyDraftB.addEventListener("click", () => copyTextToClipboard(el.draftTextareaB.value, el.btnCopyDraftB, "복사"));

  // 지난 대화·파기
  el.btnResume.addEventListener("click", resumeLastSession);
  el.btnResumeDiscard.addEventListener("click", confirmPurge);
  el.btnPurgeResult.addEventListener("click", confirmPurge);

  // 보관 기한
  document.addEventListener("pointerdown", onActivity, { passive: true });
  document.addEventListener("keydown", onActivity);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") leaseTick();
  });
  setInterval(leaseTick, LEASE_TICK_MS);

  window.addEventListener("beforeunload", (e) => {
    if (isWorking()) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
}

async function init() {
  clearLegacyLocalKeys();
  renderMissionOptions(el, MISSIONS, loadMissionPref());
  qrKey.restore();
  drawIdleWaveform(el.waveformCanvas);
  bindEvents();
  syncConnectionUi();
  goTo("home");

  try {
    state.db = await openDb();
  } catch (err) {
    log(`IndexedDB를 열지 못해 녹음은 이 탭에만 둬요: ${err.message}`, "warn");
  }
  try {
    if (await hasLeftoverData()) {
      // 기한 기록이 없는 예전 데이터는 지금부터 잰다.
      if (!lease.expiresAt()) lease.markEnded();
      if (lease.isExpired()) await expireData("보관 시간이 지나");
    } else {
      lease.clear();
    }
    await checkResumeOnLoad();
  } catch (err) {
    log(`지난 대화 확인 실패: ${err.message}`, "warn");
  }
  log("준비 완료", "info");
}

init();
