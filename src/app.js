// 화면 흐름: 처음(home) → 녹음 중(recording) → 정리 중(process) → 결과(result: 초안 / 대화 돌아보기 / 대본 탭)
// - 녹음은 약 14분짜리 조각 파일로 보관함(recordings.js)에 남고, 조각마다 받아적기 전용 모델(gemini-transcribe-1)이 화자를 구분해 받아적는다.
// - 녹음하는 동안 닫힌 조각은 바로 받아적어 두고(미리 받아적기), 녹음을 끝내면 남은 조각만 받아적는다.
// - 받아적은 대본은 초안·분석을 기다리지 않고 처리 화면에 바로 보인다.
// - 조각 대본을 하나로 이은 뒤 한 번의 호출로 초안 두 개(화자 기준)와 두 사람의 말하기 관찰을 받는다.
// - 탭 전환·역할 바꾸기·'나는' 고르기는 모델을 부르지 않고 브라우저에서 다시 그린다.
import { GEMINI_DEFAULT_BASE_URL, SEGMENT_SECONDS, STORE_HABIT_RECORDS, TRANSCRIBE_CONCURRENCY } from "./constants.js";
import { estimateCallCount, planSegments, swapSectionLabels } from "./chunking.js";
import { buildAnalysis, buildObservationRecord, recordsToMarkdown, swapRoles } from "./habits.js";
import {
  analyzeConversation,
  assembleTranscript,
  numberedTranscriptOf,
  reconcileSegmentResults,
  transcribeSegments,
  transcriptToText
} from "./pipeline.js";
import { buildRefinePrompt, buildWebLlmPrompt } from "./prompts.js";
import { formatBytes, formatDuration, generateId, isGeminiBaseUrl, normalizeDrafts, normalizeGatewayBaseUrl, parseModelJson } from "./utils.js";
import {
  clearIdbStore,
  clearSessionBackup,
  clearStoredGatewayConfig,
  deleteHabitRecord,
  listHabitRecords,
  loadMissionPref,
  loadMyRolePref,
  loadSessionBackup,
  loadStoredGatewayConfig,
  loadWebSpeechPref,
  openDb,
  recordingFileName,
  saveHabitRecord,
  saveMissionPref,
  saveMyRolePref,
  saveSessionBackup,
  saveStoredGatewayConfig,
  saveWebSpeechPref
} from "./storage.js";
import { MISSIONS, findMission } from "./missions.js";
import { checkLocalProxyHealth, fetchAvailableModels, isHostedHttpsOrigin, resetGatewayFeatureCache } from "./provider-openai.js";
import { listGeminiModels } from "./provider-gemini.js";
import { canTranscribeAudio, generateJson, modelSkipMemory, providerOf, runDiagnostics, transcribeSegment, transcribeSegmentEarly } from "./llm.js";
import { readAudioDuration, splitAudioFile } from "./audio.js";
import { addTimingNote, createTiming, markPhase, summarizeTiming, timingToText } from "./timing.js";
import { renderTimingCard } from "./timing-view.js";
import { createRecordingStore } from "./recordings.js";
import { createRecorder } from "./recorder.js";
import { createQrKeySession } from "./qr-key.js";
import { createQrKeyController } from "./qr-key-ui.js";
import { renderHistory, renderReflectionView, renderSegmentList, renderTranscriptView } from "./reflection-view.js";
import {
  addAuditLog,
  appendLiveLine,
  collectElements,
  copyTextToClipboard,
  drawIdleWaveform,
  renderBusy,
  renderConnectionChip,
  renderDiagnosticsBox,
  renderKeptRecordings,
  renderMissionOptions,
  renderModelSelectOptions,
  setSpeechBadge,
  showError,
  showScreen,
  updateCharCount,
  updateStatusBadge
} from "./ui.js";

const el = collectElements();
// 이보다 긴 녹음 파일을 불러오면 브라우저 메모리를 많이 쓴다고 먼저 알린다(16kHz 한 채널로 풀어도 1시간 약 230MB).
const IMPORT_MEMORY_WARN_SEC = 90 * 60;

const state = {
  screen: "home",
  tab: "drafts", // 결과 화면 탭: drafts | reflection | transcript
  db: null,
  records: [], // 내 분석 기록(말 빠르기 비교에 씀)
  provider: "gemini", // gemini | gateway (연결 설정에서 고른 쪽)
  directMode: isHostedHttpsOrigin(), // GitHub Pages 등 프록시 없는 HTTPS 페이지: 공급자 API를 직접 부른다
  localProxyAvailable: false,
  syncedModels: [],
  myRole: loadMyRolePref(), // 대화 돌아보기의 '나는 평가자/피평가자'
  connectionCheck: "", // "" 모름 | fail 키가 틀렸다고 확인됨
  speechLines: [], // 녹음 중 Chrome 받아적기가 확정한 줄(화자 표시 없음)
  // 이번 대화의 정리 작업. 새로고침해도 이어 가도록 localStorage에 남긴다.
  // { id, recId, startedAt, durationSec, missionId, speechText, segments: [조각 결과], result, recording, interrupted }
  // recording: 녹음 중에 만든 작업(녹음을 끝내면 false). interrupted: 녹음 중 탭이 닫혀 녹음이 중간에 끊김.
  job: null,
  // 녹음 중 미리 받아적기: { jobId, controller, accepting, results: Map(조각 index → Promise) }
  // accepting이 false가 되면(녹음 끝·파기) 늦게 온 결과를 작업에 쓰지 않고, 녹음 뒤 받아적기가 results를 기다려 넘겨받는다.
  early: null,
  stoppedAt: null, // 녹음을 끝낸 시각(performance.now). 결과까지 걸린 시간을 남기는 데 쓴다.
  transcript: null, // { entries, sections, unlabeled }
  view: null, // { analysis, roles } 결과 화면 계산 값
  busy: null, // { controller } 진행 중인 모델 호출
  afterSettings: null // 연결 설정을 닫은 뒤 이어서 할 일
};

const log = (msg, level) => addAuditLog(el, msg, level);
const store = createRecordingStore({ getDb: () => state.db });

