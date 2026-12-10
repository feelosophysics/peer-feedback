// 녹음 → 조각별 받아적기 → 하나의 대본 → 초안·분석까지의 흐름. 모델 호출 함수는 바깥에서 받아 테스트할 수 있다.
import { SEGMENT_CONTEXT_LINES, SEGMENT_OVERLAP_SECONDS } from "./constants.js";
import { mergeSegments } from "./chunking.js";
import { formatLabeledLine, parseLabeledTranscript } from "./transcript.js";
import { buildFullAnalysisPrompt, buildHabitAnalysisPrompt } from "./prompts.js";
import { mergeAnalysisParts } from "./habits.js";
import { normalizeConversationPoints } from "./metrics.js";
import { normalizeDrafts, parseModelJson, salvageDraftsFromText } from "./utils.js";

/** 받아적은 글을 줄로 읽는다. 화자 라벨 형식이 아니면 null */
export function parseSegmentText(text) {
  const parsed = parseLabeledTranscript(text);
  return parsed ? parsed.entries.map(({ speaker, start, end, text: t }) => ({ speaker, start, end, text: t })) : null;
}

/** 지금까지 성공한 조각을 이은 대본의 마지막 줄들(다음 조각에 글로 넘겨 라벨을 잇게 함) */
export function contextLinesBefore(results, index, count = SEGMENT_CONTEXT_LINES) {
  const done = results.filter((r) => r.index < index && r.state === "done" && Array.isArray(r.entries));
  if (done.length === 0) return [];
  const { entries } = mergeSegments(done);
  return entries.slice(-count).map((e) => `${e.speaker}: ${e.text}`);
}

/**
 * 아직 받아적지 않은(또는 실패한) 조각을 차례로 받아적는다. 성공한 조각은 다시 부르지 않는다.
 * segments: [{ index, startSec, blob }], results: [{ index, startSec, state, modelId, text, entries, error }]
 * transcribe({ blob, previousLines, overlapSec }) → { text, modelId }
 * 한 조각이 실패해도 다음 조각으로 넘어간다(그 조각만 나중에 다시 받아적을 수 있게).
 */
export async function transcribeSegments({ segments, results = [], transcribe, onProgress, signal }) {
  const byIndex = new Map(results.map((r) => [r.index, { ...r }]));
  for (const seg of segments) {
    if (!byIndex.has(seg.index)) byIndex.set(seg.index, { index: seg.index, startSec: seg.startSec, state: "pending" });
  }
  const ordered = () => [...byIndex.values()].sort((a, b) => a.index - b.index);
  for (const seg of [...segments].sort((a, b) => a.index - b.index)) {
    const cur = byIndex.get(seg.index);
    if (cur.state === "done") continue;
    if (signal?.aborted) break;
    cur.state = "working";
    cur.error = "";
    onProgress?.(ordered());
    const previousLines = contextLinesBefore(ordered(), seg.index);
    // 바로 앞 조각이 성공했을 때만 녹음이 겹친다(앞 조각이 빠졌으면 글 맥락만 넘김).
    const prev = byIndex.get(seg.index - 1);
    const overlapSec = seg.index > 0 && prev?.state === "done" ? SEGMENT_OVERLAP_SECONDS : 0;
    try {
      const { text, modelId } = await transcribe({ blob: seg.blob, previousLines, overlapSec, index: seg.index });
      const entries = parseSegmentText(text);
      if (!entries || entries.length === 0) throw new Error("받아적은 글에서 화자 라벨을 찾지 못했습니다.");
      Object.assign(cur, { state: "done", modelId, text, entries });
    } catch (err) {
      if (err.name === "AbortError") {
        cur.state = "pending";
        onProgress?.(ordered());
        throw err;
      }
      Object.assign(cur, { state: "failed", error: err.message });
    }
    onProgress?.(ordered());
  }
  return ordered();
}

/** 조각 결과를 이어 붙인 대본: { entries, sections, lines(모델에 보낼 줄) } */
export function assembleTranscript(results) {
  const { entries, sections } = mergeSegments(results.map((r) => ({ index: r.index, startSec: r.startSec, entries: r.state === "done" ? r.entries : null })));
  return { entries, sections };
}

/** 모델에 보낼 번호 붙은 대본. 시각은 짐작한 값이라 빼고, 화자 라벨이 없으면 발언만 보낸다. */
export function numberedTranscriptOf(entries, { unlabeled = false } = {}) {
  return entries.map((e, i) => `[${i + 1}] ${unlabeled ? e.text : `${e.speaker}: ${e.text}`}`).join("\n");
}

/** 대본 보기용 한 줄 형식 */
export function displayLines(entries) {
  return entries.map(formatLabeledLine);
}

function tryParse(text) {
  try {
    return parseModelJson(text);
  } catch {
    return null;
  }
}

/**
 * 초안 + 역할 + 포인트 + 말하기 관찰을 한 번에 받는다.
 * 응답이 길이 한도(MAX_TOKENS)에서 잘렸으면 초안은 살리고, 관찰만 대본을 반으로 나눠 두 번 더 부른다.
 * generate(prompt) → { text, modelId, finishReason }
 * 돌려주는 값: { drafts, points, analysisRaw, modelId, calls, partial }
 */
export async function analyzeConversation({ entries, generate, mission = null, tone, length, unlabeled = false, onLog }) {
  const speakers = [...new Set(entries.map((e) => e.speaker).filter(Boolean))];
  const numberedTranscript = numberedTranscriptOf(entries, { unlabeled });
  const first = await generate(buildFullAnalysisPrompt({ numberedTranscript, mission, tone, length, unlabeled }));
  let calls = 1;
  const parsed = first.finishReason === "MAX_TOKENS" ? null : tryParse(first.text);
  if (parsed) {
    return {
      drafts: normalizeDrafts(parsed.drafts, unlabeled ? ["화자1", "화자2"] : speakers),
      points: normalizeConversationPoints(parsed.points),
      analysisRaw: parsed,
      modelId: first.modelId,
      calls,
      partial: false
    };
  }
  const salvaged = salvageDraftsFromText(first.text);
  if (!salvaged) throw new Error(`모델 응답을 읽지 못했습니다(${first.finishReason || "형식 오류"}).`);
  onLog?.("응답이 길이 한도에서 끊겨 초안만 살리고, 대화 관찰은 대본을 반으로 나눠 다시 받습니다.", "warn");
  const half = Math.ceil(entries.length / 2);
  const ranges = [
    { from: 1, to: half },
    { from: half + 1, to: entries.length }
  ].filter((r) => r.from <= r.to);
  const parts = [];
  for (const range of ranges) {
    calls += 1;
    try {
      const res = await generate(buildHabitAnalysisPrompt({ numberedTranscript, mission, unlabeled, range }));
      const part = tryParse(res.text);
      if (part) parts.push(part);
      else onLog?.(`${range.from}–${range.to}번 줄 관찰 응답을 읽지 못했습니다.`, "warn");
    } catch (err) {
      onLog?.(`${range.from}–${range.to}번 줄 관찰 실패: ${err.message}`, "warn");
    }
  }
  return {
    drafts: normalizeDrafts(salvaged.drafts, unlabeled ? ["화자1", "화자2"] : speakers),
    points: [],
    analysisRaw: mergeAnalysisParts(parts),
    modelId: first.modelId,
    calls,
    partial: parts.length < ranges.length
  };
}
