import {
  CHUNK_TIMESLICE_MS,
  SEGMENT_ROTATE_SECONDS,
  STORE_CHUNKS,
  STORE_KEPT_AUDIO,
  STORE_NOTES
} from "./constants.js";
import { formatLabeledLine, parseLabeledTranscript } from "./transcript.js";
import {
  formatBytes,
  formatDuration,
  formatMMSS,
  generateId,
  normalizeGatewayBaseUrl,
  parseModelJson,
  sanitizeDraftText
} from "./utils.js";
import {
  createMediaRecorderForStream,
  getSupportedMimeType
} from "./audio.js";
import {
  buildFullAnalysisPrompt,
  buildRefinePrompt,
  buildSegmentPrompt,
  buildSynthesizePrompt,
  buildWebLlmPrompt,
  parseChecklistItems
} from "./prompts.js";
import {
  ROLE_OPTIONS,
  alignTranscriptTimes,
  buildDialogueReport,
  buildLabeledUtterances,
  computeDialogueMetrics,
  guessSpeakerRoles,
  swapSpeakerRoles,
  computeConversationMetrics,
  mergeChecklistCoverage,
  normalizeConversationPoints,
  numberTranscriptLines,
  resolveUtterances,
  splitTranscriptLines,
  swapUtteranceSpeakers
} from "./metrics.js";
import {
  calcIdbChunkBytes,
  clearIdbStore,
  clearStoredGatewayConfig,
  clearTranscriptBackup,
  deleteKeptRecording,
  deleteSegmentChunksFromIdb,
  getAllIdbRecords,
  listKeptRecordings,
  loadKeptRecordingBlob,
  loadStoredGatewayConfig,
  loadTranscriptBackup,
  openDb,
  recordingFileName,
  saveKeptAudioChunk,
  summarizeKeptChunks,
  replaceSegmentChunksWithFullBlobInIdb,
  saveActiveChunkToIdb,
  saveExtractedNoteToIdb,
  saveStoredGatewayBaseUrl,
  saveStoredGatewayConfig,
  saveTranscriptBackup
} from "./storage.js";
import {
  callLLMWithFallback,
  checkLocalProxyHealth,
  isHostedHttpsOrigin,
  fetchAvailableModels,
  resetGatewayFeatureCache,
  runGatewayDiagnostics,
  sendAudioOrTranscriptAndDispose
} from "./api.js";
import { createSpeechController } from "./speech.js";
import { createQrKeySession } from "./qr-key.js";
import { createQrKeyController } from "./qr-key-ui.js";
import {
  addAuditLog,
  collectElements,
  copyTextToClipboard,
  drawIdleWaveform,
  renderChunkPills,
  renderDiagnosticsBox,
  renderKeptRecordings,
  renderLabeledPanel,
  renderModelSelectOptions,
  renderPointsList,
  renderReflection,
  renderResults,
  setSpeechBadge,
  showError,
  startWaveform,
  updateCharCount,
  updateConnectionIndicators,
  updateRecordingButtons,
  updateStatusBadge,
  updateStorageIndicators
} from "./ui.js";

const el = collectElements();
const DEFAULT_REFLECTION_BADGE = el.reflectionBadge?.textContent || "";
const DEFAULT_REFLECTION_NOTE = el.reflectionNote?.textContent || "";

const state = {
  db: null,
  sessionId: generateId("sess"),
  recordingState: "idle", // idle | recording | paused | stopping
  mediaStream: null,
  mediaRecorder: null,
  activeMimeType: "",
  currentSegmentIndex: 1,
  currentChunkSeq: 0,
  currentRamChunks: [],
  currentRamBytes: 0,
  idbCachedBytes: 0,
  totalActiveSeconds: 0,
  segmentActiveSeconds: 0,
  timerInterval: null,
  stopWaveformFn: null,
  isRotating: false,
  pendingSegmentTasks: [],
  segmentStatuses: [],
  extractedSegmentNotes: [],
  syncedModels: [],
  localProxyAvailable: false,
  localProxyRuntime: "",
  directMode: isHostedHttpsOrigin(), // GitHub Pages 등 프록시 없는 HTTPS 페이지: 공급자 API를 직접 부른다
  gatewayAudioSupport: "unknown", // unknown | supported | unsupported
  keyProtocolScope: "unknown", // unknown | openai_ok | wrong_protocol
  wakeLockSentinel: null,
  finalResult: null,
  timedLines: [], // [{ t: 녹음 경과 초, text }] 음성인식이 확정한 줄마다 기록 (타임라인용)
  isBusy: false,
  // 받아적기 전용 모드에서 함께 도는 내려받기용 녹음. 구간 교체 없이 한 파일로 이어 녹음한다.
  keep: null, // { recorder, recId, startedAt, mime, seq, saveChain }
  keptRam: new Map(), // recId → { chunks, mime, startedAt, durationSec } (IndexedDB를 못 쓸 때 대신 보관)
  // 화자 라벨 대본을 알아봤을 때: { parsed, roles }
  labeled: null
};

function persistTranscriptBackupNow() {
  saveTranscriptBackup({
    transcriptText: el.liveTranscriptTextarea.value,
    missionMemo: el.missionMemoInput.value,
    totalActiveSeconds: state.totalActiveSeconds,
    timedLines: state.timedLines,
    checklistText: el.checklistInput ? el.checklistInput.value : ""
  });
}

function getChecklistItems() {
  return parseChecklistItems(el.checklistInput ? el.checklistInput.value : "");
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

// 모델 응답의 말 묶음을 돌아보기용으로 푼다. 라벨 대본이면 화자는 라벨의 역할을 따른다.
function utterancesFromModel(parsedModel, prepared) {
  if (prepared.labeled) {
    return buildLabeledUtterances(prepared.labeled.entries, prepared.roles, parsedModel.utterances);
  }
  return resolveUtterances(parsedModel.utterances, prepared.lines, prepared.times);
}

function rolesBannerText(roles) {
  const byRole = (role) => Object.keys(roles).filter((label) => roles[label] === role).join(", ");
  const others = byRole("그 외");
  return {
    speakerA: `평가자 — ${byRole("평가자") || "없음"} (화자 라벨 기준)`,
    speakerB: `피평가자 — ${byRole("피평가자") || "없음"}${others ? ` · 그 외 — ${others}` : ""}`
  };
}

// ── 화자 라벨 대본: 붙여넣으면 알아보고, 키 없이 돌아보기 지표를 보여 준다 ──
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
    if (state.labeled) addAuditLog(el, "화자 라벨이 없는 대본이라 라벨 돌아보기를 숨깁니다.", "info");
    state.labeled = null;
    renderLabeledView();
    return null;
  }
  const isNew = !state.labeled;
  const roles = rolesFor(parsed);
  state.labeled = { parsed, roles };
  if (rewrite && parsed.normalizedText !== text.trim()) {
    el.liveTranscriptTextarea.value = parsed.normalizedText;
    persistTranscriptBackupNow();
  }
  if (isNew || rewrite) {
    addAuditLog(
      el,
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
  if (!state.labeled) return;
  applyLabeledRoles(swapSpeakerRoles(state.labeled.roles));
}

// 역할이 바뀌면 지표 카드와(초안이 있으면) 초안 화면의 돌아보기·역할 표시를 함께 고친다. 초안은 다시 쓰지 않는다.
function applyLabeledRoles(roles) {
  state.labeled.roles = roles;
  renderLabeledView();
  const fr = state.finalResult;
  if (fr?.labeledRoles && fr.labeledEntries) {
    fr.labeledRoles = { ...roles };
    fr.inferredRoles = rolesBannerText(roles);
    el.roleSpeakerA.textContent = fr.inferredRoles.speakerA;
    el.roleSpeakerB.textContent = fr.inferredRoles.speakerB;
    const relations = fr.reflection?.utterances || [];
    fr.reflection.utterances = buildLabeledUtterances(fr.labeledEntries, roles).map((u, i) => ({
      ...u,
      relation: relations[i]?.relation ?? u.relation
    }));
    fr.reflection.metrics = computeConversationMetrics(fr.reflection.utterances);
    renderReflection(el, fr.reflection);
  }
}

// ── 내려받기용 녹음 (받아적기 전용 모드) ──
function startKeepRecorder(stream) {
  let recorder;
  try {
    recorder = createMediaRecorderForStream(stream, getSupportedMimeType());
  } catch (err) {
    addAuditLog(el, `내려받기용 녹음을 시작하지 못했습니다(받아적기는 계속): ${err.message}`, "warn");
    return;
  }
  const keep = {
    recorder,
    recId: generateId("rec"),
    startedAt: Date.now(),
    mime: recorder.mimeType || "audio/webm",
    seq: 0,
    saveChain: Promise.resolve()
  };
  state.keep = keep;
  state.keptRam.set(keep.recId, { chunks: [], mime: keep.mime, startedAt: keep.startedAt, durationSec: 0 });

  // 조각은 순서대로 저장해야 이어 붙였을 때 webm 하나가 된다.
  recorder.ondataavailable = (event) => {
    if (!event.data || event.data.size === 0) return;
    const seq = keep.seq++;
    const elapsedSec = state.totalActiveSeconds;
    const ram = state.keptRam.get(keep.recId);
    if (ram) {
      ram.chunks.push(event.data);
      ram.durationSec = elapsedSec;
    }
    keep.saveChain = keep.saveChain
      .then(() =>
        saveKeptAudioChunk(state.db, {
          recId: keep.recId,
          seq,
          mime: keep.mime,
          blob: event.data,
          startedAt: keep.startedAt,
          elapsedSec
        })
      )
      .catch((e) => addAuditLog(el, `녹음 보관 경고: ${e.message}`, "warn"));
  };
  recorder.start(CHUNK_TIMESLICE_MS);
  addAuditLog(el, `내려받기용 녹음 시작 (${keep.mime} · 한 파일로 이어 녹음)`, "info");
}

function stopKeepRecorder() {
  const keep = state.keep;
  state.keep = null;
  if (!keep) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => keep.saveChain.then(resolve, resolve);
    if (keep.recorder.state === "inactive") {
      finish();
      return;
    }
    keep.recorder.onstop = finish;
    keep.recorder.stop();
  });
}

async function getKeptRecordings() {
  if (state.db) return await listKeptRecordings(state.db);
  // IndexedDB를 못 쓰면 이번 탭에서 녹음한 것만 메모리에서 보여 준다.
  const fake = [];
  for (const [recId, r] of state.keptRam) {
    r.chunks.forEach((blob, seq) => fake.push({ recId, seq, mime: r.mime, blob, size: blob.size, startedAt: r.startedAt, elapsedSec: r.durationSec }));
  }
  return summarizeKeptChunks(fake);
}

