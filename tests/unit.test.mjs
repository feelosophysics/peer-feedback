import test from "node:test";
import assert from "node:assert/strict";

import {
  escapeHtml,
  extractGatewayUrlParam,
  formatBytes,
  formatDuration,
  formatMMSS,
  isGatewayAudioCapableModel,
  isGatewayChatModelAllowed,
  isNetworkOrCorsError,
  isOpenAiProtocolDisallowedError,
  mimeToAudioFormat,
  normalizeAudioMimeType,
  normalizeGatewayBaseUrl,
  parseGeminiVersion,
  parseModelJson,
  sanitizeDraftText,
  sortAllowedGatewayModels
} from "../src/utils.js";
import { createSilentWavBlob, encodeMonoPcmToWavBuffer } from "../src/audio.js";
import {
  buildFullAnalysisPrompt,
  buildRefinePrompt,
  buildSegmentPrompt,
  buildSynthesizePrompt,
  buildWebLlmPrompt,
  getLengthInstruction,
  getToneInstruction,
  parseChecklistItems
} from "../src/prompts.js";
import {
  buildChatMessages,
  buildGatewayFetchRequest,
  buildModelCandidates,
  callGatewayOpenAiEndpoint,
  callLLMWithFallback,
  formatCorsOrNetworkMessage,
  isJsonModeUnsupportedCached,
  judgeAudioProbe,
  resetGatewayFeatureCache,
  resolveGatewayPath,
  runGatewayDiagnostics,
  sendAudioOrTranscriptAndDispose
} from "../src/api.js";
import {
  QR_KEY_SESSION_STORAGE,
  buildKeyQrPayload,
  createQrKeySession,
  parseKeyQrPayload
} from "../src/qr-key.js";
import {
  clearTranscriptBackup,
  loadTranscriptBackup,
  recordingFileName,
  saveTranscriptBackup,
  summarizeKeptChunks
} from "../src/storage.js";
import { formatClock, parseClock, parseLabeledTranscript } from "../src/transcript.js";
import { createSpeechController } from "../src/speech.js";
import {
  alignTranscriptTimes,
  buildDialogueReport,
  buildLabeledUtterances,
  buildTimeline,
  computeDialogueMetrics,
  guessSpeakerRoles,
  swapSpeakerRoles,
  computeConversationMetrics,
  mergeChecklistCoverage,
  normalizeConversationPoints,
  numberTranscriptLines,
  resolveUtterances,
  splitTranscriptLines,
  swapUtteranceSpeakers
} from "../src/metrics.js";

test("normalizeGatewayBaseUrl strips endpoints and ensures https", () => {
  assert.equal(normalizeGatewayBaseUrl(""), "");
  assert.equal(normalizeGatewayBaseUrl("api.example.com/"), "https://api.example.com");
  assert.equal(normalizeGatewayBaseUrl("https://api.example.com/v1"), "https://api.example.com");
  assert.equal(normalizeGatewayBaseUrl("https://api.example.com/v1/chat/completions"), "https://api.example.com");
  assert.equal(normalizeGatewayBaseUrl("https://api.example.com/v1/models/"), "https://api.example.com");
  assert.equal(normalizeGatewayBaseUrl("http://localhost:8000/v1/messages"), "http://localhost:8000");
});

test("extractGatewayUrlParam reads api/url/base from hash or query", () => {
  assert.equal(extractGatewayUrlParam("#api=api.example.com/v1", ""), "https://api.example.com");
  assert.equal(extractGatewayUrlParam("", "?base=https://gw.example.org/v1/models"), "https://gw.example.org");
  assert.equal(extractGatewayUrlParam("#other=1", "?url=gw2.example.net"), "https://gw2.example.net");
  assert.equal(extractGatewayUrlParam("", ""), "");
});

test("model filtering excludes legacy <= 2.5 and non-chat models", () => {
  assert.deepEqual(parseGeminiVersion("models/gemini-3.1-pro"), { major: 3, minor: 1, id: "gemini-3.1-pro" });
  assert.equal(isGatewayChatModelAllowed("gemini-3-flash"), true);
  assert.equal(isGatewayChatModelAllowed("claude-sonnet-4"), true);
  assert.equal(isGatewayChatModelAllowed("gpt-5.4-mini"), true);

  assert.equal(isGatewayChatModelAllowed("gemini-2.5-flash"), false);
  assert.equal(isGatewayChatModelAllowed("gemini-2.0-pro"), false);
  assert.equal(isGatewayChatModelAllowed("claude-3-5-sonnet"), false);
  assert.equal(isGatewayChatModelAllowed("gpt-4o"), false);
  assert.equal(isGatewayChatModelAllowed("whisper-1"), false);
  assert.equal(isGatewayChatModelAllowed("gpt-image-1"), false);

  assert.equal(isGatewayAudioCapableModel("gemini-3-flash"), true);
  assert.equal(isGatewayAudioCapableModel("claude-sonnet-4"), false);
});

test("sortAllowedGatewayModels filters, deduplicates, and preserves catalog order", () => {
  const sorted = sortAllowedGatewayModels([
    "gpt-4o",
    "custom-alpha",
    "claude-sonnet-4",
    "gemini-2.5-pro",
    "models/gemini-3-flash",
    "gemini-3-flash"
  ]);
  assert.deepEqual(sorted, ["gemini-3-flash", "claude-sonnet-4", "custom-alpha"]);
});

test("parseModelJson handles raw JSON, fenced code blocks, and wrapped prose", () => {
  assert.deepEqual(parseModelJson('{"a":1}'), { a: 1 });
  assert.deepEqual(parseModelJson('```json\n{"a":2,"b":"ok"}\n```'), { a: 2, b: "ok" });
  assert.deepEqual(parseModelJson('Here is the result:\n{"a":3}\nDone.'), { a: 3 });
  assert.throws(() => parseModelJson("not json at all"));
});

test("error helpers and formatters behave consistently", () => {
  assert.equal(
    isOpenAiProtocolDisallowedError({ status: 403, message: "Key is not allowed for the OpenAI endpoint" }),
    true
  );
  assert.equal(isOpenAiProtocolDisallowedError({ status: 401, message: "unauthorized" }), false);
  assert.equal(isNetworkOrCorsError(new TypeError("Failed to fetch")), true);
  assert.equal(isNetworkOrCorsError(new Error("CORS blocked")), true);

  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatDuration(3661), "01:01:01");
  assert.equal(formatMMSS(125), "02:05");
  assert.equal(mimeToAudioFormat("audio/mpeg"), "mp3");
  assert.equal(normalizeAudioMimeType("audio/x-m4a; codecs=aac"), "audio/mp4");
  assert.equal(escapeHtml('<script>"x"</script>'), "&lt;script&gt;&quot;x&quot;&lt;/script&gt;");
});

test("encodeMonoPcmToWavBuffer writes valid 16kHz mono 16-bit RIFF/WAVE PCM", () => {
  const samples = new Float32Array([0, 0.5, -0.5, 2.0, -2.0]);
  const buf = encodeMonoPcmToWavBuffer(samples, 16000);
  const view = new DataView(buf);

  assert.equal(buf.byteLength, 44 + samples.length * 2);
  const ascii = (start, len) => String.fromCharCode(...new Uint8Array(buf, start, len));
  assert.equal(ascii(0, 4), "RIFF");
  assert.equal(view.getUint32(4, true), 36 + samples.length * 2);
  assert.equal(ascii(8, 4), "WAVE");
  assert.equal(ascii(12, 4), "fmt ");
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 1); // Mono
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint32(28, true), 32000);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(ascii(36, 4), "data");
  assert.equal(view.getUint32(40, true), samples.length * 2);

  assert.equal(view.getInt16(44, true), 0);
  assert.equal(view.getInt16(50, true), 0x7fff);
  assert.equal(view.getInt16(52, true), -0x8000);

  const silentBlob = createSilentWavBlob(0.4, 16000);
  assert.equal(silentBlob.type, "audio/wav");
  assert.equal(silentBlob.size, 44 + 6400 * 2);
});

test("tone and length instructions match the new options", () => {
  assert.match(getToneInstruction("warm_casual"), /다정한 대화체/);
  assert.match(getToneInstruction(undefined), /다정한 대화체/); // 기본값
  assert.match(getToneInstruction("polite_haeyo"), /정중한 해요체/);
  assert.match(getToneInstruction("plain_bullets"), /개조식/);
  assert.match(getLengthInstruction("short"), /약 300자/);
  assert.match(getLengthInstruction("medium"), /400–900자/);
  assert.match(getLengthInstruction("long"), /2000자를 넘기지/);
});

