import test from "node:test";
import assert from "node:assert/strict";

import { isGeminiBaseUrl } from "../src/utils.js";
import { buildAudioTranscriptPrompt } from "../src/prompts.js";
import { parseLabeledTranscript } from "../src/transcript.js";
import {
  buildGeminiRequest,
  callGeminiWithFallback,
  createCallPacer,
  extractGeminiText,
  geminiModelCandidates,
  pickGeminiModels,
  prepareGeminiAudio,
  prepareInlineAudio,
  resetThinkingRejections
} from "../src/provider-gemini.js";
import { createModelSkipMemory } from "../src/model-limits.js";
import { canTranscribeAudio, cleanTranscriptText, providerOf } from "../src/llm.js";

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

function makeStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
}

function textReply(text, finishReason = "STOP") {
  return jsonResponse(200, { candidates: [{ content: { parts: [{ text }] }, finishReason }] });
}

test("isGeminiBaseUrl recognizes the official host only, and providerOf picks the path", () => {
  assert.equal(isGeminiBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai"), true);
  assert.equal(isGeminiBaseUrl("generativelanguage.googleapis.com"), true);
  assert.equal(isGeminiBaseUrl("https://api.example.com"), false);
  assert.equal(isGeminiBaseUrl(""), false);

  const gemini = { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: "k" };
  assert.equal(providerOf(gemini), "gemini");
  assert.equal(canTranscribeAudio(gemini), true);
  assert.equal(providerOf({ baseUrl: "https://api.example.com", apiKey: "k" }), "openai");
  assert.equal(canTranscribeAudio({ baseUrl: "https://api.example.com", apiKey: "k" }), false);
  assert.equal(providerOf({ baseUrl: "https://api.example.com", apiKey: "" }), "none");
  assert.equal(providerOf({ baseUrl: "", apiKey: "k" }), "none");
});

test("buildGeminiRequest puts rules in systemInstruction and audio inline after the text", () => {
  const body = buildGeminiRequest({
    prompt: { system: "규칙", user: "자료" },
    audio: { mimeType: "audio/webm", base64: "AAA=" },
    json: false
  });
  assert.deepEqual(body.systemInstruction, { parts: [{ text: "규칙" }] });
  assert.deepEqual(body.contents[0].parts, [{ text: "자료" }, { inlineData: { mimeType: "audio/webm", data: "AAA=" } }]);
  assert.equal(body.generationConfig.responseMimeType, "text/plain");
  assert.equal(body.generationConfig.maxOutputTokens, undefined);

  const plain = buildGeminiRequest({ prompt: "안녕", maxOutputTokens: 256 });
  assert.equal(plain.systemInstruction, undefined);
  assert.equal(plain.generationConfig.responseMimeType, "application/json");
  assert.equal(plain.generationConfig.maxOutputTokens, 256);
});

test("extractGeminiText skips thought parts and explains blocked or empty replies", () => {
  const res = extractGeminiText({
    candidates: [{ content: { parts: [{ text: "생각", thought: true }, { text: "답" }, { text: "변" }] }, finishReason: "STOP" }]
  });
  assert.deepEqual(res, { text: "답변", finishReason: "STOP" });
  assert.throws(() => extractGeminiText({ promptFeedback: { blockReason: "SAFETY" } }), /SAFETY/);
  assert.throws(() => extractGeminiText({ candidates: [{ content: { parts: [] }, finishReason: "MAX_TOKENS" }] }), /MAX_TOKENS/);
});

test("pickGeminiModels puts the auto models first, then newer versions, and drops live/translate/transcribe/tts", () => {
  const gen = ["generateContent"];
  const picked = pickGeminiModels([
    { name: "models/gemini-2.5-flash", supportedGenerationMethods: gen },
    { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: gen },
    { name: "models/gemini-3.8-flash", supportedGenerationMethods: gen },
    { name: "models/gemini-4-neon", supportedGenerationMethods: gen },
    { name: "models/gemini-3.1-pro-preview", supportedGenerationMethods: gen },
    { name: "models/gemini-4-hydrogen", supportedGenerationMethods: gen },
    { name: "models/gemini-4-live", supportedGenerationMethods: gen },
    { name: "models/gemini-4-live-translate", supportedGenerationMethods: gen },
    { name: "models/gemini-3.5-transcribe", supportedGenerationMethods: gen },
    { name: "models/gemini-3.1-flash-tts-preview", supportedGenerationMethods: gen },
    { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
    { name: "models/gemini-nano-banana-2.1", supportedGenerationMethods: gen },
    { name: "models/gemini-3.1-flash-image", supportedGenerationMethods: gen },
    { name: "models/gemini-omni-1.2-flash", supportedGenerationMethods: gen },
    { name: "models/gemini-robotics-er-2-preview", supportedGenerationMethods: gen },
    { name: "models/gemini-decision-1", supportedGenerationMethods: gen },
    { name: "models/gemini-3.8-live-extended-thinking", supportedGenerationMethods: gen }
  ]);
  assert.deepEqual(picked, ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-4-neon", "gemini-3.1-pro-preview"]);
});

test("geminiModelCandidates: auto uses the newest-first chain for each task; a chosen model is used alone", () => {
  // 받아적기 순서는 전용 모델이 실패했을 때의 대체 순서라 초안·분석 1순위(Hydrogen)를 맨 뒤에 둔다.
  assert.deepEqual(geminiModelCandidates({ task: "transcribe" }), ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3-flash-preview", "gemini-4-hydrogen"]);
  assert.deepEqual(geminiModelCandidates({}), ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"]);
  assert.deepEqual(geminiModelCandidates({ selectedModel: "gemini-4-neon", task: "transcribe" }), ["gemini-4-neon"]);
  assert.deepEqual(geminiModelCandidates({ selectedModel: "__custom__", customModel: "models/x" }), ["x"]);
  assert.throws(() => geminiModelCandidates({ selectedModel: "__custom__", customModel: " " }));
});

test("callGeminiWithFallback moves on after 404 or an exhausted retry, and stops on key errors", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, key: init.headers["x-goog-api-key"] });
    if (url.includes("/models/m1:")) return jsonResponse(404, { error: { message: "not found" } });
    if (url.includes("/models/m2:")) return jsonResponse(429, { error: { message: "busy" } });
    return textReply('{"ok":true}');
  };
  const used = [];
  const res = await callGeminiWithFallback({
    apiKey: "test-key",
    models: ["m1", "m2", "m3"],
    prompt: "p",
    onModelUsed: (m) => used.push(m),
    retryDelaysMs: [],
    pacer: null,
    fetchImpl
  });
  assert.deepEqual(res, { modelId: "m3", text: '{"ok":true}', finishReason: "STOP" });
  assert.deepEqual(used, ["m3"]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.key === "test-key"));
  assert.ok(calls[0].url.startsWith("https://generativelanguage.googleapis.com/v1beta/models/m1:generateContent"));

  const badKey = async () =>
    jsonResponse(400, { error: { message: "API key not valid.", details: [{ reason: "API_KEY_INVALID" }] } });
  await assert.rejects(
    callGeminiWithFallback({ apiKey: "bad", models: ["m1", "m2"], prompt: "p", pacer: null, fetchImpl: badKey }),
    /Gemini 키가 올바르지 않습니다/
  );

  const allBusy = async () => jsonResponse(503, { error: { message: "overloaded" } });
  await assert.rejects(
    callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2"], prompt: "p", retryDelaysMs: [], pacer: null, fetchImpl: allBusy }),
    (err) => err.allModelsFailed === true && /모두 실패[\s\S]*m1: HTTP 503 · overloaded/.test(err.message)
  );
  await assert.rejects(callGeminiWithFallback({ apiKey: "", models: ["m1"], prompt: "p", fetchImpl: allBusy }), /키를 먼저/);
});

