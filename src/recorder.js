// 녹음기: 마이크 하나를 열어
// - 녹음을 한 파일로 이어 저장하고(보관함),
// - 원하면 Chrome 받아적기(Web Speech)를 함께 돌리고,
// - 일시정지를 뺀 경과 시간·화면 꺼짐 방지·파형을 맡는다.
import { CHUNK_TIMESLICE_MS } from "./constants.js";
import { createMediaRecorderForStream, getSupportedMimeType } from "./audio.js";
import { createSpeechController } from "./speech.js";
import { drawIdleWaveform, startWaveform } from "./ui.js";
import { generateId } from "./utils.js";

export function createRecorder({ store, speechEnabled, onLine, onInterim, onSpeechStatus, onTick, onLog, waveformCanvas }) {
  let status = "idle"; // idle | recording | paused
  let stream = null;
  let media = null; // { recorder, recId, startedAt, mime, seq, saveChain }
  let elapsedSec = 0;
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

  function startMediaRecorder() {
    let recorder;
    try {
      recorder = createMediaRecorderForStream(stream, getSupportedMimeType());
    } catch (err) {
      onLog?.(`녹음 파일을 만들지 못했습니다(받아적기만 진행): ${err.message}`, "warn");
      return;
    }
    const m = {
      recorder,
      recId: generateId("rec"),
      startedAt: Date.now(),
      mime: recorder.mimeType || "audio/webm",
      seq: 0,
      saveChain: Promise.resolve()
    };
    media = m;
    // 조각은 순서대로 저장해야 이어 붙였을 때 재생 가능한 파일 하나가 된다.
    recorder.ondataavailable = (event) => {
      if (!event.data || event.data.size === 0) return;
      const chunk = { recId: m.recId, seq: m.seq++, mime: m.mime, blob: event.data, startedAt: m.startedAt, elapsedSec };
      m.saveChain = m.saveChain
        .then(() => store.saveChunk(chunk))
        .catch((e) => onLog?.(`녹음 저장 경고: ${e.message}`, "warn"));
    };
    recorder.start(CHUNK_TIMESLICE_MS);
    onLog?.(`녹음 시작 (${m.mime})`, "info");
  }

  /** 마이크를 열고 녹음을 시작한다. startSeconds: 이어 녹음할 때 경과 시간을 이어 센다. */
  async function start({ startSeconds = 0 } = {}) {
    if (status !== "idle") return;
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
    elapsedSec = startSeconds;
    startMediaRecorder();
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
      elapsedSec += 1;
      onTick?.(elapsedSec);
    }, 1000);
  }

  function pause() {
    if (status !== "recording") return;
    if (media?.recorder.state === "recording") media.recorder.pause();
    status = "paused";
    if (speechOn) speech.stop(true, "일시정지");
    releaseWakeLock();
  }

  function resume() {
    if (status !== "paused") return;
    if (media?.recorder.state === "paused") media.recorder.resume();
    status = "recording";
    requestWakeLock();
    if (speechOn) {
      speech.setActive(true);
      speech.start();
    }
  }

  /** 녹음을 끝내고 저장이 다 끝날 때까지 기다린다. 돌려주는 값: { recId, startedAt, mime, durationSec } | null */
  async function stop() {
    if (status === "idle") return null;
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

    const m = media;
    media = null;
    if (m) {
      await new Promise((resolve) => {
        const finish = () => m.saveChain.then(resolve, resolve);
        if (m.recorder.state === "inactive") finish();
        else {
          m.recorder.onstop = finish;
          m.recorder.stop();
        }
      });
    }
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    if (waveformCanvas) drawIdleWaveform(waveformCanvas);
    return m ? { recId: m.recId, startedAt: m.startedAt, mime: m.mime, durationSec: elapsedSec } : null;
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
    status: () => status,
    isActive: () => status !== "idle",
    elapsed: () => elapsedSec,
    activeRecId: () => media?.recId || null
  };
}
