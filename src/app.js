// 화면 흐름: 처음(home) → 녹음 중(recording) → 대본(review) → 결과(result)
// - 녹음은 보관함(recordings.js)에 한 파일로 남기고, Gemini 키가 있으면 그 녹음을 보내 화자 라벨 대본을 받는다.
// - 대본은 붙여넣은 화자 라벨 대본과 같은 경로로 돌아보기를 계산하고, 초안은 대본(글)으로 만든다.
import { GEMINI_AUTO_CHAIN_TEXT, GEMINI_DEFAULT_BASE_URL, GEMINI_DEFAULT_MODEL } from "./constants.js";
import { formatLabeledLine, parseLabeledTranscript } from "./transcript.js";
import { formatBytes, formatDuration, formatMMSS, generateId, isGeminiBaseUrl, normalizeGatewayBaseUrl, parseModelJson, salvageDraftsFromText, sanitizeDraftText } from "./utils.js";
import { computeFollowUpChains, normalizeCoaching, swapCoachingRoles } from "./coaching.js";
import { buildFullAnalysisPrompt, buildRefinePrompt, buildWebLlmPrompt, parseChecklistItems } from "./prompts.js";
import {
  ROLE_OPTIONS,
  alignTranscriptTimes,
  buildDialogueReport,
  buildLabeledUtterances,
  computeConversationMetrics,
  computeDialogueMetrics,
  guessSpeakerRoles,
  mergeChecklistCoverage,
  normalizeConversationPoints,
  numberTranscriptLines,
  resolveUtterances,
  splitTranscriptLines,
  swapSpeakerRoles,
  swapUtteranceSpeakers
} from "./metrics.js";
import {
  clearStoredGatewayConfig,
  clearTranscriptBackup,
  loadStoredGatewayConfig,
  loadTranscriptBackup,
  loadMissionPref,
  loadMyRolePref,
  loadWebSpeechPref,
  openDb,
  recordingFileName,
  saveStoredGatewayConfig,
  saveMissionPref,
  saveMyRolePref,
  saveTranscriptBackup,
  saveWebSpeechPref
} from "./storage.js";
import { MISSIONS, findMission } from "./missions.js";
import { checkLocalProxyHealth, fetchAvailableModels, isHostedHttpsOrigin, resetGatewayFeatureCache } from "./provider-openai.js";
import { isLowerTierGeminiModel, listGeminiModels } from "./provider-gemini.js";
import { canTranscribeAudio, generateJson, providerOf, runDiagnostics, transcribeRecording } from "./llm.js";
import { createRecordingStore } from "./recordings.js";
import { createRecorder } from "./recorder.js";
import { createQrKeySession } from "./qr-key.js";
import { createQrKeyController } from "./qr-key-ui.js";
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
  renderLabeledPanel,
  renderMissionOptions,
  renderModelSelectOptions,
  renderPointsList,
  renderReflection,
  renderResults,
  setSpeechBadge,
  showError,
  showScreen,
  updateCharCount,
  updateStatusBadge
} from "./ui.js";

const el = collectElements();
const DEFAULT_REFLECTION_BADGE = el.reflectionBadge.textContent;
const DEFAULT_REFLECTION_NOTE = el.reflectionNote.textContent;
const SOURCE_LABEL = { speech: "Chrome 받아적기", gemini: "Gemini 받아적기 · 화자 구분", paste: "붙여넣은 대본" };

const state = {
  screen: "home",
  db: null,
  provider: "gemini", // gemini | gateway (연결 설정에서 고른 쪽)
  directMode: isHostedHttpsOrigin(), // GitHub Pages 등 프록시 없는 HTTPS 페이지: 공급자 API를 직접 부른다
  localProxyAvailable: false,
  syncedModels: [],
  myRole: loadMyRolePref(), // 대화 돌아보기의 '나는 평가자/피평가자'
  connectionCheck: "", // "" 확인 전 | ok 키 확인됨 | fail 확인 실패
  timedLines: [], // [{ t: 녹음 경과 초, text }] Chrome 받아적기가 확정한 줄마다 (시간 흐름용)
  totalActiveSeconds: 0,
  currentRec: null, // 이번 대화의 녹음 { recId, startedAt, mime, size, durationSec }
  transcriptSource: "", // speech | gemini | paste
  transcriptModel: "", // Gemini 대본을 받아적은 모델
  speechBackupText: "", // Gemini 대본으로 바꾸기 전의 Chrome 받아적기 대본
  labeled: null, // 화자 라벨 대본을 알아봤을 때: { parsed, roles }
  finalResult: null,
  analyzedChecklist: "", // 마지막으로 대본을 분석할 때 쓴 체크 항목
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
  if (!el.apiKeyInput.disabled) el.apiKeyInput.placeholder = KEY_PLACEHOLDER[state.provider];
}

