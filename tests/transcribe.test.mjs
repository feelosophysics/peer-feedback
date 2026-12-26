import test from "node:test";
import assert from "node:assert/strict";

import {
  absorbMinorSpeakers,
  buildTranscribeRequest,
  deleteOpenInteractions,
  extractTranscribeWords,
  missionVocabulary,
  postTranscribe,
  resetTranscribeCooldown,
  transcribeMimeOf,
  transcribeWithDedicatedModel,
  trimEntryWords,
  wordsToEntries
} from "../src/provider-transcribe.js";
import { estimateDrift, mergeSegments } from "../src/chunking.js";
import { transcribeSegment } from "../src/llm.js";
import { assembleTranscript, transcribeSegments, transcriptToText } from "../src/pipeline.js";
import { createModelSkipMemory } from "../src/model-limits.js";
import { SEGMENT_OVERLAP_SECONDS } from "../src/constants.js";

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

function makeStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
}

/** 단어 목록으로 Interactions 응답을 만든다. start_index·end_index는 실제처럼 UTF-8 바이트 위치로 넣는다. */
function interactionReply(words) {
  const enc = new TextEncoder();
  let text = "";
  const annotations = words.map(([w, spk, start, end]) => {
    const startIndex = enc.encode(text).length;
    text += w;
    const endIndex = enc.encode(text).length;
    text += " ";
    return { type: "word_info", text: w, speaker: spk, start_offset: `${start}s`, end_offset: `${end}s`, start_index: startIndex, end_index: endIndex };
  });
  return { id: "interactions/x", status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text, annotations }] }] };
}

const audioBlob = () => new Blob([new Uint8Array(4096)], { type: "audio/webm;codecs=opus" });
const noPacer = { wait: async () => {} };

test("buildTranscribeRequest turns on speaker diarization and word timestamps, with mission terms as vocabulary", () => {
  const vocab = missionVocabulary({ terms: [{ term: "README", variants: ["리드미"] }, { term: "API" }, { term: "README" }] });
  assert.deepEqual(vocab, ["README", "리드미", "API"]);
  const body = buildTranscribeRequest({ audio: { mimeType: "audio/webm", base64: "QUJD" }, vocabulary: vocab });
  assert.equal(body.model, "gemini-transcribe-1");
  assert.deepEqual(body.input, [{ type: "audio", data: "QUJD", mime_type: "audio/webm" }]);
  const cfg = body.generation_config.transcription_config;
  assert.deepEqual(cfg.mode, { type: "verbatim", diarization_mode: "speaker", timestamp_granularities: ["word"] });
  assert.deepEqual(cfg.language_codes, ["ko-KR"]);
  assert.deepEqual(cfg.custom_vocabulary, vocab);
  const byUri = buildTranscribeRequest({ audio: { mimeType: "audio/wav", fileUri: "https://x/files/1" } });
  assert.deepEqual(byUri.input, [{ type: "audio", uri: "https://x/files/1", mime_type: "audio/wav" }]);
  assert.equal("custom_vocabulary" in byUri.generation_config.transcription_config, false);
  assert.equal(transcribeMimeOf("audio/mp4"), "audio/m4a");
  assert.equal(transcribeMimeOf("audio/webm;codecs=opus"), "audio/webm");
});

test("extractTranscribeWords slices Korean words by UTF-8 byte offsets, and wordsToEntries groups turns by speaker", () => {
  const reply = interactionReply([
    ["안녕하세요", "spk:1", 0.1, 0.6],
    ["반가워요", "spk:1", 0.7, 1.2],
    ["네", "spk:0", 1.5, 1.7],
    ["README는요", "spk:1", 2.0, 2.6]
  ]);
  const words = extractTranscribeWords(reply);
  assert.deepEqual(words.map((w) => w.text), ["안녕하세요", "반가워요", "네", "README는요"]);
  assert.equal(words[2].start, 1.5);
  const entries = wordsToEntries(words);
  // 처음 말한 사람이 화자1이 된다(spk 번호와 무관).
  assert.deepEqual(entries.map((e) => [e.speaker, e.text, e.start, e.end]), [
    ["화자1", "안녕하세요 반가워요", 0.1, 1.2],
    ["화자2", "네", 1.5, 1.7],
    ["화자1", "README는요", 2.0, 2.6]
  ]);
});