// ── 미션 ──
/** 상단에서 고른 미션(범용 용어·범위). 고르지 않았으면 null. */
function selectedMission() {
  return findMission(el.missionSelect.value);
}

/** 이 대화를 시작할 때 고른 미션 */
function jobMission() {
  return findMission(state.job?.missionId || "") || null;
}

function syncMissionChip() {
  el.missionSelect.classList.toggle("selected", Boolean(selectedMission()));
}

// ── 화면 ──
function goTo(screen) {
  state.screen = screen;
  showScreen(screen);
}

// ── 연결 설정 ──
function selectedProvider() {
  return state.provider;
}

// 기본은 Gemini 키 한 칸. 게이트웨이를 고르면 주소 칸이 함께 보이고, 문구가 그쪽에 맞게 바뀐다.
const KEY_PLACEHOLDER = { gemini: "Gemini API 키 붙여넣기", gateway: "게이트웨이 키(OpenAI 호환) 붙여넣기" };

function setProvider(kind) {
  state.provider = kind === "gateway" ? "gateway" : "gemini";
  const gateway = state.provider === "gateway";
  el.gatewayUrlField.classList.toggle("hidden", !gateway);
  el.settingsTitle.textContent = gateway ? "학습장 게이트웨이 연결" : "Gemini 키 연결";
  el.btnSwitchProvider.textContent = gateway ? "Gemini 키 쓰기" : "학습장 게이트웨이 쓰기";
  el.keyHint.classList.toggle("hidden", gateway);
  el.btnDiagnoseGateway.classList.toggle("hidden", !gateway);
  el.btnClearModelSkips.classList.toggle("hidden", gateway);
  if (!el.apiKeyInput.disabled) el.apiKeyInput.placeholder = KEY_PLACEHOLDER[state.provider];
}

// QR로 받은 키가 있으면 그 키를 쓴다(쓸 때마다 만료 시각을 미룸). 없으면 입력칸의 키.
function getApiKey() {
  if (qrKey.isActive()) return qrKey.useKey();
  return el.apiKeyInput.value.trim();
}

function getConfig() {
  return {
    baseUrl: selectedProvider() === "gemini" ? GEMINI_DEFAULT_BASE_URL : normalizeGatewayBaseUrl(el.gatewayBaseUrlInput.value),
    apiKey: getApiKey(),
    selectedModel: el.modelSelect.value,
    customModel: el.customModelInput.value,
    syncedModels: state.syncedModels,
    localProxyAvailable: state.localProxyAvailable
  };
}

function needsProxy() {
  return selectedProvider() === "gateway" && !state.directMode && !state.localProxyAvailable;
}

// 키를 넣기 전에도 고른 쪽(Gemini·게이트웨이)의 모델 목록을 보여 준다.
function modelListKind() {
  return selectedProvider() === "gemini" ? "gemini" : "openai";
}

function syncConnectionUi() {
  const config = getConfig();
  const provider = providerOf(config);
  const problem = provider === "openai" && needsProxy() ? "게이트웨이 · 실행기 필요" : "";
  renderConnectionChip(el, { provider, problem, check: state.connectionCheck });
  const showProxy = (needsProxy() && Boolean(config.baseUrl)) || window.location.protocol === "file:";
  el.proxyNoticeBanner.classList.toggle("hidden", !showProxy);
}

function resetConnectionState() {
  resetGatewayFeatureCache();
  state.connectionCheck = "";
  state.syncedModels = [];
  renderModelSelectOptions(el, [], modelListKind());
  renderDiagnosticsBox(el, null);
  syncConnectionUi();
}

function persistInputs() {
  if (qrKey.isActive()) return; // QR 키는 이 탭(sessionStorage)에만 둔다
  saveStoredGatewayConfig({
    baseUrl: getConfig().baseUrl,
    apiKey: el.apiKeyInput.value,
    remember: el.rememberKeyCheckbox.checked
  });
}

/** 연결 설정 창을 연다. reason을 주면 맨 위에 왜 열렸는지 보여 주고, 닫을 때 키가 있으면 after를 이어 한다. */
function openSettings(reason = "", after = null) {
  el.settingsReason.textContent = reason;
  el.settingsReason.classList.toggle("hidden", !reason);
  state.afterSettings = after;
  if (!el.settingsDialog.open) el.settingsDialog.showModal();
}

function applyStoredConfig(stored) {
  const gemini = !stored.baseUrl || isGeminiBaseUrl(stored.baseUrl);
  setProvider(gemini ? "gemini" : "gateway");
  el.gatewayBaseUrlInput.value = gemini ? "" : stored.baseUrl;
  el.apiKeyInput.value = stored.apiKey;
  el.rememberKeyCheckbox.checked = stored.remember;
}

const qrKey = createQrKeyController({
  el,
  session: createQrKeySession({ storage: window.sessionStorage }),
  isRecording: () => recorder.isActive(),
  onLog: (msg, level) => log(msg, level),
  onApply: (rec) => {
    const gemini = isGeminiBaseUrl(rec.baseUrl);
    setProvider(gemini ? "gemini" : "gateway");
    if (!gemini) el.gatewayBaseUrlInput.value = normalizeGatewayBaseUrl(rec.baseUrl);
    el.gatewayBaseUrlInput.readOnly = true;
    el.apiKeyInput.value = "";
    el.apiKeyInput.disabled = true;
    el.apiKeyInput.placeholder = "QR로 받은 키 사용 중 (이 탭에만 보관)";
    el.btnToggleKey.disabled = true;
    el.rememberKeyCheckbox.disabled = true;
    resetConnectionState();
  },
  onEnd: () => {
    // QR 이전에 쓰던 입력칸 값(있다면)을 저장소에서 다시 채운다.
    applyStoredConfig(loadStoredGatewayConfig());
    el.gatewayBaseUrlInput.readOnly = false;
    el.apiKeyInput.disabled = false;
    el.apiKeyInput.placeholder = KEY_PLACEHOLDER[selectedProvider()];
    el.btnToggleKey.disabled = false;
    el.rememberKeyCheckbox.disabled = false;
    resetConnectionState();
  }
});

