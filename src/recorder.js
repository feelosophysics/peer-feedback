// 녹음기: 마이크 하나를 열어
// - 녹음을 약 13분 30초마다 새 파일(조각)로 나눠 저장하고(보관함). 다음 조각은 30초 일찍 시작해 경계를 두 파일이 함께 담는다.
// - 원하면 Chrome 받아적기(Web Speech)를 함께 돌리고(녹음 중에 enableSpeech로 켤 수도 있다),
// - 일시정지를 뺀 경과 시간·화면 꺼짐 방지·파형을 맡는다.
// - 녹음 중에 조각 하나가 닫히면 그 조각 파일을 onSegmentComplete로 넘겨 미리 받아적을 수 있게 한다.
import { CHUNK_TIMESLICE_MS, SEGMENT_OVERLAP_SECONDS, SEGMENT_SECONDS } from "./constants.js";
import { createMediaRecorderForStream, getSupportedMimeType } from "./audio.js";
import { createSpeechController } from "./speech.js";
import { drawIdleWaveform, startWaveform } from "./ui.js";
import { formatMMSS, generateId } from "./utils.js";

// 조각 경계가 예정보다 이만큼 늦으면 경고로 남긴다(1초 타이머라 1–2초는 늘 생기고, 탭이 가려져 타이머가 늦으면 저장 단위 간격인 5초쯤까지 생긴다).
const BOUNDARY_LATE_WARN_SEC = 8;

/**
 * 조각 경계(시작·닫힘)가 예정보다 얼마나 늦었는지 로그 한 줄로 만든다.
 * 가려진 탭에서 Chrome이 타이머를 늦추면 조각이 길어져 받아적기 상한(15분)에 닿을 수 있어, 그 여부를 실측하려고 남긴다.
 */
export function segmentBoundaryNote({ kind, index, plannedSec, actualSec, lengthSec = null, hidden = false }) {
  const late = Math.max(0, Math.round(actualSec - plannedSec));
  const parts = [kind === "start" ? `녹음 조각 ${index + 1} 시작 (${formatMMSS(actualSec)}부터` : `녹음 조각 ${index + 1} 닫음 (길이 ${formatMMSS(lengthSec)}`];
  parts.push(`예정보다 ${late}초 늦음`, hidden ? "탭 가려짐)" : "탭 보임)");
  return { text: parts.join(" · "), level: late >= BOUNDARY_LATE_WARN_SEC ? "warn" : "info" };
}

const tabHidden = () => globalThis.document?.visibilityState === "hidden";