async function refreshKeptRecordings({ showBanner = false } = {}) {
  const activeId = state.keep?.recId;
  const list = (await getKeptRecordings()).filter((r) => r.recId !== activeId);
  const handlers = {
    onDownload: downloadKeptRecording,
    onDelete: removeKeptRecording,
    fileNameOf: (rec) => recordingFileName(rec.startedAt, rec.mime)
  };
  renderKeptRecordings(el.keptAudioList, list, handlers);
  el.keptAudioBox.classList.toggle("hidden", list.length === 0);
  if (showBanner && list.length > 0) {
    const total = list.reduce((a, r) => a + r.size, 0);
    el.keptAudioBannerDesc.textContent =
      `녹음 ${list.length}개(총 ${formatBytes(total)})가 남아 있습니다. 필요하면 내려받고, 다 쓴 녹음은 삭제하세요.`;
    renderKeptRecordings(el.keptAudioBannerList, list, handlers);
    el.keptAudioBanner.classList.add("visible");
  } else if (list.length === 0) {
    el.keptAudioBanner.classList.remove("visible");
  } else if (el.keptAudioBanner.classList.contains("visible")) {
    renderKeptRecordings(el.keptAudioBannerList, list, handlers);
  }
  return list;
}

async function downloadKeptRecording(rec) {
  const ram = state.keptRam.get(rec.recId);
  const blob = (state.db ? await loadKeptRecordingBlob(state.db, rec.recId) : null)
    || (ram && ram.chunks.length ? new Blob(ram.chunks, { type: ram.mime }) : null);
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
  addAuditLog(el, `녹음 내려받기: ${a.download} (${formatBytes(blob.size)})`, "ok");
}

async function removeKeptRecording(rec) {
  await deleteKeptRecording(state.db, rec.recId);
  state.keptRam.delete(rec.recId);
  await refreshKeptRecordings();
  addAuditLog(el, `보관한 녹음 삭제: ${recordingFileName(rec.startedAt, rec.mime)}`, "ok");
}

function buildReflection(utterances, rawCoverage) {
  const list = Array.isArray(utterances) ? utterances : [];
  return {
    utterances: list,
    metrics: computeConversationMetrics(list),
    checklist: mergeChecklistCoverage(getChecklistItems(), rawCoverage)
  };
}

async function requestScreenWakeLock() {
  if (typeof navigator === "undefined" || !navigator.wakeLock?.request) return;
  if (state.wakeLockSentinel && !state.wakeLockSentinel.released) return;
  try {
    const sentinel = await navigator.wakeLock.request("screen");
    state.wakeLockSentinel = sentinel;
    sentinel.addEventListener?.("release", () => {
      if (state.wakeLockSentinel === sentinel) {
        state.wakeLockSentinel = null;
      }
    });
  } catch {
    // 미지원 또는 권한 거부 시 조용히 무시
  }
}

async function releaseScreenWakeLock() {
  const sentinel = state.wakeLockSentinel;
  if (!sentinel) return;
  state.wakeLockSentinel = null;
  try {
    await sentinel.release();
  } catch {
    // ignore
  }
}

const speech = createSpeechController({
  getElapsedSeconds: () => state.totalActiveSeconds,
  onFinalChunk: (txt, meta = {}) => {
    if (Number.isFinite(meta.elapsedSec)) {
      state.timedLines.push({ t: meta.elapsedSec, text: txt });
    }
    const prevBox = el.liveTranscriptTextarea.value.trim();
    el.liveTranscriptTextarea.value = prevBox ? `${prevBox}\n${txt}` : txt;
    el.liveTranscriptTextarea.scrollTop = el.liveTranscriptTextarea.scrollHeight;
    persistTranscriptBackupNow();
  },
  onInterim: (interim) => {
    el.speechInterimLine.textContent = interim ? `인식 중: ${interim}` : "";
  },
  onStatusChange: (mode, text) => {
    setSpeechBadge(el, mode, text);
  },
  onLog: (msg, level) => addAuditLog(el, msg, level)
});

function getGatewayBaseUrl() {
  return normalizeGatewayBaseUrl(el.gatewayBaseUrlInput.value);
}

// QR로 받은 키가 있으면 그 키를 쓴다(쓸 때마다 만료 시각을 미룸). 없으면 입력칸의 키.
function getApiKey() {
  if (qrKey.isActive()) return qrKey.useKey();
  return el.apiKeyInput.value.trim();
}

// ── QR로 키 받기 ──
// QR 키는 sessionStorage(qr-key.js)에만 두고, 기존 키 입력칸·localStorage 저장 경로와 섞지 않는다.
// 사용하는 동안 입력칸을 잠가 persistInputs가 QR 키를 localStorage에 쓰는 일이 없게 한다.
const qrKey = createQrKeyController({
  el,
  session: createQrKeySession({ storage: window.sessionStorage }),
  isRecording: () => state.recordingState === "recording" || state.recordingState === "paused",
  onLog: (msg, level) => addAuditLog(el, msg, level),
  onApply: (rec, { restored }) => {
    el.gatewayBaseUrlInput.value = rec.baseUrl;
    el.gatewayBaseUrlInput.readOnly = true;
    el.apiKeyInput.value = "";
    el.apiKeyInput.disabled = true;
    el.apiKeyInput.placeholder = "QR로 받은 키 사용 중 (이 탭에만 보관)";
    el.btnToggleKey.disabled = true;
    el.rememberKeyCheckbox.disabled = true;
    resetConnectionState();
    // 새로 고침 복원 때는 init이 프록시 확인 뒤에 동기화한다.
    if (!restored && (state.localProxyAvailable || state.directMode)) handleSyncModels(true);
  },
  onEnd: () => {
    // QR 이전에 쓰던 입력칸 값(있다면)을 저장소에서 다시 채운다.
    const stored = loadStoredGatewayConfig();
    el.gatewayBaseUrlInput.readOnly = false;
    el.gatewayBaseUrlInput.value = stored.baseUrl;
    el.apiKeyInput.disabled = false;
    el.apiKeyInput.placeholder = "OpenAI 호환 키 입력 (기본: 탭 닫으면 삭제)";
    el.apiKeyInput.value = stored.apiKey;
    el.btnToggleKey.disabled = false;
    el.rememberKeyCheckbox.disabled = false;
    resetConnectionState();
    state.syncedModels = [];
    renderModelSelectOptions(el, []);
  }
});

function resetConnectionState() {
  state.keyProtocolScope = "unknown";
  state.gatewayAudioSupport = "unknown";
  resetGatewayFeatureCache();
  renderDiagnosticsBox(el, null);
  syncConnectionIndicators();
}