// 키나 주소를 붙여넣고 잠시 뒤 연결을 확인한다. 따로 누를 버튼이 없도록.
let autoDiagnoseTimer = null;
function scheduleAutoDiagnose() {
  clearTimeout(autoDiagnoseTimer);
  autoDiagnoseTimer = setTimeout(() => {
    const config = getConfig();
    if (config.apiKey.length >= 20 && (selectedProvider() === "gemini" || config.baseUrl)) handleDiagnose();
  }, 800);
}
let diagnoseSeq = 0; // 키를 바꿔 다시 확인하면 앞선 확인 결과는 버린다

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
  syncTranscribeHint();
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
  onApply: (rec, { restored }) => {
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
    if (!restored) handleDiagnose();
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

async function syncModels(silent = false) {
  const config = getConfig();
  const provider = providerOf(config);
  if (provider === "none") {
    if (!silent) el.modelSyncStatus.textContent = "키를 먼저 넣어 주세요.";
    return;
  }
  if (provider === "openai" && needsProxy()) return;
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
    el.modelSyncStatus.textContent = describeModelList(models);
    // 모델 목록을 받았으면 키는 유효하다(글 생성 요청은 쓰지 않음).
    if (provider === "gemini" && !state.connectionCheck) {
      state.connectionCheck = "ok";
      syncConnectionUi();
    }
  } catch (err) {
    el.modelSyncStatus.textContent = `모델 목록을 받지 못했어요. 자동 설정은 그대로 씁니다 (${err.message})`;
    if (!silent) log(`모델 목록 받기 실패: ${err.message}`, "warn");
  }
}

function describeModelList(models) {
  if (!models.length) return "이 키로 쓸 수 있는 모델을 찾지 못했어요. 자동 설정은 그대로 씁니다.";
  return selectedProvider() === "gemini"
    ? `이 키로 쓸 수 있는 모델 ${models.length}개 · 자동은 ${GEMINI_DEFAULT_MODEL}, 붐비면 ${GEMINI_AUTO_CHAIN_TEXT}`
    : `모델 ${models.length}개 확인됨 · 자동은 ${models[0]}부터 씁니다.`;
}

async function handleDiagnose() {
  showError(el, "");
  const config = getConfig();
  if (selectedProvider() === "gateway" && !config.baseUrl) {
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
  const seq = ++diagnoseSeq;
  const stepLabels = providerOf(config) === "gemini" ? ["1. 키 확인", "2. 글 생성"] : ["1. 실행기", "2. 키·모델", "3. 글 생성"];
  try {
    const result = await runDiagnostics({
      config,
      directMode: state.directMode,
      onProgress: ({ step, stepText }) => {
        if (seq === diagnoseSeq) {
          renderDiagnosticsBox(el, { variant: "loading", stepIndex: step, stepLabels, title: stepText, detail: "잠시만 기다려 주세요." });
        }
      }
    });
    if (seq !== diagnoseSeq) return;
    if (result.syncedModels?.length) {
      state.syncedModels = result.syncedModels;
      renderModelSelectOptions(el, result.syncedModels, modelListKind());
      el.modelSyncStatus.textContent = describeModelList(result.syncedModels);
    }
    if (result.status === "proxy_missing") state.localProxyAvailable = false;
    else if (result.runtime && result.runtime !== "direct") state.localProxyAvailable = true;
    syncConnectionUi();

    const ok = result.status === "text_ready";
    state.connectionCheck = ok ? "ok" : "fail";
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
    state.totalActiveSeconds = sec;
    el.timerDisplay.textContent = formatDuration(sec);
    if (sec % 5 === 0) persistTranscriptBackupNow();
  },
  onLine: (txt, elapsedSec) => {
    if (Number.isFinite(elapsedSec)) state.timedLines.push({ t: elapsedSec, text: txt });
    const prev = el.liveTranscriptTextarea.value.trim();
    el.liveTranscriptTextarea.value = prev ? `${prev}\n${txt}` : txt;
    appendLiveLine(el, txt);
    persistTranscriptBackupNow();
  },
  onInterim: (interim) => {
    el.speechInterimLine.textContent = interim ? `인식 중: ${interim}` : "";
  },
  onSpeechStatus: (mode, text) => setSpeechBadge(el, mode, text)
});

async function startRecording() {
  showError(el, "");
  if (el.liveTranscriptTextarea.value.trim() && !window.confirm("지금 대본을 지우고 새로 녹음할까요? 지난 녹음 파일은 보관함에 남아요.")) {
    return;
  }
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
    persistTranscriptBackupNow();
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
    persistTranscriptBackupNow();
    state.speechBackupText = el.liveTranscriptTextarea.value.trim();
    state.transcriptSource = state.speechBackupText ? "speech" : "";
    if (rec) {
      const list = await store.list();
      state.currentRec = list.find((r) => r.recId === rec.recId) || { ...rec, size: 0 };
      log(`녹음 끝 (${formatDuration(rec.durationSec)}) · 보관함에 저장`, "ok");
    }
    goTo("review");
    await refreshRecordings();
    refreshLabeledTranscript();
    syncTranscriptMeta();
    if (state.currentRec && canTranscribeAudio(getConfig())) await transcribeCurrentRecording();
  } finally {
    el.btnStopRec.disabled = false;
  }
}

/** 새 대화를 시작할 때 지난 대화의 대본·결과를 비운다(보관 녹음은 남긴다). */
function resetSession() {
  state.timedLines = [];
  state.totalActiveSeconds = 0;
  state.currentRec = null;
  state.transcriptSource = "";
  state.speechBackupText = "";
  state.finalResult = null;
  state.labeled = null;
  el.liveTranscriptTextarea.value = "";
  el.liveTranscript.innerHTML = "";
  el.speechInterimLine.textContent = "";
  el.reviewerDraftTextarea.value = "";
  el.revieweeDraftTextarea.value = "";
  el.resultModelNote.textContent = "";
  el.refineCard.open = false;
  clearTranscriptBackup();
  renderLabeledView();
  syncTranscriptMeta();
  showError(el, "");
}

// ── 모델 호출 공통: 진행 표시와 취소 ──
async function runBusy(label, task) {
  if (state.busy) return undefined;
  const controller = new AbortController();
  state.busy = { controller };
  renderBusy(el, label, { cancellable: true });
  setActionsDisabled(true);
  syncTranscribeHint();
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
    setActionsDisabled(false);
  }
}