test("every prompt builder splits role/rules (system) from conversation material (user)", () => {
  const transcript = "[1] 이 함수는 왜 나눴어요?\n[2] 테스트하기 쉬우려고요";
  const full = buildFullAnalysisPrompt({
    memo: "감성 분석 미션",
    checklistItems: ["예외 처리", "README"],
    numberedTranscript: transcript
  });
  const synth = buildSynthesizePrompt({ memo: "감성 분석 미션", notesArray: [{ segmentIndex: 1, points: [], utterances: [{ from: 1 }] }] });
  const seg = buildSegmentPrompt({ segmentIndex: 2, previousRoleHint: "A: 평가자", numberedTranscript: transcript });
  const refine = buildRefinePrompt({
    activePoints: [{ speaker: "평가자", topic: "함수 분리", kind: "설명", quote: "테스트하기 쉬우려고요", summary: "분리 이유" }],
    inferredRoles: { speakerA: "평가자", speakerB: "피평가자" }
  });

  for (const p of [full, synth, seg, refine]) {
    assert.equal(typeof p.system, "string");
    assert.equal(typeof p.user, "string");
    // 공통 상황 블록은 system에만
    assert.match(p.system, /대면 동료평가 대화/);
    assert.match(p.system, /마크다운은 렌더링되지 않습니다/);
    assert.match(p.system, /2000자/);
    assert.doesNotMatch(p.system, /NDA/);
    assert.doesNotMatch(p.user, /\[상황\]/);
  }

  // 자료는 user에만
  assert.match(full.user, /감성 분석 미션/);
  assert.match(full.user, /테스트하기 쉬우려고요/);
  assert.match(full.user, /- 예외 처리/);
  assert.doesNotMatch(full.system, /감성 분석 미션/);
  assert.doesNotMatch(full.system, /테스트하기 쉬우려고요/);
  assert.match(seg.user, /제2구간/);
  assert.match(seg.user, /A: 평가자/);
  assert.match(refine.user, /함수 분리/);

  // 초안 규칙: 형식적 필수 칸 없음, 가이드라인 중심 아님, 마크다운 금지
  for (const p of [full, synth, refine]) {
    assert.match(p.system, /반드시 채워야 하는 칸은 없습니다/);
    assert.match(p.system, /가이드라인·미션·평가 항목 중심으로 쓰지 않습니다/);
    assert.match(p.system, /\*\*, #/);
    assert.match(p.system, /reviewerToRevieweeDraft/);
    assert.match(p.system, /revieweeToReviewerDraft/);
  }
  // 구간 분석은 초안을 쓰지 않고 말 묶음만 표시
  assert.doesNotMatch(seg.system, /reviewerToRevieweeDraft/);
  assert.match(seg.system, /"utterances"/);

  // 새 포인트 구조와 체크 항목
  assert.match(full.system, /"topic"/);
  assert.match(full.system, /"relation"/);
  assert.match(full.system, /"quote"/);
  assert.match(full.system, /"checklistCoverage"/);
  assert.doesNotMatch(buildFullAnalysisPrompt({ numberedTranscript: transcript }).system, /checklistCoverage/);

  // 합성 단계에는 말 묶음(utterances)을 보내지 않는다
  assert.doesNotMatch(synth.user, /"utterances"/);

  // 음성 경로: 보조 대본이 없으면 받아적기 텍스트로 묶음을 표시
  const audioOnly = buildFullAnalysisPrompt({ source: "audio" });
  assert.match(audioOnly.user, /\[첨부\] 대화 음성/);
  assert.match(audioOnly.system, /"text"/);
});

test("parseChecklistItems keeps one item per line and strips list markers", () => {
  assert.deepEqual(parseChecklistItems(""), []);
  assert.deepEqual(parseChecklistItems("- 예외 처리\n\n2. README 구성\n  * 테스트  "), ["예외 처리", "README 구성", "테스트"]);
});

test("sanitizeDraftText strips markdown the feedback box cannot render", () => {
  const raw = "## 오늘 이야기\n**정말** 좋았어요\n* 첫째\n• 둘째\n- 셋째\n\n\n\n끝  ";
  assert.equal(sanitizeDraftText(raw), "오늘 이야기\n정말 좋았어요\n- 첫째\n- 둘째\n- 셋째\n\n끝");
  assert.equal(sanitizeDraftText("`코드`는 유지"), "`코드`는 유지");
});

test("buildChatMessages sends rules as system and material (+audio) as user", () => {
  assert.deepEqual(buildChatMessages("plain"), [{ role: "user", content: "plain" }]);

  const split = buildChatMessages({ system: "규칙", user: "자료" });
  assert.deepEqual(split, [
    { role: "system", content: "규칙" },
    { role: "user", content: "자료" }
  ]);

  const withAudio = buildChatMessages({ system: "규칙", user: "자료" }, { base64: "AAA=", cleanMime: "audio/wav" });
  assert.equal(withAudio[0].role, "system");
  assert.equal(withAudio[1].role, "user");
  assert.deepEqual(withAudio[1].content[0], { type: "text", text: "자료" });
  assert.deepEqual(withAudio[1].content[1], { type: "input_audio", input_audio: { data: "AAA=", format: "wav" } });
});

test("API request builder and model candidate selection behave cleanly", () => {
  const proxied = buildGatewayFetchRequest({
    path: "/v1/models",
    baseUrl: "https://api.example.com",
    localProxyAvailable: true,
    extraHeaders: { Authorization: "Bearer sk-test" }
  });
  assert.equal(proxied.url, "/api/proxy/v1/models");
  assert.equal(proxied.headers["X-Proxy-Target-Base"], "https://api.example.com");

  const direct = buildGatewayFetchRequest({
    path: "v1/chat/completions",
    baseUrl: "https://api.example.com",
    localProxyAvailable: false
  });
  assert.equal(direct.url, "https://api.example.com/v1/chat/completions");
  assert.equal(direct.headers["X-Proxy-Target-Base"], undefined);

  const audioAuto = buildModelCandidates({
    selectedModel: "auto",
    syncedModels: ["claude-sonnet-4", "gemini-3-flash"],
    requireAudio: true
  });
  assert.ok(audioAuto.includes("gemini-3-flash"));
  assert.equal(audioAuto.includes("claude-sonnet-4"), false);

  assert.throws(
    () => buildModelCandidates({ selectedModel: "claude-sonnet-4", requireAudio: true }),
    (err) => Boolean(err.isTextOnlyModel)
  );
  assert.throws(() => buildModelCandidates({ selectedModel: "__custom__", customModel: "  " }));

  const customFirst = buildModelCandidates({ selectedModel: "__custom__", customModel: "models/gemini-3-pro" });
  assert.equal(customFirst[0], "gemini-3-pro");

  assert.match(formatCorsOrNetworkMessage("https://api.example.com", "Failed to fetch", false), /node server\.mjs/);
  assert.match(formatCorsOrNetworkMessage("https://api.example.com", "Failed to fetch", true), /로컬 프록시/);
});

async function withStubbedGlobals({ fetchImpl, withLocalhostWindow = false }, fn) {
  const prevFetch = globalThis.fetch;
  const hasWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const prevWindow = globalThis.window;
  const hasFileReader = Object.prototype.hasOwnProperty.call(globalThis, "FileReader");
  const prevFileReader = globalThis.FileReader;

  globalThis.fetch = fetchImpl;
  if (withLocalhostWindow) {
    globalThis.window = {
      location: {
        protocol: "http:",
        hostname: "localhost"
      }
    };
    globalThis.FileReader = class MockFileReader {
      readAsDataURL(blob) {
        blob
          .arrayBuffer()
          .then((buf) => {
            const mime = blob.type || "application/octet-stream";
            this.result = `data:${mime};base64,${Buffer.from(buf).toString("base64")}`;
            this.onload?.();
          })
          .catch((err) => {
            this.error = err;
            this.onerror?.();
          });
      }
    };
  }

  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (withLocalhostWindow) {
      if (hasWindow) globalThis.window = prevWindow;
      else delete globalThis.window;

      if (hasFileReader) globalThis.FileReader = prevFileReader;
      else delete globalThis.FileReader;
    }
    resetGatewayFeatureCache();
  }
}

function makeJsonResponse(status, obj) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return obj;
    },
    async text() {
      return JSON.stringify(obj);
    }
  };
}

test("callGatewayOpenAiEndpoint retries without response_format on 400 unsupported_feature and caches per (baseUrl, modelId)", async () => {
  resetGatewayFeatureCache();
  const calls = [];
  const fallbackEvents = [];

  await withStubbedGlobals(
    {
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, body });
        if (body.response_format) {
          return makeJsonResponse(400, {
            error: {
              message: "Requested feature is not supported.",
              type: "invalid_request_error",
              code: "unsupported_feature"
            }
          });
        }
        return makeJsonResponse(200, {
          choices: [{ message: { content: '{"ok":true}' } }]
        });
      }
    },
    async () => {
      const baseUrl = "https://gw1.example.com";
      const modelId = "gemini-3-flash";

      const first = await callGatewayOpenAiEndpoint({
        baseUrl,
        apiKey: "sk-test-key",
        localProxyAvailable: false,
        modelId,
        prompt: "hello",
        options: {
          onJsonModeFallback: (id) => fallbackEvents.push(id)
        }
      });
      assert.equal(first, '{"ok":true}');
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].body.response_format, { type: "json_object" });
      assert.equal(calls[1].body.response_format, undefined);
      assert.deepEqual(fallbackEvents, [modelId]);
      assert.equal(isJsonModeUnsupportedCached(baseUrl, modelId), true);

      // Second call for the same (baseUrl, modelId) skips response_format directly (1 roundtrip)
      const second = await callGatewayOpenAiEndpoint({
        baseUrl,
        apiKey: "sk-test-key",
        localProxyAvailable: false,
        modelId,
        prompt: "hello again"
      });
      assert.equal(second, '{"ok":true}');
      assert.equal(calls.length, 3);
      assert.equal(calls[2].body.response_format, undefined);

      // Different modelId or different baseUrl is not affected by the cached entry
      await callGatewayOpenAiEndpoint({
        baseUrl,
        apiKey: "sk-test-key",
        localProxyAvailable: false,
        modelId: "claude-sonnet-4",
        prompt: "other model"
      });
      assert.equal(calls.length, 5);
      assert.deepEqual(calls[3].body.response_format, { type: "json_object" });
      assert.equal(calls[4].body.response_format, undefined);

      await callGatewayOpenAiEndpoint({
        baseUrl: "https://gw2.example.com",
        apiKey: "sk-test-key",
        localProxyAvailable: false,
        modelId,
        prompt: "other base"
      });
      assert.equal(calls.length, 7);
      assert.deepEqual(calls[5].body.response_format, { type: "json_object" });

      // Resetting cache restores initial response_format attempt
      resetGatewayFeatureCache();
      assert.equal(isJsonModeUnsupportedCached(baseUrl, modelId), false);
      await callGatewayOpenAiEndpoint({
        baseUrl,
        apiKey: "sk-test-key",
        localProxyAvailable: false,
        modelId,
        prompt: "after reset"
      });
      assert.equal(calls.length, 9);
      assert.deepEqual(calls[7].body.response_format, { type: "json_object" });
      assert.equal(calls[8].body.response_format, undefined);
    }
  );
});