function getSelectedModelRaw() {
  const val = el.modelSelect.value;
  if (val === "__custom__") {
    return el.customModelInput.value.trim().replace(/^models\//, "");
  }
  return val;
}

function syncStorageIndicators() {
  updateStorageIndicators(el, {
    currentRamBytes: state.currentRamBytes,
    idbCachedBytes: state.idbCachedBytes
  });
}

function syncConnectionIndicators() {
  updateConnectionIndicators(el, {
    localProxyAvailable: state.localProxyAvailable,
    localProxyRuntime: state.localProxyRuntime,
    directMode: state.directMode,
    gatewayAudioSupport: state.gatewayAudioSupport,
    keyProtocolScope: state.keyProtocolScope,
    uploadMode: el.uploadModeSelect.value
  });
}

function syncUploadModeUi() {
  const isTextOnly = el.uploadModeSelect.value === "speech_text_only";
  if (el.textModeBatchMetric) el.textModeBatchMetric.classList.toggle("hidden", !isTextOnly);
  if (el.bufferMetricItem) el.bufferMetricItem.classList.toggle("hidden", isTextOnly);
  if (el.rotateCountdownMetricItem) el.rotateCountdownMetricItem.classList.toggle("hidden", isTextOnly);
  if (el.completedSegmentMetricItem) el.completedSegmentMetricItem.classList.toggle("hidden", isTextOnly);
  if (el.btnRotateChunk) el.btnRotateChunk.classList.toggle("hidden", isTextOnly);
  if (el.btnImportFile) el.btnImportFile.classList.toggle("hidden", isTextOnly);
  if (el.btnStopOnly) el.btnStopOnly.classList.toggle("hidden", !isTextOnly);
  syncConnectionIndicators();
}

function syncRecordingButtons() {
  updateRecordingButtons(el, {
    recordingState: state.recordingState,
    isBusy: state.isBusy
  });
}

async function recalcIdbBytes() {
  state.idbCachedBytes = await calcIdbChunkBytes(state.db);
  syncStorageIndicators();
}

async function detectLocalProxy(logResult = false) {
  const health = await checkLocalProxyHealth();
  state.localProxyAvailable = health.ok;
  state.localProxyRuntime = health.runtime || "";

  if (health.ok) {
    el.proxyNoticeBanner.classList.remove("visible");
    syncConnectionIndicators();
    if (logResult) {
      addAuditLog(el, `로컬 프록시 연결 확인됨 (CORS 해결됨 · runtime: ${state.localProxyRuntime})`, "ok");
    }
    return true;
  }

  // 프록시가 없는 HTTPS 페이지(GitHub Pages)에서는 실행기 안내 대신 직접 호출로 동작한다.
  if (state.directMode) {
    el.proxyNoticeBanner.classList.remove("visible");
    syncConnectionIndicators();
    if (logResult) addAuditLog(el, "프록시 없는 HTTPS 페이지 — API를 브라우저에서 직접 부릅니다.", "info");
    return false;
  }

  el.proxyNoticeBanner.classList.add("visible");
  syncConnectionIndicators();
  if (logResult) {
    addAuditLog(el, "로컬 프록시(/api/health)가 감지되지 않아 실행 안내 배너를 표시했습니다.", "warn");
  }
  return false;
}

async function handleSyncModels(silent = false) {
  const baseUrl = getGatewayBaseUrl();
  if (!baseUrl) {
    if (!silent) {
      showError(el, "게이트웨이 API Base URL을 먼저 입력해 주세요.");
      el.gatewayBaseUrlInput.focus();
    }
    return [];
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    if (!silent) {
      showError(el, "모델 목록을 동기화하려면 먼저 게이트웨이 OpenAI 호환 Virtual Key를 입력하세요.");
      el.apiKeyInput.focus();
    }
    return [];
  }

  if (!silent) el.modelSyncStatus.textContent = "사용 가능 모델 목록 조회 중...";

  const res = await fetchAvailableModels({
    baseUrl,
    apiKey,
    localProxyAvailable: state.localProxyAvailable
  });

  if (res.ok) {
    state.syncedModels = res.models;
    renderModelSelectOptions(el, state.syncedModels);
    el.modelSyncStatus.textContent = res.models.length > 0
      ? `게이트웨이 동기화 완료: 상위 CHAT 모델 ${res.models.length}개 확인됨`
      : "필터 조건에 맞는 모델이 목록에 없어 기본 게이트웨이 카탈로그를 사용합니다.";
    if (res.models.length > 0) {
      addAuditLog(el, `게이트웨이 상위 CHAT 모델 ${res.models.length}개 동기화 완료`, "ok");
    }
    return res.models;
  }

  if (res.isWrongProtocol) {
    state.keyProtocolScope = "wrong_protocol";
    syncConnectionIndicators();
    el.modelSyncStatus.textContent = "OpenAI 호환 키가 아닙니다 (Anthropic 전용 키 감지).";
    if (!silent) {
      showError(el, "현재 키는 OpenAI 호환 API 권한이 없습니다. OpenAI 호환 Virtual Key를 입력해 주세요.");
    }
    return [];
  }

  if (res.isAuthError) {
    el.modelSyncStatus.textContent = `API 키 인증 실패 (HTTP ${res.status}): Virtual Key를 확인하세요.`;
    if (!silent) {
      showError(el, `API 키 인증 오류 (HTTP ${res.status}): 게이트웨이 Virtual Key가 유효한지 확인하세요.`);
      addAuditLog(el, `모델 목록 동기화 인증 오류: HTTP ${res.status}`, "err");
    }
    return [];
  }

  const corsHint = res.isCorsOrNetwork && !state.localProxyAvailable && !state.directMode
    ? " (CORS 차단 — 로컬 실행기 http://localhost:8765 에서 여세요)"
    : "";
  el.modelSyncStatus.textContent = `모델 목록 조회 실패 (기본 목록으로 진행): ${res.error?.message || ""}${corsHint}`;
  if (!silent) {
    addAuditLog(el, `모델 목록 동기화 실패: ${res.error?.message || ""}${corsHint}`, "warn");
  }
  return [];
}

async function handleDiagnoseGateway() {
  showError(el, "");

  const baseUrl = getGatewayBaseUrl();
  if (!baseUrl) {
    renderDiagnosticsBox(el, {
      variant: "error",
      title: "게이트웨이 Base URL을 입력해 주세요",
      detail: "OpenAI 호환 게이트웨이 주소가 비어 있습니다.",
      hint: "예: https://api.example.com (또는 북마크 #api=주소)",
      actionLabel: "URL 입력칸으로 이동",
      onAction: () => el.gatewayBaseUrlInput.focus()
    });
    el.gatewayBaseUrlInput.focus();
    return;
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    renderDiagnosticsBox(el, {
      variant: "error",
      title: "OpenAI 호환 Virtual Key를 입력해 주세요",
      detail: "진단을 실행하려면 상단 Virtual Key 입력칸에 키가 필요합니다.",
      actionLabel: "키 입력칸으로 이동",
      onAction: () => el.apiKeyInput.focus()
    });
    el.apiKeyInput.focus();
    return;
  }

  const includeAudioProbe = el.uploadModeSelect.value !== "speech_text_only";
  const stepLabels = includeAudioProbe
    ? ["1. 로컬 프록시", "2. 키·모델 확인", "3. 음성 전달·텍스트 점검"]
    : ["1. 로컬 프록시", "2. 키·모델 확인", "3. 텍스트 생성 점검"];

  el.btnDiagnoseGateway.disabled = true;
  renderDiagnosticsBox(el, {
    variant: "loading",
    stepIndex: 1,
    stepLabels,
    title: "게이트웨이 연결 테스트 중...",
    detail: includeAudioProbe
      ? "로컬 프록시, OpenAI 호환 키를 확인하고, 음성 없는 요청과 음성 포함 요청의 토큰 수를 비교해 음성이 모델까지 가는지 점검합니다."
      : "로컬 프록시, OpenAI 호환 키, 텍스트 초안 생성을 차례로 확인합니다."
  });

  try {
    const result = await runGatewayDiagnostics({
      baseUrl,
      apiKey,
      includeAudioProbe,
      onProgress: ({ step, stepText }) => {
        el.statGatewayAudio.textContent = stepText;
        renderDiagnosticsBox(el, {
          variant: "loading",
          stepIndex: step,
          stepLabels,
          title: stepText,
          detail: "잠시만 기다려 주세요 (약 2–5초 소요)."
        });
      }
    });

    if (result.syncedModels && result.syncedModels.length > 0) {
      state.syncedModels = result.syncedModels;
      renderModelSelectOptions(el, state.syncedModels);
      el.modelSyncStatus.textContent = `게이트웨이 동기화 완료: 상위 CHAT 모델 ${result.syncedModels.length}개 확인됨`;
    }

    if (result.status === "proxy_missing") {
      state.localProxyAvailable = false;
      el.proxyNoticeBanner.classList.add("visible");
      syncConnectionIndicators();
      addAuditLog(el, `연결 테스트 중단: ${result.message}`, "err");
      renderDiagnosticsBox(el, {
        variant: "error",
        title: result.message,
        detail: result.detail,
        hint: result.nextAction,
        actionLabel: "로컬 프록시 다시 확인",
        onAction: () => detectLocalProxy(true)
      });
      return;
    }

    // 직접 호출 모드("direct")로 통과했으면 프록시가 생긴 것이 아니다.
    state.localProxyAvailable = result.runtime !== "direct";
    state.localProxyRuntime = result.runtime || state.localProxyRuntime;
    el.proxyNoticeBanner.classList.remove("visible");

    if (result.status === "text_ready") {
      state.keyProtocolScope = "openai_ok";
      syncConnectionIndicators();
      addAuditLog(
        el,
        `연결 테스트 완료: 프록시(${result.runtime}) + OpenAI 호환 키 + ${result.textProbeModel} 텍스트 생성 확인됨`,
        "ok"
      );
      renderDiagnosticsBox(el, {
        variant: "success",
        title: result.message,
        detail: result.detail,
        hint: result.nextAction,
        actionLabel: "설정 접고 녹음하기",
        onAction: () => {
          if (el.setupDetails) el.setupDetails.open = false;
          el.btnStartRec.focus();
        }
      });
      return;
    }

    if (result.status === "audio_supported") {
      state.keyProtocolScope = "openai_ok";
      state.gatewayAudioSupport = "supported";
      syncConnectionIndicators();
      addAuditLog(el, `진단 완료: 프록시(${result.runtime}) + OpenAI 호환 키 + ${result.probeModel} 16kHz WAV 입력 확인됨`, "ok");
      renderDiagnosticsBox(el, {
        variant: "success",
        title: result.message,
        detail: result.detail,
        hint: result.nextAction,
        actionLabel: "설정 접고 녹음하기",
        onAction: () => {
          if (el.setupDetails) el.setupDetails.open = false;
          el.btnStartRec.focus();
        }
      });
      return;
    }

    if (result.status === "audio_unsupported") {
      state.keyProtocolScope = "openai_ok";
      state.gatewayAudioSupport = "unsupported";
      syncConnectionIndicators();
      if (el.transcriptDetails) el.transcriptDetails.open = true;
      addAuditLog(el, `진단 결과: ${result.message} — ${result.detail}`, "warn");
      renderDiagnosticsBox(el, {
        variant: "warn",
        title: result.message,
        detail: result.detail,
        hint: result.nextAction,
        actionLabel: "녹음 버튼으로 이동",
        onAction: () => el.btnStartRec.focus()
      });
      return;
    }

    if (result.status === "audio_inconclusive") {
      state.keyProtocolScope = "openai_ok";
      state.gatewayAudioSupport = "unknown";
      syncConnectionIndicators();
      if (el.transcriptDetails) el.transcriptDetails.open = true;
      addAuditLog(el, `진단 결과: ${result.message} — ${result.detail}`, "warn");
      renderDiagnosticsBox(el, {
        variant: "warn",
        title: result.message,
        detail: result.detail,
        hint: result.nextAction,
        actionLabel: "녹음 버튼으로 이동",
        onAction: () => el.btnStartRec.focus()
      });
      return;
    }

    if (result.status === "wrong_key_protocol") {
      state.keyProtocolScope = "wrong_protocol";
      state.gatewayAudioSupport = "unknown";
      syncConnectionIndicators();
      addAuditLog(el, `진단 결과: ${result.message} — ${result.detail}`, "err");
      renderDiagnosticsBox(el, {
        variant: "error",
        title: result.message,
        detail: result.detail,
        hint: result.nextAction,
        actionLabel: "키 입력칸으로 이동",
        onAction: () => el.apiKeyInput.focus()
      });
      return;
    }

    if (
      result.status === "auth_error" ||
      result.status === "network_error" ||
      result.status === "text_probe_failed" ||
      result.status === "unknown_error"
    ) {
      if (result.status === "text_probe_failed") {
        state.keyProtocolScope = "openai_ok";
        state.gatewayAudioSupport = "unsupported";
      }
      syncConnectionIndicators();
      addAuditLog(el, `진단 실패: ${result.message} (${result.detail})`, "err");
      renderDiagnosticsBox(el, {
        variant: result.status === "unknown_error" ? "warn" : "error",
        title: result.message,
        detail: result.detail,
        hint: result.nextAction
      });
    }
  } finally {
    el.btnDiagnoseGateway.disabled = false;
  }
}

async function runLLM(prompt, audioPayload = null) {
  return await callLLMWithFallback({
    baseUrl: getGatewayBaseUrl(),
    apiKey: getApiKey(),
    localProxyAvailable: state.localProxyAvailable,
    selectedModel: el.modelSelect.value,
    customModel: el.customModelInput.value,
    syncedModels: state.syncedModels,
    prompt,
    audioPayload,
    onLog: (msg, level) => addAuditLog(el, msg, level),
    onModelUsed: (modelId) => {
      el.statUsedModel.textContent = modelId;
    },
    onProtocolDetected: (scope) => {
      state.keyProtocolScope = scope;
      syncConnectionIndicators();
    }
  });
}

async function dispatchAudioOrTranscript({ blob, rawMime, promptAudio, promptTranscript, label, transcriptText }) {
  return await sendAudioOrTranscriptAndDispose({
    blob,
    rawMime,
    promptAudio,
    promptTranscript,
    label,
    transcriptText,
    uploadMode: el.uploadModeSelect.value,
    gatewayAudioSupport: state.gatewayAudioSupport,
    keyProtocolScope: state.keyProtocolScope,
    selectedModel: getSelectedModelRaw(),
    customModel: el.customModelInput.value,
    syncedModels: state.syncedModels,
    baseUrl: getGatewayBaseUrl(),
    apiKey: getApiKey(),
    localProxyAvailable: state.localProxyAvailable,
    onLog: (msg, level) => addAuditLog(el, msg, level),
    onModelUsed: (modelId) => {
      el.statUsedModel.textContent = modelId;
    },
    onAudioSupportDetected: (support) => {
      state.gatewayAudioSupport = support;
      if (support === "unsupported" && el.transcriptDetails) {
        el.transcriptDetails.open = true;
      }
      syncConnectionIndicators();
    },
    onProtocolDetected: (scope) => {
      state.keyProtocolScope = scope;
      syncConnectionIndicators();
    }
  });
}

function attachRecorderAndStart(segmentIndex) {
  return new Promise((resolveStart) => {
    const recorder = createMediaRecorderForStream(state.mediaStream, state.activeMimeType);
    state.mediaRecorder = recorder;
    const detectedMime = recorder.mimeType || state.activeMimeType || "audio/webm";
    state.activeMimeType = detectedMime;

    state.currentRamChunks = [];
    state.currentRamBytes = 0;
    state.currentChunkSeq = 0;
    syncStorageIndicators();

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        const seq = state.currentChunkSeq++;
        state.currentRamChunks.push(event.data);
        state.currentRamBytes += event.data.size;
        syncStorageIndicators();
        saveActiveChunkToIdb(state.db, {
          sessionId: state.sessionId,
          segmentIndex,
          chunkSeq: seq,
          mime: detectedMime,
          blob: event.data
        })
          .then(() => recalcIdbBytes())
          .catch((e) => {
            addAuditLog(el, `IndexedDB 임시 저장 경고: ${e.message}`, "warn");
          });
      }
    };

    recorder.start(CHUNK_TIMESLICE_MS);
    resolveStart(recorder);
  });
}