test("absorbMinorSpeakers folds a few-word third speaker into its neighbour, but leaves two-person talk alone", () => {
  const w = (speaker, i) => ({ text: `w${i}`, speaker, start: i, end: i + 0.5 });
  const two = [w("a", 0), w("b", 1)];
  assert.equal(absorbMinorSpeakers(two).merged, 0);
  const words = [w("noise", 0), w("noise", 1), ...Array.from({ length: 50 }, (_, i) => w(i % 7 < 4 ? "a" : "b", i + 2))];
  const { words: out, merged } = absorbMinorSpeakers(words);
  assert.equal(merged, 1);
  assert.deepEqual([...new Set(out.map((x) => x.speaker))].sort(), ["a", "b"]);
  // 앞에 큰 화자가 없으면 뒤 화자에 붙는다.
  assert.equal(out[0].speaker, out[2].speaker);
});

test("trimEntryWords keeps word timings only near the segment head and tail", () => {
  const entries = [
    { speaker: "화자1", start: 1, end: 5, text: "a", words: [{ text: "a", start: 1, end: 5 }] },
    { speaker: "화자2", start: 300, end: 305, text: "b", words: [{ text: "b", start: 300, end: 305 }] },
    { speaker: "화자1", start: 800, end: 810, text: "c", words: [{ text: "c", start: 800, end: 810 }] }
  ];
  const trimmed = trimEntryWords(entries, 40);
  assert.ok(trimmed[0].words);
  assert.equal(trimmed[1].words, undefined);
  assert.ok(trimmed[2].words);
});

test("transcribeWithDedicatedModel returns labeled entries on success", async () => {
  resetTranscribeCooldown();
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return jsonResponse(200, interactionReply([["좋아요", "spk:0", 0.2, 0.8], ["네", "spk:1", 1, 1.2]]));
  };
  const used = [];
  const res = await transcribeWithDedicatedModel({ apiKey: "k", blob: audioBlob(), pacer: noPacer, fetchImpl, onModelUsed: (m) => used.push(m) });
  assert.equal(res.modelId, "gemini-transcribe-1");
  assert.deepEqual(res.entries.map((e) => [e.speaker, e.text]), [["화자1", "좋아요"], ["화자2", "네"]]);
  assert.match(res.text, /화자1: 좋아요/);
  assert.ok(sent[0].url.endsWith("/v1beta/interactions"));
  assert.equal(sent[0].body.input[0].mime_type, "audio/webm");
  assert.deepEqual(used, ["gemini-transcribe-1"]);
});

test("transcribeWithDedicatedModel polls an in-progress interaction until it completes", async () => {
  resetTranscribeCooldown();
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (urls.length === 1) return jsonResponse(200, { id: "interactions/abc", status: "in_progress" });
    if (urls.length === 2) return jsonResponse(200, { id: "interactions/abc", status: "in_progress" });
    return jsonResponse(200, interactionReply([["끝", "spk:0", 0, 0.3]]));
  };
  const res = await transcribeWithDedicatedModel({ apiKey: "k", blob: audioBlob(), pacer: noPacer, fetchImpl, sleepImpl: async () => {} });
  assert.equal(res.entries[0].text, "끝");
  assert.ok(urls[1].endsWith("/v1beta/interactions/abc"));
});

test("transcribeWithDedicatedModel retries 503, then falls back (null) and cools down so later segments don't wait again", async () => {
  resetTranscribeCooldown();
  let calls = 0;
  const waits = [];
  const fetchImpl = async () => {
    calls++;
    return jsonResponse(503, { error: { message: "gemini-transcribe-1 is currently experiencing high demand", code: "service_unavailable" } });
  };
  let t = 1000;
  const opts = { apiKey: "k", blob: audioBlob(), pacer: noPacer, fetchImpl, sleepImpl: async (ms) => waits.push(ms), now: () => t, retryDelaysMs: [10, 20] };
  assert.equal(await transcribeWithDedicatedModel(opts), null);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [10, 20]);
  // 쉬는 동안에는 부르지 않는다.
  assert.equal(await transcribeWithDedicatedModel(opts), null);
  assert.equal(calls, 3);
  t += 6 * 60 * 1000;
  await transcribeWithDedicatedModel(opts);
  assert.equal(calls, 6);
});