test("audio payload handles 400 unsupported_feature according to allowAudioJsonFallback", async () => {
  resetGatewayFeatureCache();

  await withStubbedGlobals(
    {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.response_format) {
          return makeJsonResponse(400, {
            error: {
              message: "Requested feature is not supported.",
              type: "invalid_request_error",
              code: "unsupported_feature"
            }
          });
        }
        return makeJsonResponse(200, {
          choices: [{ message: { content: '{"ok":"audio"}' } }]
        });
      }
    },
    async () => {
      const audioPayload = { base64: "UklGRg==", cleanMime: "audio/wav" };
      let callCount = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        callCount += 1;
        return origFetch(url, init);
      };

      // Without allowAudioJsonFallback, ambiguous 400 rejects audio immediately in 1 request
      await assert.rejects(
        () =>
          callLLMWithFallback({
            baseUrl: "https://gw-audio.example.com",
            apiKey: "sk-test-key",
            localProxyAvailable: false,
            selectedModel: "gemini-3-flash",
            prompt: "analyze",
            audioPayload
          }),
        (err) => Boolean(err.isAudioRejected)
      );
      assert.equal(callCount, 1);

      // With allowAudioJsonFallback: true, retries without response_format and caches
      const res = await callLLMWithFallback({
        baseUrl: "https://gw-audio.example.com",
        apiKey: "sk-test-key",
        localProxyAvailable: false,
        selectedModel: "gemini-3-flash",
        prompt: "analyze",
        audioPayload,
        allowAudioJsonFallback: true
      });
      assert.equal(res.text, '{"ok":"audio"}');
      assert.equal(callCount, 3); // 1 rejected + 2 for fallback retry
      assert.equal(isJsonModeUnsupportedCached("https://gw-audio.example.com", "gemini-3-flash"), true);
    }
  );
});