function stopCurrentRecorderAndCollectBlob() {
  return new Promise((resolve) => {
    const recorder = state.mediaRecorder;
    if (!recorder || recorder.state === "inactive") {
      const blob = state.currentRamChunks.length > 0
        ? new Blob(state.currentRamChunks, { type: state.activeMimeType || "audio/webm" })
        : null;
      const mime = state.activeMimeType || "audio/webm";
      state.currentRamChunks = [];
      state.currentRamBytes = 0;
      syncStorageIndicators();
      resolve({ blob, mime });
      return;
    }

    const capturedMime = recorder.mimeType || state.activeMimeType || "audio/webm";
    recorder.onstop = () => {
      const blob = state.currentRamChunks.length > 0
        ? new Blob(state.currentRamChunks, { type: capturedMime })
        : null;
      state.currentRamChunks.length = 0;
      state.currentRamChunks = [];
      state.currentRamBytes = 0;
      syncStorageIndicators();
      resolve({ blob, mime: capturedMime });
    };
    recorder.stop();
  });
}

function clearLiveTranscriptUi() {
  state.timedLines = [];
  speech.reset();
  el.speechInterimLine.textContent = "";
  el.liveTranscriptTextarea.value = "";
  state.labeled = null;
  renderLabeledView();
}

function stopMicStreamAndTimers() {
  speech.setActive(false);
  speech.stop(true, "대기");
  releaseScreenWakeLock();
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }
  if (state.stopWaveformFn) {
    state.stopWaveformFn();
    state.stopWaveformFn = null;
  }
  if (state.mediaStream) {
    state.mediaStream.getTracks().forEach((t) => t.stop());
    state.mediaStream = null;
  }
}

async function processSegmentInBackground(segmentIndex, blob, mime, segmentTranscript = "") {
  const mode = el.uploadModeSelect.value;
  const cleanTranscript = (segmentTranscript || "").trim();

  if ((!blob || blob.size < 1024) && !cleanTranscript) {
    await deleteSegmentChunksFromIdb(state.db, segmentIndex);
    await recalcIdbBytes();
    return;
  }

  if (blob && blob.size >= 1024 && mode !== "speech_text_only") {
    await replaceSegmentChunksWithFullBlobInIdb(state.db, state.sessionId, segmentIndex, mime, blob);
  } else {
    await deleteSegmentChunksFromIdb(state.db, segmentIndex);
  }
  await recalcIdbBytes();

  const statusEntry = { index: segmentIndex, status: "processing", summaryCount: 0 };
  state.segmentStatuses.push(statusEntry);
  renderChunkPills(el, state.segmentStatuses);

  try {
    const prevNote = state.extractedSegmentNotes[state.extractedSegmentNotes.length - 1];
    const prevRoleHint = prevNote && prevNote.inferredRoles
      ? `화자 A: ${prevNote.inferredRoles.speakerA} / 화자 B: ${prevNote.inferredRoles.speakerB}`
      : "";

    const memo = el.missionMemoInput.value;
    const prepared = prepareTranscript(cleanTranscript);
    const segmentArgs = {
      memo,
      segmentIndex,
      previousRoleHint: prevRoleHint,
      numberedTranscript: prepared.numbered
    };
    const promptAudio = buildSegmentPrompt({ ...segmentArgs, source: "audio" });
    const promptTranscript = buildSegmentPrompt({ ...segmentArgs, source: "transcript" });

    const { text } = await dispatchAudioOrTranscript({
      blob,
      rawMime: mime,
      promptAudio,
      promptTranscript,
      label: `segment_${segmentIndex}`,
      transcriptText: cleanTranscript
    });
    const parsed = parseModelJson(text);

    const noteRecord = {
      segmentIndex,
      inferredRoles: parsed.inferredRoles || { speakerA: "평가자", speakerB: "피평가자" },
      points: Array.isArray(parsed.points) ? parsed.points : [],
      segmentSummary: parsed.segmentSummary || "",
      // 돌아보기 지표용 말 묶음(글자 수·시각만 남기고 원문은 담지 않음)
      utterances: resolveUtterances(parsed.utterances, prepared.lines, prepared.times)
    };

    state.extractedSegmentNotes.push(noteRecord);
    await saveExtractedNoteToIdb(state.db, noteRecord);
    await deleteSegmentChunksFromIdb(state.db, segmentIndex);
    await recalcIdbBytes();

    statusEntry.status = "done";
    statusEntry.summaryCount = noteRecord.points.length;
    el.completedSegmentCount.textContent = `${state.extractedSegmentNotes.length}개`;
    renderChunkPills(el, state.segmentStatuses);
    addAuditLog(el, `구간 #${segmentIndex} 요약 추출 완료 (${noteRecord.points.length}개 포인트) 및 로컬 음성 폐기 완료`, "ok");
  } catch (err) {
    statusEntry.status = "error";
    renderChunkPills(el, state.segmentStatuses);
    addAuditLog(el, `구간 #${segmentIndex} 백그라운드 추출 실패 (복구 버퍼 유지됨): ${err.message}`, "err");
    throw err;
  } finally {
    blob = null;
  }
}

async function rotateSegmentNow(isManual = false) {
  if (state.isRotating || state.recordingState === "idle") return;
  state.isRotating = true;
  try {
    const isTextOnly = el.uploadModeSelect.value === "speech_text_only";
    const finishingIndex = state.currentSegmentIndex;
    const wasPaused = state.recordingState === "paused";
    const segTranscript = speech.consumeSegmentTranscript(finishingIndex);
    const { blob, mime } = isTextOnly
      ? { blob: null, mime: "" }
      : await stopCurrentRecorderAndCollectBlob();

    state.currentSegmentIndex += 1;
    state.segmentActiveSeconds = 0;
    el.nextRotateCountdown.textContent = formatMMSS(SEGMENT_ROTATE_SECONDS);

    if (!isTextOnly) {
      await attachRecorderAndStart(state.currentSegmentIndex);
      if (wasPaused && state.mediaRecorder && state.mediaRecorder.state === "recording") {
        state.mediaRecorder.pause();
      }
    }

    addAuditLog(
      el,
      isTextOnly
        ? `${isManual ? "수동 구간 분할" : "6분 자동 구간 분할"}: 구간 #${finishingIndex} 대본 확정(${segTranscript.length}자) → 구간 #${state.currentSegmentIndex} 실시간 받아적기 중`
        : `${isManual ? "수동 구간 분할" : "6분 자동 구간 분할"}: 구간 #${finishingIndex} 확정(${formatBytes(blob ? blob.size : 0)}) → 구간 #${state.currentSegmentIndex} 연속 녹음 중`,
      "info"
    );

    const task = processSegmentInBackground(finishingIndex, blob, mime, segTranscript);
    state.pendingSegmentTasks.push(task);
  } finally {
    state.isRotating = false;
  }
}

/**
 * 모델 응답을 화면 상태로 바꾼다.
 * utterances: 이미 글자 수·시각으로 풀어 둔 말 묶음(resolveUtterances 결과)
 */
function applyFinalResult(raw, utterances = [], prepared = null) {
  const labeled = prepared?.labeled || null;
  state.finalResult = {
    inferredRoles: labeled
      ? rolesBannerText(prepared.roles)
      : raw.inferredRoles || { speakerA: "평가자", speakerB: "피평가자" },
    conversationPoints: normalizeConversationPoints(raw.conversationPoints),
    reviewerToRevieweeDraft: sanitizeDraftText(raw.reviewerToRevieweeDraft),
    revieweeToReviewerDraft: sanitizeDraftText(raw.revieweeToReviewerDraft),
    reflection: buildReflection(utterances, raw.checklistCoverage),
    // 라벨 대본이면 화자는 라벨 기준이고, 역할을 바꾸면 돌아보기를 다시 계산한다.
    labeledRoles: labeled ? { ...prepared.roles } : null,
    labeledEntries: labeled ? labeled.entries : null
  };

  if (el.reflectionBadge) el.reflectionBadge.textContent = labeled ? "화자 라벨 기준" : DEFAULT_REFLECTION_BADGE;
  if (el.reflectionNote) {
    el.reflectionNote.textContent = labeled
      ? "화자는 대본의 화자 라벨과 고른 역할을 따르고(그 외는 '불명'에 넣음), 질문은 물음표로 셌습니다. 미션 관련도만 모델이 표시했고, 숫자는 브라우저가 글자 수(공백 제외)로 셌습니다."
      : DEFAULT_REFLECTION_NOTE;
  }
  renderResults(el, state.finalResult);
}

