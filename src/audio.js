import { AUDIO_BITRATE_BPS } from "./constants.js";

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      const commaIdx = typeof dataUrl === "string" ? dataUrl.indexOf(",") : -1;
      if (commaIdx === -1) {
        reject(new Error("Base64 인코딩 변환 실패"));
        return;
      }
      resolve(dataUrl.slice(commaIdx + 1));
    };
    reader.onerror = () => reject(reader.error || new Error("파일 읽기 오류"));
    reader.readAsDataURL(blob);
  });
}

export function getSupportedMimeType() {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus"
  ];
  if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return "";
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return "";
}

export function createMediaRecorderForStream(stream, mimeType) {
  const attempts = [];
  if (mimeType) {
    attempts.push({ mimeType, audioBitsPerSecond: AUDIO_BITRATE_BPS });
    attempts.push({ mimeType });
  }
  attempts.push({ audioBitsPerSecond: AUDIO_BITRATE_BPS });
  attempts.push({});

  for (const opts of attempts) {
    try {
      return Object.keys(opts).length > 0 ? new MediaRecorder(stream, opts) : new MediaRecorder(stream);
    } catch {
      // 다음 옵션으로 다시 시도
    }
  }
  throw new Error("이 브라우저에서 MediaRecorder를 시작할 수 없습니다.");
}

// ── 불러온 녹음 파일 나누기 ──
// 브라우저가 가진 압축 해제 기능(decodeAudioData)은 파일 전체를 한 번에 풀므로, 말소리에 충분한 16kHz 한 채널로 풀어
// 메모리를 줄이고, 구간마다 WAV로 다시 담는다. 받아적기 토큰은 파일 크기가 아니라 길이로 세므로 WAV여도 비용은 같다.
export const IMPORT_SAMPLE_RATE = 16000;

/** 16비트 PCM WAV 파일 바이트를 만든다. samples: -1–1 사이 Float32Array(한 채널) */
export function encodeWav(samples, sampleRate = IMPORT_SAMPLE_RATE) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeText = (offset, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true); // fmt 블록 크기
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 한 채널
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // 초당 바이트
  view.setUint16(32, 2, true); // 표본 하나의 바이트
  view.setUint16(34, 16, true); // 표본 하나의 비트
  writeText(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

/** 파일을 풀지 않고 길이(초)만 읽는다. 읽지 못하면 null */
export function readAudioDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    audio.preload = "metadata";
    const done = (value) => {
      URL.revokeObjectURL(url);
      resolve(value);
    };
    audio.onloadedmetadata = () => done(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => done(null);
    audio.src = url;
  });
}

/**
 * 파일을 16kHz 한 채널로 풀어 plan의 구간마다 WAV Blob을 만든다.
 * plan: [{ index, startSec, endSec }] → 돌려주는 값: [{ segment, startSec, blob }]
 */
export async function splitAudioFile(file, plan, { onProgress } = {}) {
  const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!Ctx) throw new Error("이 브라우저는 녹음 파일을 나눌 수 없습니다.");
  const ctx = new Ctx(1, 1, IMPORT_SAMPLE_RATE);
  onProgress?.("녹음 파일을 푸는 중…");
  const decoded = await ctx.decodeAudioData(await file.arrayBuffer());
  // 여러 채널이면 평균을 내 한 채널로 합친다.
  const single = decoded.numberOfChannels === 1;
  const mono = single ? decoded.getChannelData(0) : new Float32Array(decoded.length);
  for (let c = 0; !single && c < decoded.numberOfChannels; c++) {
    const data = decoded.getChannelData(c);
    for (let i = 0; i < data.length; i++) mono[i] += data[i] / decoded.numberOfChannels;
  }
  const rate = decoded.sampleRate;
  return plan.map((p) => {
    onProgress?.(`조각 ${p.index + 1}/${plan.length} 만드는 중…`);
    const from = Math.floor(p.startSec * rate);
    const to = Math.min(mono.length, Math.ceil(p.endSec * rate));
    return { segment: p.index, startSec: p.startSec, blob: new Blob([encodeWav(mono.subarray(from, to), rate)], { type: "audio/wav" }) };
  });
}