async function detectLocalProxy() {
  const health = await checkLocalProxyHealth();
  state.localProxyAvailable = health.ok;
  if (health.ok) log(`로컬 실행기 연결됨 (${health.runtime})`, "ok");
  syncConnectionUi();
}

/** 고급 설정의 모델 목록. 사용자가 고급 설정을 펼치거나 버튼을 누를 때만 받는다. */
async function syncModels() {
  const config = getConfig();
  const provider = providerOf(config);
  if (provider === "none") {
    el.modelSyncStatus.textContent = "키를 먼저 넣어 주세요.";
    return;
  }
  if (provider === "openai" && needsProxy()) return;
  el.modelSyncStatus.textContent = "모델 목록을 받는 중…";
  try {
    let models;
    if (provider === "gemini") {
      models = await listGeminiModels({ apiKey: config.apiKey });
    } else {
      const res = await fetchAvailableModels({ baseUrl: config.baseUrl, apiKey: config.apiKey, localProxyAvailable: state.localProxyAvailable });
      if (!res.ok) throw res.error || new Error("모델 목록을 받지 못했습니다.");
      models = res.models;
    }
    state.syncedModels = models;
    renderModelSelectOptions(el, models, modelListKind());
    el.modelSyncStatus.textContent = models.length
      ? `이 키로 쓸 수 있는 모델 ${models.length}개 · 자동은 최신 모델부터 씁니다.`
      : "이 키로 쓸 수 있는 모델을 찾지 못했어요. 자동 설정은 그대로 씁니다.";
  } catch (err) {
    el.modelSyncStatus.textContent = `모델 목록을 받지 못했어요. 자동 설정은 그대로 씁니다 (${err.message})`;
    log(`모델 목록 받기 실패: ${err.message}`, "warn");
  }
}

/** 게이트웨이 연결 확인(사용자가 누를 때만). Gemini는 요청 수를 아끼려고 미리 확인하지 않는다. */
async function handleDiagnose() {
  showError(el, "");
  const config = getConfig();
  if (!config.baseUrl) {
    renderDiagnosticsBox(el, { variant: "error", title: "API 주소를 넣어 주세요", detail: "게이트웨이·OpenAI 호환 주소가 비어 있습니다." });
    el.gatewayBaseUrlInput.focus();
    return;
  }
  if (!config.apiKey) {
    renderDiagnosticsBox(el, { variant: "error", title: "API 키를 넣어 주세요", detail: "키 입력칸이 비어 있습니다. 공용 PC라면 QR로 받을 수 있어요." });
    el.apiKeyInput.focus();
    return;
  }
  el.btnDiagnoseGateway.disabled = true;
  const stepLabels = ["1. 실행기", "2. 키·모델", "3. 글 생성"];
  try {
    const result = await runDiagnostics({
      config,
      directMode: state.directMode,
      onProgress: ({ step, stepText }) =>
        renderDiagnosticsBox(el, { variant: "loading", stepIndex: step, stepLabels, title: stepText, detail: "잠시만 기다려 주세요." })
    });
    if (result.syncedModels?.length) {
      state.syncedModels = result.syncedModels;
      renderModelSelectOptions(el, result.syncedModels, modelListKind());
    }
    if (result.status === "proxy_missing") state.localProxyAvailable = false;
    else if (result.runtime && result.runtime !== "direct") state.localProxyAvailable = true;
    const ok = result.status === "text_ready";
    state.connectionCheck = ok ? "" : "fail";
    syncConnectionUi();
    log(`연결 확인: ${result.message} — ${result.detail}`, ok ? "ok" : "err");
    renderDiagnosticsBox(el, {
      variant: ok ? "success" : "error",
      title: result.message,
      detail: result.detail,
      hint: result.nextAction,
      actionLabel: ok ? "닫고 계속하기" : "",
      onAction: ok ? () => el.settingsDialog.close() : null
    });
  } finally {
    el.btnDiagnoseGateway.disabled = false;
  }
}

// ── 녹음 ──
const recorder = createRecorder({
  store,
  speechEnabled: () => el.webSpeechCheckbox.checked,
  waveformCanvas: el.waveformCanvas,
  onLog: (msg, level) => log(msg, level),
  onTick: (sec) => {
    el.timerDisplay.textContent = formatDuration(sec);
  },
  onLine: (txt) => {
    state.speechLines.push(txt);
    appendLiveLine(el, txt);
  },
  onInterim: (interim) => {
    el.speechInterimLine.textContent = interim ? `인식 중: ${interim}` : "";
  },
  onSpeechStatus: (mode, text) => setSpeechBadge(el, mode, text),
  onSegmentComplete: (seg) => transcribeEarly(seg)
});

/** 녹음 중에는 미션을 바꾸지 못하게 한다(조각마다 다른 용어로 받아적지 않게). */
function setMissionLocked(locked) {
  el.missionSelect.disabled = locked;
  el.missionSelect.title = locked ? "녹음 중에는 미션을 바꿀 수 없어요" : el.missionSelect.dataset.title || el.missionSelect.title;
}

async function startRecording() {
  showError(el, "");
  if (state.busy) return;
  resetSession();
  el.liveBox.classList.toggle("hidden", !el.webSpeechCheckbox.checked);
  try {
    await recorder.start();
  } catch (err) {
    showError(el, `마이크를 켜지 못했습니다: ${err.message}\n주소창 왼쪽 아이콘에서 마이크 권한을 확인하세요.`);
    log(`마이크 시작 실패: ${err.message}`, "err");
    return;
  }
  // 작업은 녹음을 시작할 때 만든다: 미션을 고정하고, 녹음 중 미리 받아적은 조각을 담는다.
  startJob({ recId: recorder.activeRecId(), startedAt: recorder.activeStartedAt() || Date.now(), durationSec: 0, recording: true });
  // 녹음 중 미리 받아적기도 기록하도록 지금 만들고, 기다림의 시작(origin)은 녹음을 끝낼 때 적는다.
  state.job.timing = createTiming({ origin: null, originLabel: "녹음 끝" });
  state.early = { jobId: state.job.id, controller: new AbortController(), accepting: true, results: new Map() };
  setMissionLocked(true);
  renderEarlyStatus();
  el.timerDisplay.textContent = formatDuration(0);
  el.btnPauseRec.textContent = "❚❚ 일시정지";
  updateStatusBadge(el, "recording", "녹음 중");
  el.resumeBanner.classList.add("hidden");
  goTo("recording");
}

