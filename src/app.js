// 화면 흐름: 처음(home) → 녹음 중(recording) → 정리 중(process) → 결과(result: 초안 / 대화 돌아보기 / 대본 탭)
// - 녹음은 약 14분짜리 조각 파일로 보관함(recordings.js)에 남고, 조각마다 받아적기 전용 모델(gemini-transcribe-1)이 화자를 구분해 받아적는다.
// - 녹음하는 동안 닫힌 조각은 바로 받아적어 두고(미리 받아적기), 녹음을 끝내면 남은 조각만 받아적는다.
// - 받아적은 대본은 초안·분석을 기다리지 않고 처리 화면에 바로 보인다.
// - 조각 대본을 하나로 이은 뒤 한 번의 호출로 초안 두 개(화자 기준)와 두 사람의 말하기 관찰을 받는다.
// - 키가 없으면 Chrome 음성인식으로 받아적고, 결과는 화자 구분 없는 대본과 웹 LLM용 메시지다.
// - 여러 사람이 쓰는 PC라 대화 데이터는 한 번에 하나만 두고, 파기 버튼이나 보관 기한(data-lease.js)으로 지운다.
// - 탭 전환·역할 바꾸기·'나는' 고르기는 모델을 부르지 않고 브라우저에서 다시 그린다.
import { FLASH_STORAGE, GEMINI_DEFAULT_BASE_URL, MAX_PAUSE_MS, MAX_RECORDING_SEC, MEMO_STORAGE, PROMPT_EDIT_STORAGE, TRANSCRIBE_CONCURRENCY } from "./constants.js";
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
import { formatDuration, generateId, gradeDraftAnswer, mergeRefinedDrafts, normalizeCriteria, parseModelJson, pauseOverLimit, recordingCapPhase } from "./utils.js";
import {
  clearLegacyLocalKeys,
  clearSessionBackup,
  loadSessionBackup,
  openDb,
  recordingFileName,
  saveSessionBackup
} from "./storage.js";
import { createMissionPref } from "./mission-pref.js";
import { setupOcean } from "./ocean-view.js";
import { MISSIONS, findMission } from "./missions.js";
import { canTranscribeAudio, generateJson, modelSkipMemory, transcribeSegment, transcribeSegmentEarly } from "./llm.js";
import { addTimingNote, createTiming, markPhase, summarizeTiming, timingToText } from "./timing.js";
import { renderTimingCard } from "./timing-view.js";
import { createRecordingStore } from "./recordings.js";
import { createRecorder } from "./recorder.js";
import { createQrKeySession } from "./qr-key.js";
import { createQrKeyController } from "./qr-key-ui.js";
import { createDataLease } from "./data-lease.js";
import { createMemo, insertStamp } from "./memo.js";
import { createPromptOverrides } from "./prompt-overrides.js";
import { createCarryView, editedTitles } from "./carry-view.js";
import { CARRY_MAX_CHARS } from "./qr-carry.js";
import { createPromptEditor } from "./prompt-view.js";
import { createTabAlert } from "./tab-alert.js";
import { partialDraftTexts } from "./gemini-race.js";
import { DRAFT_WAIT_USUAL, draftWaitNote } from "./wait-note.js";
import { createLiveTranscriber } from "./live-transcribe.js";
import { deleteOpenInteractions, missionVocabulary } from "./provider-transcribe.js";
import { setupChangelog } from "./changelog-view.js";
import { setupTour } from "./tour-view.js";
import { createCountGate, createUsageCounter, isCountedHost } from "./usage-count.js";
import { createGuestbook } from "./guestbook.js";
import { setupGuestbook } from "./guestbook-view.js";
import { renderUsage } from "./usage-view.js";
import { ENV_WARNINGS, detectEnvIssue } from "./env-check.js";
import { MENTOR, TEAM, isTeamMission, mentorGapNotice, pickMentor, sectionsWithoutMentor, teamRoles, toDisplayEntries, toTeamEntries } from "./team.js";
import { renderDraftCriteria, renderReflectionView, renderSegmentList, renderTranscriptView } from "./reflection-view.js";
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
// 일시정지 상한을 화면에 적는 말: 한 시간 단위면 "2시간", 아니면 "30분"
const PAUSE_LIMIT_TEXT = MAX_PAUSE_MS % 3600000 === 0 ? `${MAX_PAUSE_MS / 3600000}시간` : `${Math.round(MAX_PAUSE_MS / 60000)}분`;
const ACTIVITY_THROTTLE_MS = 10 * 1000;

const state = {
  screen: "home",
  tab: "drafts", // 결과 화면 탭: drafts | reflection | transcript
  db: null,
  connectionCheck: "", // "" 모름 | fail 키가 틀렸다고 확인됨
  speechLines: [], // 녹음 중 Chrome 받아적기가 확정한 줄(화자 표시 없음). 키가 없을 때만 쓴다.
  previewOnly: false, // 키가 있는 녹음: 녹음 중 글자는 미리 보기일 뿐 대본에 쓰지 않는다(대본은 transcribe-1)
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
  noMissionOk: false, // 미션 시트에서 '미션 없이 계속'을 골랐다(이번 녹음을 시작할 때까지만)
  pausedAt: null, // 일시정지한 시각(Date.now). 일시정지 중이 아니면 null
  leaving: false, // 모두 지우고 페이지를 새로 여는 중(떠나기 확인창을 띄우지 않는다)
  lastActivity: 0
};

const log = (msg, level) => addAuditLog(el, msg, level);
const store = createRecordingStore({ getDb: () => state.db });
const lease = createDataLease({ storage: window.localStorage });
// 메모장은 대화 데이터와 따로 둔다: 새 녹음을 시작해도 남고, 제 기한(30분 미사용)이나 '모두 지우기'로만 지운다.
const memo = createMemo({ storage: window.localStorage });
// 마지막에 고른 미션도 같은 기한으로 기억한다(앞사람의 미션이 다음 사람에게 골라져 있지 않게).
const missionPref = createMissionPref({ storage: window.localStorage });
let ocean = null; // 항해 배경(init에서 켠다)
// 고친 지시(말투·초안 규칙·형식 예시)도 메모장과 같은 기한을 따른다.
const promptEdits = createPromptOverrides({ storage: window.localStorage });
// 다른 탭에서 기다리는 사람에게 완료·멈춤을 탭 제목과 아이콘으로 알린다.
const tabAlert = createTabAlert({ doc: document, iconLink: document.getElementById("appIcon") });

// ── 사용 횟수 ──
const usage = createUsageCounter();
const shouldCountNow = createCountGate();

/** 첫 화면의 사용 횟수를 다시 읽는다. 읽지 못하면 화면은 그대로 둔다(처음이면 카드가 감춰진 채). */
async function refreshUsage() {
  if (!usage.enabled) return;
  try {
    renderUsage(el, await usage.load());
  } catch (err) {
    log(`사용 횟수를 읽지 못했어요: ${err.message}`, "warn");
  }
}