test("transcribeWithDedicatedModel remembers a daily limit, but not a 404, and falls back on format errors", async () => {
  resetTranscribeCooldown();
  const skipMemory = createModelSkipMemory({ storage: makeStorage() });
  const daily = async () => jsonResponse(429, { error: { message: "Quota exceeded for metric: generate_requests_per_model_per_day, limit: 300" } });
  assert.equal(await transcribeWithDedicatedModel({ apiKey: "k", blob: audioBlob(), pacer: noPacer, fetchImpl: daily, skipMemory, sleepImpl: async () => {} }), null);
  assert.equal(skipMemory.isSkipped("gemini-transcribe-1"), true);

  const memory2 = createModelSkipMemory({ storage: makeStorage() });
  const missing = async () => jsonResponse(404, { error: { message: "not found" } });
  assert.equal(await transcribeWithDedicatedModel({ apiKey: "k", blob: audioBlob(), pacer: noPacer, fetchImpl: missing, skipMemory: memory2, sleepImpl: async () => {} }), null);
  assert.equal(memory2.isSkipped("gemini-transcribe-1"), false);

  // 브라우저에서 본 실제 형식: 오류를 배열에 담아 보낸다. 키 오류는 대체하지 않고 바로 알린다.
  const badKey = async () =>
    jsonResponse(400, [{ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } }]);
  await assert.rejects(transcribeWithDedicatedModel({ apiKey: "k", blob: audioBlob(), pacer: noPacer, fetchImpl: badKey }), /키가 올바르지 않습니다/);

  const badFormat = async () => jsonResponse(400, { error: { message: "Unsupported audio" } });
  assert.equal(await transcribeWithDedicatedModel({ apiKey: "k", blob: audioBlob(), pacer: noPacer, fetchImpl: badFormat, sleepImpl: async () => {} }), null);
});

/** 하나의 대화를 단어 시각으로 만들고, 겹치게 자른 두 조각처럼 나눈다(뒤 조각은 화자 번호가 뒤바뀌고 시작 시각이 drift초 어긋남). */
function twoSegments({ drift = 0 } = {}) {
  const overlap = SEGMENT_OVERLAP_SECONDS;
  const prevEnd = 300;
  const segStart = prevEnd - overlap; // 앞 조각 0–300초, 뒤 조각은 겹침만큼 앞에서 시작
  const all = [];
  for (let i = 0; i < 210; i++) {
    const t = i * 2;
    all.push({ text: `말${i}`, speaker: Math.floor(i / 5) % 2 === 0 ? "A" : "B", start: t, end: t + 1.5 });
  }
  const prevWords = all.filter((w) => w.start < prevEnd);
  const nextWords = all.filter((w) => w.start >= segStart).map((w) => ({ ...w, start: w.start - segStart + drift, end: w.end - segStart + drift }));
  const toEntries = (words, names) => wordsToEntries(words.map((w) => ({ ...w, speaker: names[w.speaker] })));
  return {
    all,
    segStart,
    prev: toEntries(prevWords, { A: "spk:0", B: "spk:1" }),
    // 뒤 조각은 B가 먼저 말해서 B가 화자1이 된다.
    next: toEntries(nextWords, { A: "spk:5", B: "spk:2" })
  };
}

test("mergeSegments stitches by word time: no duplicated or lost words and swapped labels fixed", () => {
  const { all, segStart, prev, next } = twoSegments();
  assert.equal(next[0].speaker, "화자1"); // 뒤 조각 첫 화자는 실제로 B
  const { entries, sections } = mergeSegments([
    { index: 0, startSec: 0, entries: prev },
    { index: 1, startSec: segStart, entries: next }
  ]);
  assert.equal(sections[1].status, "matched");
  const words = entries.flatMap((e) => e.text.split(" ").map((text) => ({ text, speaker: e.speaker })));
  assert.deepEqual(words.map((w) => w.text), all.map((w) => w.text));
  const label = { A: "화자1", B: "화자2" };
  assert.deepEqual(words.map((w) => w.speaker), all.map((w) => label[w.speaker]));
  // 이은 대본에는 단어 시각을 남기지 않는다.
  assert.equal(entries.some((e) => "words" in e), false);
});

test("mergeSegments corrects a few seconds of segment start drift before matching words", () => {
  const { all, segStart, prev, next } = twoSegments({ drift: 2.3 });
  assert.ok(Math.abs(estimateDrift(
    prev.flatMap((e) => e.words || []).filter((w) => w.start >= segStart),
    next.flatMap((e) => (e.words || []).map((w) => ({ ...w, start: w.start + segStart })))
  ) - 2.3) < 0.01);
  const { entries, sections } = mergeSegments([
    { index: 0, startSec: 0, entries: prev },
    { index: 1, startSec: segStart, entries: next }
  ]);
  assert.equal(sections[1].status, "matched");
  assert.deepEqual(entries.flatMap((e) => e.text.split(" ")), all.map((w) => w.text));
  // 보정된 시각이 원래 대화 시각과 맞는다.
  assert.ok(Math.abs(entries.at(-1).end - all.at(-1).end) < 0.01);
});