test("callGeminiWithFallback retries a busy model once while others remain, and the last model to the end", async () => {
  // 503 한 번 뒤 성공: 같은 모델로 5초 기다렸다 다시 보낸다.
  let n = 0;
  const slept = [];
  const flaky = async () => (++n <= 1 ? jsonResponse(503, { error: { message: "The model is overloaded." } }) : textReply("ok"));
  const res = await callGeminiWithFallback({
    apiKey: "k", models: ["m1", "m2"], prompt: "p", json: false, pacer: null,
    sleepImpl: async (ms) => slept.push(ms),
    fetchImpl: flaky
  });
  assert.equal(res.modelId, "m1");
  assert.deepEqual(slept, [5000]);

  // 다음 모델이 있으면 한 번만, 마지막 모델은 세 번까지 다시 보낸다.
  slept.length = 0;
  const tried = [];
  const allBusy = async (url) => {
    tried.push(url.match(/models\/([^:]+):/)[1]);
    return jsonResponse(503, { error: { message: "busy" } });
  };
  await assert.rejects(
    callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2"], prompt: "p", pacer: null, sleepImpl: async (ms) => slept.push(ms), fetchImpl: allBusy }),
    /모두 실패/
  );
  assert.deepEqual(tried, ["m1", "m1", "m2", "m2", "m2", "m2"]);
  assert.deepEqual(slept, [5000, 5000, 10000, 30000]);

  // 분당 한도 429가 60초 기다리라고 하면: 다음 모델이 있으면 기다리지 않고 넘어가고, 마지막 모델이면 그만큼 기다린다.
  const perMinuteThenOk = () => {
    let k = 0;
    return async () =>
      ++k === 1
        ? jsonResponse(429, { error: { message: "quota", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "60s" }] } })
        : textReply("ok");
  };
  slept.length = 0;
  const q = await callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2"], prompt: "p", json: false, pacer: null, sleepImpl: async (ms) => slept.push(ms), fetchImpl: perMinuteThenOk() });
  assert.equal(q.modelId, "m2");
  assert.deepEqual(slept, []);
  const last = await callGeminiWithFallback({ apiKey: "k", models: ["m1"], prompt: "p", json: false, pacer: null, sleepImpl: async (ms) => slept.push(ms), fetchImpl: perMinuteThenOk() });
  assert.equal(last.modelId, "m1");
  assert.deepEqual(slept, [60000]);

  // 기다리는 중 취소하면 바로 멈춘다.
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(
    callGeminiWithFallback({ apiKey: "k", models: ["m1"], prompt: "p", pacer: null, signal: ctrl.signal, fetchImpl: async () => jsonResponse(503, {}) }),
    (err) => err.name === "AbortError"
  );
});

