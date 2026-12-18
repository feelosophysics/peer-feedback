// 처리에 걸린 시간: 호출마다 남긴 사건을 구간·원인별로 요약하고 복사용 글로 만든다.
import test from "node:test";
import assert from "node:assert/strict";

import { addTimingNote, callResult, createTiming, formatMs, markPhase, summarizeTiming, timingHeadline, timingToText, usageOfGenerate } from "../src/timing.js";
import { callGeminiWithFallback } from "../src/provider-gemini.js";

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

test("formatMs reads like speech: tenths under 10s, minutes past a minute", () => {
  assert.equal(formatMs(1234), "1.2초");
  assert.equal(formatMs(42_400), "42초");
  assert.equal(formatMs(75_000), "1분 15초");
  assert.equal(formatMs(null), "-");
});

test("summarizeTiming splits each phase by cause, counts fallbacks, and keeps early segments out of the wait", () => {
  const t = createTiming({ origin: 1_000_000, originLabel: "녹음 끝" });
  markPhase(t, "transcribe", "start", 1_000_000);
  markPhase(t, "transcribe", "end", 1_030_000);
  markPhase(t, "analysis", "start", 1_030_000);
  markPhase(t, "analysis", "end", 1_190_000, { ok: true });
  t.doneAt = 1_190_000;
  t.events.push(
    // 조각 1은 녹음 중에 받아적었다.
    { phase: "early", segment: 0, kind: "server", model: "gemini-transcribe-1", ms: 18_000, ok: true },
    // 조각 2: 전용 모델이 503 → 재시도 대기 → 실패, 일반 모델로 받아적음
    { phase: "transcribe", segment: 1, kind: "server", model: "gemini-transcribe-1", ms: 2_000, ok: false, status: 503 },
    { phase: "transcribe", segment: 1, kind: "retryWait", model: "gemini-transcribe-1", ms: 10_000 },
    { phase: "transcribe", segment: 1, kind: "upload", ms: 3_000, ok: true },
    { phase: "transcribe", segment: 1, kind: "server", model: "gemini-3.8-flash", ms: 15_000, ok: true },
    // 초안·분석: Hydrogen 503 한 번, 5초 기다려 다시 보내 성공
    { phase: "analysis", kind: "server", model: "gemini-4-hydrogen", ms: 1_000, ok: false, status: 503 },
    { phase: "analysis", kind: "retryWait", model: "gemini-4-hydrogen", ms: 5_000 },
    { phase: "analysis", kind: "server", model: "gemini-4-hydrogen", ms: 150_000, ok: true, tokens: { input: 9000, output: 2500, thoughts: 12000 } }
  );
  const s = summarizeTiming(t);
  assert.equal(s.totalMs, 190_000);
  assert.deepEqual(s.phases.map((p) => [p.key, p.ms]), [["transcribe", 30_000], ["analysis", 160_000]]);
  assert.equal(s.slowest.key, "analysis");
  assert.deepEqual(s.byKind.analysis, { server: 151_000, retryWait: 5_000, pacerWait: 0, upload: 0 });
  assert.deepEqual(s.byKind.transcribe, { server: 17_000, retryWait: 10_000, pacerWait: 0, upload: 3_000 });
  assert.deepEqual(s.fallbacks, { transcribe: 1, analysis: 0 });
  assert.equal(s.earlyCount, 1);
  assert.deepEqual(s.segments.map((x) => [x.segment, x.early, x.tried.join(" → ")]), [
    [0, true, "gemini-transcribe-1"],
    [1, false, "gemini-transcribe-1 → gemini-3.8-flash"]
  ]);
  assert.equal(timingHeadline(s), "녹음 끝 → 초안 3분 10초 · 가장 오래 걸린 단계: 초안·분석 2분 40초");

  addTimingNote(t, "새로고침 뒤 이어서 정리해, 전체 시간에 쉰 시간이 들어 있어요.");
  addTimingNote(t, "새로고침 뒤 이어서 정리해, 전체 시간에 쉰 시간이 들어 있어요.");
  const text = timingToText(summarizeTiming(t));
  assert.equal(text.match(/새로고침/g).length, 1);
  assert.match(text, /- 붐빔 재시도 대기: 10초 · 5\.0초 — 설정으로 줄일 수 있음/);
  assert.match(text, /2\. gemini-4-hydrogen · 2분 30초 · 성공 · 토큰 입력 9,000 · 출력 2,500 · 생각 12,000/);
  assert.match(text, /- 조각 1: gemini-transcribe-1 · 녹음 중 미리 받아적음/);
  assert.match(text, /- 조각 2: gemini-transcribe-1 → gemini-3\.8-flash · 서버 17초 · 대기 10초 · 업로드 3\.0초/);
});

test("a retried phase keeps its first start, and a job without a result has no total", () => {
  const t = createTiming({ origin: 0 });
  markPhase(t, "analysis", "start", 10);
  markPhase(t, "analysis", "end", 20, { ok: false });
  markPhase(t, "analysis", "start", 50);
  markPhase(t, "analysis", "end", 70, { ok: true });
  const s = summarizeTiming(t);
  assert.equal(s.phases[0].ms, 60);
  assert.equal(s.totalMs, null);
  assert.equal(timingHeadline(s), "가장 오래 걸린 단계: 초안·분석 0.1초");
});

test("usageOfGenerate reads thinking tokens when the response has them", () => {
  assert.deepEqual(usageOfGenerate({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 30 } }), { input: 10, output: 5, thoughts: 30 });
  assert.deepEqual(usageOfGenerate({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }), { input: 10, output: 5 });
  assert.equal(usageOfGenerate({}), null);
});

test("callGeminiWithFallback reports server time, retry waits, pacer waits and tokens", async () => {
  const events = [];
  let n = 0;
  const fetchImpl = async () =>
    ++n === 1
      ? jsonResponse(503, { error: { message: "busy" } })
      : jsonResponse(200, { candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, thoughtsTokenCount: 11 } });
  const pacer = { wait: async (model, { onWait }) => onWait?.(1500) };
  await callGeminiWithFallback({ apiKey: "k", models: ["m1"], prompt: "p", pacer, sleepImpl: async () => {}, fetchImpl, onTiming: (e) => events.push(e) });
  assert.deepEqual(
    events.map((e) => [e.kind, e.model, e.ok ?? null, e.status ?? null]),
    [
      ["pacerWait", "m1", null, null],
      ["server", "m1", false, 503],
      ["retryWait", "m1", null, null],
      ["pacerWait", "m1", null, null],
      ["server", "m1", true, null]
    ]
  );
  assert.equal(events[2].ms, 5000);
  assert.deepEqual(events.at(-1).tokens, { input: 7, output: 3, thoughts: 11 });
});

test("a call stopped because another model finished first is listed but not counted as time or fallback", () => {
  const timing = createTiming({ origin: 0 });
  timing.events.push(
    { phase: "analysis", kind: "server", model: "a", ms: 2500, ok: false, status: 503 },
    { phase: "analysis", kind: "server", model: "c", ms: 3200, ok: true },
    { phase: "analysis", kind: "server", model: "b", ms: 33000, ok: false, cancelled: true, status: "멈춤" }
  );
  const s = summarizeTiming(timing);
  assert.equal(s.byKind.analysis.server, 5700);
  assert.equal(s.fallbacks.analysis, 1);
  assert.deepEqual(s.analysisCalls.map(callResult), ["실패(503)", "성공", "멈춤(다른 모델이 먼저 끝남)"]);
  assert.match(timingToText(s), /b · 33초 · 멈춤\(다른 모델이 먼저 끝남\)/);
});
