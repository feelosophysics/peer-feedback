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
