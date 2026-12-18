// 대본 줄 나누기·번호 붙이기와 시각 표기 도우미. 모두 순수 함수다.

export function splitTranscriptLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function numberTranscriptLines(lines) {
  return lines.map((line, idx) => `[${idx + 1}] ${line}`).join("\n");
}

export function formatSeconds(sec) {
  if (!Number.isFinite(sec)) return "";
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
