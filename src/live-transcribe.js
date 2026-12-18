// 녹음 중 미리 보기: 마이크 소리를 Gemini 실시간 받아적기(Live API, gemini-transcribe-live-1)에 흘려 보내 글자를 바로 보여 준다.
// - 보여 주기만 한다. 대본은 녹음 뒤(또는 조각마다) transcribe-1이 화자를 나눠 따로 받아적는다. 실시간 모델은 화자를 나누지 않는다.
// - 무료 등급은 요청 수 제한이 없고 분당 50K 토큰이다(음성 약 25토큰/초라 넉넉하다) [2026-12-18 공식 한도 문서].
// - 소리는 16kHz 16비트 PCM으로 바꿔 약 0.1초씩 보낸다. 한 연결은 최대 10분이라 9분마다 다시 잇는다.
// - 연결을 잇지 못하면(연속 3번) onFail로 알린다: 앱이 Chrome 받아적기를 대신 켠다.
// - DOM 없이 테스트할 수 있게 메시지 만들기·읽기는 따로 내보낸다.

export const LIVE_MODEL = "gemini-transcribe-live-1";
export const LIVE_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const LIVE_SAMPLE_RATE = 16000;
const CHUNK_FRAMES = 1600; // 0.1초
const ROTATE_MS = 9 * 60 * 1000; // 한 연결 10분 상한 전에 다시 잇는다
const SETUP_TIMEOUT_MS = 10 * 1000;
const MAX_FAILS = 3;

/** 첫 메시지(설정). 미션 용어는 맞춤 어휘로 넘긴다(최대 1,000개). */
export function buildLiveSetup({ vocabulary = [], languageCodes = ["ko-KR"] } = {}) {
  const inputAudioTranscription = { languageCodes };
  if (vocabulary.length) inputAudioTranscription.customVocabulary = vocabulary.slice(0, 1000);
  return { setup: { model: `models/${LIVE_MODEL}`, generationConfig: { responseModalities: ["TEXT"] }, inputAudioTranscription } };
}

/** 서버 메시지에서 필요한 것만 꺼낸다: { setupComplete, interim, final, goAway } */
export function readLiveMessage(msg) {
  const sc = msg?.serverContent || {};
  return {
    setupComplete: Boolean(msg?.setupComplete),
    interim: typeof sc.interimInputTranscription?.text === "string" ? sc.interimInputTranscription.text : null,
    final: typeof sc.inputTranscription?.text === "string" ? sc.inputTranscription.text : null,
    goAway: Boolean(msg?.goAway)
  };
}

/** 16비트 PCM 바이트를 base64로 */
export function pcmToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// 마이크 소리(Float32)를 16비트 정수로 바꿔 0.1초씩 넘기는 오디오 워크릿. 별도 파일 없이 Blob URL로 싣는다.
const WORKLET = `
class Pcm16Writer extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Int16Array(${CHUNK_FRAMES}); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        if (this.n === this.buf.length) {
          this.port.postMessage(this.buf.buffer, [this.buf.buffer]);
          this.buf = new Int16Array(${CHUNK_FRAMES});
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("pcm16-writer", Pcm16Writer);
`;

/**
 * getApiKey(): 연결된 키 · getVocabulary(): 미션 맞춤 어휘
 * onFinal(text): 확정된 한 덩어리 · onInterim(text): 말하는 중인 글(빈 글이면 지움)
 * onStatus(mode, text): 상태 표시(ok | warn | "") · onFail(reason): 더 잇지 못함 · onLog(msg, level)
 */