test("mergeSegments falls back to text matching when one side has no word timings", () => {
  const prev = [
    { speaker: "화자1", start: 0, end: 5, text: "처음 조각에서 이야기를 시작합니다" },
    { speaker: "화자2", start: 90, end: 95, text: "경계에서 함께 들린 긴 문장입니다" }
  ];
  const { prev: _p, next } = twoSegments();
  const fallbackNext = [{ speaker: "화자2", start: 10, end: 15, text: "경계에서 함께 들린 긴 문장입니다" }, ...next.map(({ words, ...e }) => e)];
  const { entries } = mergeSegments([
    { index: 0, startSec: 0, entries: prev },
    { index: 1, startSec: 80, entries: fallbackNext }
  ]);
  assert.equal(entries.filter((e) => e.text === "경계에서 함께 들린 긴 문장입니다").length, 1);
});

test("text matching covers every line of a long overlap, so nothing is written twice", () => {
  // 일반 모델이 받아적어 단어 시각이 없을 때: 겹친 2분 동안 40줄을 주고받았다.
  const overlap = SEGMENT_OVERLAP_SECONDS;
  const say = (i) => ({ speaker: i % 2 ? "화자2" : "화자1", start: i * 3, end: i * 3 + 2, text: `${i}번째로 이야기한 서로 다른 문장 ${i * 7919}` });
  const all = Array.from({ length: 150 }, (_, i) => say(i));
  const startSec = 300 - overlap;
  const next = all.filter((e) => e.start >= startSec).map((e) => ({ ...e, start: e.start - startSec, end: e.end - startSec }));
  const { entries } = mergeSegments([
    { index: 0, startSec: 0, entries: all.filter((e) => e.start < 300) },
    { index: 1, startSec, entries: next }
  ]);
  assert.deepEqual(entries.map((e) => e.text), all.map((e) => e.text));
});

test("transcribeSegments runs segments concurrently, takes entries as given, and waits for all on abort", async () => {
  let running = 0;
  let peak = 0;
  const segments = [0, 1, 2, 3].map((index) => ({ index, startSec: index * 100, blob: null }));
  const transcribe = async ({ index }) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 10));
    running--;
    return { modelId: "gemini-transcribe-1", text: "", entries: [{ speaker: "화자1", start: 0, end: 1, text: `조각${index}` }] };
  };
  const results = await transcribeSegments({ segments, transcribe, concurrency: 2 });
  assert.equal(peak, 2);
  assert.deepEqual(results.map((r) => [r.state, r.entries[0].text]), [0, 1, 2, 3].map((i) => ["done", `조각${i}`]));

  const controller = new AbortController();
  let started = 0;
  const slow = async ({ index }) => {
    started++;
    if (index === 1) {
      await new Promise((r) => setTimeout(r, 5));
      controller.abort();
      throw new DOMException("Aborted", "AbortError");
    }
    await new Promise((r) => setTimeout(r, 20));
    return { modelId: "m", text: "[00:01] 화자1: 늦게 끝남" };
  };
  await assert.rejects(transcribeSegments({ segments, transcribe: slow, concurrency: 2, signal: controller.signal }), { name: "AbortError" });
  // 취소 뒤에는 새 조각을 시작하지 않는다.
  assert.equal(started, 2);
});

test("a transcription request is deleted from the server however it ends: cancelled, failed while polling, or done", async () => {
  const run = async (poll, { abort = false } = {}) => {
    const sent = [];
    const logs = [];
    const ctrl = new AbortController();
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || "GET";
      sent.push({ method, url, keepalive: init.keepalive, signal: init.signal });
      if (method === "POST") return jsonResponse(200, { id: "interactions/abc", status: "in_progress" });
      if (method === "DELETE") return jsonResponse(501, {});
      return poll();
    };
    const sleepImpl = async (ms, signal) => {
      if (abort) ctrl.abort();
      signal?.throwIfAborted();
    };
    const err = await postTranscribe({ apiKey: "k", body: {}, signal: ctrl.signal, fetchImpl, sleepImpl, onLog: (m) => logs.push(m) }).then(() => null, (e) => e);
    await new Promise((r) => setImmediate(r));
    return { err, logs, del: sent.filter((s) => s.method === "DELETE") };
  };
  const cancelled = await run(null, { abort: true });
  assert.equal(cancelled.err.name, "AbortError");
  assert.equal(cancelled.del.length, 1);
  assert.ok(cancelled.del[0].url.endsWith("/interactions/abc"));
  // 지우기 요청은 취소 신호와 페이지 새로 열기에 휩쓸리지 않는다.
  assert.equal(cancelled.del[0].signal, undefined);
  assert.equal(cancelled.del[0].keepalive, true);
  // 서버가 지우기를 거절하면 조용히 넘기지 않고 기록에 남긴다.
  assert.match(cancelled.logs[0], /지우지 못했습니다.*HTTP 501/);

  const failed = await run(() => jsonResponse(503, { error: { message: "busy" } }));
  assert.equal(failed.err.status, 503);
  assert.equal(failed.del.length, 1);

  const done = await run(() => jsonResponse(200, { id: "interactions/abc", status: "completed", steps: [] }));
  assert.equal(done.err, null);
  assert.equal(done.del.length, 1);
});