function setActionsDisabled(disabled) {
  for (const id of ["btnGenerate", "btnTranscribe", "btnRegenerateDrafts", "btnSwapRoles", "btnStartRec"]) {
    el[id].disabled = disabled;
  }
}

// forDraft: 초안을 쓴 모델은 결과 화면에도 적어 둔다(예비 모델로 넘어갔는지 보이게).
function llmHooks(signal, { forDraft = false } = {}) {
  return {
    signal,
    onLog: (msg, level) => log(msg, level),
    onModelUsed: (modelId) => {
      el.statUsedModel.textContent = modelId;
      if (forDraft) el.resultModelNote.textContent = `· 사용한 모델: ${modelId}`;
    }
  };
}

// ── Gemini로 녹음 받아적기 ──
async function transcribeCurrentRecording() {
  const rec = state.currentRec;
  if (!rec) return;
  if (!canTranscribeAudio(getConfig())) {
    openSettings("녹음을 받아적으려면 Gemini 키가 필요해요.", transcribeCurrentRecording);
    return;
  }
  const minutes = Math.max(1, Math.round((rec.durationSec || 0) / 60));
  try {
    await runBusy(`녹음(약 ${minutes}분)을 Gemini가 받아적는 중… 긴 녹음은 1–3분쯤 걸려요`, async (signal) => {
      const blob = await store.loadBlob(rec.recId);
      if (!blob) throw new Error("보관함에서 녹음을 찾지 못했습니다. 이미 삭제되었을 수 있습니다.");
      const { text, modelId } = await transcribeRecording({
        config: getConfig(),
        blob,
        memo: el.missionMemoInput.value,
        mission: selectedMission(),
        ...llmHooks(signal)
      });
      const current = el.liveTranscriptTextarea.value.trim();
      if (current && state.transcriptSource !== "gemini") state.speechBackupText = current;
      el.liveTranscriptTextarea.value = text;
      state.transcriptSource = "gemini";
      state.transcriptModel = modelId;
      const parsed = refreshLabeledTranscript({ rewrite: true });
      persistTranscriptBackupNow();
      if (isLowerTierGeminiModel(modelId)) {
        log(`앞 모델들이 붐벼 예비 모델 ${modelId}로 받아적었어요. 화자 구분이 덜 정확할 수 있으니 대본을 한 번 살펴봐 주세요.`, "warn");
      }
      log(
        parsed
          ? `Gemini 받아적기 완료 (${modelId} · 화자 ${parsed.speakers.length}명 · ${parsed.entries.length}줄)`
          : `Gemini 받아적기 완료 (${modelId}) · 화자 라벨 형식을 알아보지 못해 일반 대본으로 씁니다`,
        parsed ? "ok" : "warn"
      );
    });
  } catch (err) {
    const fallback = state.speechBackupText ? " 지금 대본 칸의 Chrome 받아적기 대본으로 초안을 만들 수도 있어요." : "";
    showError(el, `녹음 받아적기에 실패했습니다: ${err.message}${fallback}\n녹음은 보관함에 그대로 있어 다시 시도할 수 있습니다.`);
    log(`받아적기 실패: ${err.message}`, "err");
  } finally {
    syncTranscriptMeta();
  }
}

// ── 대본 ──
function persistTranscriptBackupNow() {
  saveTranscriptBackup({
    transcriptText: el.liveTranscriptTextarea.value,
    missionMemo: el.missionMemoInput.value,
    totalActiveSeconds: state.totalActiveSeconds,
    timedLines: state.timedLines,
    checklistText: el.checklistInput.value
  });
}

/** 대본 출처 표시, 받아적기 안내, Chrome 대본으로 되돌리기 안내를 지금 상태에 맞춘다. */
function syncTranscriptMeta() {
  let label = SOURCE_LABEL[state.transcriptSource];
  // Gemini 대본이면 받아적은 모델도 배지에 보인다(예비 모델이면 표시).
  if (state.transcriptSource === "gemini" && state.transcriptModel) {
    label += ` · ${state.transcriptModel}${isLowerTierGeminiModel(state.transcriptModel) ? " (예비)" : ""}`;
  }
  el.transcriptSourceBadge.textContent = label || "";
  el.transcriptSourceBadge.classList.toggle("hidden", !label);
  el.speechBackupNote.classList.toggle("hidden", !(state.transcriptSource === "gemini" && state.speechBackupText));
  syncTranscribeHint();
}

function syncTranscribeHint() {
  const show = Boolean(state.currentRec) && state.transcriptSource !== "gemini" && !state.busy;
  el.transcribeHint.classList.toggle("hidden", !show);
  if (!show) return;
  const canGemini = canTranscribeAudio(getConfig());
  el.transcribeHintText.textContent = canGemini
    ? "녹음을 Gemini에 보내 화자를 구분한 대본을 받을 수 있어요."
    : "Gemini 키를 연결하면 이 녹음을 화자별로 받아적어요. 지금은 Chrome 받아적기 대본으로 초안을 만들 수 있어요.";
  el.btnTranscribe.classList.toggle("hidden", !canGemini);
  el.btnHintSettings.classList.toggle("hidden", canGemini);
}

function getChecklistItems() {
  return parseChecklistItems(el.checklistInput.value);
}