function togglePause() {
  if (recorder.status() === "recording") {
    recorder.pause();
    el.btnPauseRec.textContent = "▶ 이어서 녹음";
    updateStatusBadge(el, "paused", "일시정지");
  } else if (recorder.status() === "paused") {
    recorder.resume();
    el.btnPauseRec.textContent = "❚❚ 일시정지";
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
      showError(el, "녹음 파일을 만들지 못했습니다.");
      goTo("home");
      return;
    }
    state.stoppedAt = performance.now();
    log(`녹음 끝 (${formatDuration(rec.durationSec)} · 조각 ${rec.segmentCount}개) · 보관함에 저장`, "ok");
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
  const config = getConfig();
  if (!canTranscribeAudio(config)) {
    renderEarlyStatus();
    return;
  }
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
    onModelUsed: (modelId) => (el.statUsedModel.textContent = modelId),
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
  if (!canTranscribeAudio(getConfig())) {
    el.earlyStatus.textContent = "Gemini 키가 없어 녹음을 끝낸 뒤 받아적어요.";
    return;
  }
  const count = (st) => job.segments.filter((r) => r.state === st).length;
  const done = count("done");
  const working = count("working");
  const failed = count("failed");
  if (done + working + failed === 0) {
    el.earlyStatus.textContent = "약 14분마다 지난 부분을 Google(Gemini)로 보내 미리 받아적어요. 녹음을 끝내면 남은 부분만 받아적어요.";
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

/** 새 대화를 시작할 때 지난 대화의 정리 결과를 비운다(보관 녹음과 내 분석 기록은 남긴다). */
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
  el.refineCard.open = false;
  el.earlyStatus.textContent = "";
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
      log("요청을 취소했습니다.", "info");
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
    onModelUsed: (modelId) => {
      el.statUsedModel.textContent = modelId;
    },
    onTiming: tag ? (e) => recordTiming(job, { ...e, ...tag }) : null
  };
}

// ── 처리에 걸린 시간 ──
/** 그 작업이 아직 지금 작업일 때만 사건을 남긴다(파기·새 대화 뒤 늦게 온 기록은 버림). */
function recordTiming(job, event) {
  if (state.job !== job || !job?.timing) return;
  job.timing.events.push(event);
}

