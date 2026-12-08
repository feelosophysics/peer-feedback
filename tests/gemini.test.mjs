import test from "node:test";
import assert from "node:assert/strict";

import { isGeminiBaseUrl } from "../src/utils.js";
import { buildAudioTranscriptPrompt } from "../src/prompts.js";
import { parseLabeledTranscript } from "../src/transcript.js";
import {
  buildGeminiRequest,
  callGeminiWithFallback,
  extractGeminiText,
  geminiModelCandidates,
  isLowerTierGeminiModel,
  pickGeminiModels,
  prepareGeminiAudio,
  prepareInlineAudio,
  runGeminiDiagnostics
} from "../src/provider-gemini.js";
import { canTranscribeAudio, cleanTranscriptText, providerOf } from "../src/llm.js";

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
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
  assert.deepEqual(picked, ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-4-neon", "gemini-3.5-flash-lite", "gemini-3.1-pro-preview"]);
});

test("geminiModelCandidates: auto steps down Hydrogen → 3.8 → 3.6 → 3 Flash, skipping models the key lacks; a chosen model is used alone", () => {
  const chain = ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3-flash-preview"];
  assert.deepEqual(geminiModelCandidates({}), chain);
  // 키의 목록에 자동 모델이 하나도 없으면(목록이 이상하면) 그대로 다 시도한다.
  assert.deepEqual(geminiModelCandidates({ selectedModel: "auto", syncedModels: ["gemini-3.5-flash-lite"] }), chain);
  assert.deepEqual(
    geminiModelCandidates({ selectedModel: "auto", syncedModels: ["gemini-3-flash-preview", "gemini-4-hydrogen", "gemini-3.8-flash"] }),
    ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3-flash-preview"]
  );
  assert.equal(isLowerTierGeminiModel("gemini-3.8-flash"), false);
  assert.equal(isLowerTierGeminiModel("gemini-3.6-flash"), true);
  assert.equal(isLowerTierGeminiModel("gemini-4-neon"), false);
  assert.deepEqual(geminiModelCandidates({ selectedModel: "gemini-4-neon" }), ["gemini-4-neon"]);
  assert.deepEqual(geminiModelCandidates({ selectedModel: "__custom__", customModel: "models/x" }), ["x"]);
  assert.throws(() => geminiModelCandidates({ selectedModel: "__custom__", customModel: " " }));
});

test("callGeminiWithFallback moves on after 404/429/5xx and stops on key errors", async () => {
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
    fetchImpl
  });
  assert.deepEqual(res, { modelId: "m3", text: '{"ok":true}' });
  assert.deepEqual(used, ["m3"]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.key === "test-key"));
  assert.ok(calls[0].url.startsWith("https://generativelanguage.googleapis.com/v1beta/models/m1:generateContent"));

  const badKey = async () =>
    jsonResponse(400, { error: { message: "API key not valid.", details: [{ reason: "API_KEY_INVALID" }] } });
  await assert.rejects(
    callGeminiWithFallback({ apiKey: "bad", models: ["m1", "m2"], prompt: "p", fetchImpl: badKey }),
    /Gemini 키가 올바르지 않습니다/
  );

  const allBusy = async () => jsonResponse(503, { error: { message: "overloaded" } });
  await assert.rejects(
    callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2"], prompt: "p", retryDelaysMs: [], fetchImpl: allBusy }),
    /모두 실패[\s\S]*m1: HTTP 503 · overloaded/
  );
  await assert.rejects(callGeminiWithFallback({ apiKey: "", models: ["m1"], prompt: "p", fetchImpl: allBusy }), /키를 먼저/);
});

