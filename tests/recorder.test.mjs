// 녹음기: 녹음 중에 닫힌 조각만 미리 받아적기로 넘기고, 녹음을 끝내며 닫힌 조각은 넘기지 않는다.
// 브라우저 API(MediaRecorder·마이크·시계)는 가짜로 바꿔 끼운다.
import test, { mock } from "node:test";
import assert from "node:assert/strict";

let nowMs = 0;
const recorders = [];
class FakeMediaRecorder {
  static isTypeSupported() {
    return true;
  }
  constructor() {
    this.state = "inactive";
    this.mimeType = "audio/webm";
    this.listeners = {};
    recorders.push(this);
  }
  start() {
    this.state = "recording";
  }
  pause() {
    this.state = "paused";
  }
  resume() {
    this.state = "recording";
  }
  // 실제 MediaRecorder처럼 멈추면 남은 저장 단위(dataavailable)를 보낸 뒤 stop을 알린다.
  stop() {
    this.state = "inactive";
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob(["끝"]) });
      for (const f of this.listeners.stop || []) f();
    });
  }
  addEventListener(type, f) {
    (this.listeners[type] ||= []).push(f);
  }
  emit(text) {
    this.ondataavailable?.({ data: new Blob([text]) });
  }
}

Object.defineProperty(globalThis, "performance", { value: { now: () => nowMs }, configurable: true });
Object.defineProperty(globalThis, "navigator", {
  value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
  configurable: true
});
globalThis.document = { addEventListener() {} };
globalThis.MediaRecorder = FakeMediaRecorder;

const { createRecorder } = await import("../src/recorder.js");

test("a segment closed while recording is handed over after its last chunk is saved; segments closed by stop are not", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const saved = [];
  const handed = [];
  const store = {
    saveChunk: async (chunk) => {
      await new Promise((r) => setImmediate(r));
      saved.push(`${chunk.segment}:${chunk.seq}`);
    }
  };
  const rec = createRecorder({
    store,
    speechEnabled: () => false,
    onSegmentComplete: (seg) => handed.push({ ...seg, savedBefore: saved.length }),
    segmentSec: 10,
    overlapSec: 2
  });
  const tick = async (sec) => {
    nowMs = sec * 1000;
    mock.timers.tick(1000);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };

  await rec.start();
  recorders[0].emit("첫 조각 앞부분");
  await tick(8); // 10 - 2초: 다음 조각을 겹쳐 시작
  assert.equal(recorders.length, 2);
  await tick(10); // 첫 조각이 제 길이를 채워 닫힌다
  assert.equal(handed.length, 1);
  const [first] = handed;
  assert.deepEqual([first.index, first.startSec], [0, 0]);
  assert.equal(await first.blob.text(), "첫 조각 앞부분끝");
  assert.equal(first.savedBefore, 2); // 이 조각의 저장 단위 2개가 모두 저장된 뒤에 넘긴다

  // 두 번째 조각과 세 번째 조각이 겹친 구간에서 녹음을 끝낸다: 둘 다 stop()이 닫으므로 넘기지 않는다.
  await tick(18);
  assert.equal(recorders.length, 3);
  await rec.stop();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(handed.length, 1);
  mock.timers.reset();
});

test("segment boundary note reports how late a boundary was and whether the tab was hidden", async () => {
  const { segmentBoundaryNote } = await import("../src/recorder.js");
  const onTime = segmentBoundaryNote({ kind: "start", index: 1, plannedSec: 780, actualSec: 781 });
  assert.equal(onTime.text, "녹음 조각 2 시작 (13:01부터 · 예정보다 1초 늦음 · 탭 보임)");
  assert.equal(onTime.level, "info");
  const late = segmentBoundaryNote({ kind: "close", index: 0, plannedSec: 810, actualSec: 860, lengthSec: 860, hidden: true });
  assert.equal(late.text, "녹음 조각 1 닫음 (길이 14:20 · 예정보다 50초 늦음 · 탭 가려짐)");
  assert.equal(late.level, "warn");
});
