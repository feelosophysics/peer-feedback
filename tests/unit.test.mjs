import test from "node:test";
import assert from "node:assert/strict";

import {
  escapeHtml,
  extractGatewayUrlParam,
  formatBytes,
  formatDuration,
  formatMMSS,
  isGatewayChatModelAllowed,
  isNetworkOrCorsError,
  isOpenAiProtocolDisallowedError,
  normalizeAudioMimeType,
  normalizeGatewayBaseUrl,
  parseGeminiVersion,
  parseModelJson,
  sanitizeDraftText,
  sortAllowedGatewayModels
} from "../src/utils.js";
import {
  buildFullAnalysisPrompt,
  buildRefinePrompt,
  buildWebLlmPrompt
} from "../src/prompts.js";
import {
  buildChatMessages,
  buildGatewayFetchRequest,
  buildModelCandidates,
  callGatewayOpenAiEndpoint,
  callLLMWithFallback,
  formatCorsOrNetworkMessage,
  isJsonModeUnsupportedCached,
  resetGatewayFeatureCache,
  resolveGatewayPath,
  runGatewayDiagnostics
} from "../src/provider-openai.js";
import {
  QR_KEY_SESSION_STORAGE,
  buildKeyQrPayload,
  createQrKeySession,
  parseKeyQrPayload
} from "../src/qr-key.js";
import { groupKeptSegments, recordingFileName, summarizeKeptChunks } from "../src/storage.js";
import { formatClock, parseClock, parseLabeledTranscript } from "../src/transcript.js";
import { createSpeechController } from "../src/speech.js";
import { buildTimeline, normalizeConversationPoints, numberTranscriptLines, splitTranscriptLines } from "../src/metrics.js";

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
  assert.equal(normalizeAudioMimeType("audio/x-m4a; codecs=aac"), "audio/mp4");
  assert.equal(escapeHtml('<script>"x"</script>'), "&lt;script&gt;&quot;x&quot;&lt;/script&gt;");
});