function getDraftOptions() {
  return {
    memo: el.missionMemoInput.value,
    checklistItems: getChecklistItems(),
    tone: el.toneSelect.value,
    length: el.lengthSelect.value
  };
}

// 대본만으로 전체 분석을 요청하고 결과를 화면에 반영한다.
async function analyzeTranscriptText(transcriptText) {
  const prepared = prepareTranscript(transcriptText);
  const prompt = buildFullAnalysisPrompt({
    ...getDraftOptions(),
    numberedTranscript: prepared.numbered,
    source: "transcript",
    labeledRoles: prepared.roles
  });
  const { text } = await runLLM(prompt, null);
  const parsed = parseModelJson(text);
  applyFinalResult(parsed, utterancesFromModel(parsed, prepared), prepared);
}

async function generateFromSingleAudioBlob(blob, mime, segmentIndex, transcriptText = "") {
  try {
    const prepared = prepareTranscript(transcriptText);
    const baseArgs = { ...getDraftOptions(), numberedTranscript: prepared.numbered };
    const promptAudio = buildFullAnalysisPrompt({ ...baseArgs, source: "audio" });
    const promptTranscript = buildFullAnalysisPrompt({ ...baseArgs, source: "transcript", labeledRoles: prepared.roles });

    const { text } = await dispatchAudioOrTranscript({
      blob,
      rawMime: mime,
      promptAudio,
      promptTranscript,
      label: `single_${segmentIndex}`,
      transcriptText
    });
    const parsed = parseModelJson(text);

    // 음성을 보냈을 수 있는 모드에서는 라벨 대본 처리 대신 기존 방식으로 푼다.
    const transcriptOnly = el.uploadModeSelect.value === "speech_text_only" || !blob || blob.size < 1024;
    const usedLabels = prepared.labeled && transcriptOnly ? prepared : { ...prepared, labeled: null };
    applyFinalResult(parsed, utterancesFromModel(parsed, usedLabels), usedLabels);
    await deleteSegmentChunksFromIdb(state.db, segmentIndex);
    await clearIdbStore(state.db, STORE_NOTES);
    await recalcIdbBytes();
    addAuditLog(el, "단일 구간 초안 생성 및 로컬·IndexedDB 음성 즉시 영구 폐기 완료", "ok");
  } finally {
    blob = null;
  }
}

async function synthesizeFinalResultFromNotes() {
  state.extractedSegmentNotes.sort((a, b) => a.segmentIndex - b.segmentIndex);
  if (state.extractedSegmentNotes.length === 0) {
    throw new Error("추출된 구간 대화 노트가 없어 초안을 만들 수 없습니다.");
  }

  const prompt = buildSynthesizePrompt({
    ...getDraftOptions(),
    notesArray: state.extractedSegmentNotes
  });
  addAuditLog(el, `추출된 ${state.extractedSegmentNotes.length}개 구간 노트를 종합해 상호 피드백 생성 중...`, "info");

  const { text } = await runLLM(prompt, null);
  const parsed = parseModelJson(text);
  const allUtterances = state.extractedSegmentNotes.flatMap((n) => (Array.isArray(n.utterances) ? n.utterances : []));
  applyFinalResult(parsed, allUtterances);
  addAuditLog(el, "전체 구간 종합 피드백 초안 생성 완료 (모든 음성 파일 이미 폐기됨)", "ok");
}

function validateCredentialsOrAlert(actionName, hint = "") {
  const suffix = hint ? `\n${hint}` : "";
  if (!getGatewayBaseUrl()) {
    showError(el, `${actionName} 전에 상단 연결 설정에서 게이트웨이 API Base URL을 입력해 주세요.${suffix}`);
    if (el.setupDetails) el.setupDetails.open = true;
    el.gatewayBaseUrlInput.focus();
    return false;
  }
  if (!getApiKey()) {
    showError(el, `${actionName} 전에 상단 연결 설정에서 OpenAI 호환 Virtual Key를 입력해 주세요.${suffix}`);
    if (el.setupDetails) el.setupDetails.open = true;
    el.apiKeyInput.focus();
    return false;
  }
  return true;
}

async function startRecording() {
  showError(el, "");
  const isTextOnly = el.uploadModeSelect.value === "speech_text_only";
  // 받아적기 전용 모드는 녹음 중 게이트웨이를 부르지 않으므로 키 없이 시작한다.
  // 오디오 모드는 녹음 중에도 구간을 게이트웨이로 보내므로 시작 전에 확인한다.
  if (!isTextOnly && !validateCredentialsOrAlert("녹음 시작")) return;

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });

    const existingTranscript = el.liveTranscriptTextarea.value.trim();
    state.mediaStream = stream;
    state.activeMimeType = isTextOnly ? "" : getSupportedMimeType();
    state.sessionId = generateId("sess");
    state.currentSegmentIndex = 1;
    if (!existingTranscript) {
      state.totalActiveSeconds = 0;
    }
    state.segmentActiveSeconds = 0;
    state.segmentStatuses = [];
    state.extractedSegmentNotes = [];
    state.pendingSegmentTasks = [];
    if (!existingTranscript) {
      clearLiveTranscriptUi();
      clearTranscriptBackup();
    } else {
      speech.reset();
      el.speechInterimLine.textContent = "";
      persistTranscriptBackupNow();
    }
    el.recoveryBanner.classList.remove("visible");
    await clearIdbStore(state.db, STORE_CHUNKS);
    await clearIdbStore(state.db, STORE_NOTES);
    await recalcIdbBytes();
    renderChunkPills(el, state.segmentStatuses);

    if (!isTextOnly) {
      await attachRecorderAndStart(state.currentSegmentIndex);
    } else {
      state.mediaRecorder = null;
      state.currentRamChunks = [];
      state.currentRamBytes = 0;
      syncStorageIndicators();
      // 받아적기와 함께, 나중에 다른 받아적기 서비스에 올릴 수 있게 녹음도 한 파일로 남긴다.
      startKeepRecorder(stream);
    }
    state.stopWaveformFn = startWaveform(el.waveformCanvas, stream, () => state.recordingState);

    state.recordingState = "recording";
    await requestScreenWakeLock();
    speech.setActive(true);
    speech.start();
    syncRecordingButtons();
    updateStatusBadge(el, "recording", "녹음 중");
    el.timerDisplay.textContent = formatDuration(state.totalActiveSeconds);
    el.nextRotateCountdown.textContent = formatMMSS(SEGMENT_ROTATE_SECONDS);
    el.completedSegmentCount.textContent = "0개";

    addAuditLog(
      el,
      isTextOnly
        ? "마이크 녹음 시작 (실시간 받아적기 전용 · 종료 시 일괄 분석 · 대본 자동 백업)"
        : `마이크 녹음 시작 (모드: ${el.uploadModeSelect.value} · 코덱: ${state.activeMimeType || "브라우저 기본"})`,
      "info"
    );

    if (state.timerInterval) clearInterval(state.timerInterval);
    state.timerInterval = setInterval(() => {
      if (state.recordingState === "recording") {
        state.totalActiveSeconds += 1;
        state.segmentActiveSeconds += 1;
        el.timerDisplay.textContent = formatDuration(state.totalActiveSeconds);

        const activeTextOnly = el.uploadModeSelect.value === "speech_text_only";
        if (!activeTextOnly) {
          const remain = Math.max(0, SEGMENT_ROTATE_SECONDS - state.segmentActiveSeconds);
          el.nextRotateCountdown.textContent = formatMMSS(remain);

          if (state.segmentActiveSeconds >= SEGMENT_ROTATE_SECONDS && !state.isRotating) {
            rotateSegmentNow(false).catch((e) => showError(el, `구간 분할 중 오류: ${e.message}`));
          }
        }

        if (state.totalActiveSeconds % 5 === 0 && el.liveTranscriptTextarea.value.trim()) {
          persistTranscriptBackupNow();
        }
      }
    }, 1000);
  } catch (err) {
    showError(el, `마이크 접근 또는 녹음 시작 실패: ${err.message}\n브라우저 및 OS 개인정보 설정에서 마이크 권한을 확인하세요.`);
    addAuditLog(el, `마이크 시작 실패: ${err.message}`, "err");
  }
}

function togglePauseRecording() {
  if (state.recordingState !== "recording" && state.recordingState !== "paused") return;
  if (state.recordingState === "recording") {
    state.mediaRecorder?.pause();
    if (state.keep?.recorder.state === "recording") state.keep.recorder.pause();
    state.recordingState = "paused";
    speech.setActive(true);
    speech.stop(true, "음성인식 일시정지");
    persistTranscriptBackupNow();
    releaseScreenWakeLock();
    el.btnPauseRec.textContent = "▶ 녹음 재개";
    updateStatusBadge(el, "paused", "일시정지");
    addAuditLog(el, "녹음 일시정지", "info");
  } else if (state.recordingState === "paused") {
    state.mediaRecorder?.resume();
    if (state.keep?.recorder.state === "paused") state.keep.recorder.resume();
    state.recordingState = "recording";
    requestScreenWakeLock();
    speech.setActive(true);
    speech.start();
    el.btnPauseRec.textContent = "❚❚ 일시정지";
    updateStatusBadge(el, "recording", "녹음 중");
    addAuditLog(el, "녹음 재개", "info");
  }
}

// 받아적기 전용 모드에서 초안을 만들지 않고 녹음만 끝낸다.
// 대본은 화면과 자동 백업에 남아, 나중에 다시 녹음을 이어 가거나 '이 대본만으로 초안 생성'에 쓸 수 있다.
async function stopRecordingOnly() {
  if (state.recordingState !== "recording" && state.recordingState !== "paused") return;
  showError(el, "");
  await stopKeepRecorder();
  stopMicStreamAndTimers();
  speech.consumeSegmentTranscript(state.currentSegmentIndex);
  persistTranscriptBackupNow();
  state.recordingState = "idle";
  syncRecordingButtons();
  const kept = await refreshKeptRecordings();
  const hasTranscript = el.liveTranscriptTextarea.value.trim().length > 0;
  updateStatusBadge(el, "idle", hasTranscript ? "녹음 종료 · 대본 보관됨" : "녹음 종료");
  if (kept.length > 0) {
    addAuditLog(el, "녹음 파일을 보관했습니다. '음성 내려받기'로 저장할 수 있습니다.", "ok");
  }
  addAuditLog(
    el,
    hasTranscript
      ? `녹음 종료 (${formatDuration(state.totalActiveSeconds)}) · 초안 생성 없이 대본을 화면과 자동 백업에 보관했습니다.`
      : "녹음 종료 · 받아적은 내용이 없습니다.",
    "info"
  );
}