export function createLiveTranscriber({ getApiKey, getVocabulary = () => [], onFinal, onInterim, onStatus, onFail, onLog }) {
  let ctx = null;
  let node = null;
  let source = null;
  let sink = null;
  let ws = null;
  let ready = false;
  let running = false; // 소리를 보내야 하는 상태(녹음 중)
  let failed = false;
  let fails = 0;
  let rotateTimer = null;
  let setupTimer = null;
  let retryTimer = null;

  async function start(stream) {
    if (ctx) return;
    failed = false;
    fails = 0;
    try {
      ctx = new AudioContext({ sampleRate: LIVE_SAMPLE_RATE });
      const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      source = ctx.createMediaStreamSource(stream);
      node = new AudioWorkletNode(ctx, "pcm16-writer");
      // 출력이 그래프에 이어져야 워크릿이 돈다. 소리는 내지 않는다.
      sink = ctx.createGain();
      sink.gain.value = 0;
      source.connect(node).connect(sink).connect(ctx.destination);
      node.port.onmessage = (e) => send(e.data);
    } catch (err) {
      fail(`소리를 실시간 받아적기 형식으로 바꾸지 못했어요 (${err.message})`);
      return;
    }
    running = true;
    connect();
  }

  function send(buffer) {
    if (!running || !ready || ws?.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ realtimeInput: { audio: { data: pcmToBase64(buffer), mimeType: `audio/pcm;rate=${LIVE_SAMPLE_RATE}` } } }));
  }

  function clearTimers() {
    clearTimeout(rotateTimer);
    clearTimeout(setupTimer);
    clearTimeout(retryTimer);
    rotateTimer = setupTimer = retryTimer = null;
  }

  function closeSocket() {
    const old = ws;
    ws = null;
    ready = false;
    if (old) {
      old.onclose = old.onmessage = old.onerror = null;
      try {
        old.close();
      } catch {
        // 이미 닫힘
      }
    }
  }

  function connect() {
    if (!running || failed) return;
    clearTimers();
    closeSocket();
    const key = getApiKey();
    if (!key) return fail("키가 없어요");
    const socket = new WebSocket(`${LIVE_URL}?key=${encodeURIComponent(key)}`);
    ws = socket;
    onStatus?.("", "연결 중");
    socket.onopen = () => socket.send(JSON.stringify(buildLiveSetup({ vocabulary: getVocabulary() })));
    socket.onmessage = async (e) => {
      let msg;
      try {
        msg = JSON.parse(typeof e.data === "string" ? e.data : await e.data.text());
      } catch {
        return;
      }
      if (ws !== socket) return;
      const m = readLiveMessage(msg);
      if (m.setupComplete) {
        ready = true;
        fails = 0;
        clearTimeout(setupTimer);
        onStatus?.("active", "받아적는 중");
        rotateTimer = setTimeout(connect, ROTATE_MS);
      }
      if (m.interim !== null) onInterim?.(m.interim);
      if (m.final !== null) {
        onInterim?.("");
        if (m.final.trim()) onFinal?.(m.final.trim());
      }
      if (m.goAway) connect();
    };
    socket.onerror = () => {};
    socket.onclose = (e) => {
      if (ws !== socket) return;
      const wasReady = ready;
      ready = false;
      ws = null;
      if (!running) return;
      onLog?.(`실시간 받아적기 연결이 끊겼어요 (${e.code}${e.reason ? ` ${e.reason.slice(0, 80)}` : ""})`, "warn");
      if (!wasReady) fails += 1;
      if (fails >= MAX_FAILS) return fail(`연결을 ${MAX_FAILS}번 잇지 못했어요 (${e.code})`);
      onStatus?.("warn", "다시 연결 중");
      retryTimer = setTimeout(connect, 1000 * Math.max(1, fails));
    };
    setupTimer = setTimeout(() => {
      if (ws === socket && !ready) socket.close();
    }, SETUP_TIMEOUT_MS);
  }

  function fail(reason) {
    if (failed) return;
    failed = true;
    onLog?.(`실시간 받아적기를 쓸 수 없어요: ${reason}`, "warn");
    teardown();
    onFail?.(reason);
  }

  function teardown() {
    running = false;
    clearTimers();
    closeSocket();
    try {
      source?.disconnect();
      node?.disconnect();
      sink?.disconnect();
    } catch {
      // 이미 끊김
    }
    ctx?.close().catch(() => {});
    ctx = node = source = sink = null;
    onInterim?.("");
  }

  return {
    start,
    /** 일시정지: 소리를 보내지 않으면 서버가 2분 뒤 끊으므로 연결도 닫는다 */
    pause() {
      if (!running) return;
      running = false;
      clearTimers();
      closeSocket();
      onInterim?.("");
      onStatus?.("", "일시정지");
    },
    resume() {
      if (running || failed || !ctx) return;
      running = true;
      fails = 0;
      connect();
    },
    stop() {
      teardown();
      onStatus?.("", "대기");
    },
    failed: () => failed
  };
}