/** 녹음이 1분에 닿는 순간 한 번 센다(중간에 탭이 닫힌 녹음도 빠지지 않게). 녹음을 막지 않게 부르는 쪽은 기다리지 않는다. */
async function countUsage(recId, durationSec) {
  if (!usage.enabled || !shouldCountNow({ recId, durationSec, hostname: location.hostname })) return;
  try {
    await usage.add();
  } catch (err) {
    log(`사용 횟수를 세지 못했어요: ${err.message}`, "warn");
    return;
  }
  await refreshUsage();
}

// ── 방명록 ──
let guestbook = null;

/** 방명록을 준비한다. 내 PC에서는 가짜 저장소를 써서 시험 글이 실제 방명록에 올라가지 않게 한다. */
async function initGuestbook() {
  const local = !isCountedHost(location.hostname);
  const options = local ? { fetchFn: (await import("./guestbook-local.js")).createLocalFetch() } : {};
  el.gbLocal.classList.toggle("hidden", !local);
  guestbook = setupGuestbook(el, createGuestbook(options), { onLog: log });
  await guestbook.refresh();
}

// ── 미션 ──
/** 처음 화면에서 고른 미션(범용 용어·범위). 고르지 않았으면 null. */
function selectedMission() {
  return findMission(el.missionSelect.value);
}

/** 이 대화를 시작할 때 고른 미션 */
function jobMission() {
  return findMission(state.job?.missionId || "") || null;
}

/** 이 대화가 팀 미션(멘토 1명 + 팀원 여럿)인가. 미션은 녹음 시작 때 고정된다. */
function isTeamJob() {
  return isTeamMission(jobMission());
}

/** 녹음 중에는 미션을 바꾸지 못하게 한다(조각마다 다른 용어로 받아적지 않게). */
function setMissionLocked(locked) {
  el.missionSelect.disabled = locked;
}

// ── 화면 ──
function goTo(screen) {
  state.screen = screen;
  el.resultReady.classList.add("hidden");
  showScreen(screen);
  ocean?.setScreen(screen);
  // 녹음·정리·결과로 이어지는 동안에는 펼쳐 읽던 글을 그대로 둔다. 첫 화면은 다음 사람이 볼 수 있어 처음 모습으로 돌린다.
  if (screen === "home") guestbook?.fold();
  guestbook?.refresh();
}

// ── 녹음 시작과 키 있음·없음 고르기 ──
/** 키가 있는지에 맞춰 첫 화면의 안내를 바꾼다. */
function renderWay() {
  const connected = hasKey();
  el.heroSub.classList.toggle("hidden", !connected);
  // 키가 있든 없든 녹음하는 동안 음성이 실시간으로 Google로 간다(키가 있으면 Gemini 미리 보기, 없으면 Chrome 음성인식).
  // 무료 키의 제품 개선 활용은 목소리가 담기는 상대가 알아야 할 내용이라 여기에도 적는다.
  el.consentNote.textContent = connected
    ? "녹음 전에 상대에게 알리고 동의를 받아 주세요. 녹음하는 동안 음성이 실시간으로 Google(Gemini)로 가고, 무료 키라면 Google 제품 개선에 쓰일 수 있어요. 보낸 부분은 지워도 되돌릴 수 없어요. 녹음은 최대 5시간까지예요."
    : "녹음 전에 상대에게 알리고 동의를 받아 주세요. 녹음하는 동안 음성이 실시간으로 Google로 가고, 보낸 부분은 지워도 되돌릴 수 없어요. 녹음은 최대 5시간까지예요.";
}

/**
 * 시작 버튼: 미션을 고르지 않았으면 먼저 미션 시트로 묻는다(미션 없이 하려면 일부러 한 번 더 누르게).
 * 그다음 키가 있으면 바로 녹음하고, 없으면 쓰는 방식을 묻는다(공용 PC라 고른 방식은 기억하지 않는다).
 */
function onStartButton() {
  if (!selectedMission() && !state.noMissionOk) {
    openMissionDialog();
    return;
  }
  if (hasKey()) startRecording();
  else el.wayDialog.showModal();
}

function openMissionDialog() {
  renderMissionOptions(el.missionSheetSelect, MISSIONS, "");
  el.btnMissionGo.disabled = true;
  el.missionDialog.showModal();
}

/** 미션 시트에서 고른 뒤: missionId가 빈 문자열이면 미션 없이 이어 간다. */
function chooseMission(missionId) {
  el.missionDialog.close();
  if (missionId) {
    el.missionSelect.value = missionId;
    missionPref.set(missionId);
  } else {
    state.noMissionOk = true;
  }
  onStartButton();
}