// 대본을 줄로 나누고, 줄마다 녹음 경과 초를 맞추고, 모델에 보낼 번호 붙은 대본을 만든다.
// 화자 라벨 대본이면 정리된 한 줄 형식을 쓰고, 시각은 라벨의 시작 시각(시각 이상 줄은 null)을 쓴다.
function prepareTranscript(text) {
  const labeled = parseLabeledTranscript(text);
  if (labeled) {
    const lines = labeled.entries.map(formatLabeledLine);
    const times = labeled.entries.map((e) => (e.timeIssue || !Number.isFinite(e.start) ? null : e.start));
    return { lines, times, numbered: numberTranscriptLines(lines), labeled, roles: rolesFor(labeled) };
  }
  const lines = splitTranscriptLines(text);
  const times = alignTranscriptTimes(lines, state.timedLines);
  return { lines, times, numbered: numberTranscriptLines(lines), labeled: null, roles: null };
}

// 화면에서 고른 역할이 같은 화자들에 대한 것이면 그대로 쓰고, 아니면 질문 수로 새로 짐작한다.
function rolesFor(parsed) {
  const prev = state.labeled?.roles;
  if (prev && parsed.speakers.every((s) => prev[s]) && Object.keys(prev).length === parsed.speakers.length) {
    return { ...prev };
  }
  return guessSpeakerRoles(parsed.entries);
}

function rolesBannerText(roles) {
  const byRole = (role) => Object.keys(roles).filter((label) => roles[label] === role).join(", ");
  const others = byRole("그 외");
  return {
    speakerA: `평가자 — ${byRole("평가자") || "없음"} (화자 라벨 기준)`,
    speakerB: `피평가자 — ${byRole("피평가자") || "없음"}${others ? ` · 그 외 — ${others}` : ""}`
  };
}

function renderLabeledView() {
  if (!state.labeled) {
    renderLabeledPanel(el, null);
    return;
  }
  const { parsed, roles } = state.labeled;
  const metrics = computeDialogueMetrics(parsed.entries, roles);
  renderLabeledPanel(
    el,
    { parsed, roles, metrics, report: buildDialogueReport(metrics), roleOptions: ROLE_OPTIONS },
    { onRoleChange: changeLabeledRole, onSwap: swapLabeledRoles }
  );
}

/** 대본 칸을 다시 읽는다. rewrite가 true면 알아본 대본을 한 줄 형식으로 정리해 칸에 다시 쓴다. */
function refreshLabeledTranscript({ rewrite = false } = {}) {
  const text = el.liveTranscriptTextarea.value;
  const parsed = parseLabeledTranscript(text);
  if (!parsed) {
    state.labeled = null;
    renderLabeledView();
    return null;
  }
  const isNew = !state.labeled;
  state.labeled = { parsed, roles: rolesFor(parsed) };
  if (rewrite && parsed.normalizedText !== text.trim()) {
    el.liveTranscriptTextarea.value = parsed.normalizedText;
    persistTranscriptBackupNow();
  }
  if (isNew || rewrite) {
    log(
      `화자 라벨 대본 인식: 형식 ${parsed.format} · 화자 ${parsed.speakers.length}명 · 발언 ${parsed.entries.length}줄` +
        (parsed.timeIssueCount ? ` · 시각 이상 ${parsed.timeIssueCount}줄` : ""),
      "ok"
    );
  }
  renderLabeledView();
  return parsed;
}

// 한 사람의 역할을 바꾸면, 그 역할(평가자·피평가자)을 갖고 있던 사람은 바꾼 사람의 예전 역할을 받는다.
function changeLabeledRole(label, role) {
  if (!state.labeled) return;
  const roles = { ...state.labeled.roles };
  const prevRole = roles[label];
  if (role !== "그 외") {
    for (const other of Object.keys(roles)) {
      if (other !== label && roles[other] === role) roles[other] = prevRole;
    }
  }
  roles[label] = role;
  applyLabeledRoles(roles);
}

function swapLabeledRoles() {
  if (state.labeled) applyLabeledRoles(swapSpeakerRoles(state.labeled.roles));
}

// 역할이 바뀌면 지표 카드와(초안이 있으면) 결과 화면의 돌아보기·역할 표시를 함께 고친다. 초안은 다시 쓰지 않는다.
function applyLabeledRoles(roles) {
  state.labeled.roles = roles;
  renderLabeledView();
  const fr = state.finalResult;
  if (fr?.labeledRoles && fr.labeledEntries) {
    // 예전 평가자가 이제 피평가자면(맞바꿈) 사람을 따라 코칭도 바꾼다.
    const prevReviewer = Object.keys(fr.labeledRoles).find((l) => fr.labeledRoles[l] === "평가자");
    if (prevReviewer && roles[prevReviewer] === "피평가자") fr.reflection.coaching = swapCoachingRoles(fr.reflection.coaching);
    fr.labeledRoles = { ...roles };
    fr.inferredRoles = rolesBannerText(roles);
    el.roleSpeakerA.textContent = fr.inferredRoles.speakerA;
    el.roleSpeakerB.textContent = fr.inferredRoles.speakerB;
    const relations = fr.reflection?.utterances || [];
    fr.reflection.utterances = buildLabeledUtterances(fr.labeledEntries, roles).map((u, i) => ({
      ...u,
      relation: relations[i]?.relation ?? u.relation,
      followUp: relations[i]?.followUp ?? u.followUp
    }));
    fr.reflection.metrics = computeConversationMetrics(fr.reflection.utterances);
    showReflection();
  }
}