test("leaving the page deletes only the requests that are still open", async () => {
  const removed = [];
  const fetchImpl = async (url, init = {}) => {
    if (init.method === "DELETE") removed.push([url.split("/").at(-1), init.keepalive]);
    return jsonResponse(200, { id: "interactions/open", status: "in_progress" });
  };
  postTranscribe({ apiKey: "k", body: {}, fetchImpl, sleepImpl: () => new Promise(() => {}) });
  await new Promise((r) => setImmediate(r));
  deleteOpenInteractions({ fetchImpl });
  deleteOpenInteractions({ fetchImpl });
  assert.deepEqual(removed, [["open", true]]);
});

test("a segment counts as silent only when both models find no speech; a busy second model leaves it failed", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  const run = async (general) => {
    resetTranscribeCooldown();
    globalThis.fetch = async (url, init = {}) => {
      if (init.method === "DELETE") return jsonResponse(200, {});
      if (String(url).includes("/interactions")) return jsonResponse(200, interactionReply([]));
      if (String(url).includes("/upload/")) return new Response("{}", { status: 200, headers: { "x-goog-upload-url": "https://example.com/put" } });
      if (String(url) === "https://example.com/put") return jsonResponse(200, { file: { name: "files/x", uri: "u", state: "ACTIVE" } });
      return general();
    };
    return await transcribeSegment({ config: { apiKey: "k", baseUrl: "https://generativelanguage.googleapis.com" }, blob: audioBlob() }).then((r) => r, (e) => e);
  };
  const say = (text) => () => jsonResponse(200, { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] });
  // 같은 모델을 다시 부를 때의 12.5초 간격을 기다리지 않게 시계를 넘긴다.
  let clock = Date.now();
  t.mock.method(Date, "now", () => (clock += 60000));
  assert.equal((await run(say(""))).silent, true);
  assert.equal((await run(say("(안 들림)"))).silent, true);
  assert.equal((await run(say("[00:01] 화자1: (안 들림)"))).silent, true);
  const heard = await run(say("[00:01] 화자1: 수고하셨습니다"));
  assert.ok(!heard.silent);
  assert.match(heard.text, /수고하셨습니다/);
  const denied = await run(() => jsonResponse(400, { error: { message: "bad request" } }));
  assert.ok(denied instanceof Error);
  // 머리 정보뿐인 파일은 보내지 않는다.
  globalThis.fetch = async () => assert.fail("보내면 안 됨");
  assert.equal((await transcribeSegment({ config: { apiKey: "k", baseUrl: "https://generativelanguage.googleapis.com" }, blob: new Blob(["x"]) })).silent, true);
});

test("a silent segment does not stop the job: it ends as done, is noted in the transcript, and the next segment joins", async () => {
  const line = (speaker, text) => ({ speaker, start: 1, end: 2, text });
  const replies = [
    { modelId: "gemini-transcribe-1", text: "x", entries: [line("화자1", "잠깐 쉬었다 할까요")] },
    { modelId: "gemini-transcribe-1", text: "", entries: [], silent: true },
    { modelId: "gemini-transcribe-1", text: "x", entries: [line("화자1", "다시 시작할게요")] }
  ];
  const results = await transcribeSegments({
    segments: [0, 1, 2].map((index) => ({ index, startSec: index * 780, blob: null })),
    transcribe: async ({ index }) => replies[index]
  });
  assert.deepEqual(results.map((r) => r.state), ["done", "done", "done"]);
  const t = assembleTranscript(results);
  assert.deepEqual(t.entries.map((e) => e.text), ["잠깐 쉬었다 할까요", "다시 시작할게요"]);
  assert.deepEqual(t.sections.map((s) => s.status), ["first", "silent", "unmatched"]);
  assert.match(transcriptToText(t), /13분부터: 말소리를 찾지 못해 비워 둔 구간/);
  // 말소리 없음이라고 하지 않은 빈 결과는 지금처럼 실패다.
  const bad = await transcribeSegments({ segments: [{ index: 0, startSec: 0, blob: null }], transcribe: async () => ({ modelId: "m", text: "형식이 아닌 글" }) });
  assert.equal(bad[0].state, "failed");
});