test("callGeminiWithFallback waits and retries the same model when busy, honoring server hints", async () => {
  // 503 두 번 뒤 성공: 같은 모델로 2초·6초 기다렸다 다시 보낸다.
  let n = 0;
  const slept = [];
  const flaky = async () => (++n <= 2 ? jsonResponse(503, { error: { message: "The model is overloaded." } }) : textReply("ok"));
  const res = await callGeminiWithFallback({
    apiKey: "k",
    models: ["m1", "m2"],
    prompt: "p",
    json: false,
    sleepImpl: async (ms) => slept.push(ms),
    fetchImpl: flaky
  });
  assert.deepEqual(res, { modelId: "m1", text: "ok" });
  assert.deepEqual(slept, [2000, 6000]);

  // 첫 모델은 3번, 예비 모델은 1번만 다시 보낸다.
  slept.length = 0;
  const tried = [];
  const allBusy = async (url) => {
    tried.push(url.match(/models\/([^:]+):/)[1]);
    return jsonResponse(503, { error: { message: "busy" } });
  };
  await assert.rejects(
    callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2", "m3"], prompt: "p", sleepImpl: async (ms) => slept.push(ms), fetchImpl: allBusy }),
    /모두 실패/
  );
  assert.deepEqual(tried, ["m1", "m1", "m1", "m1", "m2", "m2", "m3", "m3"]);
  assert.deepEqual(slept, [2000, 6000, 15000, 2000, 2000]);

  // Retry-After 헤더가 더 길면 그만큼 기다린다.
  slept.length = 0;
  let k = 0;
  const hinted = async () =>
    ++k === 1
      ? new Response(JSON.stringify({ error: { message: "busy" } }), { status: 503, headers: { "Retry-After": "10" } })
      : textReply("ok");
  await callGeminiWithFallback({ apiKey: "k", models: ["m1"], prompt: "p", json: false, sleepImpl: async (ms) => slept.push(ms), fetchImpl: hinted });
  assert.deepEqual(slept, [10000]);

  // 30초 넘게 기다리라는 429(일일 한도 등)는 기다리지 않고 다음 모델로 넘어간다.
  slept.length = 0;
  const quota = async (url) =>
    url.includes("/models/m1:")
      ? jsonResponse(429, { error: { message: "quota", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "60s" }] } })
      : textReply("ok");
  const q = await callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2"], prompt: "p", json: false, sleepImpl: async (ms) => slept.push(ms), fetchImpl: quota });
  assert.equal(q.modelId, "m2");
  assert.deepEqual(slept, []);

  // 기다리는 중 취소하면 바로 멈춘다.
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(
    callGeminiWithFallback({ apiKey: "k", models: ["m1"], prompt: "p", signal: ctrl.signal, fetchImpl: async () => jsonResponse(503, {}) }),
    (err) => err.name === "AbortError"
  );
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
  await assert.rejects(prepareInlineAudio(big), (err) => err.isTooLarge === true && /AI Studio/.test(err.message));
});

test("runGeminiDiagnostics reports a bad key, and a working key with its model", async () => {
  const bad = await runGeminiDiagnostics({
    apiKey: "bad",
    fetchImpl: async () => jsonResponse(400, { error: { message: "API key not valid.", details: [{ reason: "API_KEY_INVALID" }] } })
  });
  assert.equal(bad.status, "auth_error");

  const ok = await runGeminiDiagnostics({
    apiKey: "good",
    fetchImpl: async (url) =>
      url.includes("/models?")
        ? jsonResponse(200, { models: [{ name: "models/gemini-4-hydrogen", supportedGenerationMethods: ["generateContent"] }] })
        : textReply('{"ok":true}')
  });
  assert.equal(ok.status, "text_ready");
  assert.equal(ok.textProbeModel, "gemini-4-hydrogen");
  assert.deepEqual(ok.syncedModels, ["gemini-4-hydrogen"]);
});

test("the audio transcript prompt asks for the labeled line format, and that format parses", () => {
  const p = buildAudioTranscriptPrompt({ memo: "감성 분석 미션" });
  assert.match(p.system, /\[mm:ss\] 화자1: 발언/);
  assert.match(p.user, /감성 분석 미션/);
  assert.match(p.user, /\[첨부\] 대화 음성 1개/);
  assert.doesNotMatch(p.system, /감성 분석 미션/);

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