// 대화 돌아보기를 그린다. 꼬리질문 사슬은 말 묶음이 바뀔 때마다 다시 센다.
function showReflection() {
  const fr = state.finalResult;
  if (!fr) return;
  fr.reflection.chains = computeFollowUpChains(fr.reflection.utterances);
  renderReflection(el, fr.reflection, {
    myRole: state.myRole,
    onMyRoleChange: (role) => {
      state.myRole = role;
      saveMyRolePref(role);
      showReflection();
    }
  });
}

function useSpeechBackup() {
  const geminiText = el.liveTranscriptTextarea.value.trim();
  el.liveTranscriptTextarea.value = state.speechBackupText;
  state.speechBackupText = geminiText;
  state.transcriptSource = "speech";
  refreshLabeledTranscript();
  persistTranscriptBackupNow();
  syncTranscriptMeta();
  log("Chrome 받아적기 대본으로 바꿨습니다.", "info");
}

// ── 초안 ──
function getDraftOptions() {
  return {
    memo: el.missionMemoInput.value,
    mission: selectedMission(),
    checklistItems: getChecklistItems(),
    tone: el.toneSelect.value,
    length: el.lengthSelect.value
  };
}

/** 모델 응답을 결과 상태로 바꾼다. utterances: 이미 글자 수·시각으로 풀어 둔 말 묶음 */
function applyFinalResult(raw, utterances, prepared) {
  const labeled = prepared.labeled;
  const list = Array.isArray(utterances) ? utterances : [];
  // 장면 인용은 모델에 보낸 줄(라벨 대본이면 "[시각] 화자: 발언")과 대조한다.
  state.finalResult = {
    inferredRoles: labeled ? rolesBannerText(prepared.roles) : raw.inferredRoles || { speakerA: "평가자", speakerB: "피평가자" },
    conversationPoints: normalizeConversationPoints(raw.conversationPoints),
    reviewerToRevieweeDraft: sanitizeDraftText(raw.reviewerToRevieweeDraft),
    revieweeToReviewerDraft: sanitizeDraftText(raw.revieweeToReviewerDraft),
    reflection: {
      utterances: list,
      metrics: computeConversationMetrics(list),
      checklist: mergeChecklistCoverage(getChecklistItems(), raw.checklistCoverage),
      coaching: raw.coaching ? normalizeCoaching(raw.coaching, prepared.lines) : null,
      partial: Boolean(raw.salvaged)
    },
    // 라벨 대본이면 화자는 라벨 기준이고, 역할을 바꾸면 돌아보기를 다시 계산한다.
    labeledRoles: labeled ? { ...prepared.roles } : null,
    labeledEntries: labeled ? labeled.entries : null
  };
  el.reflectionBadge.textContent = labeled ? "화자 라벨 기준" : DEFAULT_REFLECTION_BADGE;
  el.reflectionNote.textContent = labeled
    ? "화자는 대본의 화자 라벨과 고른 역할을 따르고(그 외는 '불명'에 넣음), 질문은 물음표로 셌습니다. 미션 관련도·꼬리질문·다시 볼 장면은 모델이 표시했고, 숫자는 브라우저가 글자 수(공백 제외)로 셌습니다."
    : DEFAULT_REFLECTION_NOTE;
  renderResults(el, state.finalResult);
  showReflection();
}

async function generateDrafts() {
  showError(el, "");
  const transcriptText = el.liveTranscriptTextarea.value.trim();
  if (!transcriptText) {
    showError(el, "대본이 비어 있습니다. 녹음하거나 대화 내용을 붙여넣어 주세요.");
    el.liveTranscriptTextarea.focus();
    return;
  }
  if (providerOf(getConfig()) === "none") {
    openSettings("초안을 만들려면 API 키가 필요해요. 키가 없다면 '웹 LLM용 메시지 복사'를 쓰세요.", generateDrafts);
    return;
  }
  try {
    await runBusy("초안을 만드는 중… 보통 10–40초 걸려요", async (signal) => {
      const prepared = prepareTranscript(transcriptText);
      const prompt = buildFullAnalysisPrompt({ ...getDraftOptions(), numberedTranscript: prepared.numbered, labeledRoles: prepared.roles });
      const { text } = await generateJson({ config: getConfig(), prompt, ...llmHooks(signal, { forDraft: true }) });
      let parsed;
      try {
        parsed = parseModelJson(text);
      } catch (err) {
        // 응답 끝이 잘려 JSON을 못 읽어도 맨 앞의 초안은 살린다(돌아보기는 비워 둠).
        parsed = salvageDraftsFromText(text);
        if (!parsed) throw err;
        log(`응답이 중간에 끊겨(${text.length}자) 초안만 살렸습니다. 대화 돌아보기는 비어 있어요.`, "warn");
      }
      const utterances = prepared.labeled
        ? buildLabeledUtterances(prepared.labeled.entries, prepared.roles, parsed.utterances)
        : resolveUtterances(parsed.utterances, prepared.lines, prepared.times);
      applyFinalResult(parsed, utterances, prepared);
      clearTranscriptBackup();
      state.analyzedChecklist = el.checklistInput.value.trim();
      log(`대본(${transcriptText.length}자)으로 초안 생성 완료 · 자동 백업 대본은 지움`, "ok");
      goTo("result");
    });
  } catch (err) {
    showError(el, `초안을 만들지 못했습니다:\n${err.message}`);
    log(`초안 생성 실패: ${err.message}`, "err");
  }
}

