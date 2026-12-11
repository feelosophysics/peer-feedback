// 화면 흐름: 처음(home) → 녹음 중(recording) → 정리 중(process) → 결과(result: 초안 / 대화 돌아보기 탭)
// - 녹음은 약 14분짜리 조각 파일로 보관함(recordings.js)에 남고, 조각마다 받아적기 전용 모델(gemini-transcribe-1)이 화자를 구분해 받아적는다.
// - 조각 대본을 하나로 이은 뒤 한 번의 호출로 초안 두 개(화자 기준)와 두 사람의 말하기 관찰을 받는다.
// - 탭 전환·역할 바꾸기·'나는' 고르기는 모델을 부르지 않고 브라우저에서 다시 그린다.
import { GEMINI_DEFAULT_BASE_URL, SEGMENT_SECONDS, STORE_HABIT_RECORDS, TRANSCRIBE_CONCURRENCY } from "./constants.js";
import { estimateCallCount, planSegments, swapSectionLabels } from "./chunking.js";
import { buildAnalysis, buildObservationRecord, recordsToMarkdown, swapRoles } from "./habits.js";
import { buildTimelineFromMarks } from "./metrics.js";
import { analyzeConversation, assembleTranscript, numberedTranscriptOf, transcribeSegments } from "./pipeline.js";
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
import { canTranscribeAudio, generateJson, modelSkipMemory, providerOf, runDiagnostics, transcribeSegment } from "./llm.js";
import { readAudioDuration, splitAudioFile } from "./audio.js";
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
  tab: "drafts", // 결과 화면 탭: drafts | reflection
  db: null,
  provider: "gemini", // gemini | gateway (연결 설정에서 고른 쪽)
  directMode: isHostedHttpsOrigin(), // GitHub Pages 등 프록시 없는 HTTPS 페이지: 공급자 API를 직접 부른다
  localProxyAvailable: false,
  syncedModels: [],
  myRole: loadMyRolePref(), // 대화 돌아보기의 '나는 평가자/피평가자'
  connectionCheck: "", // "" 모름 | fail 키가 틀렸다고 확인됨
  speechLines: [], // 녹음 중 Chrome 받아적기가 확정한 줄(화자 표시 없음)
  // 이번 대화의 정리 작업. 새로고침해도 이어 가도록 localStorage에 남긴다.
  // { id, recId, startedAt, durationSec, missionId, speechText, segments: [조각 결과], result }
  job: null,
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
  onSpeechStatus: (mode, text) => setSpeechBadge(el, mode, text)
});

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
  try {
    const rec = await recorder.stop();
    el.speechInterimLine.textContent = "";
    if (!rec) {
      showError(el, "녹음 파일을 만들지 못했습니다.");
      goTo("home");
      return;
    }
    log(`녹음 끝 (${formatDuration(rec.durationSec)} · 조각 ${rec.segmentCount}개) · 보관함에 저장`, "ok");
    startJob({ recId: rec.recId, startedAt: rec.startedAt, durationSec: rec.durationSec });
    await processJob();
  } finally {
    el.btnStopRec.disabled = false;
  }
}

/** 새 대화를 시작할 때 지난 대화의 정리 결과를 비운다(보관 녹음과 내 분석 기록은 남긴다). */
function resetSession() {
  state.speechLines = [];
  state.job = null;
  state.transcript = null;
  state.view = null;
  el.liveTranscript.innerHTML = "";
  el.speechInterimLine.textContent = "";
  el.resultModelNote.textContent = "";
  el.refineCard.open = false;
  el.transcriptDetails.open = false;
  clearSessionBackup();
  showError(el, "");
}