async function stopAndGenerateAll() {
  showError(el, "");
  const stopOnlyHint =
    el.uploadModeSelect.value === "speech_text_only"
      ? "초안 없이 끝내려면 '녹음만 종료'를 누르세요. 대본은 그대로 보관됩니다."
      : "";
  if (!validateCredentialsOrAlert("초안 생성", stopOnlyHint)) return;

  state.recordingState = "stopping";
  state.isBusy = true;
  syncRecordingButtons();
  updateStatusBadge(el, "processing", "분석 및 음성 폐기 중...");

  try {
    const finalSegIdx = state.currentSegmentIndex;
    const { blob, mime } = await stopCurrentRecorderAndCollectBlob();
    await stopKeepRecorder();
    stopMicStreamAndTimers();
    await refreshKeptRecordings();

    const finalSegTranscript = speech.consumeSegmentTranscript(finalSegIdx);
    const fullTextareaTranscript = el.liveTranscriptTextarea.value.trim();
    if (!fullTextareaTranscript && finalSegTranscript) {
      el.liveTranscriptTextarea.value = finalSegTranscript;
    }
    persistTranscriptBackupNow();

    if (state.extractedSegmentNotes.length === 0 && state.pendingSegmentTasks.length === 0) {
      const effectiveTranscript = el.liveTranscriptTextarea.value.trim() || finalSegTranscript;
      if ((!blob || blob.size < 1024) && !effectiveTranscript) {
        throw new Error("녹음된 음성과 인식된 대본이 모두 비어 있습니다.");
      }
      await generateFromSingleAudioBlob(blob, mime, finalSegIdx, effectiveTranscript);
    } else {
      if ((blob && blob.size >= 1024) || finalSegTranscript) {
        const lastTask = processSegmentInBackground(finalSegIdx, blob, mime, finalSegTranscript);
        state.pendingSegmentTasks.push(lastTask);
      } else {
        await deleteSegmentChunksFromIdb(state.db, finalSegIdx);
      }

      addAuditLog(el, "모든 구간의 백그라운드 요약 및 로컬 음성 폐기 완료를 대기 중...", "info");
      const settled = await Promise.allSettled(state.pendingSegmentTasks);
      const rejected = settled.filter((r) => r.status === "rejected");
      if (rejected.length > 0 && state.extractedSegmentNotes.length === 0) {
        throw new Error(rejected[0].reason?.message || "구간 분석에 실패했습니다.");
      }

      await synthesizeFinalResultFromNotes();
      await clearIdbStore(state.db, STORE_NOTES);
    }

    clearLiveTranscriptUi();
    clearTranscriptBackup();
    el.recoveryBanner.classList.remove("visible");
    state.recordingState = "idle";
    updateStatusBadge(el, "done", "초안 생성 · 음성 폐기 완료");
  } catch (err) {
    state.recordingState = "idle";
    updateStatusBadge(el, "idle", "오류 발생 (대본·복구 버퍼 유지됨)");
    showError(el, `초안 생성 중 오류가 발생했습니다:\n${err.message}`);
    addAuditLog(el, `초안 생성 실패 (대본 및 복구 백업 유지됨): ${err.message}`, "err");
  } finally {
    state.isBusy = false;
    syncRecordingButtons();
    await recalcIdbBytes();
  }
}

// API 키 없이 쓰도록, 대본과 상황·규칙을 합친 웹 LLM용 메시지를 클립보드에 복사한다.
// 받아적은 줄에 녹음 경과 시간이 있으면 (분:초)로 붙여 흐름을 읽기 쉽게 한다.
async function copyWebLlmPrompt() {
  showError(el, "");
  const transcriptText = el.liveTranscriptTextarea.value.trim();
  if (!transcriptText) {
    showError(el, "대본 칸이 비어 있습니다. 녹음하거나 대화 내용을 붙여넣은 뒤 누르세요.");
    el.liveTranscriptTextarea.focus();
    return;
  }

  const { lines, times, labeled, roles } = prepareTranscript(transcriptText);
  // 라벨 대본은 줄에 이미 [시각]이 들어 있어 번호만 붙인다.
  const numberedTranscript = labeled
    ? numberTranscriptLines(lines)
    : lines
        .map((line, idx) => {
          const t = times[idx];
          return Number.isFinite(t) ? `[${idx + 1}] (${formatMMSS(t)}) ${line}` : `[${idx + 1}] ${line}`;
        })
        .join("\n");

  const message = buildWebLlmPrompt({
    memo: el.missionMemoInput.value,
    checklistItems: getChecklistItems(),
    tone: el.toneSelect.value,
    length: el.lengthSelect.value,
    numberedTranscript,
    labeledRoles: roles
  });
  await copyTextToClipboard(message, el.btnCopyWebLlmPrompt, "웹 LLM용 메시지 복사");
  addAuditLog(el, `웹 LLM용 메시지 복사(${message.length}자, 대본 ${lines.length}줄) · 게이트웨이로는 보내지 않음`, "ok");
}

async function generateFromTranscriptOnly() {
  showError(el, "");
  if (!validateCredentialsOrAlert("대본 초안 생성")) return;

  const transcriptText = el.liveTranscriptTextarea.value.trim();
  if (!transcriptText) {
    showError(el, "보조 대본 칸이 비어 있습니다. 녹음을 진행하거나 대화 내용을 붙여넣은 뒤 누르세요.");
    el.liveTranscriptTextarea.focus();
    return;
  }

  state.isBusy = true;
  syncRecordingButtons();
  updateStatusBadge(el, "processing", "대본으로 초안 생성 중...");

  try {
    await analyzeTranscriptText(transcriptText);
    clearTranscriptBackup();
    el.recoveryBanner.classList.remove("visible");
    updateStatusBadge(el, "done", "대본 기반 초안 생성 완료");
    addAuditLog(el, `보조 대본(${transcriptText.length}자)으로 화자분리 및 3단 초안 생성 완료 (임시 백업 파기됨)`, "ok");
  } catch (err) {
    updateStatusBadge(el, "idle", "오류");
    showError(el, `대본 기반 초안 생성 실패:\n${err.message}`);
    addAuditLog(el, `대본 기반 초안 생성 실패: ${err.message}`, "err");
  } finally {
    state.isBusy = false;
    syncRecordingButtons();
  }
}

async function handleAudioFileImport(file) {
  if (!file) return;
  showError(el, "");
  if (!validateCredentialsOrAlert("음성 파일 분석")) {
    el.audioFileInput.value = "";
    return;
  }

  state.isBusy = true;
  syncRecordingButtons();
  updateStatusBadge(el, "processing", `파일 분석 중 (${formatBytes(file.size)})...`);
  addAuditLog(el, `외부 음성 파일 불러오기 (${file.name}, ${formatBytes(file.size)}) — 분석 후 참조 즉시 폐기 예정`, "info");

  try {
    state.extractedSegmentNotes = [];
    state.segmentStatuses = [];
    state.pendingSegmentTasks = [];
    renderChunkPills(el, state.segmentStatuses);

    const mime = file.type || (file.name.endsWith(".m4a") ? "audio/mp4" : "audio/mpeg");
    const backupText = el.liveTranscriptTextarea.value.trim();
    const prepared = { ...prepareTranscript(backupText), labeled: null, roles: null };
    const baseArgs = { ...getDraftOptions(), numberedTranscript: prepared.numbered };
    const promptAudio = buildFullAnalysisPrompt({ ...baseArgs, source: "audio" });
    const promptTranscript = buildFullAnalysisPrompt({ ...baseArgs, source: "transcript" });

    const { text } = await dispatchAudioOrTranscript({
      blob: file,
      rawMime: mime,
      promptAudio,
      promptTranscript,
      label: "imported_file",
      transcriptText: backupText
    });
    const parsed = parseModelJson(text);
    applyFinalResult(parsed, resolveUtterances(parsed.utterances, prepared.lines, prepared.times));

    updateStatusBadge(el, "done", "파일 초안 생성 · 참조 폐기 완료");
    addAuditLog(el, "불러온 음성 파일 분석 완료 및 메모리 참조 즉시 폐기 완료", "ok");
  } catch (err) {
    updateStatusBadge(el, "idle", "오류");
    showError(el, `파일 분석 실패:\n${err.message}`);
    addAuditLog(el, `파일 분석 실패: ${err.message}`, "err");
  } finally {
    el.audioFileInput.value = "";
    state.isBusy = false;
    syncRecordingButtons();
  }
}

async function checkCrashRecoveryOnLoad() {
  const chunks = state.db ? await getAllIdbRecords(state.db, STORE_CHUNKS) : [];
  const notes = state.db ? await getAllIdbRecords(state.db, STORE_NOTES) : [];
  const transcriptBackup = loadTranscriptBackup();
  await recalcIdbBytes();

  if (chunks.length === 0 && notes.length === 0 && !transcriptBackup) return;

  if (transcriptBackup) {
    el.liveTranscriptTextarea.value = transcriptBackup.transcriptText;
    if (transcriptBackup.missionMemo && !el.missionMemoInput.value.trim()) {
      el.missionMemoInput.value = transcriptBackup.missionMemo;
    }
    if (transcriptBackup.checklistText && el.checklistInput && !el.checklistInput.value.trim()) {
      el.checklistInput.value = transcriptBackup.checklistText;
    }
    state.timedLines = transcriptBackup.timedLines || [];
    if (transcriptBackup.totalActiveSeconds > 0) {
      state.totalActiveSeconds = transcriptBackup.totalActiveSeconds;
      el.timerDisplay.textContent = formatDuration(state.totalActiveSeconds);
    }
    if (el.transcriptDetails) {
      el.transcriptDetails.open = true;
    }
    el.btnRecoverRestoreOnly?.classList.remove("hidden");
  } else {
    el.btnRecoverRestoreOnly?.classList.add("hidden");
  }

  const totalChunkBytes = chunks.reduce((acc, c) => acc + (c.size || (c.blob ? c.blob.size : 0)), 0);
  const segCount = new Set(chunks.map((c) => c.segmentIndex)).size;

  if (chunks.length === 0 && notes.length === 0 && transcriptBackup) {
    const durationNote = transcriptBackup.totalActiveSeconds > 0
      ? ` (녹음 경과 ${formatDuration(transcriptBackup.totalActiveSeconds)})`
      : "";
    el.recoveryDesc.textContent =
      `자동 백업된 실시간 대본 ${transcriptBackup.transcriptText.length}자${durationNote}가 발견되어 아래 대본 칸에 복원해 두었습니다. 바로 초안을 생성하거나, 대본 칸으로만 복원해 내용을 다듬고 이어서 녹음할 수 있습니다.`;
    el.recoveryBanner.classList.add("visible");
    addAuditLog(
      el,
      `이전 세션 자동 백업 대본 감지 및 복원됨: ${transcriptBackup.transcriptText.length}자${durationNote}`,
      "warn"
    );
    return;
  }

  const transcriptSuffix = transcriptBackup
    ? ` 및 자동 백업 대본 ${transcriptBackup.transcriptText.length}자`
    : "";
  el.recoveryDesc.textContent =
    `미처리 음성 버퍼 ${segCount}개 구간 (${formatBytes(totalChunkBytes)}), 추출된 구간 노트 ${notes.length}개${transcriptSuffix}가 남아 있습니다. 복구해 초안을 만든 뒤 임시 데이터를 즉시 폐기할 수 있습니다.`;
  el.recoveryBanner.classList.add("visible");
  addAuditLog(
    el,
    `이전 비정상 종료 버퍼 감지: 음성 ${formatBytes(totalChunkBytes)}, 노트 ${notes.length}개${transcriptSuffix}`,
    "warn"
  );
}