async function regenerateDraftsFromPoints() {
  if (!state.finalResult) return;
  showError(el, "");
  const checkedPoints = state.finalResult.conversationPoints.filter((p) => p.checked !== false);
  if (checkedPoints.length === 0) {
    showError(el, "초안에 반영할 포인트를 1개 이상 골라 주세요.");
    return;
  }
  try {
    await runBusy("고른 포인트로 초안을 다시 쓰는 중…", async (signal) => {
      const prompt = buildRefinePrompt({
        memo: el.missionMemoInput.value,
        tone: el.toneSelect.value,
        length: el.lengthSelect.value,
        activePoints: checkedPoints,
        inferredRoles: state.finalResult.inferredRoles
      });
      const { text } = await generateJson({ config: getConfig(), prompt, ...llmHooks(signal, { forDraft: true }) });
      const parsed = parseModelJson(text);
      state.finalResult.reviewerToRevieweeDraft = sanitizeDraftText(parsed.reviewerToRevieweeDraft);
      state.finalResult.revieweeToReviewerDraft = sanitizeDraftText(parsed.revieweeToReviewerDraft);
      el.reviewerDraftTextarea.value = state.finalResult.reviewerToRevieweeDraft;
      el.revieweeDraftTextarea.value = state.finalResult.revieweeToReviewerDraft;
      updateCharCount(el.reviewerDraftTextarea, el.reviewerCharCount);
      updateCharCount(el.revieweeDraftTextarea, el.revieweeCharCount);
      log("고른 포인트로 초안 다시 쓰기 완료", "ok");
    });
  } catch (err) {
    showError(el, `초안을 다시 쓰지 못했습니다:\n${err.message}`);
    log(`초안 다시 쓰기 실패: ${err.message}`, "err");
  }
}

async function swapRolesAndRegenerate() {
  const fr = state.finalResult;
  if (!fr) return;
  const roles = fr.inferredRoles;
  [roles.speakerA, roles.speakerB] = [roles.speakerB || "", roles.speakerA || ""];
  for (const pt of fr.conversationPoints) {
    if (pt.speaker === "평가자") pt.speaker = "피평가자";
    else if (pt.speaker === "피평가자") pt.speaker = "평가자";
  }
  const reflection = fr.reflection;
  if (fr.labeledRoles) {
    // 라벨 대본: 라벨별 역할을 맞바꾸고 대본 화면의 돌아보기 카드도 같이 고친다.
    const swapped = swapSpeakerRoles(fr.labeledRoles);
    const sameSpeakers = state.labeled
      && Object.keys(swapped).length === state.labeled.parsed.speakers.length
      && state.labeled.parsed.speakers.every((s) => swapped[s]);
    if (sameSpeakers) {
      applyLabeledRoles(swapped);
    } else {
      fr.labeledRoles = swapped;
      fr.inferredRoles = rolesBannerText(swapped);
      reflection.coaching = swapCoachingRoles(reflection.coaching);
      reflection.utterances = swapUtteranceSpeakers(reflection.utterances);
      reflection.metrics = computeConversationMetrics(reflection.utterances);
    }
    Object.assign(roles, fr.inferredRoles);
  } else {
    reflection.coaching = swapCoachingRoles(reflection.coaching);
    reflection.utterances = swapUtteranceSpeakers(reflection.utterances);
    reflection.metrics = computeConversationMetrics(reflection.utterances);
  }
  el.roleSpeakerA.textContent = roles.speakerA;
  el.roleSpeakerB.textContent = roles.speakerB;
  renderPointsList(el, fr);
  showReflection();
  log("평가자 ↔ 피평가자를 바꾸고 초안을 다시 씁니다.", "info");
  await regenerateDraftsFromPoints();
}

function addCustomPoint() {
  if (!state.finalResult) return;
  const text = el.customPointInput.value.trim();
  if (!text) return;
  state.finalResult.conversationPoints.push({
    id: generateId("pt"),
    speaker: el.customPointSpeaker.value,
    topic: "",
    kind: el.customPointKind.value,
    quote: "",
    relation: "",
    summary: text,
    checked: true
  });
  el.customPointInput.value = "";
  renderPointsList(el, state.finalResult);
}

// API 키 없이 쓰도록, 대본과 상황·규칙을 합친 웹 LLM용 메시지를 클립보드에 복사한다.
async function copyWebLlmPrompt() {
  showError(el, "");
  const transcriptText = el.liveTranscriptTextarea.value.trim();
  if (!transcriptText) {
    showError(el, "대본이 비어 있습니다. 녹음하거나 대화 내용을 붙여넣은 뒤 누르세요.");
    el.liveTranscriptTextarea.focus();
    return;
  }
  const { lines, times, labeled, roles } = prepareTranscript(transcriptText);
  // 라벨 대본은 줄에 이미 [시각]이 들어 있어 번호만 붙인다. 받아적은 줄은 녹음 경과 시간을 (분:초)로 붙인다.
  const numberedTranscript = labeled
    ? numberTranscriptLines(lines)
    : lines
        .map((line, idx) => (Number.isFinite(times[idx]) ? `[${idx + 1}] (${formatMMSS(times[idx])}) ${line}` : `[${idx + 1}] ${line}`))
        .join("\n");
  const message = buildWebLlmPrompt({ ...getDraftOptions(), numberedTranscript, labeledRoles: roles });
  await copyTextToClipboard(message, el.btnCopyWebLlmPrompt, "웹 LLM용 메시지 복사");
  log(`웹 LLM용 메시지 복사(${message.length}자, 대본 ${lines.length}줄) · API로는 보내지 않음`, "ok");
}