test("runGatewayDiagnostics verifies text compatibility and caches json_object fallback when audio is unsupported", async () => {
  resetGatewayFeatureCache();
  const baseUrl = "https://gw-diag.example.com";

  await withStubbedGlobals(
    {
      withLocalhostWindow: true,
      fetchImpl: async (url, init) => {
        if (url === "/api/health") {
          return makeJsonResponse(200, { ok: true, proxy: true, runtime: "node" });
        }
        if (url === "/api/proxy/v1/models") {
          return makeJsonResponse(200, {
            data: [{ id: "gemini-3-flash" }, { id: "claude-sonnet-4" }]
          });
        }
        if (url === "/api/proxy/v1/chat/completions") {
          const body = JSON.parse(init.body);
          const msgContent = body.messages?.[0]?.content;
          if (Array.isArray(msgContent)) {
            return makeJsonResponse(400, {
              error: {
                message: "Requested feature is not supported.",
                type: "invalid_request_error",
                code: "unsupported_feature"
              }
            });
          }
          if (body.response_format) {
            return makeJsonResponse(400, {
              error: {
                message: "Requested feature is not supported.",
                type: "invalid_request_error",
                code: "unsupported_feature"
              }
            });
          }
          return makeJsonResponse(200, {
            choices: [{ message: { content: '{"ok":true}' } }]
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }
    },
    async () => {
      const diag = await runGatewayDiagnostics({
        baseUrl,
        apiKey: "sk-test-key",
        includeAudioProbe: true
      });
      assert.equal(diag.status, "audio_unsupported");
      assert.equal(diag.textProbeOk, true);
      assert.equal(diag.textProbeModel, "gemini-3-flash");
      assert.equal(diag.jsonModeSupported, false);
      assert.equal(isJsonModeUnsupportedCached(baseUrl, "gemini-3-flash"), true);
    }
  );
});

test("runGatewayDiagnostics reports text_probe_failed when both audio and text probes fail", async () => {
  resetGatewayFeatureCache();
  const baseUrl = "https://gw-fail.example.com";

  await withStubbedGlobals(
    {
      withLocalhostWindow: true,
      fetchImpl: async (url, init) => {
        if (url === "/api/health") {
          return makeJsonResponse(200, { ok: true, proxy: true, runtime: "node" });
        }
        if (url === "/api/proxy/v1/models") {
          return makeJsonResponse(200, { data: [{ id: "gemini-3-flash" }] });
        }
        if (url === "/api/proxy/v1/chat/completions") {
          const body = JSON.parse(init.body);
          if (Array.isArray(body.messages?.[0]?.content)) {
            return makeJsonResponse(400, {
              error: {
                message: "Requested feature is not supported.",
                type: "invalid_request_error",
                code: "unsupported_feature"
              }
            });
          }
          if (body.response_format) {
            return makeJsonResponse(400, {
              error: { code: "unsupported_feature", message: "Unsupported" }
            });
          }
          return makeJsonResponse(500, {
            error: { message: "Upstream model unavailable" }
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }
    },
    async () => {
      const diag = await runGatewayDiagnostics({
        baseUrl,
        apiKey: "sk-test-key",
        includeAudioProbe: true
      });
      assert.equal(diag.status, "text_probe_failed");
      assert.equal(diag.textProbeOk, false);
      assert.equal(diag.textProbeModel, "gemini-3-flash");
    }
  );
});

test("runGatewayDiagnostics skips WAV probe by default and returns text_ready", async () => {
  resetGatewayFeatureCache();
  const baseUrl = "https://gw-text-only.example.com";
  let chatCalls = 0;
  let audioCalls = 0;

  await withStubbedGlobals(
    {
      withLocalhostWindow: true,
      fetchImpl: async (url, init) => {
        if (url === "/api/health") {
          return makeJsonResponse(200, { ok: true, proxy: true, runtime: "node" });
        }
        if (url === "/api/proxy/v1/models") {
          return makeJsonResponse(200, {
            data: [{ id: "gemini-3-flash" }, { id: "claude-sonnet-4" }]
          });
        }
        if (url === "/api/proxy/v1/chat/completions") {
          chatCalls += 1;
          const body = JSON.parse(init.body);
          if (Array.isArray(body.messages?.[0]?.content)) {
            audioCalls += 1;
          }
          if (body.response_format) {
            return makeJsonResponse(400, {
              error: {
                message: "Requested feature is not supported.",
                type: "invalid_request_error",
                code: "unsupported_feature"
              }
            });
          }
          return makeJsonResponse(200, {
            choices: [{ message: { content: '{"ok":true}' } }]
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }
    },
    async () => {
      const diag = await runGatewayDiagnostics({
        baseUrl,
        apiKey: "sk-test-key"
      });
      assert.equal(diag.status, "text_ready");
      assert.equal(diag.textProbeOk, true);
      assert.equal(diag.textProbeModel, "gemini-3-flash");
      assert.equal(diag.jsonModeSupported, false);
      assert.equal(audioCalls, 0);
      assert.equal(chatCalls, 2);
      assert.equal(isJsonModeUnsupportedCached(baseUrl, "gemini-3-flash"), true);
    }
  );
});

test("runGatewayDiagnostics text probe sends max_tokens: 256 and formats empty HTTP 200 errors without (HTTP ?)", async () => {
  resetGatewayFeatureCache();
  const baseUrl = "https://gw-thinking.example.com";
  const observedMaxTokens = [];

  await withStubbedGlobals(
    {
      withLocalhostWindow: true,
      fetchImpl: async (url, init) => {
        if (url === "/api/health") {
          return makeJsonResponse(200, { ok: true, proxy: true, runtime: "python" });
        }
        if (url === "/api/proxy/v1/models") {
          return makeJsonResponse(200, {
            data: [{ id: "gemini-3-flash" }]
          });
        }
        if (url === "/api/proxy/v1/chat/completions") {
          const body = JSON.parse(init.body);
          observedMaxTokens.push(body.max_tokens);
          return makeJsonResponse(200, {
            choices: [{ message: { content: "" }, finish_reason: "length" }]
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }
    },
    async () => {
      const diag = await runGatewayDiagnostics({
        baseUrl,
        apiKey: "sk-test-key"
      });
      assert.deepEqual(observedMaxTokens, [256]);
      assert.equal(diag.status, "text_probe_failed");
      assert.equal(diag.message, "텍스트 초안 생성 호출 실패");
      assert.doesNotMatch(diag.message, /HTTP \?/);
      assert.match(diag.detail, /응답 텍스트 없음 \(length\)/);
    }
  );
});

test("transcript backup helpers save, load, and clear localStorage cleanly", () => {
  const store = new Map();
  const prevLocalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };

  try {
    assert.equal(loadTranscriptBackup(), null);

    const saved = saveTranscriptBackup({
      transcriptText: "  평가자: 설계 의도가 무엇인가요?\n피평가자: 상태 분리를 위함입니다.  ",
      missionMemo: "A3-2 미션",
      totalActiveSeconds: 1840
    });
    assert.ok(saved);
    assert.equal(saved.transcriptText, "평가자: 설계 의도가 무엇인가요?\n피평가자: 상태 분리를 위함입니다.");
    assert.equal(saved.missionMemo, "A3-2 미션");
    assert.equal(saved.totalActiveSeconds, 1840);

    const loaded = loadTranscriptBackup();
    assert.ok(loaded);
    assert.equal(loaded.transcriptText, saved.transcriptText);
    assert.equal(loaded.missionMemo, "A3-2 미션");
    assert.equal(loaded.totalActiveSeconds, 1840);

    // Saving empty text automatically clears the backup
    assert.equal(saveTranscriptBackup({ transcriptText: "   " }), null);
    assert.equal(loadTranscriptBackup(), null);

    saveTranscriptBackup({ transcriptText: "임시 대본", totalActiveSeconds: 60 });
    assert.ok(loadTranscriptBackup());
    clearTranscriptBackup();
    assert.equal(loadTranscriptBackup(), null);
  } finally {
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
  }
});

test("createSpeechController recovers from InvalidStateError on restart, backs off on network errors after speech, and stops after 5 initial network errors", async () => {
  const prevWindow = globalThis.window;
  let lastInstance = null;
  let startAttempts = 0;
  let throwOnNextStart = false;

  class MockSpeechRecognition {
    constructor() {
      this.lang = "";
      this.continuous = false;
      this.interimResults = false;
      lastInstance = this;
    }
    start() {
      startAttempts += 1;
      if (throwOnNextStart) {
        throwOnNextStart = false;
        const err = new Error("InvalidStateError");
        err.name = "InvalidStateError";
        throw err;
      }
      this.onstart?.();
    }
    stop() {}
    abort() {}
  }

  globalThis.window = { SpeechRecognition: MockSpeechRecognition };

  try {
    const statuses = [];
    const chunks = [];
    const logs = [];
    const speech = createSpeechController({
      onFinalChunk: (txt) => chunks.push(txt),
      onInterim: () => {},
      onStatusChange: (mode, text) => statuses.push({ mode, text }),
      onLog: (msg, level) => logs.push({ msg, level })
    });

    // 1) Initial 5 consecutive network errors without any prior speech -> stops auto-restart (non-Chrome webview)
    speech.setActive(true);
    speech.start();
    assert.equal(startAttempts, 1);

    for (let i = 1; i <= 5; i++) {
      lastInstance.onerror({ error: "network" });
    }
    assert.equal(statuses[statuses.length - 1].mode, "unsupported");
    assert.match(statuses[statuses.length - 1].text, /일반 Google Chrome 필요/);

    // 2) Active session with recognized speech -> survives >=3 network errors with warn badge and recovers on next result, plus survives InvalidStateError on onend restart
    speech.reset();
    statuses.length = 0;
    startAttempts = 0;

    speech.setActive(true);
    speech.start();
    assert.equal(startAttempts, 1);

    // Simulate recognized speech
    lastInstance.onresult({
      resultIndex: 0,
      results: [{ 0: { transcript: "첫 번째 문장" }, isFinal: true }]
    });
    assert.deepEqual(chunks, ["첫 번째 문장"]);

    // Simulate 1-minute Chrome cutoff where first rec.start() throws InvalidStateError
    throwOnNextStart = true;
    lastInstance.onend();
    await new Promise((r) => setTimeout(r, 900));
    assert.ok(startAttempts >= 3, `Expected retry after InvalidStateError, got startAttempts=${startAttempts}`);

    // Simulate 3 consecutive temporary Wi-Fi network errors during 1-hour session
    lastInstance.onerror({ error: "network" });
    lastInstance.onerror({ error: "network" });
    lastInstance.onerror({ error: "network" });
    assert.equal(statuses[statuses.length - 1].mode, "warn");
    assert.match(statuses[statuses.length - 1].text, /네트워크 재연결 중 \(3회\)/);

    // Speech resumes -> badge immediately recovers to active
    lastInstance.onresult({
      resultIndex: 0,
      results: [{ 0: { transcript: "두 번째 문장" }, isFinal: true }]
    });
    assert.equal(statuses[statuses.length - 1].mode, "active");
    assert.equal(statuses[statuses.length - 1].text, "실시간 한국어 받아적기 중");

    speech.stop(false, "대기");
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test("transcript lines are numbered for the model and aligned to recorded times", () => {
  const lines = splitTranscriptLines("  첫 줄 \n\n둘째 줄\n셋째 줄\n");
  assert.deepEqual(lines, ["첫 줄", "둘째 줄", "셋째 줄"]);
  assert.equal(numberTranscriptLines(lines), "[1] 첫 줄\n[2] 둘째 줄\n[3] 셋째 줄");

  // 사용자가 둘째 줄을 고친 경우: 고친 줄만 시각을 잃는다
  const timed = [
    { t: 3, text: "첫 줄" },
    { t: 9, text: "둘쨰 줄" },
    { t: 15, text: "셋째 줄" }
  ];
  assert.deepEqual(alignTranscriptTimes(lines, timed), [3, null, 15]);
  // 시각 기록이 없으면(붙여넣은 대본) 모두 null
  assert.deepEqual(alignTranscriptTimes(lines, []), [null, null, null]);
  // 구간 대본(뒷부분만)도 앞 기록을 건너뛰고 맞춘다
  assert.deepEqual(alignTranscriptTimes(["셋째 줄"], timed), [15]);
});

test("resolveUtterances turns model line ranges into countable chunks and fills unmarked lines", () => {
  const lines = ["이거 왜 나눴어요", "테스트하려고요 함수 단위로", "아 그렇구나", "점심 뭐 드셨어요"];
  const times = [0, 5, 12, 20];
  const resolved = resolveUtterances(
    [
      { from: 1, to: 1, speaker: "평가자", question: true, relation: "미션 관련" },
      { from: 2, to: 2, speaker: "피평가자", question: false, relation: "미션 관련" },
      { from: 4, to: 9, speaker: "평가자", question: "true", relation: "잡담" } // 범위 밖 줄 번호는 잘라냄
    ],
    lines,
    times
  );
  assert.equal(resolved.length, 4);
  assert.deepEqual(resolved.map((u) => u.speaker), ["평가자", "피평가자", "불명", "평가자"]);
  assert.deepEqual(resolved.map((u) => u.chars), [7, 12, 5, 7]); // 공백 제외 글자 수
  assert.deepEqual(resolved.map((u) => u.t), [0, 5, 12, 20]);
  assert.equal(resolved[3].isQuestion, true);
  assert.equal(resolved[2].relation, null);

  // 대본 줄이 없으면(음성만) 받아적기 text 길이를 쓴다
  const audioOnly = resolveUtterances([{ text: "안녕 하세요", speaker: "reviewer", relation: "off-topic" }], []);
  assert.deepEqual(audioOnly, [{ speaker: "평가자", isQuestion: false, relation: "잡담", chars: 5, t: null, firstLine: null }]);

  // 모델이 아무것도 표시하지 않으면 전부 불명 한 묶음
  const unmarked = resolveUtterances(undefined, ["가", "나"], [null, null]);
  assert.deepEqual(unmarked.map((u) => [u.speaker, u.chars]), [["불명", 2]]);
});

test("computeConversationMetrics counts share, questions, turns, longest run, and relation share", () => {
  const u = (speaker, chars, extra = {}) => ({ speaker, chars, isQuestion: false, relation: "미션 관련", t: null, ...extra });
  const metrics = computeConversationMetrics([
    u("평가자", 20, { isQuestion: true, t: 0 }),
    u("피평가자", 100, { t: 10 }),
    u("피평가자", 80, { t: 40, relation: "미션 밖 탐구" }),
    u("불명", 10, { t: 60, relation: null }),
    u("평가자", 30, { isQuestion: true, t: 70, relation: "잡담" }),
    u("피평가자", 60, { t: 80 })
  ]);

  assert.equal(metrics.totalChars, 300);
  assert.deepEqual(metrics.speakerChars, { 평가자: 50, 피평가자: 240, 불명: 10 });
  assert.equal(metrics.speakerShare.피평가자, 0.8);
  assert.deepEqual(metrics.questionCount, { 평가자: 2, 피평가자: 0, 불명: 0, total: 2 });
  // 평→피, (불명 건너뜀) 피→평, 평→피 = 3번
  assert.equal(metrics.turnCount, 3);
  assert.equal(metrics.longestRun.speaker, "피평가자");
  assert.equal(metrics.longestRun.chars, 180);
  assert.equal(metrics.longestRun.utteranceCount, 2);
  assert.equal(metrics.longestRun.startT, 10);
  assert.equal(metrics.longestRun.endT, 60); // 다음 묶음이 시작한 시각
  // 대화 성격은 표시 있는 글자(290자)만 기준
  assert.equal(metrics.relationLabeledChars, 290);
  assert.equal(metrics.relationChars["미션 관련"], 180);
  assert.ok(Math.abs(metrics.relationShare.잡담 - 30 / 290) < 1e-9);
  assert.equal(metrics.timeline.basis, "time");

  const empty = computeConversationMetrics([]);
  assert.equal(empty.utteranceCount, 0);
  assert.equal(empty.longestRun, null);
  assert.equal(empty.timeline.basis, "none");
});

test("buildTimeline uses seconds when most chunks are timed, otherwise falls back to order", () => {
  const timed = buildTimeline([
    { speaker: "평가자", chars: 10, relation: "미션 관련", t: 0 },
    { speaker: "피평가자", chars: 10, relation: "잡담", t: 30 },
    { speaker: "평가자", chars: 10, relation: "미션 관련", t: 60 }
  ]);
  assert.equal(timed.basis, "time");
  assert.equal(timed.durationSec, 90); // 마지막 묶음은 평균 간격(30초)만큼
  assert.deepEqual(timed.segments.map((s) => [s.start, s.width]), [[0, 1 / 3], [1 / 3, 1 / 3], [2 / 3, 1 / 3]]);
  assert.equal(timed.segments[1].relation, "잡담");

  const ordered = buildTimeline([
    { speaker: "평가자", chars: 30, relation: "미션 관련", t: null },
    { speaker: "피평가자", chars: 10, relation: "잡담", t: null }
  ]);
  assert.equal(ordered.basis, "order");
  assert.deepEqual(ordered.segments.map((s) => [s.start, s.width]), [[0, 0.75], [0.75, 0.25]]);
});

test("swapUtteranceSpeakers and normalizeConversationPoints", () => {
  assert.deepEqual(
    swapUtteranceSpeakers([{ speaker: "평가자" }, { speaker: "피평가자" }, { speaker: "불명" }]).map((x) => x.speaker),
    ["피평가자", "평가자", "불명"]
  );

  const points = normalizeConversationPoints([
    { speaker: "피평가자", topic: "상태 분리", kind: "설명", quote: "“화면과 데이터는 따로 살아요”", relation: "미션 관련", summary: "상태를 나눈 이유" },
    { speaker: "공통", category: "개선제안/놓친점", summary: "옛 형식 포인트" },
    { speaker: "평가자", summary: "" } // 내용 없으면 버림
  ]);
  assert.equal(points.length, 2);
  assert.equal(points[0].quote, "화면과 데이터는 따로 살아요");
  assert.equal(points[0].relation, "미션 관련");
  assert.equal(points[1].kind, "개선");
  assert.equal(points[1].speaker, "공통");
  assert.ok(points.every((p) => p.checked === true));
});

test("mergeChecklistCoverage matches by text or order and leaves unknowns as null", () => {
  const merged = mergeChecklistCoverage(
    ["예외 처리 이유", "README 구성", "테스트"],
    [
      { item: "README  구성", covered: true, evidence: "실행 명령 위치" },
      { item: "예외 처리 이유", covered: "false", evidence: "" }
    ]
  );
  assert.deepEqual(merged, [
    { item: "예외 처리 이유", covered: false, evidence: "" },
    { item: "README 구성", covered: true, evidence: "실행 명령 위치" },
    { item: "테스트", covered: null, evidence: "" }
  ]);
  assert.deepEqual(mergeChecklistCoverage([], [{ item: "x", covered: true }]), []);
});

test("transcript backup keeps timed lines and checklist, and still reads old backups", () => {
  const store = new Map();
  const prevLocalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };
  try {
    saveTranscriptBackup({
      transcriptText: "첫 줄\n둘째 줄",
      timedLines: [{ t: 1.23, text: "첫 줄" }, { t: "x", text: "버려짐" }, { t: 4, text: "둘째 줄" }],
      checklistText: "예외 처리"
    });
    const loaded = loadTranscriptBackup();
    assert.deepEqual(loaded.timedLines, [{ t: 1.2, text: "첫 줄" }, { t: 4, text: "둘째 줄" }]);
    assert.equal(loaded.checklistText, "예외 처리");

    // 이전 형식(시각·체크 항목 없음)
    store.set("peer_feedback_transcript_backup_v1", JSON.stringify({ transcriptText: "옛 대본", totalActiveSeconds: 30 }));
    const old = loadTranscriptBackup();
    assert.equal(old.transcriptText, "옛 대본");
    assert.deepEqual(old.timedLines, []);
    assert.equal(old.checklistText, "");
  } finally {
    clearTranscriptBackup();
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
  }
});

test("createSpeechController reports elapsed seconds with each finalized result", () => {
  const prevWindow = globalThis.window;
  let instance = null;
  class MockSpeechRecognition {
    constructor() { instance = this; }
    start() { this.onstart?.(); }
    stop() {}
    abort() {}
  }
  globalThis.window = { SpeechRecognition: MockSpeechRecognition };
  try {
    let elapsed = 42;
    const finals = [];
    const speech = createSpeechController({
      getElapsedSeconds: () => elapsed,
      onFinalChunk: (txt, meta) => finals.push({ txt, t: meta.elapsedSec })
    });
    speech.setActive(true);
    speech.start();
    instance.onresult({ resultIndex: 0, results: [{ 0: { transcript: "하나" }, isFinal: true }] });
    elapsed = 50;
    instance.onresult({ resultIndex: 0, results: [{ 0: { transcript: "둘 중간" }, isFinal: false }] });
    speech.stop(true); // 남은 중간 결과도 시각과 함께 확정
    assert.deepEqual(finals, [{ txt: "하나", t: 42 }, { txt: "둘 중간", t: 50 }]);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test("judgeAudioProbe compares prompt_tokens with and without audio", () => {
  assert.equal(judgeAudioProbe({ controlTokens: 40, audioTokens: 104, audioSeconds: 2 }).verdict, "delivered");
  const dropped = judgeAudioProbe({ controlTokens: 40, audioTokens: 41, audioSeconds: 2 });
  assert.equal(dropped.verdict, "dropped");
  assert.equal(dropped.diff, 1);
  assert.equal(dropped.expected, 64);
  assert.equal(judgeAudioProbe({ controlTokens: 40, audioTokens: undefined }).verdict, "inconclusive");
  assert.equal(judgeAudioProbe({ controlTokens: 0, audioTokens: 0 }).verdict, "inconclusive");
});

function makeAudioProbeFetch({ controlUsage, audioUsage }) {
  const seen = { control: 0, audio: 0, text: 0 };
  const fetchImpl = async (url, init) => {
    if (url === "/api/health") return makeJsonResponse(200, { ok: true, proxy: true, runtime: "node" });
    if (url === "/api/proxy/v1/models") return makeJsonResponse(200, { data: [{ id: "gemini-3-flash" }] });
    if (url === "/api/proxy/v1/chat/completions") {
      const body = JSON.parse(init.body);
      const userMsg = body.messages.find((m) => m.role === "user");
      if (Array.isArray(userMsg.content)) {
        seen.audio += 1;
        assert.equal(userMsg.content[1].type, "input_audio");
        // 2초 16kHz 16bit WAV → base64 약 85KB (무음 0.4초 프로브보다 큼)
        assert.ok(userMsg.content[1].input_audio.data.length > 80000);
        return makeJsonResponse(200, { choices: [{ message: { content: "삐" } }], ...(audioUsage ? { usage: audioUsage } : {}) });
      }
      if (body.response_format || /JSON/.test(userMsg.content)) {
        seen.text += 1;
        return makeJsonResponse(200, { choices: [{ message: { content: '{"ok":true}' } }] });
      }
      seen.control += 1;
      assert.equal(body.temperature, 0);
      return makeJsonResponse(200, { choices: [{ message: { content: "없음" } }], ...(controlUsage ? { usage: controlUsage } : {}) });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
  return { fetchImpl, seen };
}

test("runGatewayDiagnostics marks audio supported only when audio adds prompt tokens", async () => {
  resetGatewayFeatureCache();
  const { fetchImpl, seen } = makeAudioProbeFetch({
    controlUsage: { prompt_tokens: 38 },
    audioUsage: { prompt_tokens: 102 }
  });
  await withStubbedGlobals({ withLocalhostWindow: true, fetchImpl }, async () => {
    const diag = await runGatewayDiagnostics({ baseUrl: "https://gw-probe1.example.com", apiKey: "sk-test-key", includeAudioProbe: true });
    assert.equal(diag.status, "audio_supported");
    assert.equal(diag.audioProbe.diff, 64);
    assert.match(diag.detail, /38토큰 → 음성 2초 포함 102토큰/);
    assert.deepEqual(seen, { control: 1, audio: 1, text: 0 });
  });
});

test("runGatewayDiagnostics reports silently dropped audio as unsupported (HTTP 200 but no token increase)", async () => {
  resetGatewayFeatureCache();
  const { fetchImpl, seen } = makeAudioProbeFetch({
    controlUsage: { prompt_tokens: 38 },
    audioUsage: { prompt_tokens: 39 }
  });
  await withStubbedGlobals({ withLocalhostWindow: true, fetchImpl }, async () => {
    const diag = await runGatewayDiagnostics({ baseUrl: "https://gw-probe2.example.com", apiKey: "sk-test-key", includeAudioProbe: true });
    assert.equal(diag.status, "audio_unsupported");
    assert.equal(diag.audioDropped, true);
    assert.match(diag.message, /전달되지 않음/);
    assert.equal(diag.textProbeOk, true);
    assert.deepEqual(seen, { control: 1, audio: 1, text: 1 });
  });
});

test("runGatewayDiagnostics withholds a verdict when the gateway returns no usage", async () => {
  resetGatewayFeatureCache();
  const { fetchImpl } = makeAudioProbeFetch({ controlUsage: null, audioUsage: null });
  await withStubbedGlobals({ withLocalhostWindow: true, fetchImpl }, async () => {
    const diag = await runGatewayDiagnostics({ baseUrl: "https://gw-probe3.example.com", apiKey: "sk-test-key", includeAudioProbe: true });
    assert.equal(diag.status, "audio_inconclusive");
    assert.match(diag.message, /판정 보류/);
    assert.match(diag.nextAction, /tools\/audio-probe\.mjs/);
  });
});

// 녹음 전송 경로: 음성 지원 여부를 모를 때 실제 녹음보다 먼저 토큰 비교 점검을 한다.
function makeSendFetch({ probeAudioTokens, probeControlTokens = 38, withUsage = true }) {
  const log = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const userMsg = body.messages.find((m) => m.role === "user");
    const hasAudio = Array.isArray(userMsg.content);
    const text = hasAudio ? userMsg.content[0].text : userMsg.content;
    const isProbe = /첨부된 오디오에 들리는 소리/.test(text);
    log.push(`${isProbe ? "probe" : "main"}:${hasAudio ? "audio" : "text"}`);
    const usage = withUsage ? { usage: { prompt_tokens: isProbe ? (hasAudio ? probeAudioTokens : probeControlTokens) : 900 } } : {};
    return makeJsonResponse(200, { choices: [{ message: { content: isProbe ? "없음" : `{"from":"${hasAudio ? "audio" : "transcript"}"}` } }], ...usage });
  };
  return { fetchImpl, log };
}

function sendArgs(overrides = {}) {
  const detected = [];
  const logs = [];
  return {
    detected,
    logs,
    args: {
      blob: new Blob([new Uint8Array(4096)], { type: "audio/wav" }),
      rawMime: "audio/wav",
      promptAudio: { system: "규칙", user: "음성 분석 자료" },
      promptTranscript: { system: "규칙", user: "대본 분석 자료" },
      label: "single_1",
      transcriptText: "[1] 대본 한 줄",
      uploadMode: "hybrid_auto",
      gatewayAudioSupport: "unknown",
      keyProtocolScope: "openai_ok",
      selectedModel: "gemini-3-flash",
      customModel: "",
      syncedModels: [],
      baseUrl: "https://gw-send.example.com",
      apiKey: "sk-test-key",
      localProxyAvailable: false,
      onLog: (msg, level) => logs.push({ msg, level }),
      onAudioSupportDetected: (s) => detected.push(s),
      ...overrides
    }
  };
}

test("recording path falls back to the transcript when the gateway silently drops audio", async () => {
  resetGatewayFeatureCache();
  const { fetchImpl, log } = makeSendFetch({ probeAudioTokens: 39 });
  await withStubbedGlobals({ withLocalhostWindow: true, fetchImpl }, async () => {
    const { args, detected } = sendArgs();
    const res = await sendAudioOrTranscriptAndDispose(args);
    assert.equal(res.text, '{"from":"transcript"}');
    assert.deepEqual(detected, ["unsupported"]);
    assert.deepEqual(log, ["probe:text", "probe:audio", "main:text"]); // 실제 녹음은 보내지 않음
  });
});

test("recording path marks audio supported only after the token check passes", async () => {
  resetGatewayFeatureCache();
  const { fetchImpl, log } = makeSendFetch({ probeAudioTokens: 102 });
  await withStubbedGlobals({ withLocalhostWindow: true, fetchImpl }, async () => {
    const { args, detected } = sendArgs();
    const res = await sendAudioOrTranscriptAndDispose(args);
    assert.equal(res.text, '{"from":"audio"}');
    assert.deepEqual(detected, ["supported"]);
    assert.deepEqual(log, ["probe:text", "probe:audio", "main:audio"]);

    // 이미 확인된 뒤(supported)에는 다시 점검하지 않는다
    log.length = 0;
    const again = sendArgs({ gatewayAudioSupport: "supported" });
    await sendAudioOrTranscriptAndDispose(again.args);
    assert.deepEqual(log, ["main:audio"]);
  });
});

test("audio-only mode refuses to analyze when audio is dropped and there is no transcript", async () => {
  resetGatewayFeatureCache();
  const { fetchImpl, log } = makeSendFetch({ probeAudioTokens: 38 });
  await withStubbedGlobals({ withLocalhostWindow: true, fetchImpl }, async () => {
    const { args, detected } = sendArgs({ uploadMode: "audio_only_force", transcriptText: "" });
    await assert.rejects(() => sendAudioOrTranscriptAndDispose(args), /모델까지 전달하지 않아/);
    assert.deepEqual(detected, ["unsupported"]);
    assert.deepEqual(log, ["probe:text", "probe:audio"]);
  });
});

test("without usage info the recording is still sent after one check, but never marked supported", async () => {
  resetGatewayFeatureCache();
  const { fetchImpl, log } = makeSendFetch({ withUsage: false });
  await withStubbedGlobals({ withLocalhostWindow: true, fetchImpl }, async () => {
    const first = sendArgs();
    const res = await sendAudioOrTranscriptAndDispose(first.args);
    assert.equal(res.text, '{"from":"audio"}');
    assert.deepEqual(first.detected, []);
    assert.ok(first.logs.some((l) => /확인하지 못했습니다/.test(l.msg)));

    // 같은 게이트웨이·모델은 판정 보류를 기억해 구간마다 다시 점검하지 않는다
    log.length = 0;
    const second = sendArgs();
    await sendAudioOrTranscriptAndDispose(second.args);
    assert.deepEqual(log, ["main:audio"]);
  });
});

test("buildWebLlmPrompt makes one paste-ready message with context, rules, answer format and material", () => {
  const msg = buildWebLlmPrompt({
    memo: "캐시 미션 · 지우",
    checklistItems: ["만료 시점 묻기"],
    tone: "plain_bullets",
    length: "short",
    numberedTranscript: "[1] (00:05) 만료는 언제 확인하셨어요\n[2] 읽을 때 확인했어요"
  });
  assert.equal(typeof msg, "string");
  assert.match(msg, /대면 동료평가 대화/);
  assert.match(msg, /화자 표시가 없습니다/);
  assert.match(msg, /담백한 개조식/);
  assert.match(msg, /약 300자/);
  assert.match(msg, /대화 돌아보기/);
  assert.match(msg, /체크 항목마다 "다룸"/);
  assert.match(msg, /text 코드 블록/);
  // 웹 채팅용이라 JSON 출력 지시나 내부 키 이름이 없어야 한다
  assert.doesNotMatch(msg, /JSON/);
  assert.doesNotMatch(msg, /reviewerToRevieweeDraft|revieweeToReviewerDraft/);
  // 자료는 규칙 뒤, 맨 아래에 온다
  assert.ok(msg.indexOf("[답변 형식]") < msg.indexOf("[메모]"));
  assert.ok(msg.trimEnd().endsWith("[2] 읽을 때 확인했어요"));
  assert.match(msg, /- 만료 시점 묻기/);

  const noChecklist = buildWebLlmPrompt({ numberedTranscript: "[1] 안녕하세요" });
  assert.doesNotMatch(noChecklist, /체크 항목마다/);
  assert.match(noChecklist, /다정한 대화체/);
});

// ── 화자 라벨 대본 인식 · 키 없이 계산하는 대화 돌아보기 · 녹음 보관 ──

const FORMAT_A_SAMPLE = `36:35 - 36:41
Speaker 2
챗봇 클라우드 말고 스킬이로 관련해서 따로 어떤 AI를 쓰시는 게 있으실까요?
36:41 - 36:42
Speaker 1
어떤 거예요?`;

test("parseClock and formatClock read m:ss, mm:ss, h:mm:ss", () => {
  assert.equal(parseClock("5:07"), 307);
  assert.equal(parseClock("35:44"), 2144);
  assert.equal(parseClock("1:02:03"), 3723);
  assert.equal(parseClock("1:75"), null);
  assert.equal(parseClock("abc"), null);
  assert.equal(formatClock(2144), "35:44");
  assert.equal(formatClock(3723), "1:02:03");
});

test("format A (Transcribe three-line blocks) becomes one labeled line per utterance", () => {
  const long = "아주 긴 발언 ".repeat(200).trim();
  const parsed = parseLabeledTranscript(`${FORMAT_A_SAMPLE}\n36:43 - 37:30\nSpeaker 2\n${long}\n이어지는 줄`);
  assert.equal(parsed.format, "A");
  assert.deepEqual(parsed.speakers, ["화자2", "화자1"]);
  assert.equal(parsed.entries.length, 3);
  assert.deepEqual(
    parsed.entries.slice(0, 2).map((e) => [e.speaker, e.start, e.end]),
    [["화자2", 2195, 2201], ["화자1", 2201, 2202]]
  );
  assert.equal(parsed.entries[2].text, `${long} 이어지는 줄`);
  assert.equal(
    parsed.normalizedText.split("\n").slice(0, 2).join("\n"),
    "[36:35–36:41] 화자2: 챗봇 클라우드 말고 스킬이로 관련해서 따로 어떤 AI를 쓰시는 게 있으실까요?\n[36:41–36:42] 화자1: 어떤 거예요?"
  );

  // 정리된 대본을 다시 읽어도 같은 내용이 나온다(편집 후 재인식).
  const again = parseLabeledTranscript(parsed.normalizedText);
  assert.deepEqual(
    again.entries.map((e) => [e.speaker, e.start, e.end, e.text]),
    parsed.entries.map((e) => [e.speaker, e.start, e.end, e.text])
  );
});

test("format B (Hydrogen list) reads start times and free role names, skipping decoration lines", () => {
  const parsed = parseLabeledTranscript(`### 동료평가 대화
---
* **[00:28] 발표자:** 오늘은 캐시 구조를 설명드릴게요.
* **[01:05] 질문자:** 만료는 언제 확인하나요?
*(박수)*
* **[01:20] 발표자:** 읽을 때 확인합니다.
이어서 말하면 이렇습니다.`);
  assert.equal(parsed.format, "B");
  assert.deepEqual(parsed.speakers, ["발표자", "질문자"]);
  assert.deepEqual(parsed.entries.map((e) => e.start), [28, 65, 80]);
  assert.ok(parsed.entries.every((e) => e.end === null));
  assert.equal(parsed.entries[2].text, "읽을 때 확인합니다. 이어서 말하면 이렇습니다.");
  assert.equal(parsed.normalizedText.split("\n")[1], "[01:05] 질문자: 만료는 언제 확인하나요?");
});

test("format C one-line labels, with or without [mm:ss]", () => {
  const plain = parseLabeledTranscript("Speaker 1: 왜 이렇게 나눴어요?\n화자2: 테스트하기 쉬워서요.\nSpeaker 1: 그렇군요");
  assert.equal(plain.format, "C");
  assert.deepEqual(plain.speakers, ["화자1", "화자2"]);
  assert.equal(plain.hasTimes, false);
  assert.equal(plain.normalizedText, "화자1: 왜 이렇게 나눴어요?\n화자2: 테스트하기 쉬워서요.\n화자1: 그렇군요");

  const timed = parseLabeledTranscript("[00:05] 지우: 시작할게요\n[1:02:03] 민준: 마지막 질문 있나요?");
  assert.deepEqual(timed.entries.map((e) => [e.speaker, e.start]), [["지우", 5], ["민준", 3723]]);

  // 라벨 없는 Chrome 받아적기는 알아보지 않는다.
  assert.equal(parseLabeledTranscript("오늘 캐시 이야기를 했고\n읽을 때 만료를 확인한다고 했다"), null);
  assert.equal(parseLabeledTranscript(""), null);
});

test("time anomalies are kept and marked, and left out only of time-based metrics", () => {
  const parsed = parseLabeledTranscript(`33:00 - 33:10
Speaker 1
설명해 주실래요?
33:19 - 16:46
Speaker 2
끝이 시작보다 이른 줄입니다
33:20 - 33:40
Speaker 2
네 이렇게 했습니다
33:05 - 33:08
Speaker 1
거꾸로 간 줄이에요?`);
  assert.equal(parsed.entries.length, 4);
  assert.deepEqual(parsed.entries.map((e) => Boolean(e.timeIssue)), [false, true, false, true]);
  assert.equal(parsed.timeIssueCount, 2);

  const m = computeDialogueMetrics(parsed.entries, { 화자1: "평가자", 화자2: "피평가자" });
  // 말한 시간: 화자1 10초(거꾸로 간 줄 제외), 화자2 20초(끝이 이른 줄 제외)
  assert.equal(m.balance.seconds.화자1, 10);
  assert.equal(m.balance.seconds.화자2, 20);
  // 글자 수·질문에는 시각 이상 줄도 들어간다
  assert.equal(m.questions.화자1.count, 2);
  assert.ok(m.balance.chars.화자2 > "네이렇게했습니다".length);
  assert.equal(m.timeIssueCount, 2);
});

test("one previous line that jumps ahead is the one marked, not every line after it", () => {
  const parsed = parseLabeledTranscript("[00:10] 화자1: 가\n[50:00] 화자2: 나\n[00:20] 화자1: 다\n[00:30] 화자2: 라");
  assert.deepEqual(parsed.entries.map((e) => Boolean(e.timeIssue)), [false, true, false, false]);
});

test("guessSpeakerRoles: two speakers by questions, three or more adds reviewee by talk time and '그 외'", () => {
  const two = parseLabeledTranscript(`${FORMAT_A_SAMPLE}\n36:43 - 37:10\nSpeaker 1\n저는 따로 쓰는 건 없고 문서만 봐요\n37:11 - 37:15\nSpeaker 2\n그럼 테스트는 어떻게 하셨어요?`);
  assert.deepEqual(guessSpeakerRoles(two.entries), { 화자2: "평가자", 화자1: "피평가자" });
  // 질문 수가 같으면 덜 말한 쪽을 평가자로 본다(원본 예시는 둘 다 질문 1번, 화자1이 더 짧게 말함).
  assert.deepEqual(guessSpeakerRoles(parseLabeledTranscript(FORMAT_A_SAMPLE).entries), { 화자2: "피평가자", 화자1: "평가자" });
  assert.deepEqual(swapSpeakerRoles({ 화자2: "평가자", 화자1: "피평가자", 화자3: "그 외" }), {
    화자2: "피평가자",
    화자1: "평가자",
    화자3: "그 외"
  });

  const three = parseLabeledTranscript(`00:00 - 00:05
Speaker 1
왜 그렇게 했어요? 테스트는요?
00:06 - 01:00
Speaker 2
캐시를 먼저 읽고 없으면 DB를 읽도록 했습니다
01:01 - 01:10
Speaker 3
저도 하나 궁금한데 로그는요?
01:11 - 01:30
Speaker 2
로그는 파일로 남겼어요
01:31 - 01:35
Speaker 4
좋네요`);
  const roles = guessSpeakerRoles(three.entries);
  assert.deepEqual(roles, { 화자1: "평가자", 화자2: "피평가자", 화자3: "그 외", 화자4: "그 외" });

  const m = computeDialogueMetrics(three.entries, roles);
  assert.deepEqual(m.speakers, ["화자1", "화자2", "화자3", "화자4"]);
  assert.equal(m.basis, "time");
  const report = buildDialogueReport(m);
  assert.deepEqual(report.map((g) => g.title), ["대화 균형", "경청·대화 예절", "설명력", "질문력"]);
  assert.ok(report[0].rows[0].value.includes("화자4"));
  assert.deepEqual([...new Set(m.timeline.segments.map((s) => s.speaker))].sort(), ["그 외", "평가자", "피평가자"]);
});

test("computeDialogueMetrics: time-based balance, gaps, overlaps, monologues, rate, fillers and answers", () => {
  const parsed = parseLabeledTranscript(`00:00 - 00:10
Speaker 1
음 그 구조는 왜 그렇게 하셨어요?
00:12 - 00:52
Speaker 2
이제 약간 캐시를 먼저 보고 그 다음에 디비를 보는 식으로 했어요
00:50 - 00:55
Speaker 1
테스트는요?
00:56 - 01:16
Speaker 2
단위 테스트만 했습니다`);
  const m = computeDialogueMetrics(parsed.entries, { 화자1: "평가자", 화자2: "피평가자" });
  assert.equal(m.basis, "time");
  assert.equal(m.balance.seconds.화자1, 15);
  assert.equal(m.balance.seconds.화자2, 60);
  assert.equal(Math.round(m.balance.share.화자2 * 100), 80);

  // 응답 간격: 화자2는 10→12(2초), 55→56(1초). 화자1은 화자2가 끝나기 전(50 < 52)에 시작 → 겹침 1번
  assert.equal(m.listening.available, true);
  assert.equal(m.listening.responseGap.화자2.count, 2);
  assert.equal(m.listening.responseGap.화자2.avgSec, 1.5);
  assert.equal(m.listening.overlaps.화자1, 1);
  assert.equal(m.listening.overlaps.화자2, 0);

  assert.equal(m.explaining.화자2.monologueCount, 1); // 40초 발언
  assert.equal(m.explaining.화자1.monologueCount, 0);
  assert.ok(m.explaining.화자1.charsPerSecond > 0);
  assert.deepEqual(m.explaining.화자1.topFillers.map(([w]) => w).sort(), ["그", "음"]);
  assert.equal(m.explaining.화자2.fillerTotal, 3); // 이제, 약간, 그

  assert.equal(m.questions.화자1.count, 2);
  assert.equal(m.questions.화자1.answered, 2);
  assert.equal(m.questions.화자1.avgAnswerSeconds, 30);

  const rows = buildDialogueReport(m).flatMap((g) => g.rows);
  assert.ok(rows.every((r) => !r.unavailable));
  assert.ok(rows[0].name.includes("시간 기준"));
});

test("without times, time-only metrics say '시각 없음' and the rest count characters", () => {
  const parsed = parseLabeledTranscript("화자1: 왜 그렇게 했어요?\n화자2: 이제 설명드리면 이렇습니다\n화자1: 그렇군요\n화자2: 네");
  const m = computeDialogueMetrics(parsed.entries);
  assert.equal(m.basis, "chars");
  assert.equal(m.listening.available, false);
  assert.equal(m.explaining.화자1.charsPerSecond, null);
  assert.equal(m.timeline.basis, "order");

  const rows = buildDialogueReport(m).flatMap((g) => g.rows);
  const unavailable = rows.filter((r) => r.unavailable).map((r) => r.name);
  assert.deepEqual(unavailable, ["응답 간격", "겹침·끼어들기", "30초 넘게 이어진 발언", "말 속도"]);
  assert.ok(rows.filter((r) => r.unavailable).every((r) => r.value === "시각 없음"));
  assert.ok(rows[0].name.includes("글자 수 기준"));

  // 시작 시각만 있는 목록형은 비중은 시간 기준이지만, 끝 시각이 없어 응답 간격·겹침은 계산하지 않는다.
  const listOnly = parseLabeledTranscript("[00:00] 가: 질문 있어요?\n[00:10] 나: 네 답합니다\n[00:40] 가: 좋아요\n[00:45] 나: 끝");
  const lm = computeDialogueMetrics(listOnly.entries);
  assert.equal(lm.listening.available, false);
});

test("buildLabeledUtterances maps label roles and keeps the model's relation by line", () => {
  const parsed = parseLabeledTranscript("화자1: 왜요?\n화자2: 이렇게 했어요\n화자3: 저도요");
  const list = buildLabeledUtterances(parsed.entries, { 화자1: "평가자", 화자2: "피평가자", 화자3: "그 외" }, [
    { from: 1, to: 2, relation: "미션 관련", speaker: "피평가자" }
  ]);
  assert.deepEqual(list.map((u) => [u.speaker, u.isQuestion, u.relation]), [
    ["평가자", true, "미션 관련"],
    ["피평가자", false, "미션 관련"],
    ["불명", false, null]
  ]);
});

test("labeled transcripts tell the model (and the web LLM message) to trust labels and only pick roles", () => {
  const roles = { 화자1: "평가자", 화자2: "피평가자" };
  const full = buildFullAnalysisPrompt({ numberedTranscript: "[1] [00:01–00:03] 화자1: 왜요?", labeledRoles: roles });
  assert.match(full.system, /화자 라벨은 녹음에서 화자를 구분해 붙인 것이라 믿을 수 있습니다/);
  assert.doesNotMatch(full.system, /화자는 문맥으로 추정합니다/);
  assert.match(full.user, /\[역할 지정 — 화자 라벨별\]\n- 화자1: 평가자\n- 화자2: 피평가자/);

  const plain = buildFullAnalysisPrompt({ numberedTranscript: "[1] 왜요?" });
  assert.match(plain.system, /화자는 문맥으로 추정합니다/);
  assert.doesNotMatch(plain.user, /역할 지정/);

  const web = buildWebLlmPrompt({ numberedTranscript: "[1] 화자1: 왜요?", labeledRoles: roles });
  assert.match(web, /화자를 다시 추정하지 말고/);
  assert.match(web, /1\. 역할 확인/);
  assert.match(web, /화자 라벨 기준으로 센 근사치/);
  assert.doesNotMatch(web, /1\. 화자 추정/);
});

test("kept recording chunks are grouped per recording and named by start time", () => {
  const list = summarizeKeptChunks([
    { recId: "a", seq: 0, mime: "audio/webm;codecs=opus", size: 100, startedAt: 1000, elapsedSec: 5 },
    { recId: "a", seq: 1, mime: "audio/webm;codecs=opus", size: 50, startedAt: 1000, elapsedSec: 10 },
    { recId: "b", seq: 0, mime: "audio/mp4", size: 10, startedAt: 2000, elapsedSec: 5 }
  ]);
  assert.deepEqual(list.map((r) => [r.recId, r.size, r.chunkCount, r.durationSec]), [["b", 10, 1, 5], ["a", 150, 2, 10]]);

  const startedAt = new Date(2026, 11, 5, 14, 3).getTime();
  assert.equal(recordingFileName(startedAt, "audio/webm;codecs=opus"), "peer-feedback_2026-12-05_14-03.webm");
  assert.equal(recordingFileName(startedAt, "audio/mp4"), "peer-feedback_2026-12-05_14-03.m4a");
});

// ── QR로 키 받기 ──

function makeFakeStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

test("key QR payload round-trips and rejects other QR codes", () => {
  const payload = buildKeyQrPayload({ baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: "AIza-test-0000" });
  assert.deepEqual(parseKeyQrPayload(payload), {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKey: "AIza-test-0000"
  });
  assert.equal(parseKeyQrPayload("https://example.com"), null); // 일반 웹 주소 QR
  assert.equal(parseKeyQrPayload(JSON.stringify({ base: "https://example.com", key: "k" })), null); // 표식 없음
  assert.equal(parseKeyQrPayload(JSON.stringify({ t: "pfkey1", base: "http://example.com", key: "k" })), null); // https 아님
  assert.equal(parseKeyQrPayload(JSON.stringify({ t: "pfkey1", base: "https://example.com", key: "a b" })), null);
  assert.throws(() => buildKeyQrPayload({ baseUrl: "", apiKey: "k" }));
});

test("QR key session stores only in the given storage and expires after idle time", () => {
  let clock = 1_000_000;
  const storage = makeFakeStorage();
  const session = createQrKeySession({ storage, now: () => clock, idleMs: 30 * 60 * 1000 });

  session.save({ baseUrl: "https://api.example.com", apiKey: "sk-test" });
  assert.equal(storage.map.size, 1);
  assert.ok(storage.map.has(QR_KEY_SESSION_STORAGE));
  assert.equal(session.load().apiKey, "sk-test");

  // 29분 뒤 사용 → 만료 시각이 다시 30분 뒤로 밀린다
  clock += 29 * 60 * 1000;
  assert.equal(session.touch().apiKey, "sk-test");
  assert.equal(session.remainingMs(), 30 * 60 * 1000);

  // 그 뒤 30분 동안 쓰지 않으면 지운다
  clock += 30 * 60 * 1000;
  assert.equal(session.load(), null);
  assert.equal(storage.map.size, 0);
  assert.equal(session.touch(), null);
  assert.equal(session.remainingMs(), 0);
});

test("QR key session clear() removes the key immediately and tolerates broken records", () => {
  const storage = makeFakeStorage();
  const session = createQrKeySession({ storage, now: () => 5 });
  session.save({ baseUrl: "https://api.example.com", apiKey: "sk-test" });
  session.clear();
  assert.equal(storage.map.size, 0);
  assert.equal(session.load(), null);

  storage.setItem(QR_KEY_SESSION_STORAGE, "{깨진 기록");
  assert.equal(session.load(), null);
});

test("QR key session module never touches localStorage", () => {
  const hadLocal = Object.prototype.hasOwnProperty.call(globalThis, "localStorage");
  const prevLocal = globalThis.localStorage;
  const local = makeFakeStorage();
  globalThis.localStorage = local;
  try {
    const session = createQrKeySession({ storage: makeFakeStorage() });
    session.save({ baseUrl: "https://api.example.com", apiKey: "sk-test" });
    session.touch();
    session.clear();
    assert.equal(local.map.size, 0);
  } finally {
    if (hadLocal) globalThis.localStorage = prevLocal;
    else delete globalThis.localStorage;
  }
});

test("Gemini OpenAI-compatible base URL is normalized and paths drop the extra /v1", () => {
  const gemini = "https://generativelanguage.googleapis.com/v1beta/openai";
  assert.equal(normalizeGatewayBaseUrl("generativelanguage.googleapis.com"), gemini);
  assert.equal(normalizeGatewayBaseUrl(`${gemini}/`), gemini);
  assert.equal(normalizeGatewayBaseUrl(`${gemini}/chat/completions`), gemini);
  assert.equal(resolveGatewayPath(gemini, "/v1/chat/completions"), "/chat/completions");
  assert.equal(resolveGatewayPath("https://api.openai.com", "/v1/models"), "/v1/models");

  const direct = buildGatewayFetchRequest({ path: "/v1/chat/completions", baseUrl: gemini, localProxyAvailable: false });
  assert.equal(direct.url, `${gemini}/chat/completions`);
});

test("synced models are tried before the static catalog and legacy OpenAI models are filtered", () => {
  const pool = buildModelCandidates({ selectedModel: "auto", syncedModels: ["gemini-3-flash-preview"] });
  assert.equal(pool[0], "gemini-3-flash-preview");
  assert.equal(isGatewayChatModelAllowed("babbage-002"), false);
  assert.equal(isGatewayChatModelAllowed("davinci-002"), false);
  assert.equal(isGatewayChatModelAllowed("gpt-4o-mini-transcribe"), false);
});

test("runGatewayDiagnostics in direct mode calls the provider without the local proxy", async () => {
  resetGatewayFeatureCache();
  const gemini = "https://generativelanguage.googleapis.com/v1beta/openai";
  const calls = [];
  await withStubbedGlobals(
    {
      fetchImpl: async (url) => {
        calls.push(url);
        if (url === `${gemini}/models`) {
          return makeJsonResponse(200, { data: [{ id: "models/gemini-3-flash-preview" }] });
        }
        if (url === `${gemini}/chat/completions`) {
          return makeJsonResponse(200, { choices: [{ message: { content: '{"ok":true}' } }] });
        }
        throw new Error(`unexpected ${url}`);
      }
    },
    async () => {
      const result = await runGatewayDiagnostics({ baseUrl: gemini, apiKey: "test-key", directMode: true });
      assert.equal(result.status, "text_ready");
      assert.equal(result.runtime, "direct");
      assert.equal(result.textProbeModel, "gemini-3-flash-preview");
      assert.match(result.detail, /브라우저 직접 호출/);
    }
  );
  assert.equal(calls.some((u) => u.startsWith("/api/")), false);
});