test("callGeminiWithFallback sends the set thinking level, and drops it for a model that rejects it", async () => {
  resetThinkingRejections();
  const bodies = [];
  const rejecting = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push({ model: url.match(/models\/([^:]+):/)[1], thinking: body.generationConfig.thinkingConfig || null });
    if (body.generationConfig.thinkingConfig) {
      return jsonResponse(400, { error: { message: "Unknown name \"thinkingLevel\" at 'generation_config.thinking_config'" } });
    }
    return textReply("ok");
  };
  const levels = { m1: "medium" };
  const res = await callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2"], prompt: "p", pacer: null, thinkingLevels: levels, fetchImpl: rejecting });
  assert.equal(res.modelId, "m1");
  assert.deepEqual(bodies, [
    { model: "m1", thinking: { thinkingLevel: "medium" } },
    { model: "m1", thinking: null }
  ]);
  // 한 번 거부한 모델에는 이 탭에서 다시 보내지 않는다.
  bodies.length = 0;
  await callGeminiWithFallback({ apiKey: "k", models: ["m1"], prompt: "p", pacer: null, thinkingLevels: levels, fetchImpl: rejecting });
  assert.deepEqual(bodies, [{ model: "m1", thinking: null }]);
  // 정하지 않은 모델에는 설정을 넣지 않고, 생각과 관계없는 400은 그대로 알린다.
  resetThinkingRejections();
  assert.equal(buildGeminiRequest({ prompt: "p" }).generationConfig.thinkingConfig, undefined);
  await assert.rejects(
    callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2"], prompt: "p", pacer: null, thinkingLevels: levels, fetchImpl: async () => jsonResponse(400, { error: { message: "Invalid JSON payload" } }) }),
    /HTTP 400/
  );
  resetThinkingRejections();
});