// ── 녹음 파일 불러오기 ──
async function importAudioFile(file) {
  el.audioFileInput.value = "";
  if (!file) return;
  if (!canTranscribeAudio(getConfig())) {
    openSettings("녹음 파일을 받아적으려면 Gemini 키가 필요해요.", () => importAudioFile(file));
    return;
  }
  if (el.liveTranscriptTextarea.value.trim() && !window.confirm("지금 대본을 지우고 이 녹음 파일을 받아적을까요?")) return;
  resetSession();
  const recId = generateId("rec");
  const startedAt = file.lastModified || Date.now();
  const mime = file.type || (file.name.endsWith(".m4a") ? "audio/mp4" : "audio/mpeg");
  await store.saveChunk({ recId, seq: 0, mime, blob: file, startedAt, elapsedSec: 0 });
  state.currentRec = { recId, startedAt, mime, size: file.size, durationSec: 0 };
  log(`녹음 파일 불러옴: ${file.name} (${formatBytes(file.size)}) · 보관함에 저장`, "info");
  goTo("review");
  await refreshRecordings();
  await transcribeCurrentRecording();
}

// ── 보관 녹음 ──
function recordingHandlers() {
  return {
    onDownload: downloadRecording,
    onDelete: removeRecording,
    onTranscribe: canTranscribeAudio(getConfig()) ? transcribeKeptRecording : null,
    fileNameOf: (rec) => recordingFileName(rec.startedAt, rec.mime)
  };
}

async function transcribeKeptRecording(rec) {
  if (recorder.isActive() || state.busy) return;
  if (el.liveTranscriptTextarea.value.trim() && !window.confirm("지금 대본을 지우고 이 녹음을 받아적을까요?")) return;
  resetSession();
  state.currentRec = rec;
  el.auditLogDetails.open = false;
  goTo("review");
  await refreshRecordings();
  await transcribeCurrentRecording();
}

async function refreshRecordings() {
  const activeId = recorder.activeRecId();
  const list = (await store.list()).filter((r) => r.recId !== activeId);
  const handlers = recordingHandlers();
  const current = state.currentRec ? list.filter((r) => r.recId === state.currentRec.recId) : [];
  renderKeptRecordings(el.currentRecordingBox, current, { ...handlers, onTranscribe: null });
  renderKeptRecordings(el.keptAudioList, list, handlers);
  syncTranscribeHint();
  return list;
}

