// 녹음 중 미리 받아적기와 대본 표시: 미리 받은 조각 넘겨받기, 조각 목록 맞추기, 대본 글 만들기
import test from "node:test";
import assert from "node:assert/strict";

import { assembleTranscript, reconcileSegmentResults, sectionNote, transcribeSegments, transcriptToText } from "../src/pipeline.js";

const entry = (text, start = 1) => ({ speaker: "화자1", start, end: start + 2, text });
const segs = (n) => Array.from({ length: n }, (_, index) => ({ index, startSec: index * 780, blob: null }));

test("reconcileSegmentResults adds the segment that appeared only after stopping, and resets stale work", () => {
  // 녹음 중에 조각 0·1을 미리 받아적었고(1은 아직 받아적는 중), 녹음을 끝내며 조각 2가 생겼다.
  const results = [
    { index: 0, startSec: 0, state: "done", modelId: "gemini-transcribe-1", entries: [entry("가")] },
    { index: 1, startSec: 780, state: "working" }
  ];
  const merged = reconcileSegmentResults(results, segs(3));
  assert.deepEqual(merged.map((r) => [r.index, r.state]), [[0, "done"], [1, "pending"], [2, "pending"]]);
  // 원래 결과는 바꾸지 않는다.
  assert.equal(results[1].state, "working");
});

test("transcribeSegments takes over an early result instead of sending the segment again", async () => {
  let resolveEarly;
  const early = new Map([[1, new Promise((r) => (resolveEarly = r))]]);
  const sent = [];
  const transcribe = async ({ index }) => {
    sent.push(index);
    return { modelId: "gemini-transcribe-1", text: "", entries: [entry(`조각${index}`)] };
  };
  const results = reconcileSegmentResults(
    [
      { index: 0, startSec: 0, state: "done", modelId: "gemini-transcribe-1", entries: [entry("조각0")] },
      { index: 1, startSec: 780, state: "working" }
    ],
    segs(3)
  );
  const run = transcribeSegments({ segments: segs(3), results, transcribe, concurrency: 2, early });
  setTimeout(() => resolveEarly({ modelId: "gemini-transcribe-1", text: "", entries: [entry("미리 받은 조각1")] }), 5);
  const out = await run;
  assert.deepEqual(sent, [2]); // 조각 0은 끝났고, 조각 1은 미리 받은 결과를 기다린다.
  assert.deepEqual(out.map((r) => r.entries[0].text), ["조각0", "미리 받은 조각1", "조각2"]);
});

test("transcribeSegments sends a segment normally when its early attempt failed", async () => {
  const failed = Promise.reject(new Error("받아적기 전용 모델이 받아적지 못해 녹음을 끝낸 뒤 다시 받아적어요."));
  failed.catch(() => {});
  const sent = [];
  const out = await transcribeSegments({
    segments: segs(1),
    results: [{ index: 0, startSec: 0, state: "failed", error: "x" }],
    early: new Map([[0, failed]]),
    transcribe: async ({ index }) => {
      sent.push(index);
      return { modelId: "gemini-3.8-flash", text: "[00:01] 화자1: 다시 받아적음" };
    }
  });
  assert.deepEqual(sent, [0]);
  assert.equal(out[0].state, "done");
  assert.equal(out[0].modelId, "gemini-3.8-flash");
});

test("cancelling stops waiting for an early result", async () => {
  const controller = new AbortController();
  const never = new Promise(() => {});
  const run = transcribeSegments({
    segments: segs(1),
    results: [{ index: 0, startSec: 0, state: "working" }],
    early: new Map([[0, never]]),
    signal: controller.signal,
    transcribe: async () => assert.fail("다시 보내면 안 된다")
  });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(run, { name: "AbortError" });
});

test("the transcript marks segments written by a general model and segments not yet transcribed", () => {
  const results = [
    { index: 0, startSec: 0, state: "done", modelId: "gemini-transcribe-1", entries: [entry("처음", 1), entry("둘째", 5)] },
    { index: 1, startSec: 780, state: "done", modelId: "gemini-3.8-flash", entries: [{ speaker: "화자2", start: 5, end: 8, text: "짐작한 시각" }] },
    { index: 2, startSec: 1560, state: "pending" }
  ];
  const t = assembleTranscript(results);
  assert.deepEqual(t.sections.map((s) => s.modelId), ["gemini-transcribe-1", "gemini-3.8-flash", ""]);
  assert.equal(sectionNote(t.sections[0]), null);
  assert.match(sectionNote(t.sections[1]).text, /^13분부터: 일반 모델\(gemini-3\.8-flash\)이 받아적어 화자와 시각은 짐작이에요/);
  assert.match(sectionNote(t.sections[2]).text, /^26분부터: 아직 받아적지 못한 구간/);

  const text = transcriptToText({ ...t, startedAt: Date.UTC(2026, 11, 12, 5, 3) });
  const lines = text.trim().split("\n");
  assert.match(lines[0], /^대화 대본 · 2026년 12월 12일/);
  assert.match(lines[1], /녹음을 시작한 때부터 잰 시각/);
  assert.equal(lines[3], "[00:01–00:03] 화자1: 처음");
  assert.match(lines[5], /^\(13분부터: 일반 모델/);
  assert.match(lines[6], /^\[13:05–13:08\] 화자2: 짐작한 시각$/);
  assert.match(lines[7], /^\(26분부터: 아직 받아적지 못한/);
});

test("a transcript without times (Chrome speech text) has no time note", () => {
  const text = transcriptToText({ entries: [{ speaker: "", start: null, end: null, text: "안녕하세요" }], sections: [] });
  assert.equal(text, "대화 대본\n\n안녕하세요\n");
});