test("a per-day 429 skips that model until Pacific midnight, and the next call does not try it", async () => {
  const storage = makeStorage();
  const now = Date.UTC(2026, 11, 11, 20, 0); // 태평양 12:00(겨울, UTC-8)
  const memory = createModelSkipMemory({ storage, now: () => now });
  const tried = [];
  const fetchImpl = async (url) => {
    const model = url.match(/models\/([^:]+):/)[1];
    tried.push(model);
    if (model === "m1") {
      return jsonResponse(429, {
        error: {
          message: "quota exceeded",
          details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }]
        }
      });
    }
    return textReply("ok");
  };
  const first = await callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2"], prompt: "p", json: false, pacer: null, skipMemory: memory, sleepImpl: async () => {}, fetchImpl });
  assert.equal(first.modelId, "m2");
  assert.deepEqual(tried, ["m1", "m2"]); // 하루 한도는 같은 모델로 다시 보내지 않는다
  assert.equal(memory.get("m1").until, Date.UTC(2026, 11, 12, 8, 0)); // 태평양 자정 = UTC 08:00

  tried.length = 0;
  await callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2"], prompt: "p", json: false, pacer: null, skipMemory: memory, fetchImpl });
  assert.deepEqual(tried, ["m2"]);

  // 모든 모델이 건너뛰는 상태면 언제 풀리는지 알린다.
  memory.remember("m2", { status: 404 });
  await assert.rejects(
    callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2"], prompt: "p", pacer: null, skipMemory: memory, fetchImpl }),
    /무료 한도를 모두 썼어요/
  );
});

test("createCallPacer keeps calls to one model at least the minimum gap apart", async () => {
  let t = 0;
  const pacer = createCallPacer({ minGapMs: 12500, now: () => t });
  const slept = [];
  const sleepImpl = async (ms) => { slept.push(ms); t += ms; };
  await pacer.wait("m1", { sleepImpl });
  t += 2500;
  await pacer.wait("m1", { sleepImpl });
  await pacer.wait("m2", { sleepImpl }); // 다른 모델은 따로 센다
  assert.deepEqual(slept, [10000]);
});

test("buildGeminiRequest refers to an uploaded file by its URI", () => {
  const body = buildGeminiRequest({ prompt: "자료", audio: { mimeType: "audio/webm", fileUri: "https://x/files/abc" }, json: false });
  assert.deepEqual(body.contents[0].parts[1], { fileData: { mimeType: "audio/webm", fileUri: "https://x/files/abc" } });
});