async function downloadRecording(rec) {
  const blob = await store.loadBlob(rec.recId);
  if (!blob) {
    showError(el, "녹음 파일을 찾지 못했습니다. 이미 삭제되었을 수 있습니다.");
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = recordingFileName(rec.startedAt, rec.mime);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  log(`녹음 내려받기: ${a.download} (${formatBytes(blob.size)})`, "ok");
}

async function removeRecording(rec) {
  if (!window.confirm("이 녹음을 브라우저에서 지울까요? 되돌릴 수 없습니다.")) return;
  await store.remove(rec.recId);
  if (state.currentRec?.recId === rec.recId) state.currentRec = null;
  await refreshRecordings();
  log(`보관 녹음 삭제: ${recordingFileName(rec.startedAt, rec.mime)}`, "ok");
}

// ── 지난 작업 이어 보기 ──
async function checkResumeOnLoad() {
  const backup = loadTranscriptBackup();
  const recordings = await refreshRecordings();
  if (!backup && recordings.length === 0) return;
  const parts = [];
  if (backup) {
    const dur = backup.totalActiveSeconds > 0 ? ` (녹음 ${formatDuration(backup.totalActiveSeconds)})` : "";
    parts.push(`대본 ${backup.transcriptText.length.toLocaleString("ko-KR")}자${dur}`);
  }
  if (recordings.length) {
    parts.push(`녹음 ${recordings.length}개(${formatBytes(recordings.reduce((a, r) => a + r.size, 0))})`);
  }
  el.resumeDesc.textContent = `${parts.join(" · ")}가 이 브라우저에 남아 있어요. 이어서 보거나, 다 썼으면 지워 주세요.`;
  el.resumeBanner.classList.remove("hidden");
}

async function resumeLastSession() {
  el.resumeBanner.classList.add("hidden");
  const backup = loadTranscriptBackup();
  const recordings = await store.list();
  if (backup) {
    el.liveTranscriptTextarea.value = backup.transcriptText;
    el.missionMemoInput.value ||= backup.missionMemo;
    el.checklistInput.value ||= backup.checklistText;
    state.timedLines = backup.timedLines || [];
    state.totalActiveSeconds = backup.totalActiveSeconds || 0;
  }
  state.currentRec = recordings[0] || null;
  const parsed = refreshLabeledTranscript();
  state.transcriptSource = backup ? (parsed ? "paste" : "speech") : "";
  goTo("review");
  await refreshRecordings();
  syncTranscriptMeta();
  log("지난 작업을 대본 화면으로 불러왔습니다.", "info");
}

// ── 전체 파기 ──
async function purgeAll({ keepKey = false } = {}) {
  showError(el, "");
  state.busy?.controller.abort();
  if (recorder.isActive()) await recorder.stop();
  resetSession();
  await store.clearAll();
  if (!keepKey) qrKey.end("purge");
  el.resumeBanner.classList.add("hidden");
  el.statUsedModel.textContent = "-";
  drawIdleWaveform(el.waveformCanvas);
  await refreshRecordings();
  goTo("home");
  log(keepKey ? "대본·녹음·결과를 지웠습니다." : "대본·녹음·결과와 QR로 받은 키를 모두 지웠습니다.", "ok");
}

// ── 이벤트 ──
function bindEvents() {
  el.btnHome.addEventListener("click", () => {
    if (!recorder.isActive()) goTo("home");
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
    scheduleAutoDiagnose();
  });
  el.gatewayBaseUrlInput.addEventListener("input", () => {
    resetConnectionState();
    persistInputs();
  });
  el.gatewayBaseUrlInput.addEventListener("blur", () => {
    const raw = el.gatewayBaseUrlInput.value.trim();
    el.gatewayBaseUrlInput.value = raw ? normalizeGatewayBaseUrl(raw) : "";
    persistInputs();
    scheduleAutoDiagnose();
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
    resetConnectionState();
    el.modelSyncStatus.textContent = "저장된 키와 주소를 지웠습니다.";
    log("저장된 API 키와 주소를 지웠습니다.", "ok");
  });
  el.btnDiagnoseGateway.addEventListener("click", handleDiagnose);
  el.btnSyncModels.addEventListener("click", () => syncModels(false));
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
  el.btnPasteTranscript.addEventListener("click", () => {
    if (el.liveTranscriptTextarea.value.trim() && !window.confirm("지금 대본을 지우고 새 대본을 붙여넣을까요?")) return;
    resetSession();
    state.transcriptSource = "paste";
    goTo("review");
    syncTranscriptMeta();
    el.liveTranscriptTextarea.focus();
  });
  el.btnImportFile.addEventListener("click", () => el.audioFileInput.click());
  el.audioFileInput.addEventListener("change", (e) => importAudioFile(e.target.files?.[0]));

  // 녹음 중
  el.btnPauseRec.addEventListener("click", togglePause);
  el.btnStopRec.addEventListener("click", stopRecording);

  // 대본
  el.btnCancelBusy.addEventListener("click", () => state.busy?.controller.abort());
  el.btnTranscribe.addEventListener("click", transcribeCurrentRecording);
  el.btnHintSettings.addEventListener("click", () =>
    openSettings("녹음을 받아적으려면 Gemini 키가 필요해요.", transcribeCurrentRecording)
  );
  el.btnUseSpeechBackup.addEventListener("click", useSpeechBackup);
  el.btnGenerate.addEventListener("click", generateDrafts);
  el.btnCopyWebLlmPrompt.addEventListener("click", copyWebLlmPrompt);
  el.btnLabeledSwap.addEventListener("click", swapLabeledRoles);

  el.liveTranscriptTextarea.addEventListener("input", persistTranscriptBackupNow);
  // 화자 라벨 대본을 붙여넣으면 알아보고 한 줄 형식으로 정리한다. 직접 고칠 때는 다시 읽기만 한다.
  el.liveTranscriptTextarea.addEventListener("paste", () => setTimeout(() => refreshLabeledTranscript({ rewrite: true }), 0));
  let labeledTimer = null;
  el.liveTranscriptTextarea.addEventListener("input", () => {
    clearTimeout(labeledTimer);
    labeledTimer = setTimeout(() => refreshLabeledTranscript(), 400);
  });
  const persistIfTranscript = () => {
    if (el.liveTranscriptTextarea.value.trim()) persistTranscriptBackupNow();
  };
  el.missionMemoInput.addEventListener("input", persistIfTranscript);
  el.checklistInput.addEventListener("input", persistIfTranscript);

  // 결과
  el.btnBackToReview.addEventListener("click", () => goTo("review"));
  el.btnNewSession.addEventListener("click", () => {
    resetSession();
    goTo("home");
  });
  el.btnSwapRoles.addEventListener("click", swapRolesAndRegenerate);
  // 체크 항목이 바뀌었으면 대본부터 다시 분석하고, 아니면 고른 포인트·말투·분량으로 초안만 다시 쓴다.
  el.btnRegenerateDrafts.addEventListener("click", () =>
    el.checklistInput.value.trim() !== state.analyzedChecklist ? generateDrafts() : regenerateDraftsFromPoints()
  );
  el.btnAddCustomPoint.addEventListener("click", addCustomPoint);
  el.customPointInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addCustomPoint();
    }
  });
  el.reviewerDraftTextarea.addEventListener("input", () => updateCharCount(el.reviewerDraftTextarea, el.reviewerCharCount));
  el.revieweeDraftTextarea.addEventListener("input", () => updateCharCount(el.revieweeDraftTextarea, el.revieweeCharCount));
  el.btnCopyReviewer.addEventListener("click", () => copyTextToClipboard(el.reviewerDraftTextarea.value, el.btnCopyReviewer, "복사"));
  el.btnCopyReviewee.addEventListener("click", () => copyTextToClipboard(el.revieweeDraftTextarea.value, el.btnCopyReviewee, "복사"));

  // 지난 작업·파기
  el.btnResume.addEventListener("click", resumeLastSession);
  el.btnResumeDiscard.addEventListener("click", () => {
    if (window.confirm("남아 있는 대본과 녹음을 모두 지울까요? 되돌릴 수 없습니다.")) purgeAll({ keepKey: true });
  });
  el.btnPurgeAll.addEventListener("click", () => {
    if (window.confirm("대본·녹음·결과와 QR로 받은 키를 모두 지울까요? 되돌릴 수 없습니다.")) purgeAll();
  });

  window.addEventListener("beforeunload", (e) => {
    const unfinished = recorder.isActive() || Boolean(state.busy) || (el.liveTranscriptTextarea.value.trim() && !state.finalResult);
    if (unfinished) {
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
  } catch (err) {
    log(`지난 작업 확인 실패: ${err.message}`, "warn");
  }
  if (providerOf(getConfig()) !== "none") syncModels(true);
  log("준비 완료", "info");
}

init();