export function createRecorder({
  store,
  speechEnabled,
  onLine,
  onInterim,
  onSpeechStatus,
  onTick,
  onLog,
  waveformCanvas,
  onSegmentComplete,
  segmentSec = SEGMENT_SECONDS,
  overlapSec = SEGMENT_OVERLAP_SECONDS
}) {
  let status = "idle"; // idle | starting(마이크 여는 중) | recording | paused
  let stream = null;
  let session = null; // { recId, startedAt, mime, seq, saveChain, segments: [{ index, startSec, recorder, parts }] }
  let elapsedSec = 0;
  // 경과 시간은 시계로 잰다. 탭이 가려지면 1초 타이머가 늦게 불려 횟수로 세면 실제보다 덜 센다.
  let baseSec = 0; // 마지막으로 멈춘 때까지 녹음한 시간
  let runStartedAt = null; // 녹음 중이면 이번에 시작·재개한 시각(performance.now), 멈췄으면 null
  let timer = null;
  let stopWaveform = null;
  let wakeLock = null;
  let speechOn = false;

  const speech = createSpeechController({
    getElapsedSeconds: () => elapsedSec,
    onFinalChunk: (txt, meta = {}) => onLine?.(txt, meta.elapsedSec),
    onInterim,
    onStatusChange: onSpeechStatus,
    onLog
  });

  async function requestWakeLock() {
    if (!navigator.wakeLock?.request || (wakeLock && !wakeLock.released)) return;
    try {
      wakeLock = await navigator.wakeLock.request("screen");
    } catch {
      // 미지원 또는 거부: 조용히 넘어간다
    }
  }

  function releaseWakeLock() {
    const lock = wakeLock;
    wakeLock = null;
    lock?.release().catch(() => {});
  }

  // 조각 하나 = 독립된 MediaRecorder 하나. 그 조각의 저장 단위(timeslice)를 순서대로 이으면 재생 가능한 파일이 된다.
  function startSegment(index) {
    let recorder;
    try {
      recorder = createMediaRecorderForStream(stream, getSupportedMimeType());
    } catch (err) {
      onLog?.(`녹음 파일을 만들지 못했습니다(받아적기만 진행): ${err.message}`, "warn");
      return;
    }
    const s = session;
    // parts: 이 조각의 저장 단위. 녹음 중에 조각이 닫히면 이어 붙여 미리 받아적기에 넘긴다.
    const seg = { index, startSec: elapsedSec, recorder, parts: [] };
    s.mime ||= recorder.mimeType || "audio/webm";
    s.segments.push(seg);
    recorder.ondataavailable = (event) => {
      if (!event.data || event.data.size === 0) return;
      seg.parts.push(event.data);
      const chunk = {
        recId: s.recId,
        seq: s.seq++,
        segment: seg.index,
        segmentStartSec: seg.startSec,
        mime: recorder.mimeType || s.mime,
        blob: event.data,
        startedAt: s.startedAt,
        elapsedSec
      };
      s.saveChain = s.saveChain
        .then(() => store.saveChunk(chunk))
        .catch((e) => onLog?.(`녹음 저장 경고: ${e.message}`, "warn"));
      // 조각 교체는 여기서도 확인한다. 탭이 5분 넘게 가려지면 Chrome이 1초 타이머를 분당 한 번으로 늦춰
      // 겹침 30초가 사라질 수 있는데, 저장 단위는 타이머가 아니라 녹음기가 내보내는 것이라 그 제한을 받지 않는다.
      advance();
    };
    recorder.start(CHUNK_TIMESLICE_MS);
    if (status === "paused") recorder.pause();
    if (index === 0) {
      onLog?.(`녹음 시작 (${s.mime})`, "info");
    } else {
      const note = segmentBoundaryNote({ kind: "start", index, plannedSec: index * segmentSec - overlapSec, actualSec: seg.startSec, hidden: tabHidden() });
      onLog?.(note.text, note.level);
    }
  }

  function stopRecorder(rec) {
    return new Promise((resolve) => {
      if (rec.state === "inactive") return resolve();
      rec.addEventListener("stop", () => resolve(), { once: true });
      rec.stop();
    });
  }

  /** 경과 시간을 시계로 다시 재고 조각을 교체할 때인지 본다. 1초 타이머와 저장 단위(약 5초마다) 양쪽에서 부른다. */
  function advance() {
    if (status !== "recording") return;
    elapsedSec = measureElapsed();
    rotateSegments();
  }

  // 다음 조각을 겹침만큼 일찍 시작하고, 제 길이를 채운 조각은 닫는다.
  function rotateSegments() {
    const s = session;
    if (!s || s.segments.length === 0) return;
    const last = s.segments[s.segments.length - 1];
    if (elapsedSec >= (last.index + 1) * segmentSec - overlapSec) startSegment(last.index + 1);
    for (const seg of [...s.segments]) {
      if (seg.recorder.state !== "inactive" && elapsedSec >= (seg.index + 1) * segmentSec && seg !== s.segments[s.segments.length - 1]) {
        closeSegmentEarly(s, seg);
      }
    }
  }

  // 녹음 중에 제 길이를 채운 조각을 닫는다. 마지막 저장 단위까지 저장된 뒤, 아직 같은 녹음 중이면 조각 파일을 넘긴다.
  // (녹음을 끝내며 닫히는 조각은 넘기지 않는다: 녹음 뒤 받아적기가 보관함에서 읽는다.)
  function closeSegmentEarly(s, seg) {
    const note = segmentBoundaryNote({
      kind: "close",
      index: seg.index,
      plannedSec: (seg.index + 1) * segmentSec,
      actualSec: elapsedSec,
      lengthSec: elapsedSec - seg.startSec,
      hidden: tabHidden()
    });
    onLog?.(note.text, note.level);
    stopRecorder(seg.recorder)
      .then(() => s.saveChain)
      .then(() => {
        const blob = new Blob(seg.parts, { type: seg.recorder.mimeType || s.mime });
        seg.parts = [];
        if (session === s && blob.size > 0) onSegmentComplete?.({ recId: s.recId, index: seg.index, startSec: seg.startSec, blob });
      })
      .catch((err) => onLog?.(`조각 ${seg.index + 1}을 미리 넘기지 못했습니다(녹음 뒤 받아적음): ${err.message}`, "warn"));
  }

  /** 마이크를 열고 녹음을 시작한다. startSeconds: 이어 녹음할 때 경과 시간을 이어 센다. */
  async function start({ startSeconds = 0 } = {}) {
    if (status !== "idle") return;
    // 마이크가 열리기를 기다리는 동안 또 불리면 녹음기가 둘 생기고 먼저 것은 끌 수 없게 된다. 기다리는 동안은 "starting"으로 막는다.
    status = "starting";
    let opened;
    try {
      opened = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
    } catch (err) {
      if (status === "starting") status = "idle";
      throw err;
    }
    // 기다리는 사이 stop()으로 취소됐으면 방금 연 마이크를 바로 닫는다.
    if (status !== "starting") {
      opened.getTracks().forEach((t) => t.stop());
      return;
    }
    stream = opened;
    elapsedSec = startSeconds;
    baseSec = startSeconds;
    runStartedAt = performance.now();
    session = { recId: generateId("rec"), startedAt: Date.now(), mime: "", seq: 0, saveChain: Promise.resolve(), segments: [] };
    startSegment(0);
    if (waveformCanvas) stopWaveform = startWaveform(waveformCanvas, stream, () => status);
    status = "recording";
    await requestWakeLock();

    speechOn = Boolean(speechEnabled?.());
    speech.reset();
    if (speechOn) {
      speech.setActive(true);
      speech.start();
    } else {
      onSpeechStatus?.("", "꺼짐");
    }

    clearInterval(timer);
    timer = setInterval(() => {
      if (status !== "recording") return;
      advance();
      onTick?.(elapsedSec);
    }, 1000);
  }

  function measureElapsed() {
    const running = runStartedAt === null ? 0 : (performance.now() - runStartedAt) / 1000;
    return Math.floor(baseSec + running);
  }

  function pause() {
    if (status !== "recording") return;
    baseSec += (performance.now() - runStartedAt) / 1000;
    runStartedAt = null;
    elapsedSec = measureElapsed();
    for (const seg of session?.segments || []) if (seg.recorder.state === "recording") seg.recorder.pause();
    status = "paused";
    if (speechOn) speech.stop(true, "일시정지");
    releaseWakeLock();
  }

  function resume() {
    if (status !== "paused") return;
    for (const seg of session?.segments || []) if (seg.recorder.state === "paused") seg.recorder.resume();
    runStartedAt = performance.now();
    status = "recording";
    requestWakeLock();
    if (speechOn) {
      speech.setActive(true);
      speech.start();
    }
  }

  /** 녹음을 끝내고 저장이 다 끝날 때까지 기다린다. 돌려주는 값: { recId, startedAt, mime, durationSec, segmentCount } | null */
  async function stop() {
    if (status === "idle") return null;
    if (status === "recording") elapsedSec = measureElapsed();
    status = "idle";
    clearInterval(timer);
    timer = null;
    if (speechOn) {
      speech.setActive(false);
      speech.stop(true, "대기");
    }
    releaseWakeLock();
    stopWaveform?.();
    stopWaveform = null;

    const s = session;
    session = null;
    if (s) {
      await Promise.all(s.segments.map((seg) => stopRecorder(seg.recorder)));
      await s.saveChain.catch(() => {});
    }
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    if (waveformCanvas) drawIdleWaveform(waveformCanvas);
    return s && s.segments.length
      ? { recId: s.recId, startedAt: s.startedAt, mime: s.mime, durationSec: elapsedSec, segmentCount: s.segments.length }
      : null;
  }

  /** 녹음 중에 Chrome 받아적기를 켠다(실시간 받아적기가 안 될 때의 보험). 일시정지 중이면 이어서 녹음할 때 켜진다. */
  function enableSpeech() {
    if (status === "idle" || speechOn) return;
    speechOn = true;
    speech.reset();
    if (status === "recording") {
      speech.setActive(true);
      speech.start();
    }
  }

  // 녹음 중 탭이 다시 보이면 꺼진 화면 꺼짐 방지를 다시 건다.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && status === "recording") requestWakeLock();
  });

  return {
    start,
    pause,
    resume,
    stop,
    enableSpeech,
    /** 녹음 중인 마이크 스트림(실시간 받아적기가 같은 마이크를 쓴다) */
    stream: () => stream,
    status: () => status,
    isActive: () => status !== "idle",
    elapsed: () => elapsedSec,
    activeRecId: () => session?.recId || null,
    activeStartedAt: () => session?.startedAt || null
  };
}