test("prepareGeminiAudio uploads via Files API, waits until ACTIVE, and deletes afterwards", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method || "GET"} ${url}`);
    if (url.endsWith("/upload/v1beta/files")) {
      assert.equal(init.headers["X-Goog-Upload-Command"], "start");
      assert.equal(init.headers["X-Goog-Upload-Header-Content-Type"], "audio/webm");
      return new Response("{}", { status: 200, headers: { "X-Goog-Upload-URL": "https://upload.example/session1" } });
    }
    if (url === "https://upload.example/session1") {
      return jsonResponse(200, { file: { name: "files/abc", uri: "https://g/files/abc", mimeType: "audio/webm", state: "PROCESSING" } });
    }
    if (init.method === "DELETE") return jsonResponse(200, {});
    return jsonResponse(200, { name: "files/abc", uri: "https://g/files/abc", mimeType: "audio/webm", state: "ACTIVE" });
  };
  const blob = new Blob([new Uint8Array(4096)], { type: "audio/webm;codecs=opus" });
  const { audio, cleanup } = await prepareGeminiAudio({ apiKey: "k", blob, sleepImpl: async () => {}, fetchImpl });
  assert.deepEqual(audio, { mimeType: "audio/webm", fileUri: "https://g/files/abc" });
  await cleanup();
  assert.deepEqual(calls, [
    "POST https://generativelanguage.googleapis.com/upload/v1beta/files",
    "POST https://upload.example/session1",
    "GET https://generativelanguage.googleapis.com/v1beta/files/abc",
    "DELETE https://generativelanguage.googleapis.com/v1beta/files/abc"
  ]);
});

test("prepareGeminiAudio falls back to inline when the upload URL cannot be read, but stops on a bad key", async () => {
  const logs = [];
  const noHeader = async () => new Response("{}", { status: 200 });
  // 큰 녹음이라 인라인 준비가 크기 한도로 거절되는 것으로 인라인 경로에 들어갔음을 확인한다.
  const big = { size: 15 * 1024 * 1024, type: "audio/webm" };
  await assert.rejects(
    prepareGeminiAudio({ apiKey: "k", blob: big, onLog: (m) => logs.push(m), fetchImpl: noHeader }),
    (err) => err.isTooLarge === true
  );
  assert.match(logs[0], /Files API 업로드 실패/);

  const badKey = async () => jsonResponse(400, { error: { message: "API key not valid.", details: [{ reason: "API_KEY_INVALID" }] } });
  await assert.rejects(prepareGeminiAudio({ apiKey: "bad", blob: big, fetchImpl: badKey }), /Gemini 키가 올바르지 않습니다/);
});

test("prepareInlineAudio refuses empty and oversized recordings", async () => {
  await assert.rejects(prepareInlineAudio(new Blob([new Uint8Array(10)])), /비어 있습니다/);
  const big = { size: 15 * 1024 * 1024, type: "audio/webm" };
  await assert.rejects(prepareInlineAudio(big), (err) => err.isTooLarge === true && /조각으로 나눠/.test(err.message));
});

test("the audio transcript prompt asks for the labeled line format, continues labels across segments, and that format parses", () => {
  const p = buildAudioTranscriptPrompt();
  assert.match(p.system, /\[mm:ss\] 화자1: 발언/);
  assert.match(p.user, /\[첨부\] 대화 음성 1개/);
  assert.doesNotMatch(p.system, /이어 받아적기/);

  const next = buildAudioTranscriptPrompt({ previousLines: ["[19:50] 화자2: 그래서 나눴어요"], overlapSec: 20 });
  assert.match(next.system, /\[이어 받아적기\]/);
  assert.match(next.system, /처음 약 20초/);
  assert.match(next.user, /\[앞 조각 대본 끝\]\n\[19:50\] 화자2: 그래서 나눴어요/);
  assert.doesNotMatch(next.system, /그래서 나눴어요/);

  // Gemini가 코드 블록으로 감싸 보낸 대본도 대본만 남기고, 화자 라벨 대본으로 읽힌다.
  const reply = "```text\n[00:03] 화자1: 이 함수는 왜 나눴어요?\n[00:07] 화자2: 테스트하기 쉬우려고요.\n[01:12] 화자1: 좋네요.\n```";
  const cleaned = cleanTranscriptText(reply);
  assert.ok(cleaned.startsWith("[00:03]"));
  const parsed = parseLabeledTranscript(cleaned);
  assert.ok(parsed);
  assert.deepEqual(parsed.speakers, ["화자1", "화자2"]);
  assert.equal(parsed.entries.length, 3);
  assert.equal(parsed.entries[2].start, 72);
});
