import test from "node:test";
import assert from "node:assert/strict";

import {
  appendSegment,
  estimateCallCount,
  findOverlapPairs,
  mergeSegments,
  normalizeForMatch,
  planSegments,
  sectionNeedsCheck,
  swapSectionLabels,
  textSimilarity
} from "../src/chunking.js";
import { assembleTranscript, contextLinesBefore, transcribeSegments } from "../src/pipeline.js";
import { SEGMENT_OVERLAP_SECONDS } from "../src/constants.js";
import { createModelSkipMemory, nextPacificMidnight, classifyLimitError } from "../src/model-limits.js";

const line = (speaker, text, start = null) => ({ speaker, text, start, end: null });

test("normalizeForMatch and textSimilarity ignore spacing and punctuation, and treat a cut-off line as the same line", () => {
  assert.equal(normalizeForMatch("  그래서, 나눴어요! "), "그래서나눴어요");
  assert.equal(textSimilarity("그래서 함수를 나눴어요.", "그래서 함수를 나눴어요"), 1);
  // 경계에서 앞부분이 잘린 줄
  assert.equal(textSimilarity("함수를 나눴어요", "그래서 함수를 나눴어요"), 1);
  assert.ok(textSimilarity("점심 뭐 먹을까요", "테스트는 통과했어요") < 0.3);
});

test("appendSegment relabels the next segment by the overlapping lines and drops the duplicated lines", () => {
  const prev = [
    line("화자1", "이 함수는 왜 나눴어요?", 1180),
    line("화자2", "테스트하기 쉬우려고 나눴어요", 1185),
    line("화자1", "그럼 상태는", 1192)
  ];
  // 다음 조각에서는 같은 두 사람의 라벨이 뒤바뀌어 나왔다(먼저 말한 순서대로 붙였기 때문).
  const next = [
    line("화자1", "쉬우려고 나눴어요", 5),
    line("화자2", "그럼 상태는 어디에 둬요?", 12),
    line("화자1", "상태는 화면 밖에 둬요", 20)
  ];
  const pairs = findOverlapPairs(prev, next);
  assert.deepEqual(pairs.map((p) => [p.i, p.j]), [[1, 0], [2, 1]]);
  const res = appendSegment(prev, next, { offsetSec: 1180, section: 1 });
  assert.equal(res.status, "matched");
  assert.deepEqual(res.mapping, { 화자1: "화자2", 화자2: "화자1" });
  assert.equal(res.dropped, 2);
  assert.deepEqual(
    res.entries.map((e) => [e.speaker, e.text, e.start]),
    [
      ["화자1", "이 함수는 왜 나눴어요?", 1180],
      ["화자2", "테스트하기 쉬우려고 나눴어요", 1185],
      ["화자1", "그럼 상태는 어디에 둬요?", 1192], // 경계에서 잘린 쪽 대신 더 길게 적힌 쪽을 남김
      ["화자2", "상태는 화면 밖에 둬요", 1200]
    ]
  );
});

test("mergeSegments marks sections that need a check: no overlap, a missing segment, and the one after it", () => {
  const seg0 = [line("화자1", "안녕하세요 시작할게요", 0), line("화자2", "네 좋아요", 3)];
  const seg1 = [line("화자1", "전혀 다른 이야기입니다", 2)];
  const merged = mergeSegments([
    { index: 0, startSec: 0, entries: seg0 },
    { index: 1, startSec: 1180, entries: seg1 },
    { index: 2, startSec: 2380, entries: null },
    { index: 3, startSec: 3580, entries: [line("화자2", "마지막 조각이에요", 1)] }
  ]);
  assert.deepEqual(merged.sections.map((s) => s.status), ["first", "unmatched", "missing", "gap"]);
  assert.deepEqual(merged.sections.map(sectionNeedsCheck), [false, true, false, true]);
  assert.equal(merged.entries.length, 4);
  assert.equal(merged.entries[3].start, 3581);
  assert.equal(merged.entries[3].section, 3);

  // 구간 ⇄: 그 구간만 화자를 맞바꾼다.
  const swapped = swapSectionLabels(merged.entries, 1);
  assert.deepEqual(swapped.map((e) => e.speaker), ["화자1", "화자2", "화자2", "화자2"]);
});

test("planSegments overlaps the next segment and folds a very short tail into the last one", () => {
  assert.deepEqual(planSegments(600), [{ index: 0, startSec: 0, endSec: 600 }]);
  const two = planSegments(1800, { segmentSec: 1200, overlapSec: 20 });
  assert.deepEqual(two, [
    { index: 0, startSec: 0, endSec: 1200 },
    { index: 1, startSec: 1180, endSec: 1800 }
  ]);
  const tail = planSegments(2410, { segmentSec: 1200, overlapSec: 20 });
  assert.equal(tail.length, 2);
  assert.equal(tail[1].endSec, 2410);
  // 2시간 녹음: 받아적기 9번 + 초안·분석 1번
  assert.equal(planSegments(7200).length, 9);
  assert.equal(estimateCallCount(9), 10);
  // 받아적기 전용 모델은 화자 분리를 켜면 요청당 15분까지라, 어떤 길이든 조각이 900초를 넘지 않는다.
  for (let total = 60; total <= 4 * 3600; total += 7) {
    for (const p of planSegments(total)) assert.ok(p.endSec - p.startSec <= 900, `${total}초 녹음의 조각 ${p.index}`);
  }
});