test("drafts default to a factual tone and an unpadded length capped at 1800 chars", () => {
  const { system } = buildFullAnalysisPrompt({ numberedTranscript: "[1] 화자1: 안녕하세요" });
  assert.match(system, /감상이 아니라 사실을 씁니다/);
  assert.match(system, /그 사실에 기대어 솔직하게 감탄해도 됩니다/);
  assert.match(system, /분량을 채우지 않습니다/);
  assert.match(system, /공백 포함 1800자를 넘지 않게/);
  assert.doesNotMatch(system, /\[사용자 요청/); // 처음 분석에는 자유 요청이 없다
});

test("refine prompt edits current drafts by the user's free-text request, grounded in the transcript", () => {
  const refine = buildRefinePrompt({
    request: "더 담백하게",
    drafts: [
      { from: "화자1", to: "화자2", text: "캐시 이야기가 좋았어요" },
      { from: "화자2", to: "화자1", text: "질문이 날카로웠어요" }
    ],
    roles: { 화자1: "평가자", 화자2: "피평가자" },
    numberedTranscript: "[1] 화자1: 캐시는 왜 썼어요?\n[2] 화자2: 읽기가 많아서요"
  });
  assert.match(refine.system, /\[사용자 요청/);
  assert.match(refine.system, /더 담백하게/);
  assert.match(refine.system, /1800자 한도/); // 요청으로 한도를 풀 수 없다
  assert.match(refine.user, /\[현재 초안\]/);
  assert.match(refine.user, /캐시 이야기가 좋았어요/);
  assert.match(refine.user, /읽기가 많아서요/);
  assert.doesNotMatch(refine.system, /캐시 이야기가 좋았어요/);
  // 요청이 비어 있으면 요청 칸을 넣지 않는다
  const plain = buildRefinePrompt({ drafts: [{ from: "화자1", to: "화자2", text: "a" }, { from: "화자2", to: "화자1", text: "b" }], roles: {}, numberedTranscript: "[1] 화자1: x" });
  assert.doesNotMatch(plain.system, /\[사용자 요청 — /);
});

test("every prompt builder splits role/rules (system) from conversation material (user)", () => {
  const transcript = "[1] 화자1: 이 함수는 왜 나눴어요?\n[2] 화자2: 테스트하기 쉬우려고요";
  const full = buildFullAnalysisPrompt({ numberedTranscript: transcript });
  const refine = buildRefinePrompt({
    request: "",
    drafts: [
      { from: "화자1", to: "화자2", text: "함수 분리 이야기" },
      { from: "화자2", to: "화자1", text: "질문 고마워요" }
    ],
    roles: { 화자1: "평가자", 화자2: "피평가자" },
    numberedTranscript: transcript
  });

  for (const p of [full, refine]) {
    assert.equal(typeof p.system, "string");
    assert.equal(typeof p.user, "string");
    // 공통 상황 블록은 system에만
    assert.match(p.system, /대면 동료평가 대화/);
    assert.match(p.system, /마크다운은 렌더링되지 않습니다/);
    assert.match(p.system, /2000자/);
    assert.doesNotMatch(p.user, /\[상황\]/);
    // 초안은 화자 기준(from → to): 역할을 바꿔도 다시 쓸 필요가 없다
    assert.match(p.system, /"drafts"/);
    assert.match(p.system, /"from": "화자1", "to": "화자2"/);
    assert.match(p.system, /반드시 채워야 하는 칸은 없습니다/);
    assert.match(p.system, /\*\*, #/);
    assert.doesNotMatch(p.system, /reviewerToRevieweeDraft|checklistCoverage|coaching/);
  }

  // 자료는 user에만
  assert.match(full.user, /테스트하기 쉬우려고요/);
  assert.doesNotMatch(full.system, /테스트하기 쉬우려고요/);
  assert.match(refine.user, /함수 분리/);
  assert.match(refine.user, /화자1: 평가자/);

  // 한 번의 호출에 역할·포인트·돌아보기 관찰이 함께 들어 있고, 모든 줄에 기호를 붙이게 하지 않는다
  for (const key of ['"roles"', '"points"', '"questions"', '"confusions"', '"paraphrases"', '"vagueRefs"', '"pointFirst"', '"terms"', '"feedbacks"', '"topicStarts"']) {
    assert.ok(full.system.includes(key), key);
  }
  assert.ok(!full.system.includes('"lines"'));
  assert.match(full.system, /물음표가 없어도/);
  assert.match(full.system, /점수·비율을 매기지 않고/);
  assert.match(full.system, /\[긴 발언\] 없음/);
  assert.match(buildFullAnalysisPrompt({ numberedTranscript: transcript, longLines: [3, 9] }).system, /\[긴 발언\] 3, 9번 줄/);
  // 초안을 맨 앞에 둔다(잘려도 초안은 살림)
  assert.ok(full.system.indexOf('"drafts"') < full.system.indexOf('"questions"'));
});

test("sanitizeDraftText strips markdown the feedback box cannot render", () => {
  const raw = "## 오늘 이야기\n**정말** 좋았어요\n* 첫째\n• 둘째\n- 셋째\n\n\n\n끝  ";
  assert.equal(sanitizeDraftText(raw), "오늘 이야기\n정말 좋았어요\n- 첫째\n- 둘째\n- 셋째\n\n끝");
  assert.equal(sanitizeDraftText("`코드`는 유지"), "`코드`는 유지");
});

test("buildChatMessages sends rules as system and material as user", () => {
  assert.deepEqual(buildChatMessages("plain"), [{ role: "user", content: "plain" }]);

  const split = buildChatMessages({ system: "규칙", user: "자료" });
  assert.deepEqual(split, [
    { role: "system", content: "규칙" },
    { role: "user", content: "자료" }
  ]);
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

  const auto = buildModelCandidates({ selectedModel: "auto", syncedModels: ["claude-sonnet-4", "gemini-3-flash"] });
  assert.deepEqual(auto.slice(0, 2), ["claude-sonnet-4", "gemini-3-flash"]);
  const picked = buildModelCandidates({ selectedModel: "gemini-3-flash", syncedModels: ["claude-sonnet-4", "gemini-3-flash"] });
  assert.equal(picked[0], "gemini-3-flash");
  assert.equal(picked.filter((m) => m === "gemini-3-flash").length, 1);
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
      assert.equal(diag.message, "텍스트 생성 점검 실패");
      assert.doesNotMatch(diag.message, /HTTP \?/);
      assert.match(diag.detail, /응답 텍스트 없음 \(length\)/);
    }
  );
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

test("transcript lines are split and numbered for the model", () => {
  const lines = splitTranscriptLines("  첫 줄 \n\n둘째 줄\n셋째 줄\n");
  assert.deepEqual(lines, ["첫 줄", "둘째 줄", "셋째 줄"]);
  assert.equal(numberTranscriptLines(lines), "[1] 첫 줄\n[2] 둘째 줄\n[3] 셋째 줄");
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

test("normalizeConversationPoints keeps speaker labels and drops empty points", () => {
  const points = normalizeConversationPoints([
    { speaker: "화자2", topic: "상태 분리", kind: "설명", quote: "“화면과 데이터는 따로 살아요”", summary: "상태를 나눈 이유" },
    { speaker: "", summary: "화자 없는 포인트" },
    { speaker: "화자1", summary: "" } // 내용 없으면 버림
  ]);
  assert.equal(points.length, 2);
  assert.equal(points[0].quote, "화면과 데이터는 따로 살아요");
  assert.equal(points[0].speaker, "화자2");
  assert.equal(points[1].speaker, "공통");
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

test("buildWebLlmPrompt makes one paste-ready message with context, rules, answer format and material", () => {
  const msg = buildWebLlmPrompt({
    numberedTranscript: "[1] 화자1: 만료는 언제 확인하셨어요\n[2] 화자2: 읽을 때 확인했어요"
  });
  assert.equal(typeof msg, "string");
  assert.match(msg, /대면 동료평가 대화/);
  assert.match(msg, /목소리로 구분해 붙인 것/);
  assert.match(msg, /정중한 해요체/);
  assert.match(msg, /1800자/);
  assert.match(msg, /화자1 → 화자2 피드백 초안/);
  assert.match(msg, /text 코드 블록/);
  // 웹 채팅용이라 JSON 출력 지시가 없어야 한다
  assert.doesNotMatch(msg, /JSON/);
  // 자료는 규칙 뒤, 맨 아래에 온다
  assert.ok(msg.indexOf("[답변 형식]") < msg.indexOf("[대화 대본]"));
  assert.ok(msg.trimEnd().endsWith("[2] 화자2: 읽을 때 확인했어요"));

  const unlabeled = buildWebLlmPrompt({ numberedTranscript: "[1] 안녕하세요", unlabeled: true });
  assert.match(unlabeled, /화자 표시가 없습니다/);
  assert.match(unlabeled, /정중한 해요체/);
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

test("time anomalies are kept and marked", () => {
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
});

test("one previous line that jumps ahead is the one marked, not every line after it", () => {
  const parsed = parseLabeledTranscript("[00:10] 화자1: 가\n[50:00] 화자2: 나\n[00:20] 화자1: 다\n[00:30] 화자2: 라");
  assert.deepEqual(parsed.entries.map((e) => Boolean(e.timeIssue)), [false, true, false, false]);
});

test("unlabeled transcripts (Chrome speech) ask the model to label every line", () => {
  const plain = buildFullAnalysisPrompt({ numberedTranscript: "[1] 왜요?", unlabeled: true });
  assert.match(plain.system, /화자 표시가 없습니다/);
  assert.match(plain.system, /모든 줄을 "줄번호 화자라벨" 형식으로 빠짐없이/);
  assert.match(plain.system, /"lines": \[ "1 화자1"/);
  const labeled = buildFullAnalysisPrompt({ numberedTranscript: "[1] 화자1: 왜요?" });
  assert.match(labeled.system, /다시 추정하거나 줄을 다른 사람 말로 옮기지 않습니다/);
  assert.doesNotMatch(labeled.system, /빠짐없이 적습니다/);
  assert.doesNotMatch(labeled.system, /"lines"/);
});

test("kept recording chunks are grouped per recording and per segment, and named by start time", () => {
  const list = summarizeKeptChunks([
    { recId: "a", seq: 0, mime: "audio/webm;codecs=opus", size: 100, startedAt: 1000, elapsedSec: 5 },
    { recId: "a", seq: 1, segment: 1, mime: "audio/webm;codecs=opus", size: 50, startedAt: 1000, elapsedSec: 10 },
    { recId: "b", seq: 0, mime: "audio/mp4", size: 10, startedAt: 2000, elapsedSec: 5 }
  ]);
  assert.deepEqual(list.map((r) => [r.recId, r.size, r.chunkCount, r.durationSec, r.segmentCount]), [["b", 10, 1, 5, 1], ["a", 150, 2, 10, 2]]);

  // 같은 조각의 저장 단위만 순서대로 이어 한 파일로 만든다(예전 기록은 조각 0)
  const segs = groupKeptSegments([
    { seq: 2, segment: 1, segmentStartSec: 1180, mime: "audio/webm", blob: new Blob(["c"]) },
    { seq: 0, mime: "audio/webm", blob: new Blob(["a"]) },
    { seq: 1, segment: 0, mime: "audio/webm", blob: new Blob(["b"]) }
  ]);
  assert.deepEqual(segs.map((x) => [x.segment, x.startSec, x.blob.size]), [[0, 0, 2], [1, 1180, 1]]);

  const startedAt = new Date(2026, 11, 5, 14, 3).getTime();
  assert.equal(recordingFileName(startedAt, "audio/webm;codecs=opus"), "peer-feedback_2026-12-05_14-03.webm");
  assert.equal(recordingFileName(startedAt, "audio/mp4"), "peer-feedback_2026-12-05_14-03.m4a");
  assert.equal(recordingFileName(startedAt, "audio/webm", 1), "peer-feedback_2026-12-05_14-03_part2.webm");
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

test("QR key session removes the key 5 hours after receiving it even while in use", () => {
  let clock = 1_000_000;
  const storage = makeFakeStorage();
  const session = createQrKeySession({ storage, now: () => clock });
  session.save({ baseUrl: "https://api.example.com", apiKey: "sk-test" });
  assert.equal(session.hardExpiresAt(), 1_000_000 + 5 * 60 * 60 * 1000);

  // 10분마다 계속 써도 받은 지 5시간이 되기 전까지만 산다
  for (let i = 0; i < 29; i += 1) {
    clock += 10 * 60 * 1000;
    assert.equal(session.touch().apiKey, "sk-test");
  }
  // 4시간 50분 시점: 미사용 기한(30분 뒤)보다 최대 보관 기한(10분 뒤)이 먼저 온다
  assert.equal(session.remainingMs(), 10 * 60 * 1000);

  clock += 10 * 60 * 1000;
  assert.equal(session.touch(), null);
  assert.equal(storage.map.size, 0);
});

test("QR key session survives its hard limit while recording, then ends within the idle window", () => {
  const MIN = 60 * 1000;
  let clock = 1_000_000;
  const session = createQrKeySession({ storage: makeFakeStorage(), now: () => clock });
  session.save({ baseUrl: "https://api.example.com", apiKey: "sk-test" });

  // 4시간 55분째에 시작한 1시간짜리 녹음: 5시간을 넘겨도 키가 살아 있다
  for (let m = 0; m < 295; m += 5) {
    clock += 5 * MIN;
    session.touch();
  }
  for (let m = 0; m < 60; m += 1) {
    assert.equal(session.touchWhileWorking()?.apiKey, "sk-test");
    clock += MIN;
  }
  assert.equal(session.load()?.apiKey, "sk-test");

  // 녹음이 끝나면 화면을 계속 써도 30분 안에 지운다
  for (let m = 0; m < 29; m += 1) {
    clock += MIN;
    session.touch();
  }
  assert.equal(session.load(), null);
});

test("working does not shorten the hard limit of a fresh key", () => {
  let clock = 1_000_000;
  const session = createQrKeySession({ storage: makeFakeStorage(), now: () => clock });
  session.save({ baseUrl: "https://api.example.com", apiKey: "sk-test" });
  const before = session.hardExpiresAt();
  clock += 60 * 1000;
  session.touchWhileWorking();
  assert.equal(session.hardExpiresAt(), before);
});

test("QR key session treats an old record without receivedAt as expired", () => {
  const storage = makeFakeStorage();
  storage.setItem(QR_KEY_SESSION_STORAGE, JSON.stringify({ baseUrl: "https://api.example.com", apiKey: "sk-test", lastUsedAt: 1_800_000_000_000 }));
  const session = createQrKeySession({ storage, now: () => 1_800_000_000_000 });
  assert.equal(session.load(), null);
  assert.equal(storage.map.size, 0);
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