/** 방식 고르기 창: 키 연결은 연결 창을 열고(연결한 뒤 녹음 버튼을 다시 누른다), 키 없이는 바로 녹음을 시작한다. */
function chooseWay(way) {
  el.wayDialog.close();
  if (way === "key") openSettings();
  else startRecording();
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
  renderConnectionChip(el, { connected: hasKey(), check: state.connectionCheck });
  renderWay();
  renderPromptState();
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
  isWorking: () => isWorking(),
  onLog: (msg, level) => log(msg, level),
  // 가져가기 QR의 고친 지시: 이 컴퓨터에 남아 있던 고친 글을 통째로 바꾼다.
  onCarry: (edits) => {
    promptEdits.replace(edits);
    renderPromptState();
    promptEditor.sync({ force: true });
    return editedTitles(promptEdits.get());
  },
  onApply: (rec, { restored }) => {
    // 다른 키(다른 프로젝트)는 한도가 따로라 건너뛰던 모델 기억을 지운다.
    if (!restored) modelSkipMemory()?.clear();
    el.apiKeyInput.value = "";
    resetConnectionState();
  },
  // 키가 기한으로 지워져도 대화 데이터는 건드리지 않는다: 방금 만든 초안까지 지워질 수 있어, 데이터는 제 기한(data-lease.js)만 따른다.
  onEnd: () => {
    resetConnectionState();
    renderEarlyStatus();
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
    renderRecordingCap(sec);
    countUsage(recorder.activeRecId(), sec);
  },
  onLine: (txt) => {
    appendLiveLine(el, txt);
    // 키가 있으면 Chrome 받아적기는 실시간 받아적기가 안 될 때의 미리 보기 보험이라 대본으로 남기지 않는다.
    if (state.previewOnly) return;
    state.speechLines.push(txt);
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

// 키가 있을 때 녹음 중 미리 보기: Gemini 실시간 받아적기. 안 되면 Chrome 받아적기를 대신 켠다(둘 다 보여 주기만).
const live = createLiveTranscriber({
  getApiKey: () => qrKey.useKey(),
  getVocabulary: () => missionVocabulary(jobMission()),
  onFinal: (txt) => appendLiveLine(el, txt),
  onInterim: (txt) => {
    el.speechInterimLine.textContent = txt ? `인식 중: ${txt}` : "";
  },
  onStatus: (mode, text) => setSpeechBadge(el, mode, text),
  onLog: (msg, level) => log(msg, level),
  onFail: () => {
    if (!recorder.isActive()) return;
    setLiveHead("chrome");
    log("녹음 중 미리 보기를 Chrome 음성인식으로 바꿨어요. 대본은 녹음 뒤 그대로 Gemini로 받아적어요.", "info");
    recorder.enableSpeech();
  }
});

/** 녹음 화면 받아적기 상자의 제목: 키 없이(대본), 실시간 미리 보기, Chrome 미리 보기(보험) */
function setLiveHead(kind) {
  el.liveHead.textContent = {
    speech: "받아적는 중 (Chrome 음성인식 · 화자 구분 없음)",
    live: "미리 보기 (Gemini 실시간 · 대본은 녹음 뒤 말한 사람을 나눠 다시 받아적어요)",
    chrome: "미리 보기 (Chrome 음성인식 · 대본은 녹음 뒤 말한 사람을 나눠 다시 받아적어요)"
  }[kind];
}

function isWorking() {
  return recorder.isActive() || Boolean(state.busy);
}

/** 이 브라우저에 지난 대화 데이터(정리 작업·녹음)가 있는가 */
async function hasLeftoverData() {
  if (loadSessionBackup()) return true;
  return (await store.list()).length > 0;
}

// 시작 버튼을 연달아 눌러도 녹음은 한 번만 시작한다(마이크가 열리기를 기다리는 사이 또 시작하면 끌 수 없는 녹음기가 남는다).
let startingRecording = false;

async function startRecording() {
  if (state.busy || startingRecording || recorder.isActive()) return;
  startingRecording = true;
  try {
    await beginRecording();
  } finally {
    startingRecording = false;
  }
}

async function beginRecording() {
  showError(el, "");
  // 대화 데이터는 하나만 둔다: 새로 녹음하면 지난 대화를 지운다.
  if (await hasLeftoverData()) {
    if (!window.confirm("지난 대화 데이터(녹음·대본·초안)를 지우고 새로 녹음할까요? 되돌릴 수 없어요.")) return;
    await discardConversation();
  }
  resetSession();
  state.previewOnly = hasKey();
  setLiveHead(state.previewOnly ? "live" : "speech");
  el.liveBox.classList.remove("hidden");
  try {
    await recorder.start();
  } catch (err) {
    showError(el, `마이크를 켜지 못했어요: ${err.message}\n주소창 왼쪽 아이콘에서 마이크 권한을 확인해 주세요.`);
    log(`마이크 시작 실패: ${err.message}`, "err");
    return;
  }
  // 마이크가 열리기를 기다리는 사이 지우기로 취소됐으면 녹음 화면으로 넘어가지 않는다.
  if (!recorder.isActive()) return;
  lease.start();
  // 작업은 녹음을 시작할 때 만든다: 미션을 고정하고, 녹음 중 미리 받아적은 조각을 담는다.
  startJob({ recId: recorder.activeRecId(), startedAt: recorder.activeStartedAt() || Date.now(), durationSec: 0, recording: true });
  // 녹음 중 미리 받아적기도 기록하도록 지금 만들고, 기다림의 시작(origin)은 녹음을 끝낼 때 적는다.
  state.job.timing = createTiming({ origin: null, originLabel: "녹음 끝" });
  state.early = { jobId: state.job.id, controller: new AbortController(), accepting: true, results: new Map() };
  setMissionLocked(true);
  if (state.previewOnly) live.start(recorder.stream());
  renderEarlyStatus();
  el.timerDisplay.textContent = formatDuration(0);
  renderRecordingCap(0);
  el.btnPauseRec.textContent = "일시정지";
  updateStatusBadge(el, "recording", "녹음 중");
  el.resumeBanner.classList.add("hidden");
  goTo("recording");
}

function togglePause() {
  if (recorder.status() === "recording") {
    recorder.pause();
    live.pause();
    state.pausedAt = Date.now();
    el.btnPauseRec.textContent = "이어서 녹음";
    updateStatusBadge(el, "paused", "일시정지");
    el.recCapNote.classList.remove("is-warn");
    el.recCapNote.textContent = `일시정지가 ${PAUSE_LIMIT_TEXT} 이어지면 저절로 끝내고 정리해요.`;
  } else if (recorder.status() === "paused") {
    recorder.resume();
    live.resume();
    state.pausedAt = null;
    el.btnPauseRec.textContent = "일시정지";
    updateStatusBadge(el, "recording", "녹음 중");
    renderRecordingCap(recorder.elapsed());
  }
}

/** 일시정지한 채 자리를 뜬 녹음: 상한만큼 이어지면 확인 없이 끝내고 정리한다(일시정지 중에는 녹음 상한도 기한도 멈춰 있어서). */
function endLongPause() {
  if (recorder.status() !== "paused" || !pauseOverLimit(state.pausedAt) || el.btnStopRec.disabled) return;
  if (el.stopDialog.open) el.stopDialog.close();
  log(`일시정지가 ${PAUSE_LIMIT_TEXT} 이어져 녹음을 저절로 끝내고 정리해요.`, "warn");
  stopRecording();
}

/** 녹음 상한(5시간)에 가까워지면 녹음 화면에 미리 알리고, 닿으면 확인 없이 끝내고 정리한다. */
function renderRecordingCap(sec) {
  const phase = recordingCapPhase(sec);
  const near = phase !== "ok";
  el.recCapNote.classList.toggle("is-warn", near);
  el.recCapNote.textContent = near
    ? `${Math.max(1, Math.ceil((MAX_RECORDING_SEC - sec) / 60))}분 뒤 녹음이 저절로 끝나고 정리를 시작해요.`
    : "최대 5시간까지 녹음돼요. 5시간이 되면 저절로 끝내고 정리해요.";
  if (phase === "stop" && !el.btnStopRec.disabled) {
    if (el.stopDialog.open) el.stopDialog.close();
    log("녹음이 5시간에 닿아 저절로 끝내고 정리해요.", "warn");
    stopRecording();
  }
}

async function stopRecording() {
  el.btnStopRec.disabled = true;
  state.pausedAt = null;
  // 이제부터 미리 받아적은 결과는 녹음 뒤 받아적기가 넘겨받는다(같은 조각을 두 번 보내지 않게).
  if (state.early) state.early.accepting = false;
  try {
    live.stop();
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
    countUsage(rec.recId, rec.durationSec); // 1분에 닿자마자 끝내 시계가 놓친 경우만 여기서 센다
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
    // 키로 시작했는데 녹음 중에 키를 지웠으면 Chrome 받아적기도 꺼져 있다.
    el.earlyStatus.textContent = el.liveBox.classList.contains("hidden")
      ? "키가 없어 미리 받아적기를 멈췄어요. 녹음은 계속되고 있어요. 끝난 뒤 키를 연결하면 정리할 수 있어요."
      : "키 없이 녹음하고 있어요. 끝난 뒤 키를 연결하면 초안까지 받을 수 있어요.";
    return;
  }
  const count = (st) => job.segments.filter((r) => r.state === st).length;
  const done = count("done");
  const working = count("working");
  const failed = count("failed");
  if (done + working + failed === 0) {
    el.earlyStatus.textContent = "약 12분마다 지난 부분을 미리 받아적어 둬요. 끝내면 마지막 부분만 남아요.";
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
  state.noMissionOk = false;
  state.pausedAt = null;
  state.stoppedAt = null;
  state.speechLines = [];
  state.job = null;
  state.transcript = null;
  state.view = null;
  // 가려진 결과 화면에도 지난 대화의 글을 남기지 않는다.
  el.draftTextareaA.value = "";
  el.draftTextareaB.value = "";
  for (const box of [el.draftCritA, el.draftCritB, el.transcriptBox, el.reflectionBody, el.roleEvidence, el.draftPreview, el.timingBody, el.processTimingBody]) box.replaceChildren();
  el.roleSummary.textContent = "-";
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
    segments: j.segments.map(({ index, startSec, state: st, modelId, text, entries, silent, error }) => ({ index, startSec, state: st, modelId, text, entries, silent, error })),
    transcript: state.transcript
  });
}

// ── 모델 호출 공통: 진행 표시. 화면에 멈추기 버튼은 두지 않고, 파기할 때만 controller로 멈춘다 ──
async function runBusy(label, task) {
  if (state.busy) return undefined;
  const controller = new AbortController();
  state.busy = { controller };
  renderBusy(el, label);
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

/** 초안을 기다리는 안내를 띄우고 1초마다 지난 시간을 고친다. 돌려주는 함수를 부르면 감춘다. */
function startDraftWait() {
  const t0 = performance.now();
  const render = () => {
    const { text, passed } = draftWaitNote((performance.now() - t0) / 1000);
    // 같은 글을 다시 넣지 않는다: 화면 읽기 프로그램이 1초마다 읽지 않게.
    if (el.draftWaitText.textContent !== text) el.draftWaitText.textContent = text;
    el.draftWaitPassed.textContent = passed;
  };
  render();
  el.draftWait.classList.remove("hidden");
  const timer = setInterval(render, 1000);
  return () => {
    clearInterval(timer);
    el.draftWait.classList.add("hidden");
  };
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
  return { ...assembleTranscript(job.segments, { team: isTeamJob() }), unlabeled: false };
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
// 정리가 도는 동안 버튼을 또 눌러도(더블클릭) 두 번째는 건너뛴다: 겹치면 진행 중인데 실패로 표시된다.
let processing = false;

async function processJob(options = {}) {
  if (processing || state.busy) return;
  processing = true;
  try {
    await runProcessJob(options);
  } finally {
    processing = false;
  }
}

async function runProcessJob({ allowMissing = false } = {}) {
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
    // 키로 녹음했는데 지금 키가 없으면(새 탭에서 이어 하기, 녹음 중 키 만료) 녹음은 그대로 남아 있다: 잃은 것처럼 안내하지 않는다.
    const kept = (await store.loadSegments(job.recId)).length > 0;
    el.processSummary.textContent = kept
      ? "녹음은 이 브라우저에 남아 있어요. Gemini API 키를 연결하면 이어서 정리해요."
      : "받아적은 글이 없어요. Chrome 음성인식이 꺼져 있었거나 소리를 알아듣지 못했을 수 있어요.";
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
  setAnalysisStep(`받아적기가 끝나면 시작해요 · ${DRAFT_WAIT_USUAL} 걸려요`);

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
            log(`조각 ${index + 1} ${res.silent ? "말소리 없음" : "받아적기"} · ${secondsSince(t1)}초 (${res.modelId})`, "info");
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
  // 모든 조각에 말소리가 없으면 초안을 쓸 거리가 없다. 다시 시도하면 처음부터 다시 받아적는다.
  if (done > 0 && !job.segments.some((r) => r.state === "done" && !r.silent)) {
    setAnalysisStep("받아적은 말이 없어 멈췄어요", "is-failed");
    showError(el, "녹음에서 말소리를 찾지 못했어요. 마이크가 제대로 잡혔는지 녹음을 내려받아 들어 보세요. 녹음은 이 브라우저에 그대로 있어요.");
    for (const r of job.segments) if (r.silent) Object.assign(r, { state: "failed", silent: false, error: "말소리를 찾지 못했어요" });
    persistJob();
    showProcessActions({ retryFailed: true });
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
  state.transcript = { ...assembleTranscript(job.segments, { team: isTeamJob() }), unlabeled: false };
  renderProcessTranscript();
  await analyzeAndShow();
}

async function analyzeAndShow() {
  // 이미 쓰는 중이면 건너뛴다('다시 시도' 더블클릭이 진행 중인 호출을 멈춘 것으로 표시하지 않게).
  if (state.busy) return;
  const job = state.job;
  const { entries, unlabeled } = state.transcript;
  showProcessActions();
  setAnalysisStep(`대본 ${entries.length}줄로 쓰는 중…`, "is-working");
  showDraftPreview();
  const timing = ensureTiming(job);
  markPhase(timing, "analysis", "start");
  persistJob();
  const t0 = performance.now();
  // '초안에 참고'를 켠 메모만 대본과 함께 보낸다.
  const memoText = memo.forDraft();
  if (memoText) log(`메모 ${memoText.length}자를 초안에 참고해요.`, "info");
  const stopDraftWait = startDraftWait();
  const edits = promptEdits.get();
  const edited = Object.keys(edits).length > 0;
  if (edited) log(`고친 지시 ${Object.keys(edits).length}곳으로 초안을 써요.`, "info");
  try {
    await runBusy("초안과 대화 분석을 쓰는 중…", async (signal) => {
      const hooks = llmHooks(signal, { phase: "analysis" });
      const res = await analyzeConversation({
        entries,
        sections: state.transcript.sections || [],
        unlabeled,
        mission: jobMission(),
        memo: memoText,
        edits,
        onLog: hooks.onLog,
        generate: (prompt, { accept } = {}) => generateJson({ config: getConfig(), prompt, accept, ...hooks, onPartial: showDraftPreview })
      });
      job.result = { ...res, memoUsed: Boolean(memoText), promptEdited: edited, createdAt: Date.now() };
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
      const reveal = () => {
        showResult({ fresh: true });
        if (res.drafts.some((d) => !d.text)) showError(el, "초안 하나를 받지 못했어요. 아래 ‘초안 다시 쓰기’를 누르면 다시 시도해요.");
      };
      if (state.screen === "process" && guestbook?.isBusy()) {
        // 방명록에 쓰던 글이 눈앞에서 사라지지 않게, 옮겨 갈 때를 직접 고르게 한다.
        el.btnShowResult.onclick = reveal;
        el.resultReady.classList.remove("hidden");
      } else reveal();
      tabAlert.notify("done");
    });
    // 결과 없이 끝났는데(멈춤·다른 작업이 도는 중) 이 대화가 그대로면 '쓰는 중…'에 멈춰 두지 않고 다시 쓰기를 띄운다.
    if (state.job === job && !job.result) {
      setAnalysisStep("멈췄어요", "is-failed");
      showDraftPreview();
      showProcessActions({ retryAnalysis: true, webLlm: true });
    }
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
  } finally {
    stopDraftWait();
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
  if (isTeamJob()) {
    // 팀 미션: 모델이 고른 멘토 라벨로 모든 줄을 멘토/팀으로 바꿔 넣고, 두 사람용 화면을 그대로 쓴다.
    const mentor = pickMentor(res.analysisRaw || {}, state.transcript.entries);
    const analysis = buildAnalysis(toTeamEntries(state.transcript.entries, mentor.labels), res.analysisRaw || {}, state.transcript.sections || [], jobMission());
    res.roles = teamRoles(mentor);
    // 화자 번호가 없는 대본(키 없이 받아적음)은 줄마다 멘토·팀을 붙이므로 이 확인이 뜻이 없다.
    const gaps = state.transcript.unlabeled ? [] : sectionsWithoutMentor(state.transcript.entries, mentor.labels);
    state.view = { analysis, roles: res.roles, mentor, mentorGaps: gaps, mentorNotice: mentorGapNotice(gaps, state.transcript.sections) };
    if (gaps.length) log(state.view.mentorNotice, "warn");
  } else {
    const analysis = buildAnalysis(state.transcript.entries, res.analysisRaw || {}, state.transcript.sections || [], jobMission());
    // 사용자가 바꾼 역할은 결과에 남겨 둔 값을 쓴다.
    res.roles ||= analysis.roles;
    state.view = { analysis, roles: res.roles };
  }
  if (fillDrafts) {
    el.draftTextareaA.value = res.drafts[0]?.text || "";
    el.draftTextareaB.value = res.drafts[1]?.text || "";
    updateCharCount(el.draftTextareaA, el.draftCountA);
    updateCharCount(el.draftTextareaB, el.draftCountB);
  }
  renderResultNote();
  renderRoleLabels();
  renderCriteria();
  renderReflection();
  renderTranscript();
  renderTiming();
  renderLeaseNote();
  if (state.screen !== "result") goTo("result");
  selectTab(fresh ? "drafts" : state.tab);
}

/** 초안 아래 한 줄: 쓴 모델, 메모를 참고했는지, 고친 지시로 썼는지 */
function renderResultNote() {
  const res = state.job?.result;
  if (!res?.modelId) return;
  el.resultModelNote.textContent = `· 사용한 모델: ${res.modelId}${res.memoUsed ? " · 메모 참고" : ""}${res.promptEdited ? " · 고친 지시로 씀" : ""}`;
}

const roleOf = (label) => state.view?.roles[label]?.role || "역할 모름";

function renderRoleLabels() {
  const team = Boolean(state.view?.mentor);
  el.roleWarn.textContent = state.view?.mentorNotice || "";
  el.roleWarn.classList.toggle("hidden", !state.view?.mentorNotice);
  // 팀 미션은 멘토를 고치는 기능이 없다(표시만 함). 평가자↔피평가자 바꾸기도 뜻이 없어 감춘다.
  el.btnSwapRoles.classList.toggle("hidden", team);
  el.roleHint.textContent = team
    ? "팀 미션이라 멘토 한 사람과 팀으로 나눠 정리했어요. 멘토는 AI가 대화를 보고 짐작했어요."
    : "AI가 대화를 보고 역할을 짐작했어요. 평가자·피평가자가 반대로 잡혔다면 바꿔 주세요.";
  if (team) {
    renderTeamRoleLabels();
    return;
  }
  const [a, b] = state.job.result.drafts;
  el.draftTitleA.textContent = `${roleOf(a.from)} → ${roleOf(a.to)} (${a.from} → ${a.to})`;
  el.draftTitleB.textContent = `${roleOf(b.from)} → ${roleOf(b.to)} (${b.from} → ${b.to})`;
  const roles = state.view.roles;
  el.roleSummary.textContent = [a.from, b.from].map((label) => `${label} ${roles[label]?.role || "역할 모름"}`).join(" · ");
  // 근거는 사람마다 한 줄씩, 자르지 않고 보여 준다(좁은 창에서는 줄이 넘어감)
  el.roleEvidence.replaceChildren(
    ...[a.from, b.from]
      .filter((label) => roles[label]?.quote)
      .map((label) => {
        const p = document.createElement("p");
        p.textContent = `${label} 근거: “${roles[label].quote}”`;
        return p;
      })
  );
}

/** 팀 미션의 초안 제목과 'AI가 멘토로 본 사람' 한 줄 */
function renderTeamRoleLabels() {
  const { mentor } = state.view;
  el.draftTitleA.textContent = `${MENTOR} → ${TEAM}`;
  el.draftTitleB.textContent = `${TEAM}(팀장이 대표로) → ${MENTOR}`;
  el.roleSummary.textContent = state.transcript.unlabeled
    ? "AI가 줄마다 멘토와 팀을 짐작했어요"
    : mentor.guessed
      ? `AI가 멘토를 확실히 고르지 못해, 질문을 가장 많이 한 ${mentor.labels.join("·") || "사람"}을 멘토로 봤어요`
      : `AI가 멘토로 본 사람: ${mentor.labels.join("·")}`;
  el.roleEvidence.replaceChildren(
    ...(mentor.quote
      ? [Object.assign(document.createElement("p"), { textContent: `근거: “${mentor.quote}”` })]
      : [])
  );
}

function renderReflection() {
  const { analysis, roles } = state.view;
  renderReflectionView(el.reflectionBody, { analysis, roles, partial: state.job.result.partial, notice: state.view.mentorNotice, onJump: showTranscriptLine });
}

/** 대본 탭으로 옮겨 그 줄을 가운데에 보여 준다. */
function showTranscriptLine(line) {
  selectTab("transcript");
  const target = [...el.transcriptBox.querySelectorAll(".transcript-line")].find((li) => li.value === line);
  if (!target) return;
  for (const li of el.transcriptBox.querySelectorAll(".is-target")) li.classList.remove("is-target");
  target.classList.add("is-target");
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "center" });
}

/** 초안 아래 '플랫폼 기준에 닿은 문장'. 지금 칸의 글과 맞춰 보므로 고칠 때마다 다시 그린다. */
function renderCriteria(which = [0, 1]) {
  const res = state.job?.result;
  if (!res?.drafts || res.speechOnly) return;
  const boxes = [el.draftCritA, el.draftCritB];
  const areas = [el.draftTextareaA, el.draftTextareaB];
  for (const i of which) {
    const d = res.drafts[i];
    if (!d) continue;
    renderDraftCriteria(boxes[i], {
      criteria: Array.isArray(res.criteria) ? res.criteria[i] || null : null,
      text: areas[i].value,
      analysis: state.view?.analysis || null,
      from: d.from,
      to: d.to
    });
  }
}

function renderTranscript() {
  const mentor = state.view?.mentor;
  renderTranscriptView(el.transcriptBox, {
    // 팀 미션: 원래 번호를 남기고 멘토만 "멘토"로 보여 준다.
    entries: mentor ? toDisplayEntries(state.transcript.entries, mentor.labels) : state.transcript.entries,
    sections: state.view?.mentorGaps?.length
      ? state.transcript.sections.map((s) => ({ ...s, noMentor: state.view.mentorGaps.includes(s.index) }))
      : state.transcript.sections,
    // 조각 안 화자1·화자2 맞바꾸기는 두 사람 대화에만 뜻이 있다.
    onSwapSection: state.transcript.unlabeled || mentor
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
    openSettings("초안을 다시 쓰려면 Gemini API 키가 필요해요.", () => regenerateDrafts());
    return;
  }
  showError(el, "");
  el.btnRegenerateDrafts.disabled = true;
  el.btnRegenerateDrafts.textContent = `다시 쓰는 중… (${DRAFT_WAIT_USUAL})`;
  // 다시 쓰는 동안 칸을 잠근다: 그사이 손으로 고친 글이 응답에 덮이지 않게.
  el.draftTextareaA.readOnly = true;
  el.draftTextareaB.readOnly = true;
  const controller = new AbortController();
  state.busy = { controller };
  try {
    const team = Boolean(state.view.mentor);
    const roles = team
      ? { [MENTOR]: "멘토", [TEAM]: "팀원들(팀장이 대표로 씀)", ...(t.unlabeled ? {} : { "그 밖의 화자 번호": "팀원. 다만 조각 경계에서 번호가 나뉜 멘토일 수 있으니, 내용이 멘토의 질문·조언이면 멘토의 말로 봅니다" }) }
      : Object.fromEntries(Object.entries(state.view.roles).map(([label, info]) => [label, info.role]));
    // 팀 미션: 멘토로 본 사람만 "멘토"로 바꾸고 나머지는 원래 번호로 보낸다. 모두 "팀"으로 바꾸면 놓친 멘토의 말이 팀의 말로 굳는다.
    const refineEntries = !team ? t.entries : t.unlabeled ? state.view.analysis.entries : toDisplayEntries(t.entries, state.view.mentor.labels);
    // 사용자가 칸에서 고친 글을 현재 초안으로 넘긴다.
    const drafts = res.drafts.map((d, i) => ({ ...d, text: (i === 0 ? el.draftTextareaA : el.draftTextareaB).value }));
    const memoText = memo.forDraft();
    const edits = promptEdits.get();
    const prompt = buildRefinePrompt({
      request: el.refineInput.value,
      drafts,
      roles,
      numberedTranscript: numberedTranscriptOf(refineEntries, { unlabeled: t.unlabeled && !team }),
      mission: jobMission(),
      unlabeled: t.unlabeled && !team,
      memo: memoText,
      edits
    });
    const { text, modelId } = await generateJson({ config: getConfig(), prompt, accept: gradeDraftAnswer, ...llmHooks(controller.signal) });
    const parsed = parseModelJson(text);
    // 새 글이 온 초안만 바꾼다: 모델이 하나만 돌려주거나 빠뜨려도 다른 초안을 덮어쓰거나 비우지 않는다.
    const { drafts: next, received } = mergeRefinedDrafts(parsed.drafts, drafts);
    if (received === 0) throw new Error("모델이 고친 초안을 돌려주지 않았습니다. 지금 초안은 그대로 두었습니다.");
    if (received < next.length) log("고친 초안이 하나만 와서 다른 초안은 그대로 두었어요.", "warn");
    res.drafts = next;
    res.criteria = normalizeCriteria(parsed.criteria, next);
    if (memoText) res.memoUsed = true;
    if (Object.keys(edits).length) res.promptEdited = true;
    renderResultNote();
    el.draftTextareaA.value = next[0].text;
    el.draftTextareaB.value = next[1].text;
    updateCharCount(el.draftTextareaA, el.draftCountA);
    updateCharCount(el.draftTextareaB, el.draftCountB);
    renderCriteria();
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
    el.draftTextareaA.readOnly = false;
    el.draftTextareaB.readOnly = false;
    el.btnRegenerateDrafts.disabled = false;
    el.btnRegenerateDrafts.textContent = "이 요청으로 다시 쓰기";
  }
}

/** 대본과 작성 규칙을 합친 웹 LLM용 메시지를 복사한다(API로는 보내지 않음). */
async function copyWebLlmPrompt(btn) {
  const t = state.transcript;
  if (!t?.entries.length) return;
  const memoText = memo.forDraft();
  const edits = promptEdits.get();
  const message = buildWebLlmPrompt({
    numberedTranscript: numberedTranscriptOf(t.entries, { unlabeled: t.unlabeled }),
    mission: jobMission(),
    unlabeled: t.unlabeled,
    memo: memoText,
    edits
  });
  await copyTextToClipboard(message, btn, btn.textContent);
  log(
    `웹 LLM용 메시지 복사(${message.length}자, 대본 ${t.entries.length}줄${memoText ? ", 메모 포함" : ""}${Object.keys(edits).length ? ", 고친 지시 포함" : ""}) · API로는 보내지 않음`,
    "ok"
  );
}

// ── 메모장 ──
const STAMP_ONLY_RE = /^\[\d+(:\d\d){1,2}\] $/;

/** 지금 적는 줄에 녹음 시각을 붙일 때인가(녹음 중이고 스위치가 켜짐) */
function memoStamping() {
  return recorder.isActive() && el.memoStampOn.checked;
}

/** 메모장의 버튼 점·안내 글·지워질 시각을 지금 상태로 맞춘다(글 칸 자체는 건드리지 않는다). */
function renderMemo() {
  const rec = memo.get();
  const has = rec.text.trim().length > 0;
  el.btnMemo.classList.toggle("has-text", has);
  el.memoUseHelp.textContent = rec.use
    ? "초안을 쓸 때 메모가 대본과 함께 Google(Gemini)로 가요. 키 없이 쓸 때는 복사하는 메시지에 들어가요."
    : "꺼 두면 메모는 이 브라우저에만 있어요.";
  const t = memo.expiresAt();
  if (!t) el.memoExpire.textContent = "30분 동안 쓰지 않으면 지워요";
  else if (isWorking()) el.memoExpire.textContent = "녹음·정리 중에는 지우지 않아요";
  else el.memoExpire.textContent = `${clock(t)}에 지워져요`;
  const used = rec.use && has;
  el.memoRefineNote.classList.toggle("hidden", !used);
  el.memoSpeechNote.classList.toggle("hidden", !used);
}

/** 저장된 메모를 화면에 채운다(처음 열 때, 지웠을 때). */
function fillMemo() {
  const rec = memo.get();
  el.memoArea.value = rec.text;
  el.memoUse.checked = rec.use;
  el.memoStampOn.checked = rec.stamp;
  renderMemo();
}

function setMemoOpen(open, { focus = true } = {}) {
  el.memoPanel.classList.toggle("hidden", !open);
  el.memoScrim.classList.toggle("hidden", !open);
  document.body.classList.toggle("memo-open", open);
  el.btnMemo.setAttribute("aria-expanded", String(open));
  if (!focus) return;
  if (open) el.memoArea.focus();
  else el.btnMemo.focus();
}

function saveMemoText() {
  memo.setText(el.memoArea.value);
  renderMemo();
}

/** 칸의 커서 자리에 녹음 시각을 넣는다. */
function stampMemoAtCaret() {
  const a = el.memoArea;
  const next = insertStamp(a.value, a.selectionStart, a.selectionEnd, recorder.elapsed(), { newline: false });
  a.value = next.text;
  a.setSelectionRange(next.caret, next.caret);
}

function clearMemo(why = "") {
  memo.clear();
  fillMemo();
  if (why) log(why, "info");
}

function bindMemo() {
  el.btnMemo.addEventListener("click", () => setMemoOpen(el.memoPanel.classList.contains("hidden")));
  el.btnMemoClose.addEventListener("click", () => setMemoOpen(false));
  el.memoScrim.addEventListener("click", () => setMemoOpen(false));
  el.memoPanel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") setMemoOpen(false);
  });
  el.memoArea.addEventListener("input", (e) => {
    // 줄을 바꾼 직후에 시각을 붙인다. 키 대신 입력 종류로 보아야 한글 조합 중 Enter도 놓치지 않는다.
    if (memoStamping() && (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph")) stampMemoAtCaret();
    saveMemoText();
  });
  // 빈 메모에서 적기 시작하면 첫 줄에도 시각을 넣고, 아무것도 적지 않고 나가면 도로 뺀다.
  el.memoArea.addEventListener("focus", () => {
    if (memoStamping() && !el.memoArea.value) stampMemoAtCaret();
  });
  el.memoArea.addEventListener("blur", () => {
    if (!STAMP_ONLY_RE.test(el.memoArea.value)) return;
    el.memoArea.value = "";
    saveMemoText();
  });
  el.memoUse.addEventListener("change", () => {
    memo.setUse(el.memoUse.checked);
    renderMemo();
  });
  el.memoStampOn.addEventListener("change", () => memo.setStamp(el.memoStampOn.checked));
  el.btnMemoClear.addEventListener("click", () => {
    if (el.memoArea.value.trim() && !window.confirm("메모를 지울까요? 되돌릴 수 없어요.")) return;
    memo.clearText();
    fillMemo();
    el.memoArea.focus();
  });
  // 다른 탭에서 고친 메모를 이 탭이 덮어쓰지 않게 맞춘다.
  window.addEventListener("storage", (e) => {
    if (e.key === MEMO_STORAGE && document.activeElement !== el.memoArea) fillMemo();
  });
}

// ── AI에게 보내는 지시 ──
/** 지시문 창이 보여 줄 설정: 첫 화면에서는 지금 고른 것, 그 밖에서는 이 대화에 쓰는 것 */
function promptContext() {
  const home = state.screen === "home";
  const t = home ? null : state.transcript;
  return {
    mission: home ? selectedMission() : jobMission(),
    unlabeled: t ? Boolean(t.unlabeled) : !hasKey(),
    memo: memo.forDraft(),
    noKey: !hasKey()
  };
}

/** 첫 화면의 'N곳 고침' 표시와 기한 안내, 키 없는 결과 화면의 안내를 지금 상태로 맞춘다. */
function renderPromptState() {
  const n = promptEdits.count();
  for (const value of document.querySelectorAll("[data-prompt-value]")) value.textContent = n ? `${n}곳 고침 · 보기` : "기본 · 보기";
  for (const btn of document.querySelectorAll(".row-btn[data-prompt-open]")) btn.classList.toggle("is-on", n > 0);
  el.promptEditCount.textContent = `고친 지시 ${n}곳`;
  el.promptEditNote.classList.toggle("hidden", n === 0);
  // 결과 화면의 안내: 가져가기 QR은 키와 함께 담으므로 키가 있을 때만 보인다.
  el.carryNudge.classList.toggle("hidden", n === 0 || !hasKey());
  el.carryNudgeCount.textContent = `고친 지시 ${n}곳`;
  el.promptSpeechNote.classList.toggle("hidden", n === 0);
}

const carryView = createCarryView({ el, overrides: promptEdits, getKey: () => qrKey.useKey() });
const promptEditor = createPromptEditor({
  el,
  overrides: promptEdits,
  getContext: promptContext,
  onChange: renderPromptState,
  carry: { hasKey: () => hasKey(), measure: carryView.measure, open: carryView.open }
});

function clearPromptEdits(why = "") {
  promptEdits.clear();
  renderPromptState();
  promptEditor.sync({ force: true });
  if (why) log(why, "info");
}

function bindPromptEditor() {
  for (const btn of [...document.querySelectorAll("[data-prompt-open]"), el.btnPromptEditResult, el.btnPromptEditSpeech]) btn.addEventListener("click", () => promptEditor.open());
  // QR 한 장에 담기지 않는 양이면 지시 창을 열어 얼마나 넘는지 보여 준다.
  el.btnCarryNudge.addEventListener("click", async () => {
    const fits = (await carryView.measure().catch(() => Infinity)) <= CARRY_MAX_CHARS;
    if (fits) carryView.open();
    else promptEditor.open();
  });
  // 다른 탭에서 고친 지시를 이 탭도 따라간다.
  window.addEventListener("storage", (e) => {
    if (e.key !== PROMPT_EDIT_STORAGE) return;
    renderPromptState();
    promptEditor.sync();
  });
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

let resuming = false;

async function resumeLastSession() {
  if (resuming || processing || isWorking()) return;
  resuming = true;
  try {
    await resumeFromBackup();
  } finally {
    resuming = false;
  }
}

async function resumeFromBackup() {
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
  live.stop();
  if (recorder.isActive()) await recorder.stop();
  setMissionLocked(false);
  resetSession();
  await store.clearAll();
  lease.clear();
  el.resumeBanner.classList.add("hidden");
  drawIdleWaveform(el.waveformCanvas);
  goTo("home");
}

/** 대화 데이터와 메모, 고친 지시, 연결한 키를 모두 지운다. */
async function purgeAll() {
  await discardConversation();
  clearMemo();
  clearPromptEdits();
  forgetMission();
  qrKey.end("purge");
  reloadClean("대화 데이터와 메모, 키를 모두 지우고 지시를 기본으로 되돌렸어요.", "ok");
}

/**
 * 지운 뒤 페이지를 새로 연다: 가려진 화면·상세 로그·메모리에 지난 대화의 흔적이 하나도 남지 않게.
 * 알림 한 줄은 새로 연 페이지가 보여 주도록 이 탭에 잠깐 맡긴다(showFlash).
 */
function reloadClean(message, level) {
  try {
    window.sessionStorage.setItem(FLASH_STORAGE, JSON.stringify({ message, level }));
  } catch {
    // 못 맡기면 알림 없이 새로 연다
  }
  state.leaving = true;
  window.location.reload();
}

/** reloadClean이 맡긴 알림을 한 번 보여 주고 지운다. warn이면 화면 위쪽 상자에도 띄운다(자리를 비운 사이 지워진 까닭). */
function showFlash() {
  let flash = null;
  try {
    flash = JSON.parse(window.sessionStorage.getItem(FLASH_STORAGE) || "null");
    window.sessionStorage.removeItem(FLASH_STORAGE);
  } catch {
    return;
  }
  if (!flash?.message) return;
  if (flash.level === "warn") showError(el, flash.message);
  log(flash.message, flash.level === "warn" ? "warn" : "ok");
}

/**
 * 보관 기한이 지났을 때: 쓰는 중이 아니면 대화 데이터와 키를 함께 지운다.
 * reload: 열어 둔 화면에서 지웠으면 페이지를 새로 연다(막 연 페이지에서는 그럴 필요가 없다).
 */
async function expireData(why, { reload = true } = {}) {
  if (isWorking()) return;
  const had = await hasLeftoverData();
  await discardConversation();
  if (qrKey.isActive()) qrKey.end("purge");
  if (!had) return;
  const message = `${why} 대화 데이터와 키를 지웠어요.`;
  if (reload) {
    reloadClean(message, "warn");
    return;
  }
  showError(el, message);
  log(message, "warn");
}

function confirmPurge() {
  if (window.confirm("녹음·대본·초안·메모와 연결한 키를 모두 지우고, 고친 지시도 기본으로 되돌릴까요? 되돌릴 수 없어요.")) purgeAll();
}

/** 화면을 쓰는 중이면 보관 기한을 미룬다(너무 자주 쓰지 않게 10초에 한 번). */
function onActivity() {
  const now = Date.now();
  if (now - state.lastActivity < ACTIVITY_THROTTLE_MS) return;
  state.lastActivity = now;
  lease.touch();
  memo.touch();
  promptEdits.touch();
  missionPref.touch();
}

/** 기억해 둔 미션을 잊고 처음 화면의 칸을 비운다(녹음 중에는 칸을 그대로 둔다). */
function forgetMission(why = "") {
  missionPref.clear();
  if (!el.missionSelect.disabled) el.missionSelect.value = "";
  if (why) log(why, "info");
}

function leaseTick() {
  // 녹음·정리 중에는 쓰는 중으로 보고 지우지 않는다.
  if (isWorking()) {
    lease.touch();
    memo.touch();
    promptEdits.touch();
    missionPref.touch();
    renderMemo();
    endLongPause();
    return;
  }
  // 고른 미션도 제 기한만 따른다.
  if (missionPref.isExpired()) forgetMission("30분 동안 쓰지 않아 고른 미션을 비웠어요.");
  // 메모는 제 기한만 따른다(대화 데이터가 없어도 적어 둘 수 있다).
  if (memo.isExpired()) clearMemo("30분 동안 쓰지 않아 메모를 지웠어요.");
  else renderMemo();
  // 고친 지시도 제 기한만 따른다.
  if (promptEdits.isExpired()) clearPromptEdits("30분 동안 쓰지 않아 고친 지시를 기본으로 되돌렸어요.");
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
  el.missionSelect.addEventListener("change", () => missionPref.set(el.missionSelect.value));
  el.missionSheetSelect.addEventListener("change", () => {
    el.btnMissionGo.disabled = !el.missionSheetSelect.value;
  });
  el.btnMissionGo.addEventListener("click", () => chooseMission(el.missionSheetSelect.value));
  el.btnMissionSkip.addEventListener("click", () => chooseMission(""));
  el.missionDialog.addEventListener("click", (e) => {
    if (e.target === el.missionDialog) el.missionDialog.close();
  });
  bindMemo();
  bindPromptEditor();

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
  el.btnStartRec.addEventListener("click", onStartButton);
  el.wayKey.addEventListener("click", () => chooseWay("key"));
  el.wayNone.addEventListener("click", () => chooseWay("none"));
  el.wayDialog.addEventListener("click", (e) => {
    if (e.target === el.wayDialog) el.wayDialog.close();
  });
  setupChangelog(el);
  setupTour(el);
  // 의견 보내기: 읽기만 하는 창이라 바깥을 눌러도 닫는다.
  el.btnFeedback.addEventListener("click", () => el.feedbackDialog.showModal());
  el.feedbackDialog.addEventListener("click", (e) => {
    if (e.target === el.feedbackDialog) el.feedbackDialog.close();
  });

  // 녹음 중: 끝내기는 확인을 받는다(끝내면 이어 녹음할 수 없고 바로 정리가 시작된다).
  el.btnPauseRec.addEventListener("click", togglePause);
  el.btnStopRec.addEventListener("click", () => {
    // 키가 없으면 초안을 쓰지 않으므로 예상 시간도 말하지 않는다.
    el.stopWaitHint.classList.toggle("hidden", !hasKey());
    el.stopDialog.showModal();
  });
  el.btnStopCancel.addEventListener("click", () => el.stopDialog.close());
  el.btnStopConfirm.addEventListener("click", () => {
    el.stopDialog.close();
    stopRecording();
  });

  // 정리 중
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
  el.btnHintSettings.addEventListener("click", () => openSettings("녹음을 정리하려면 Gemini API 키가 필요해요.", () => processJob()));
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
      renderCriteria([idx]);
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
    if (isWorking() && !state.leaving) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  // 처리 중에 탭을 닫거나 새로고침하면 Google 서버에 남는 받아적기 기록을 떠나는 길에 지운다.
  window.addEventListener("pagehide", () => deleteOpenInteractions());
}

/** 폰이나 Chrome이 아닌 브라우저면 첫 화면 맨 위에 경고 한 줄을 띄운다(녹음은 막지 않음). */
function showEnvNotice() {
  const issue = detectEnvIssue(navigator);
  if (!issue) return;
  const { title, desc } = ENV_WARNINGS[issue];
  document.getElementById("envNoticeTitle").textContent = title;
  document.getElementById("envNoticeDesc").textContent = desc;
  document.getElementById("envNotice").classList.remove("hidden");
  log(`환경 경고: ${issue}`, "warn");
}

async function init() {
  clearLegacyLocalKeys();
  // 배경은 꾸밈이라, 켜지 못해도 앱은 그대로 쓸 수 있어야 한다.
  try {
    ocean = setupOcean({ storage: window.localStorage, onLog: log });
  } catch (err) {
    log(`배경을 켜지 못했어요: ${err.message}`, "warn");
  }
  showEnvNotice();
  if (missionPref.isExpired()) missionPref.clear();
  renderMissionOptions(el.missionSelect, MISSIONS, missionPref.get());
  qrKey.restore();
  // 탭을 닫아 둔 사이 기한이 지난 메모는 보여 주지 않는다.
  if (memo.isExpired()) memo.clear();
  fillMemo();
  // 넓은 창(본문 옆에 놓이는 너비)에서는 메모장을 열어 둔 채 시작한다: 메모장이 있다는 것을 알 수 있게. 좁은 창에서는 본문을 가리므로 닫아 둔다.
  if (window.matchMedia("(min-width: 1020px)").matches) setMemoOpen(true, { focus: false });
  // 고친 지시도 마찬가지로, 기한이 지났으면 기본으로 시작한다.
  if (promptEdits.isExpired()) promptEdits.clear();
  renderPromptState();
  drawIdleWaveform(el.waveformCanvas);
  bindEvents();
  syncConnectionUi();
  goTo("home");
  refreshUsage();
  initGuestbook().catch((err) => log(`방명록을 준비하지 못했어요: ${err.message}`, "warn"));

  try {
    state.db = await openDb();
  } catch (err) {
    log(`IndexedDB를 열지 못해 녹음은 이 탭에만 둬요: ${err.message}`, "warn");
  }
  try {
    if (await hasLeftoverData()) {
      // 기한 기록이 없는 예전 데이터는 지금부터 잰다.
      if (!lease.expiresAt()) lease.markEnded();
      if (lease.isExpired()) await expireData("보관 시간이 지나", { reload: false });
    } else {
      lease.clear();
    }
    await checkResumeOnLoad();
  } catch (err) {
    log(`지난 대화 확인 실패: ${err.message}`, "warn");
  }
  log("준비 완료", "info");
  showFlash();
}

init();