test("transcribeSegments skips done segments, keeps going after a failure, and passes the previous lines", async () => {
  const seen = [];
  const replies = {
    0: "[00:01] 화자1: 처음 조각입니다\n[00:05] 화자2: 네 맞아요",
    1: new Error("HTTP 503"),
    2: "[00:02] 화자1: 세 번째 조각이에요"
  };
  const transcribe = async ({ index, previousLines, overlapSec }) => {
    seen.push({ index, previousLines, overlapSec });
    const r = replies[index];
    if (r instanceof Error) throw r;
    return { text: r, modelId: "m1" };
  };
  const segments = [0, 1, 2].map((index) => ({ index, startSec: index * 1180, blob: null }));
  const results = await transcribeSegments({ segments, transcribe });
  assert.deepEqual(results.map((r) => r.state), ["done", "failed", "done"]);
  assert.equal(seen[1].overlapSec, SEGMENT_OVERLAP_SECONDS); // 앞 조각이 성공했으니 녹음이 겹친다
  assert.deepEqual(seen[1].previousLines, ["화자1: 처음 조각입니다", "화자2: 네 맞아요"]);
  assert.equal(seen[2].overlapSec, 0); // 앞 조각이 빠졌으니 글 맥락만
  assert.equal(seen[2].previousLines.length, 2);

  // 다시 받아적기: 실패한 조각만 부른다.
  seen.length = 0;
  replies[1] = "[00:21] 화자2: 가운데 조각이에요";
  const retried = await transcribeSegments({ segments, results: results.map((r) => (r.state === "failed" ? { ...r, state: "pending" } : r)), transcribe });
  assert.deepEqual(seen.map((s) => s.index), [1]);
  assert.ok(retried.every((r) => r.state === "done"));
  assert.equal(contextLinesBefore(retried, 2).at(-1), "화자2: 가운데 조각이에요");
  assert.equal(assembleTranscript(retried).entries.length, 4);
});

test("model skip memory: a per-day 429 waits until Pacific midnight, a 404 is skipped for good", () => {
  const map = new Map();
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
  let now = Date.UTC(2026, 6, 1, 18, 0); // 태평양 11:00(여름, UTC-7)
  const memory = createModelSkipMemory({ storage, now: () => now });

  assert.equal(classifyLimitError({ status: 429, quotaIds: ["GenerateRequestsPerMinutePerProjectPerModel-FreeTier"] }), "");
  assert.equal(classifyLimitError({ status: 503 }), "");
  assert.equal(memory.remember("a", { status: 429, quotaIds: ["GenerateRequestsPerDayPerProjectPerModel-FreeTier"] }), "daily");
  assert.equal(memory.remember("b", { status: 404 }), "missing");
  assert.equal(memory.remember("c", { status: 429, quotaIds: [] }), "");
  assert.deepEqual(memory.filter(["a", "b", "c"]), ["c"]);
  assert.equal(memory.get("a").until, Date.UTC(2026, 6, 2, 7, 0)); // 여름 태평양 자정 = UTC 07:00

  // 다른 탭(같은 저장소)도 같은 기억을 읽는다.
  assert.deepEqual(createModelSkipMemory({ storage, now: () => now }).filter(["a", "b"]), []);

  now = Date.UTC(2026, 6, 2, 7, 1);
  assert.deepEqual(memory.filter(["a", "b", "c"]), ["a", "c"]);
  memory.clear();
  assert.deepEqual(memory.filter(["a", "b"]), ["a", "b"]);
});

test("nextPacificMidnight follows daylight saving time", () => {
  assert.equal(nextPacificMidnight(Date.UTC(2026, 11, 11, 20, 0)), Date.UTC(2026, 11, 12, 8, 0));
  assert.equal(nextPacificMidnight(Date.UTC(2026, 6, 1, 6, 59)), Date.UTC(2026, 6, 1, 7, 0));
  // 서머타임이 끝나는 날(2026-11-01) 전날 밤: 자정은 아직 서머타임
  assert.equal(nextPacificMidnight(Date.UTC(2026, 10, 1, 6, 0)), Date.UTC(2026, 10, 1, 7, 0));
  // 그날 낮: 다음 자정은 표준시
  assert.equal(nextPacificMidnight(Date.UTC(2026, 10, 1, 20, 0)), Date.UTC(2026, 10, 2, 8, 0));
});