// ── 정리 작업 ──
function startJob({ recId, startedAt, durationSec }) {
  el.resumeBanner.classList.add("hidden");
  state.job = {
    id: generateId("conv"),
    recId,
    startedAt,
    durationSec,
    missionId: selectedMission()?.id || "",
    speechText: state.speechLines.join("\n"),
    segments: [],
    result: null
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

function llmHooks(signal) {
  return {
    signal,
    onLog: (msg, level) => {
      log(msg, level);
      if (level === "info" || level === "warn") setBusyText(msg);
    },
    onModelUsed: (modelId) => {
      el.statUsedModel.textContent = modelId;
    }
  };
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

function renderProcessSummary(segmentCount) {
  const calls = estimateCallCount(segmentCount);
  const minutes = Math.max(1, Math.round((state.job?.durationSec || 0) / 60));
  el.processSummary.textContent =
    `녹음 약 ${minutes}분 · 조각 ${segmentCount}개 · 모델 호출 약 ${calls}번(받아적기 ${segmentCount} + 초안·분석 1). ` +
    "하루 한도에 걸린 모델은 건너뛰고 다음 모델로 이어 가요.";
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
  renderProcessSummary(segments.length);
  if (job.segments.length === 0) job.segments = segments.map((s) => ({ index: s.index, startSec: s.startSec, state: "pending" }));
  renderSegmentList(el.segmentList, job.segments);
  setAnalysisStep("받아적기가 끝나면 시작해요");

  const todo = job.segments.filter((r) => r.state !== "done").length;
  if (todo > 0 && !allowMissing) {
    try {
      await runBusy(`조각 ${segments.length}개를 받아적는 중… 조각마다 20초–1분쯤 걸려요`, async (signal) => {
        job.segments = await transcribeSegments({
          segments,
          results: job.segments,
          signal,
          concurrency: TRANSCRIBE_CONCURRENCY,
          transcribe: ({ blob, previousLines, overlapSec }) =>
            transcribeSegment({ config: getConfig(), blob, mission: jobMission(), previousLines, overlapSec, ...llmHooks(signal) }),
          onProgress: (results) => {
            // 조각을 동시에 받아적으므로, 다른 작업으로 바뀐 뒤 늦게 끝난 조각은 화면에 쓰지 않는다.
            if (state.job !== job) return;
            job.segments = results;
            renderSegmentList(el.segmentList, results);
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
    return;
  }
  await runAnalysis();
}

/** 조각 대본을 이어 초안·분석을 받는다(호출 1번, 응답이 잘리면 관찰만 2번 더). */
async function runAnalysis() {
  const job = state.job;
  if (!job.segments.some((r) => r.state === "done")) return;
  state.transcript = { ...assembleTranscript(job.segments), unlabeled: false };
  await analyzeAndShow();
}

async function runAnalysisFromSpeech() {
  const job = state.job;
  const lines = job.speechText.split(/\n+/).map((t) => t.trim()).filter(Boolean);
  state.transcript = { entries: lines.map((text) => ({ speaker: "", start: null, end: null, text })), sections: [], unlabeled: true };
  renderSegmentList(el.segmentList, []);
  el.processSummary.textContent = "화자 구분 없이 Chrome 받아적기 글로 정리해요. 화자는 모델이 문맥으로 짐작합니다.";
  await analyzeAndShow();
}

async function analyzeAndShow() {
  const job = state.job;
  const { entries, unlabeled } = state.transcript;
  showProcessActions();
  setAnalysisStep(`대본 ${entries.length}줄로 쓰는 중…`, "is-working");
  persistJob();
  try {
    await runBusy("초안과 대화 분석을 쓰는 중… 보통 20–90초 걸려요", async (signal) => {
      const hooks = llmHooks(signal);
      const res = await analyzeConversation({
        entries,
        unlabeled,
        mission: jobMission(),
        tone: el.toneSelect.value,
        length: el.lengthSelect.value,
        onLog: hooks.onLog,
        generate: (prompt) => generateJson({ config: getConfig(), prompt, ...hooks })
      });
      job.result = { ...res, createdAt: Date.now() };
      setAnalysisStep(`완료 · ${res.modelId}${res.calls > 1 ? ` · 호출 ${res.calls}번` : ""}`, "is-done");
      log(`초안·분석 완료 (${res.modelId}, 호출 ${res.calls}번)`, "ok");
      persistJob();
      showResult({ fresh: true });
    });
  } catch (err) {
    noteKeyProblem(err);
    setAnalysisStep("실패", "is-failed");
    showError(el, `초안·분석을 만들지 못했습니다:\n${err.message}`);
    log(`초안·분석 실패: ${err.message}`, "err");
    showProcessActions({ retryAnalysis: true, webLlm: true });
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
  const analysis = buildAnalysis(state.transcript.entries, res.analysisRaw || {});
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
    timeline: buildTimelineFromMarks(analysis.marks, roles),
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

function selectTab(tab) {
  state.tab = tab === "reflection" ? "reflection" : "drafts";
  const drafts = state.tab === "drafts";
  el.panelDrafts.classList.toggle("hidden", !drafts);
  el.panelReflection.classList.toggle("hidden", drafts);
  el.tabDrafts.classList.toggle("is-active", drafts);
  el.tabReflection.classList.toggle("is-active", !drafts);
  el.tabDrafts.setAttribute("aria-selected", String(drafts));
  el.tabReflection.setAttribute("aria-selected", String(!drafts));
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
    if (record && state.view.analysis.hasCodes) await saveHabitRecord(state.db, record);
    else await deleteHabitRecord(state.db, job.id);
    await refreshHistory();
  } catch (err) {
    log(`내 분석 기록 저장 실패: ${err.message}`, "warn");
  }
}

async function refreshHistory() {
  const records = state.db ? await listHabitRecords(state.db) : [];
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
  if (backup) parts.push(backup.result ? "정리한 대화 결과" : "정리하다 만 대화");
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
  log("정리하다 만 대화를 이어 갑니다. 받아적은 조각은 다시 부르지 않아요.", "info");
  await processJob();
}

// ── 전체 파기 ──
async function purgeAll({ keepKey = false, keepHabits = false } = {}) {
  showError(el, "");
  state.busy?.controller.abort();
  if (recorder.isActive()) await recorder.stop();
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
  el.btnRetryFailed.addEventListener("click", () => {
    for (const r of state.job?.segments || []) if (r.state === "failed") r.state = "pending";
    processJob();
  });
  el.btnContinuePartial.addEventListener("click", () => processJob({ allowMissing: true }));
  el.btnRetryAnalysis.addEventListener("click", () => (state.transcript ? analyzeAndShow() : processJob()));
  el.btnUseSpeechText.addEventListener("click", runAnalysisFromSpeech);
  el.btnHintSettings.addEventListener("click", () => openSettings("녹음을 정리하려면 Gemini 키가 필요해요.", () => processJob()));
  el.btnCopyWebLlmPrompt.addEventListener("click", copyWebLlmPrompt);

  // 결과 (탭 전환은 그리기만 한다)
  el.tabDrafts.addEventListener("click", () => selectTab("drafts"));
  el.tabReflection.addEventListener("click", () => selectTab("reflection"));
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