async function recoverInterruptedSession() {
  showError(el, "");
  if (!validateCredentialsOrAlert("세션 복구")) return;

  state.isBusy = true;
  syncRecordingButtons();
  updateStatusBadge(el, "processing", "중단된 세션 복구 및 초안 생성 중...");

  try {
    const allNotes = state.db ? await getAllIdbRecords(state.db, STORE_NOTES) : [];
    const allChunks = state.db ? await getAllIdbRecords(state.db, STORE_CHUNKS) : [];
    const backupTranscript = el.liveTranscriptTextarea.value.trim() || loadTranscriptBackup()?.transcriptText || "";

    if (allNotes.length === 0 && allChunks.length === 0) {
      if (!backupTranscript) {
        throw new Error("복구할 대본이나 음성 버퍼가 없습니다.");
      }
      await analyzeTranscriptText(backupTranscript);
      clearLiveTranscriptUi();
      clearTranscriptBackup();
      el.recoveryBanner.classList.remove("visible");
      updateStatusBadge(el, "done", "복구 대본 초안 생성 · 백업 폐기 완료");
      addAuditLog(el, `자동 백업된 대본(${backupTranscript.length}자)으로 3단 초안 생성 및 임시 백업 영구 삭제 완료`, "ok");
      return;
    }

    state.extractedSegmentNotes = allNotes.sort((a, b) => a.segmentIndex - b.segmentIndex);
    state.segmentStatuses = state.extractedSegmentNotes.map((n) => ({
      index: n.segmentIndex,
      status: "done",
      summaryCount: (n.points || []).length
    }));
    renderChunkPills(el, state.segmentStatuses);

    const bySeg = new Map();
    for (const c of allChunks) {
      if (!bySeg.has(c.segmentIndex)) bySeg.set(c.segmentIndex, []);
      bySeg.get(c.segmentIndex).push(c);
    }

    const sortedSegs = Array.from(bySeg.keys()).sort((a, b) => a - b);

    if (state.extractedSegmentNotes.length === 0 && sortedSegs.length === 1) {
      const segIdx = sortedSegs[0];
      const list = bySeg.get(segIdx).sort((a, b) => a.chunkSeq - b.chunkSeq);
      const mime = list[0]?.mime || "audio/webm";
      const fullBlob = list.length === 1 && list[0].isCompleteSegment
        ? list[0].blob
        : new Blob(list.map((x) => x.blob), { type: mime });
      await generateFromSingleAudioBlob(fullBlob, mime, segIdx, backupTranscript);
    } else {
      for (const segIdx of sortedSegs) {
        const list = bySeg.get(segIdx).sort((a, b) => a.chunkSeq - b.chunkSeq);
        const mime = list[0]?.mime || "audio/webm";
        const fullBlob = list.length === 1 && list[0].isCompleteSegment
          ? list[0].blob
          : new Blob(list.map((x) => x.blob), { type: mime });
        await processSegmentInBackground(segIdx, fullBlob, mime, "");
      }
      await synthesizeFinalResultFromNotes();
      await clearIdbStore(state.db, STORE_NOTES);
    }

    clearLiveTranscriptUi();
    clearTranscriptBackup();
    el.recoveryBanner.classList.remove("visible");
    updateStatusBadge(el, "done", "복구 초안 생성 · 음성 폐기 완료");
    addAuditLog(el, "중단 세션 복구 완료 및 모든 임시 음성·백업 대본 파기 완료", "ok");
  } catch (err) {
    updateStatusBadge(el, "idle", "복구 오류");
    showError(el, `세션 복구 중 오류:\n${err.message}`);
    addAuditLog(el, `세션 복구 실패: ${err.message}`, "err");
  } finally {
    state.isBusy = false;
    syncRecordingButtons();
    await recalcIdbBytes();
  }
}

async function regenerateDraftsFromPoints() {
  if (!state.finalResult) return;
  showError(el, "");
  const checkedPoints = state.finalResult.conversationPoints.filter((p) => p.checked !== false);
  if (checkedPoints.length === 0) {
    showError(el, "초안에 반영할 핵심 포인트를 1개 이상 체크해 주세요.");
    return;
  }

  state.isBusy = true;
  syncRecordingButtons();
  el.btnSwapRoles.disabled = true;
  el.btnRegenerateDrafts.disabled = true;
  updateStatusBadge(el, "processing", "포인트 기반 초안 재작성 중...");

  try {
    const prompt = buildRefinePrompt({
      memo: el.missionMemoInput.value,
      tone: el.toneSelect.value,
      length: el.lengthSelect.value,
      activePoints: checkedPoints,
      inferredRoles: state.finalResult.inferredRoles
    });
    const { text } = await runLLM(prompt, null);
    const parsed = parseModelJson(text);

    state.finalResult.reviewerToRevieweeDraft = sanitizeDraftText(parsed.reviewerToRevieweeDraft);
    state.finalResult.revieweeToReviewerDraft = sanitizeDraftText(parsed.revieweeToReviewerDraft);

    el.reviewerDraftTextarea.value = state.finalResult.reviewerToRevieweeDraft;
    el.revieweeDraftTextarea.value = state.finalResult.revieweeToReviewerDraft;
    updateCharCount(el.reviewerDraftTextarea, el.reviewerCharCount);
    updateCharCount(el.revieweeDraftTextarea, el.revieweeCharCount);

    updateStatusBadge(el, "done", "초안 재작성 완료 (음성 데이터 없음)");
    addAuditLog(el, "음성 재전송 없이 텍스트 포인트만으로 양쪽 피드백 초안 재작성 완료", "ok");
  } catch (err) {
    updateStatusBadge(el, "done", "재작성 오류");
    showError(el, `초안 재작성 실패:\n${err.message}`);
    addAuditLog(el, `초안 재작성 실패: ${err.message}`, "err");
  } finally {
    state.isBusy = false;
    syncRecordingButtons();
    el.btnSwapRoles.disabled = false;
    el.btnRegenerateDrafts.disabled = false;
  }
}