/** 정리를 시작할 때 기록을 준비한다. 녹음이 아니라 보관 녹음·불러온 파일이면 정리를 시작한 때부터 잰다. */
function ensureTiming(job) {
  if (!job.timing) job.timing = createTiming({ origin: Date.now(), originLabel: "정리 시작" });
  else if (!Number.isFinite(job.timing.origin)) {
    // 녹음 중에 끊긴 대화를 이어 정리할 때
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
function showProcessActions({ retryFailed = false, continuePartial = false, retryAnalysis = false, speech = false, settings = false, webLlm = false } = {}) {
  el.btnRetryFailed.classList.toggle("hidden", !retryFailed);
  el.btnContinuePartial.classList.toggle("hidden", !continuePartial);
  el.btnRetryAnalysis.classList.toggle("hidden", !retryAnalysis);
  el.btnUseSpeechText.classList.toggle("hidden", !speech);
  el.btnHintSettings.classList.toggle("hidden", !settings);
  el.processActions.classList.toggle("hidden", !(retryFailed || continuePartial || retryAnalysis || speech || settings));
  el.webLlmFallback.classList.toggle("hidden", !webLlm);
}

function renderProcessSummary(segmentCount, earlyDone = 0) {
  const calls = estimateCallCount(segmentCount);
  const minutes = Math.max(1, Math.round((state.job?.durationSec || 0) / 60));
  const early = earlyDone > 0 ? ` 녹음 중에 조각 ${earlyDone}개를 미리 받아적었어요.` : "";
  const cut = state.job?.interrupted ? " 녹음이 중간에 끊겨 남은 부분까지만 정리해요." : "";
  el.processSummary.textContent =
    `녹음 약 ${minutes}분 · 조각 ${segmentCount}개 · 모델 호출 약 ${calls}번(받아적기 ${segmentCount} + 초안·분석 1).${early}${cut} ` +
    "하루 한도에 걸린 모델은 건너뛰고 다음 모델로 이어 가요.";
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
    ? `Chrome 받아적기 글 · ${t.entries.length}줄`
    : `조각 ${segs.length}개 중 ${done}개 받아적음 · ${t.entries.length}줄`;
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

function downloadTranscript() {
  const text = transcriptTextNow();
  if (!text) return;
  const d = new Date(state.job?.startedAt || Date.now());
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `conversation-transcript_${stamp}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  log(`대본 내려받기: ${a.download}`, "ok");
}

function setAnalysisStep(text, cls = "") {
  el.analysisStep.textContent = text ? `초안·분석: ${text}` : "";
  el.analysisStep.className = `seg-item ${cls}`;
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
  await refreshRecordings();
  const config = getConfig();
  const provider = providerOf(config);

  if (provider === "none") {
    renderSegmentList(el.segmentList, []);
    setAnalysisStep("");
    showProcessActions({ settings: true });
    openSettings("녹음을 정리하려면 Gemini 키가 필요해요.", () => processJob());
    return;
  }
  if (!canTranscribeAudio(config)) {
    // 게이트웨이는 녹음을 받지 못한다. Chrome 받아적기 글(화자 표시 없음)로 초안·분석을 만든다.
    if (!job.speechText) {
      showError(el, "게이트웨이로는 녹음을 받아적을 수 없어요. 녹음 중 Chrome 받아적기를 켜 두거나 Gemini 키를 연결해 주세요.");
      showProcessActions({ settings: true });
      return;
    }
    await runAnalysisFromSpeech();
    return;
  }

  const segments = (await store.loadSegments(job.recId)).map((s) => ({ index: s.segment, startSec: s.startSec, blob: s.blob }));
  if (segments.length === 0) {
    showError(el, "보관함에서 녹음을 찾지 못했습니다. 이미 삭제되었을 수 있습니다.");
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
      showError(el, `받아적기에 실패했습니다: ${err.message}`);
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
    if (done === 0) showError(el, "녹음을 받아적지 못했어요. 녹음은 보관함에 그대로 있으니 잠시 뒤 다시 시도할 수 있어요.");
    showProcessActions({ retryFailed: true, continuePartial: done > 0, speech: done === 0 && Boolean(job.speechText) });
    renderTiming({ showOnProcess: true });
    return;
  }
  await runAnalysis();
}

/** 조각 대본을 이어 초안·분석을 받는다(호출 1번, 응답이 잘리면 관찰만 2번 더). */
async function runAnalysis() {
  const job = state.job;
  if (!job.segments.some((r) => r.state === "done")) return;
  state.transcript = { ...assembleTranscript(job.segments), unlabeled: false };
  renderProcessTranscript();
  await analyzeAndShow();
}

async function runAnalysisFromSpeech() {
  const job = state.job;
  const lines = job.speechText.split(/\n+/).map((t) => t.trim()).filter(Boolean);
  state.transcript = { entries: lines.map((text) => ({ speaker: "", start: null, end: null, text })), sections: [], unlabeled: true };
  renderSegmentList(el.segmentList, []);
  renderProcessTranscript();
  el.processSummary.textContent = "화자 구분 없이 Chrome 받아적기 글로 정리해요. 화자는 모델이 문맥으로 짐작합니다.";
  await analyzeAndShow();
}

async function analyzeAndShow() {
  const job = state.job;
  const { entries, unlabeled } = state.transcript;
  showProcessActions();
  setAnalysisStep(`대본 ${entries.length}줄로 쓰는 중…`, "is-working");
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
        tone: el.toneSelect.value,
        length: el.lengthSelect.value,
        onLog: hooks.onLog,
        generate: (prompt) => generateJson({ config: getConfig(), prompt, ...hooks })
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
      showResult({ fresh: true });
    });
  } catch (err) {
    noteKeyProblem(err);
    setAnalysisStep("실패", "is-failed");
    showError(el, `초안·분석을 만들지 못했습니다:\n${err.message}`);
    log(`초안·분석 실패 · ${secondsSince(t0)}초: ${err.message}`, "err");
    if (state.job === job) {
      markPhase(timing, "analysis", "end", Date.now(), { ok: false });
      persistJob();
    }
    showProcessActions({ retryAnalysis: true, webLlm: true });
    renderTiming({ showOnProcess: true });
  }
}

// ── 결과 화면 ──
/**
 * 결과를 그린다(모델 호출 없음). fresh: 방금 받은 결과라 초안 탭부터 보인다.
 * fillDrafts: 초안 칸을 결과 값으로 채운다(사용자가 고친 글을 덮지 않도록 처음 그릴 때만).
 */
function showResult({ fresh = false, fillDrafts = fresh } = {}) {
  const res = state.job?.result;
  if (!res || !state.transcript) return;
  const analysis = buildAnalysis(state.transcript.entries, res.analysisRaw || {}, state.transcript.sections || []);
  // 사용자가 ⇄로 바꾼 역할은 결과에 남겨 둔 값을 쓴다.
  res.roles ||= analysis.roles;
  state.view = { analysis, roles: res.roles };
  if (fillDrafts) {
    el.draftTextareaA.value = res.drafts[0]?.text || "";
    el.draftTextareaB.value = res.drafts[1]?.text || "";
    updateCharCount(el.draftTextareaA, el.draftCountA);
    updateCharCount(el.draftTextareaB, el.draftCountB);
  }
  el.resultModelNote.textContent = `· 사용한 모델: ${res.modelId}`;
  el.btnRegenerateDrafts.disabled = !res.points?.length;
  el.refineNote.textContent = res.points?.length
    ? "처음 분석에서 뽑아 둔 대화 포인트로 다시 씁니다(호출 1번)."
    : "이번 결과에는 대화 포인트가 없어 다시 쓸 수 없어요.";
  renderRoleLabels();
  renderReflection();
  renderTranscript();
  renderTiming();
  if (state.screen !== "result") goTo("result");
  selectTab(fresh ? "drafts" : state.tab);
  saveMyObservation();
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
    records: state.records || [],
    jobId: state.job.id,
    onMyRoleChange: (role) => {
      state.myRole = role;
      saveMyRolePref(role);
      renderReflection();
      saveMyObservation();
    }
  });
}

function renderTranscript() {
  renderTranscriptView(el.transcriptBox, {
    entries: state.transcript.entries,
    sections: state.transcript.sections,
    onSwapSection: (section) => {
      state.transcript.entries = swapSectionLabels(state.transcript.entries, section);
      persistJob();
      log(`${section + 1}번째 조각의 화자1·화자2를 맞바꿨습니다(초안은 그대로).`, "info");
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

/** ⇄: 역할 이름표만 바꾼다. 초안·분석은 화자 기준이라 그대로 맞다(모델 호출 없음). */
function swapResultRoles() {
  const res = state.job?.result;
  if (!res?.roles) return;
  res.roles = swapRoles(res.roles);
  state.view.roles = res.roles;
  persistJob();
  renderRoleLabels();
  renderReflection();
  saveMyObservation();
  log("평가자 ↔ 피평가자 이름표를 바꿨습니다(모델 호출 없음).", "info");
}

/** 이 대화에서 나에 대한 관찰만 IndexedDB에 남긴다(같은 대화는 덮어씀). */
async function saveMyObservation() {
  const job = state.job;
  if (!job?.result || !state.view || !state.db) return;
  const mission = jobMission();
  const record = buildObservationRecord({
    id: job.id,
    date: job.startedAt || Date.now(),
    mission: mission ? `${mission.id} ${mission.label}` : "",
    analysis: { ...state.view.analysis, roles: state.view.roles },
    myRole: state.myRole
  });
  try {
    if (record && state.view.analysis.hasObservations) await saveHabitRecord(state.db, record);
    else await deleteHabitRecord(state.db, job.id);
    await refreshHistory();
  } catch (err) {
    log(`내 분석 기록 저장 실패: ${err.message}`, "warn");
  }
}

async function refreshHistory() {
  const records = state.db ? await listHabitRecords(state.db) : [];
  state.records = records;
  renderHistory(el.historyBox, records);
  el.btnExportHabits.disabled = records.length === 0;
  return records;
}

async function exportHabits() {
  const records = await refreshHistory();
  if (!records.length) return;
  const md = recordsToMarkdown(records);
  const url = URL.createObjectURL(new Blob([md], { type: "text/markdown;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `conversation-habits_${new Date().toISOString().slice(0, 10)}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  log(`내 분석 내보내기: 대화 ${records.length}번`, "ok");
}

/** 말투·분량만 바꿔 대화 포인트로 다시 쓴다(호출 1번). */
async function regenerateDrafts() {
  const res = state.job?.result;
  if (!res?.points?.length || state.busy) return;
  showError(el, "");
  el.btnRegenerateDrafts.disabled = true;
  el.btnRegenerateDrafts.textContent = "다시 쓰는 중…";
  const controller = new AbortController();
  state.busy = { controller };
  try {
    const roles = Object.fromEntries(Object.entries(state.view.roles).map(([label, info]) => [label, info.role]));
    const prompt = buildRefinePrompt({ tone: el.toneSelect.value, length: el.lengthSelect.value, points: res.points, roles });
    const { text, modelId } = await generateJson({ config: getConfig(), prompt, ...llmHooks(controller.signal) });
    const drafts = normalizeDrafts(parseModelJson(text).drafts, res.drafts.map((d) => d.from));
    res.drafts = drafts;
    el.draftTextareaA.value = drafts[0].text;
    el.draftTextareaB.value = drafts[1].text;
    updateCharCount(el.draftTextareaA, el.draftCountA);
    updateCharCount(el.draftTextareaB, el.draftCountB);
    persistJob();
    log(`말투·분량을 바꿔 다시 썼습니다 (${modelId})`, "ok");
  } catch (err) {
    showError(el, `초안을 다시 쓰지 못했습니다:\n${err.message}`);
    log(`초안 다시 쓰기 실패: ${err.message}`, "err");
  } finally {
    state.busy = null;
    el.btnRegenerateDrafts.disabled = false;
    el.btnRegenerateDrafts.textContent = "이 조건으로 다시 쓰기";
  }
}

// API 호출이 모두 실패했을 때: 대본과 작성 규칙을 합친 웹 LLM용 메시지를 복사한다.
async function copyWebLlmPrompt() {
  const t = state.transcript;
  if (!t?.entries.length) return;
  const message = buildWebLlmPrompt({
    numberedTranscript: numberedTranscriptOf(t.entries, { unlabeled: t.unlabeled }),
    mission: jobMission(),
    tone: el.toneSelect.value,
    length: el.lengthSelect.value,
    unlabeled: t.unlabeled
  });
  await copyTextToClipboard(message, el.btnCopyWebLlmPrompt, "웹 LLM용 메시지 복사");
  log(`웹 LLM용 메시지 복사(${message.length}자, 대본 ${t.entries.length}줄) · API로는 보내지 않음`, "ok");
}

// ── 녹음 파일 불러오기 ──
async function importAudioFile(file) {
  el.audioFileInput.value = "";
  if (!file || state.busy) return;
  if (!canTranscribeAudio(getConfig())) {
    openSettings("녹음 파일을 받아적으려면 Gemini 키가 필요해요.", () => importAudioFile(file));
    return;
  }
  resetSession();
  const duration = await readAudioDuration(file);
  const plan = planSegments(duration || 0);
  if (plan.length > 1 && duration > IMPORT_MEMORY_WARN_SEC) {
    const ok = window.confirm(
      `약 ${Math.round(duration / 60)}분짜리 파일이에요. 조각으로 나누려고 브라우저에서 파일 전체를 풀어야 해서 메모리를 많이 씁니다(1시간 약 230MB). 다른 탭을 닫고 계속할까요?`
    );
    if (!ok) return;
  }
  const recId = generateId("rec");
  const startedAt = file.lastModified || Date.now();
  try {
    if (plan.length === 1) {
      const mime = file.type || (file.name.endsWith(".m4a") ? "audio/mp4" : "audio/mpeg");
      await store.saveChunk({ recId, seq: 0, segment: 0, segmentStartSec: 0, mime, blob: file, startedAt, elapsedSec: duration || 0 });
    } else {
      goTo("process");
      renderBusy(el, "녹음 파일을 조각으로 나누는 중…");
      const pieces = await splitAudioFile(file, plan, { onProgress: (t) => (el.busyText.textContent = t) });
      for (const [seq, p] of pieces.entries()) {
        await store.saveChunk({ recId, seq, segment: p.segment, segmentStartSec: p.startSec, mime: "audio/wav", blob: p.blob, startedAt, elapsedSec: duration });
      }
      renderBusy(el, "");
    }
  } catch (err) {
    renderBusy(el, "");
    showError(el, `녹음 파일을 읽지 못했습니다: ${err.message}`);
    log(`녹음 파일 읽기 실패: ${err.message}`, "err");
    goTo("home");
    return;
  }
  log(`녹음 파일 불러옴: ${file.name} (${formatBytes(file.size)}, 조각 ${plan.length}개) · 보관함에 저장`, "info");
  startJob({ recId, startedAt, durationSec: duration || 0 });
  await processJob();
}

// ── 보관 녹음 ──
function recordingHandlers() {
  return {
    onDownload: downloadRecording,
    onDelete: removeRecording,
    onTranscribe: canTranscribeAudio(getConfig()) ? processKeptRecording : null,
    fileNameOf: (rec) => recordingFileName(rec.startedAt, rec.mime)
  };
}

async function processKeptRecording(rec) {
  if (recorder.isActive() || state.busy) return;
  resetSession();
  el.auditLogDetails.open = false;
  startJob({ recId: rec.recId, startedAt: rec.startedAt, durationSec: rec.durationSec || (rec.segmentCount || 1) * SEGMENT_SECONDS });
  await processJob();
}

async function refreshRecordings() {
  const activeId = recorder.activeRecId();
  const list = (await store.list()).filter((r) => r.recId !== activeId);
  const handlers = recordingHandlers();
  const current = state.job ? list.filter((r) => r.recId === state.job.recId) : [];
  renderKeptRecordings(el.currentRecordingBox, current, { ...handlers, onTranscribe: null });
  renderKeptRecordings(el.keptAudioList, list, handlers);
  return list;
}

async function downloadRecording(rec) {
  const segments = await store.loadSegments(rec.recId);
  if (!segments.length) {
    showError(el, "녹음 파일을 찾지 못했습니다. 이미 삭제되었을 수 있습니다.");
    return;
  }
  // 조각마다 독립된 파일이라 따로 내려받는다(이어 붙이면 재생기가 첫 조각만 틀 수 있음).
  for (const seg of segments) {
    const url = URL.createObjectURL(seg.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = recordingFileName(rec.startedAt, seg.mime, segments.length > 1 ? seg.segment : 0);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    log(`녹음 내려받기: ${a.download} (${formatBytes(seg.blob.size)})`, "ok");
  }
}

async function removeRecording(rec) {
  if (!window.confirm("이 녹음을 브라우저에서 지울까요? 되돌릴 수 없습니다.")) return;
  await store.remove(rec.recId);
  await refreshRecordings();
  log(`보관 녹음 삭제: ${recordingFileName(rec.startedAt, rec.mime)}`, "ok");
}

// ── 지난 작업 이어 보기 ──
async function checkResumeOnLoad() {
  const backup = loadSessionBackup();
  const recordings = await refreshRecordings();
  if (!backup && recordings.length === 0) return;
  const parts = [];
  if (backup) parts.push(backup.result ? "정리한 대화 결과" : backup.recording ? "녹음 중에 끊긴 대화" : "정리하다 만 대화");
  if (recordings.length) parts.push(`녹음 ${recordings.length}개(${formatBytes(recordings.reduce((a, r) => a + r.size, 0))})`);
  el.resumeDesc.textContent = `${parts.join(" · ")}가 이 브라우저에 남아 있어요. 이어서 보거나, 다 썼으면 지워 주세요.`;
  el.btnResume.classList.toggle("hidden", !backup);
  el.resumeBanner.classList.remove("hidden");
}

async function resumeLastSession() {
  el.resumeBanner.classList.add("hidden");
  const backup = loadSessionBackup();
  if (!backup) return;
  const { transcript, updatedAt, ...job } = backup;
  state.job = job;
  state.transcript = transcript || null;
  if (job.result && state.transcript) {
    log("지난 결과를 불러왔습니다.", "info");
    showResult({ fillDrafts: true });
    return;
  }
  if (job.recording) {
    // 녹음 중에 탭이 닫혔다: 보관함에 남은 데까지를 녹음으로 보고 정리한다.
    const rec = (await store.list()).find((r) => r.recId === job.recId);
    Object.assign(job, { recording: false, interrupted: true, durationSec: rec?.durationSec || job.durationSec || 0 });
    log("녹음이 중간에 끊겼어요. 보관함에 남은 데까지 정리해요.", "warn");
  }
  if (job.timing && !job.timing.doneAt && Number.isFinite(job.timing.origin)) {
    addTimingNote(job.timing, "새로고침 뒤 이어서 정리해, 전체 시간에 쉰 시간이 들어 있어요.");
  }
  log("정리하다 만 대화를 이어 갑니다. 받아적은 조각은 다시 부르지 않아요.", "info");
  await processJob();
}

// ── 전체 파기 ──
async function purgeAll({ keepKey = false, keepHabits = false } = {}) {
  showError(el, "");
  state.busy?.controller.abort();
  stopEarly();
  if (recorder.isActive()) await recorder.stop();
  setMissionLocked(false);
  resetSession();
  await store.clearAll();
  if (!keepHabits && state.db) await clearIdbStore(state.db, STORE_HABIT_RECORDS);
  if (!keepKey) qrKey.end("purge");
  el.resumeBanner.classList.add("hidden");
  el.statUsedModel.textContent = "-";
  drawIdleWaveform(el.waveformCanvas);
  await refreshRecordings();
  await refreshHistory();
  goTo("home");
  log(keepHabits ? "남아 있던 대화와 녹음을 지웠습니다." : "대화·녹음·내 분석 기록과 QR로 받은 키를 모두 지웠습니다.", "ok");
}

// ── 이벤트 ──
function bindEvents() {
  el.btnHome.addEventListener("click", () => {
    if (!recorder.isActive() && !state.busy) goTo("home");
  });
  el.connectionChip.addEventListener("click", () => openSettings());
  el.missionSelect.addEventListener("change", () => {
    saveMissionPref(el.missionSelect.value);
    syncMissionChip();
  });
  el.btnCopyNodeCmd.addEventListener("click", () => copyTextToClipboard("node server.mjs", el.btnCopyNodeCmd, "복사"));
  el.btnRecheckProxy.addEventListener("click", detectLocalProxy);

  // 연결 설정
  el.btnSwitchProvider.addEventListener("click", () => {
    setProvider(selectedProvider() === "gemini" ? "gateway" : "gemini");
    resetConnectionState();
    persistInputs();
    if (selectedProvider() === "gateway") {
      if (!state.directMode) detectLocalProxy();
      el.gatewayBaseUrlInput.focus();
    } else {
      el.apiKeyInput.focus();
    }
  });
  el.apiKeyInput.addEventListener("input", () => {
    resetConnectionState();
    persistInputs();
    refreshRecordings(); // 키가 생기면 보관 녹음에 '이 녹음 정리하기'가 나타난다
  });
  // 다른 키(다른 프로젝트)는 한도가 따로라 건너뛰던 모델 기억을 지운다.
  el.apiKeyInput.addEventListener("change", () => modelSkipMemory()?.clear());
  el.gatewayBaseUrlInput.addEventListener("input", () => {
    resetConnectionState();
    persistInputs();
  });
  el.gatewayBaseUrlInput.addEventListener("blur", () => {
    const raw = el.gatewayBaseUrlInput.value.trim();
    el.gatewayBaseUrlInput.value = raw ? normalizeGatewayBaseUrl(raw) : "";
    persistInputs();
  });
  el.rememberKeyCheckbox.addEventListener("change", persistInputs);
  el.btnToggleKey.addEventListener("click", () => {
    const isPw = el.apiKeyInput.type === "password";
    el.apiKeyInput.type = isPw ? "text" : "password";
    el.btnToggleKey.textContent = isPw ? "숨기기" : "보기";
  });
  el.btnClearKey.addEventListener("click", () => {
    qrKey.end("purge");
    el.apiKeyInput.value = "";
    el.gatewayBaseUrlInput.value = "";
    el.rememberKeyCheckbox.checked = false;
    clearStoredGatewayConfig();
    modelSkipMemory()?.clear();
    resetConnectionState();
    el.modelSyncStatus.textContent = "저장된 키와 주소를 지웠습니다.";
    log("저장된 API 키와 주소를 지웠습니다.", "ok");
  });
  el.btnDiagnoseGateway.addEventListener("click", handleDiagnose);
  el.btnSyncModels.addEventListener("click", syncModels);
  el.btnClearModelSkips.addEventListener("click", () => {
    modelSkipMemory()?.clear();
    el.modelSyncStatus.textContent = "건너뛰던 모델을 다음 요청부터 다시 시도해요.";
    log("하루 한도·없는 모델 기억을 지웠습니다.", "info");
  });
  // 고급 설정을 펼칠 때만 모델 목록을 받는다(목록 조회도 요청이라 미리 하지 않음).
  el.advancedDetails.addEventListener("toggle", () => {
    if (el.advancedDetails.open && state.syncedModels.length === 0 && providerOf(getConfig()) !== "none") syncModels();
  });
  el.modelSelect.addEventListener("change", () => {
    const custom = el.modelSelect.value === "__custom__";
    el.customModelInput.classList.toggle("hidden", !custom);
    if (custom) el.customModelInput.focus();
  });
  el.webSpeechCheckbox.addEventListener("change", () => saveWebSpeechPref(el.webSpeechCheckbox.checked));
  el.settingsDialog.addEventListener("close", () => {
    qrKey.stopScan();
    syncConnectionUi();
    refreshRecordings();
    const after = state.afterSettings;
    state.afterSettings = null;
    if (after && providerOf(getConfig()) !== "none") after();
  });
  qrKey.bind();

  // 처음 화면
  el.btnStartRec.addEventListener("click", startRecording);
  el.btnImportFile.addEventListener("click", () => el.audioFileInput.click());
  el.audioFileInput.addEventListener("change", (e) => importAudioFile(e.target.files?.[0]));
  el.btnExportHabits.addEventListener("click", exportHabits);

  // 녹음 중
  el.btnPauseRec.addEventListener("click", togglePause);
  el.btnStopRec.addEventListener("click", stopRecording);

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
  el.btnUseSpeechText.addEventListener("click", runAnalysisFromSpeech);
  el.btnHintSettings.addEventListener("click", () => openSettings("녹음을 정리하려면 Gemini 키가 필요해요.", () => processJob()));
  el.btnCopyWebLlmPrompt.addEventListener("click", copyWebLlmPrompt);

  // 결과 (탭 전환은 그리기만 한다)
  el.tabDrafts.addEventListener("click", () => selectTab("drafts"));
  el.tabReflection.addEventListener("click", () => selectTab("reflection"));
  el.tabTranscript.addEventListener("click", () => selectTab("transcript"));
  el.btnCopyTranscript.addEventListener("click", () => copyTranscript(el.btnCopyTranscript));
  el.btnDownloadTranscript.addEventListener("click", downloadTranscript);
  el.btnCopyTranscriptLive.addEventListener("click", () => copyTranscript(el.btnCopyTranscriptLive));
  el.btnDownloadTranscriptLive.addEventListener("click", downloadTranscript);
  el.btnNewSession.addEventListener("click", () => {
    resetSession();
    goTo("home");
  });
  el.btnSwapRoles.addEventListener("click", swapResultRoles);
  el.btnRegenerateDrafts.addEventListener("click", regenerateDrafts);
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

  // 지난 작업·파기
  el.btnResume.addEventListener("click", resumeLastSession);
  el.btnResumeDiscard.addEventListener("click", () => {
    if (window.confirm("남아 있는 대화와 녹음을 모두 지울까요? 내 분석 기록은 남겨요. 되돌릴 수 없습니다.")) purgeAll({ keepKey: true, keepHabits: true });
  });
  el.btnPurgeAll.addEventListener("click", () => {
    if (window.confirm("대화·녹음·내 분석 기록과 QR로 받은 키를 모두 지울까요? 되돌릴 수 없습니다.")) purgeAll();
  });

  window.addEventListener("beforeunload", (e) => {
    if (recorder.isActive() || Boolean(state.busy)) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
}

async function init() {
  const stored = loadStoredGatewayConfig({ hash: window.location.hash, search: window.location.search });
  applyStoredConfig(stored);
  if (stored.fromLocation) log(`주소창에서 API 주소를 받았습니다 (${stored.baseUrl}).`, "info");
  el.webSpeechCheckbox.checked = loadWebSpeechPref();
  renderMissionOptions(el, MISSIONS, loadMissionPref());
  el.missionSelect.dataset.title = el.missionSelect.title;
  syncMissionChip();
  qrKey.restore();
  renderModelSelectOptions(el, [], modelListKind());
  drawIdleWaveform(el.waveformCanvas);
  bindEvents();
  goTo("home");

  if (selectedProvider() === "gateway" && !state.directMode) await detectLocalProxy();
  syncConnectionUi();

  try {
    state.db = await openDb();
  } catch (err) {
    log(`IndexedDB를 열지 못해 녹음은 이 탭에만 보관합니다: ${err.message}`, "warn");
  }
  try {
    await checkResumeOnLoad();
    await refreshHistory();
  } catch (err) {
    log(`지난 작업 확인 실패: ${err.message}`, "warn");
  }
  log("준비 완료", "info");
}

init();
