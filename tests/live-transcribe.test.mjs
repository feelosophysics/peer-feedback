// 녹음 중 미리 보기(Gemini 실시간 받아적기): 메시지 모양, 연결 흐름, 잇지 못할 때 보험으로 넘기기
import test from "node:test";
import assert from "node:assert/strict";
import { buildLiveSetup, createLiveTranscriber, LIVE_MODEL, pcmToBase64, readLiveMessage } from "../src/live-transcribe.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("setup asks the live model for Korean text and passes mission terms as custom vocabulary", () => {
  const msg = buildLiveSetup({ vocabulary: Array.from({ length: 1200 }, (_, i) => `t${i}`) });
  assert.equal(msg.setup.model, `models/${LIVE_MODEL}`);
  assert.deepEqual(msg.setup.generationConfig.responseModalities, ["TEXT"]);
  assert.deepEqual(msg.setup.inputAudioTranscription.languageCodes, ["ko-KR"]);
  assert.equal(msg.setup.inputAudioTranscription.customVocabulary.length, 1000);
  assert.equal("customVocabulary" in buildLiveSetup().setup.inputAudioTranscription, false);
});

test("server messages are read into setup, interim and final text", () => {
  assert.deepEqual(readLiveMessage({ setupComplete: {} }), { setupComplete: true, interim: null, final: null, goAway: false });
  assert.equal(readLiveMessage({ serverContent: { interimInputTranscription: { text: "캐시는" } } }).interim, "캐시는");
  assert.equal(readLiveMessage({ serverContent: { inputTranscription: { text: "캐시는 언제 비우나요" } } }).final, "캐시는 언제 비우나요");
  assert.equal(readLiveMessage({ goAway: { timeLeft: "5s" } }).goAway, true);
});

test("PCM bytes are base64 encoded", () => {
  const pcm = new Int16Array([0, 1, -1, 32767]);
  assert.deepEqual([...new Int16Array(Uint8Array.from(Buffer.from(pcmToBase64(pcm.buffer), "base64")).buffer)], [0, 1, -1, 32767]);
});

// ── 브라우저 대신 쓰는 가짜 오디오·웹소켓 ──
function installFakes() {
  const sockets = [];
  const nodes = [];
  class FakeSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.();
      }, 1);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close(code = 1000) {
      this.readyState = 3;
      this.onclose?.({ code, reason: "" });
    }
    serverSends(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) });
    }
  }
  const chain = { connect: (n) => n, disconnect() {} };
  class FakeCtx {
    constructor() {
      this.audioWorklet = { addModule: async () => {} };
      this.destination = {};
    }
    createMediaStreamSource() {
      return { ...chain };
    }
    createGain() {
      return { ...chain, gain: {} };
    }
    async close() {}
  }
  class FakeNode {
    constructor() {
      this.port = {};
      Object.assign(this, chain);
      nodes.push(this);
    }
  }
  const saved = { WebSocket: globalThis.WebSocket, AudioContext: globalThis.AudioContext, AudioWorkletNode: globalThis.AudioWorkletNode };
  Object.assign(globalThis, { WebSocket: FakeSocket, AudioContext: FakeCtx, AudioWorkletNode: FakeNode });
  return { sockets, nodes, restore: () => Object.assign(globalThis, saved) };
}

test("after setup completes, audio is sent and final text is passed on; nothing is sent before setup", async () => {
  const fakes = installFakes();
  try {
    const finals = [];
    const t = createLiveTranscriber({ getApiKey: () => "k", getVocabulary: () => ["캐시"], onFinal: (x) => finals.push(x) });
    await t.start({});
    await wait(5);
    const ws = fakes.sockets[0];
    assert.match(ws.url, /BidiGenerateContent\?key=k$/);
    assert.equal(ws.sent[0].setup.inputAudioTranscription.customVocabulary[0], "캐시");
    fakes.nodes[0].port.onmessage({ data: new Int16Array(4).buffer });
    assert.equal(ws.sent.length, 1); // 설정이 끝나기 전 소리는 보내지 않는다
    ws.serverSends({ setupComplete: {} });
    await wait(1);
    fakes.nodes[0].port.onmessage({ data: new Int16Array(4).buffer });
    assert.equal(ws.sent[1].realtimeInput.audio.mimeType, "audio/pcm;rate=16000");
    ws.serverSends({ serverContent: { inputTranscription: { text: " 레디스를 썼어요 " } } });
    await wait(1);
    assert.deepEqual(finals, ["레디스를 썼어요"]);
    t.stop();
  } finally {
    fakes.restore();
  }
});

test("when the connection cannot be set up three times, it gives up once so the app can turn on Chrome speech", async () => {
  const fakes = installFakes();
  try {
    const fails = [];
    const t = createLiveTranscriber({ getApiKey: () => "k", onFail: (r) => fails.push(r) });
    await t.start({});
    for (let i = 0; i < 3; i += 1) {
      await wait(5);
      fakes.sockets.at(-1).close(1008);
      await wait(1000 * (i + 1) + 20);
    }
    assert.equal(fails.length, 1);
    assert.equal(t.failed(), true);
    assert.equal(fakes.sockets.length, 3);
  } finally {
    fakes.restore();
  }
});