async function swapSpeakerRolesAndRegenerate() {
  if (!state.finalResult) return;
  const roles = state.finalResult.inferredRoles;
  const prevA = roles.speakerA || "";
  const prevB = roles.speakerB || "";
  roles.speakerA = prevB;
  roles.speakerB = prevA;

  for (const pt of state.finalResult.conversationPoints) {
    if (pt.speaker === "평가자") pt.speaker = "피평가자";
    else if (pt.speaker === "피평가자") pt.speaker = "평가자";
  }

  const reflection = state.finalResult.reflection;
  if (state.finalResult.labeledRoles) {
    // 라벨 대본: 라벨별 역할을 맞바꾸고 위쪽 라벨 돌아보기 카드도 같이 고친다.
    const swapped = swapSpeakerRoles(state.finalResult.labeledRoles);
    const sameSpeakers = state.labeled
      && Object.keys(swapped).length === state.labeled.parsed.speakers.length
      && state.labeled.parsed.speakers.every((s) => swapped[s]);
    if (sameSpeakers) {
      applyLabeledRoles(swapped);
    } else {
      state.finalResult.labeledRoles = swapped;
      state.finalResult.inferredRoles = rolesBannerText(swapped);
      reflection.utterances = swapUtteranceSpeakers(reflection.utterances);
      reflection.metrics = computeConversationMetrics(reflection.utterances);
    }
    Object.assign(roles, state.finalResult.inferredRoles);
  } else if (reflection) {
    reflection.utterances = swapUtteranceSpeakers(reflection.utterances);
    reflection.metrics = computeConversationMetrics(reflection.utterances);
  }

  el.roleSpeakerA.textContent = roles.speakerA;
  el.roleSpeakerB.textContent = roles.speakerB;
  renderPointsList(el, state.finalResult);
  renderReflection(el, state.finalResult.reflection);
  addAuditLog(el, "평가자 ↔ 피평가자 역할 반전 적용 → 초안 즉시 재작성 시작", "info");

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

// keepRecordings: 복구 배너의 '파기'처럼 대본·버퍼만 지울 때는 보관한 녹음 파일을 남긴다.
async function purgeAllDataNow({ keepRecordings = false } = {}) {
  showError(el, "");
  if (state.recordingState === "recording" || state.recordingState === "paused") {
    await stopCurrentRecorderAndCollectBlob();
    await stopKeepRecorder();
    stopMicStreamAndTimers();
    state.recordingState = "idle";
  } else {
    speech.setActive(false);
    speech.stop(false, "대기");
    releaseScreenWakeLock();
  }

  state.currentRamChunks.length = 0;
  state.currentRamChunks = [];
  state.currentRamBytes = 0;
  state.extractedSegmentNotes = [];
  state.segmentStatuses = [];
  state.pendingSegmentTasks = [];
  state.finalResult = null;
  state.totalActiveSeconds = 0;
  state.segmentActiveSeconds = 0;
  clearLiveTranscriptUi();
  clearTranscriptBackup();

  await clearIdbStore(state.db, STORE_CHUNKS);
  await clearIdbStore(state.db, STORE_NOTES);
  if (!keepRecordings) {
    await clearIdbStore(state.db, STORE_KEPT_AUDIO);
    state.keptRam.clear();
    qrKey.end("purge"); // 전체 즉시 파기에는 QR로 받은 키도 포함
  }
  await refreshKeptRecordings();
  await recalcIdbBytes();

  el.timerDisplay.textContent = "00:00:00";
  el.nextRotateCountdown.textContent = formatMMSS(SEGMENT_ROTATE_SECONDS);
  el.completedSegmentCount.textContent = "0개";
  el.audioFileInput.value = "";
  el.recoveryBanner.classList.remove("visible");
  el.reviewerDraftTextarea.value = "";
  el.revieweeDraftTextarea.value = "";
  el.resultsSection.classList.remove("visible");
  renderChunkPills(el, state.segmentStatuses);
  syncRecordingButtons();
  syncStorageIndicators();
  syncConnectionIndicators();
  updateStatusBadge(el, "idle", "모든 데이터 완전 파기됨");

  addAuditLog(
    el,
    keepRecordings
      ? "임시 버퍼·대본·결과 초안을 파기했습니다(보관한 녹음 파일은 남김)."
      : "사용자 요청으로 모든 로컬 RAM, IndexedDB(보관 녹음 포함), 대본, 결과 초안을 즉시 영구 파기했습니다.",
    "ok"
  );
}

function bindEvents() {
  if (el.connectionChip) {
    el.connectionChip.addEventListener("click", () => {
      if (el.setupDetails) {
        el.setupDetails.open = true;
        el.setupDetails.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  }

  el.btnCopyNodeCmd.addEventListener("click", () =>
    copyTextToClipboard("node server.mjs", el.btnCopyNodeCmd, "복사")
  );
  el.btnCopyPythonCmd.addEventListener("click", () =>
    copyTextToClipboard("python3 server.py", el.btnCopyPythonCmd, "복사")
  );
  el.btnRecheckProxy.addEventListener("click", () => detectLocalProxy(true));

  const persistInputs = () => {
    saveStoredGatewayConfig({
      baseUrl: el.gatewayBaseUrlInput.value,
      apiKey: el.apiKeyInput.value,
      remember: el.rememberKeyCheckbox.checked
    });
  };

  el.apiKeyInput.addEventListener("input", () => {
    state.keyProtocolScope = "unknown";
    state.gatewayAudioSupport = "unknown";
    resetGatewayFeatureCache();
    renderDiagnosticsBox(el, null);
    syncConnectionIndicators();
    persistInputs();
  });

  el.gatewayBaseUrlInput.addEventListener("input", () => {
    state.keyProtocolScope = "unknown";
    state.gatewayAudioSupport = "unknown";
    resetGatewayFeatureCache();
    renderDiagnosticsBox(el, null);
    syncConnectionIndicators();
    saveStoredGatewayBaseUrl({
      baseUrl: el.gatewayBaseUrlInput.value,
      remember: el.rememberKeyCheckbox.checked
    });
  });

  el.gatewayBaseUrlInput.addEventListener("blur", () => {
    const raw = el.gatewayBaseUrlInput.value.trim();
    el.gatewayBaseUrlInput.value = raw ? normalizeGatewayBaseUrl(raw) : "";
    saveStoredGatewayBaseUrl({
      baseUrl: el.gatewayBaseUrlInput.value,
      remember: el.rememberKeyCheckbox.checked
    });
  });

  el.rememberKeyCheckbox.addEventListener("change", persistInputs);
  qrKey.bind();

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
    resetGatewayFeatureCache();
    state.syncedModels = [];
    state.gatewayAudioSupport = "unknown";
    state.keyProtocolScope = "unknown";
    renderModelSelectOptions(el, []);
    renderDiagnosticsBox(el, null);
    syncConnectionIndicators();
    el.modelSyncStatus.textContent = "저장된 모든 API 키와 게이트웨이 주소가 삭제되었습니다.";
    addAuditLog(el, "저장된 API 키와 게이트웨이 주소를 즉시 삭제했습니다.", "ok");
  });

  el.btnDiagnoseGateway.addEventListener("click", handleDiagnoseGateway);
  el.btnSyncModels.addEventListener("click", () => handleSyncModels(false));

  el.modelSelect.addEventListener("change", () => {
    if (el.modelSelect.value === "__custom__") {
      el.customModelInput.classList.remove("hidden");
      el.customModelInput.focus();
    } else {
      el.customModelInput.classList.add("hidden");
    }
  });
  el.uploadModeSelect.addEventListener("change", syncUploadModeUi);

  el.btnStartRec.addEventListener("click", startRecording);
  el.btnPauseRec.addEventListener("click", togglePauseRecording);
  el.btnRotateChunk.addEventListener("click", () => rotateSegmentNow(true));
  el.btnStopAndGenerate.addEventListener("click", stopAndGenerateAll);
  el.btnStopOnly.addEventListener("click", stopRecordingOnly);
  el.btnGenerateFromTranscript.addEventListener("click", generateFromTranscriptOnly);
  el.btnCopyWebLlmPrompt.addEventListener("click", copyWebLlmPrompt);

  el.btnImportFile.addEventListener("click", () => el.audioFileInput.click());
  el.audioFileInput.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleAudioFileImport(file);
  });

  el.liveTranscriptTextarea.addEventListener("input", persistTranscriptBackupNow);
  const persistIfTranscript = () => {
    if (el.liveTranscriptTextarea.value.trim()) {
      persistTranscriptBackupNow();
    }
  };
  el.missionMemoInput.addEventListener("input", persistIfTranscript);
  el.checklistInput?.addEventListener("input", persistIfTranscript);

  el.btnRecoverProcess.addEventListener("click", recoverInterruptedSession);
  if (el.btnRecoverRestoreOnly) {
    el.btnRecoverRestoreOnly.addEventListener("click", () => {
      el.recoveryBanner.classList.remove("visible");
      if (el.transcriptDetails) el.transcriptDetails.open = true;
      el.liveTranscriptTextarea.focus();
      addAuditLog(el, "백업된 대본을 입력칸으로 복원했습니다. 내용을 다듬거나 녹음을 이어갈 수 있습니다.", "info");
    });
  }
  el.btnRecoverDiscard.addEventListener("click", async () => {
    await purgeAllDataNow({ keepRecordings: true });
    el.recoveryBanner.classList.remove("visible");
  });
  el.btnKeptBannerClose?.addEventListener("click", () => el.keptAudioBanner.classList.remove("visible"));
  el.btnLabeledSwap?.addEventListener("click", swapLabeledRoles);

  // 화자 라벨 대본을 붙여넣으면 알아보고 한 줄 형식으로 정리한다. 직접 고칠 때는 다시 읽기만 한다.
  el.liveTranscriptTextarea.addEventListener("paste", () => {
    setTimeout(() => refreshLabeledTranscript({ rewrite: true }), 0);
  });
  let labeledTimer = null;
  el.liveTranscriptTextarea.addEventListener("input", () => {
    clearTimeout(labeledTimer);
    labeledTimer = setTimeout(() => refreshLabeledTranscript(), 400);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.recordingState === "recording") {
      requestScreenWakeLock();
    }
  });

  el.btnPurgeAll.addEventListener("click", () => purgeAllDataNow());

  el.btnSwapRoles.addEventListener("click", swapSpeakerRolesAndRegenerate);
  el.btnRegenerateDrafts.addEventListener("click", regenerateDraftsFromPoints);

  el.btnAddCustomPoint.addEventListener("click", addCustomPoint);
  el.customPointInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addCustomPoint();
    }
  });

  el.reviewerDraftTextarea.addEventListener("input", () =>
    updateCharCount(el.reviewerDraftTextarea, el.reviewerCharCount)
  );
  el.revieweeDraftTextarea.addEventListener("input", () =>
    updateCharCount(el.revieweeDraftTextarea, el.revieweeCharCount)
  );

  el.btnCopyReviewer.addEventListener("click", () =>
    copyTextToClipboard(el.reviewerDraftTextarea.value, el.btnCopyReviewer, "복사")
  );
  el.btnCopyReviewee.addEventListener("click", () =>
    copyTextToClipboard(el.revieweeDraftTextarea.value, el.btnCopyReviewee, "복사")
  );

  window.addEventListener("beforeunload", (e) => {
    const hasUnfinished =
      state.recordingState === "recording" ||
      state.recordingState === "paused" ||
      state.isBusy ||
      state.currentRamBytes > 0 ||
      state.idbCachedBytes > 0 ||
      el.liveTranscriptTextarea.value.trim().length > 0 ||
      state.finalResult !== null;

    if (hasUnfinished) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
}

async function init() {
  const stored = loadStoredGatewayConfig({
    hash: window.location.hash,
    search: window.location.search
  });
  el.gatewayBaseUrlInput.value = stored.baseUrl;
  el.apiKeyInput.value = stored.apiKey;
  el.rememberKeyCheckbox.checked = stored.remember;

  if (stored.fromLocation) {
    addAuditLog(el, `URL 파라미터에서 게이트웨이 Base URL을 자동 설정했습니다 (${stored.baseUrl}).`, "info");
  }
  if (stored.fromLocalKey) {
    addAuditLog(el, "로컬 저장소에 기억된 게이트웨이 API 키를 불러왔습니다.", "info");
  }
  qrKey.restore();

  renderModelSelectOptions(el, []);
  drawIdleWaveform(el.waveformCanvas);
  bindEvents();
  syncUploadModeUi();
  syncRecordingButtons();
  syncStorageIndicators();
  addAuditLog(el, "초기화 완료 (OpenAI 호환 게이트웨이 · 구형 2.5 이하 모델 제외 · 버퍼 비어 있음)", "info");

  await detectLocalProxy(true);

  try {
    state.db = await openDb();
    await checkCrashRecoveryOnLoad();
  } catch (err) {
    addAuditLog(el, `IndexedDB 초기화 실패 (메모리 단독 모드로 동작): ${err.message}`, "warn");
    await checkCrashRecoveryOnLoad();
  }
  // 복구된 대본이 화자 라벨 대본이면 돌아보기를 바로 보여 준다.
  if (el.liveTranscriptTextarea.value.trim()) refreshLabeledTranscript();
  try {
    const kept = await refreshKeptRecordings({ showBanner: true });
    if (kept.length > 0) addAuditLog(el, `보관 중인 녹음 ${kept.length}개 발견`, "info");
  } catch (err) {
    addAuditLog(el, `보관 녹음 확인 실패: ${err.message}`, "warn");
  }

  if (getApiKey() && getGatewayBaseUrl() && (state.localProxyAvailable || state.directMode)) {
    handleSyncModels(true);
  }
}

init();
