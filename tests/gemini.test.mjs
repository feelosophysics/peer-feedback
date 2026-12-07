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
  pickGeminiModels,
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

test("pickGeminiModels keeps generateContent Gemini 3+ models, flash before pro before lite", () => {
  const picked = pickGeminiModels([
    { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-3-pro", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-3-flash-lite", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-3-flash", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-3-flash-preview", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
    { name: "models/gemini-3-flash-live", supportedGenerationMethods: ["generateContent"] }
  ]);
  assert.deepEqual(picked, ["gemini-3-flash", "gemini-3-flash-preview", "gemini-3-pro", "gemini-3-flash-lite"]);
});

test("geminiModelCandidates prefers the chosen or custom model, then the synced list", () => {
  assert.deepEqual(geminiModelCandidates({ syncedModels: ["a", "b"] }), ["a", "b"]);
  assert.deepEqual(geminiModelCandidates({ selectedModel: "b", syncedModels: ["a", "b"] }), ["b", "a"]);
  assert.deepEqual(geminiModelCandidates({ selectedModel: "__custom__", customModel: "models/x", syncedModels: ["a"] }), ["x", "a"]);
  assert.throws(() => geminiModelCandidates({ selectedModel: "__custom__", customModel: " " }));
  assert.ok(geminiModelCandidates({}).length > 0); // 목록을 못 받으면 기본 목록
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
    callGeminiWithFallback({ apiKey: "k", models: ["m1", "m2"], prompt: "p", fetchImpl: allBusy }),
    /모두 실패/
  );
  await assert.rejects(callGeminiWithFallback({ apiKey: "", models: ["m1"], prompt: "p", fetchImpl: allBusy }), /키를 먼저/);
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
        ? jsonResponse(200, { models: [{ name: "models/gemini-3-flash", supportedGenerationMethods: ["generateContent"] }] })
        : textReply('{"ok":true}')
  });
  assert.equal(ok.status, "text_ready");
  assert.equal(ok.textProbeModel, "gemini-3-flash");
  assert.deepEqual(ok.syncedModels, ["gemini-3-flash"]);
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
