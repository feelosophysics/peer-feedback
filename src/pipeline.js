// 녹음 → 조각별 받아적기 → 하나의 대본 → 초안·분석까지의 흐름. 모델 호출 함수는 바깥에서 받아 테스트할 수 있다.
import { SEGMENT_CONTEXT_LINES, SEGMENT_OVERLAP_SECONDS, TRANSCRIBE_MODEL } from "./constants.js";
import { mergeSegments, sectionNeedsCheck } from "./chunking.js";
import { formatLabeledLine, parseLabeledTranscript } from "./transcript.js";
import { buildFullAnalysisPrompt, buildHabitAnalysisPrompt } from "./prompts.js";
import { gradeDraftAnswer, normalizeCriteria, normalizeDrafts, parseModelJson, salvageDraftsFromText } from "./utils.js";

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
 * 아직 받아적지 않은(또는 실패한) 조각을 받아적는다. 성공한 조각은 다시 부르지 않는다.
 * 조각 concurrency개를 동시에 보낸다(받아적기 전용 모델은 앞 조각 맥락이 필요 없다).
 * segments: [{ index, startSec, blob }], results: [{ index, startSec, state, modelId, text, entries, error }]
 * transcribe({ blob, previousLines, overlapSec, index }) → { text, modelId, entries?, silent? } — entries가 있으면 글을 다시 읽지 않는다.
 * silent면 말소리가 없는 조각이다: 실패가 아니라 빈 줄로 끝난 것으로 두어 초안 쓰기를 막지 않는다.
 * 한 조각이 실패해도 다른 조각은 계속한다(그 조각만 나중에 다시 받아적을 수 있게).
 * 취소되면 새 조각을 시작하지 않고, 보낸 조각이 모두 멈춘 뒤 AbortError를 던진다.
 * early: 녹음 중에 이미 보낸 조각의 결과 Promise(index → Promise<{ text, modelId, entries }>). 그 조각은 다시 보내지 않고
 * 결과를 기다리며, 실패했을 때만 transcribe로 다시 받아적는다.
 */
export async function transcribeSegments({ segments, results = [], transcribe, onProgress, signal, concurrency = 1, early = null }) {
  const byIndex = new Map(results.map((r) => [r.index, { ...r }]));
  for (const seg of segments) {
    if (!byIndex.has(seg.index)) byIndex.set(seg.index, { index: seg.index, startSec: seg.startSec, state: "pending" });
  }
  const ordered = () => [...byIndex.values()].sort((a, b) => a.index - b.index);
  const queue = [...segments].sort((a, b) => a.index - b.index).filter((s) => byIndex.get(s.index).state !== "done");
  let aborted = null;

  async function runOne(seg) {
    const cur = byIndex.get(seg.index);
    cur.state = "working";
    cur.error = "";
    onProgress?.(ordered());
    // 일반 모델로 받아적게 될 때 쓰는 맥락: 지금까지 끝난 앞 조각의 끝줄, 바로 앞 조각이 끝났을 때만 녹음 겹침 안내
    const previousLines = contextLinesBefore(ordered(), seg.index);
    const prev = byIndex.get(seg.index - 1);
    const overlapSec = seg.index > 0 && prev?.state === "done" ? SEGMENT_OVERLAP_SECONDS : 0;
    try {
      const pre = early?.get(seg.index) ? await settleUnlessAborted(early.get(seg.index), signal) : null;
      const res = pre?.value || (await transcribe({ blob: seg.blob, previousLines, overlapSec, index: seg.index }));
      const entries = Array.isArray(res.entries) ? res.entries : parseSegmentText(res.text);
      const silent = Boolean(res.silent);
      if (!silent && (!entries || entries.length === 0)) throw new Error("받아적은 글에서 화자 라벨을 찾지 못했습니다.");
      Object.assign(cur, { state: "done", modelId: res.modelId, text: res.text, entries: silent ? [] : entries, silent });
    } catch (err) {
      if (err.name === "AbortError") {
        cur.state = "pending";
        aborted ||= err;
      } else {
        Object.assign(cur, { state: "failed", error: err.message });
      }
    }
    onProgress?.(ordered());
  }

  async function worker() {
    while (queue.length && !aborted && !signal?.aborted) await runOne(queue.shift());
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, worker));
  if (aborted) throw aborted;
  return ordered();
}

/** promise가 끝나기를 기다린다. 성공하면 { value }, 실패하면 null. 그 사이 취소되면 AbortError를 던진다. */
function settleUnlessAborted(promise, signal) {
  const settled = promise.then(
    (value) => ({ value }),
    (err) => (err?.name === "AbortError" ? Promise.reject(err) : null)
  );
  if (!signal) return settled;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    settled.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * 보관함의 조각 목록과 지금까지의 조각 결과를 맞춘다: 결과가 없는 조각은 pending으로 더하고,
 * 끝나지 않은 채 남은 working(녹음 중 보낸 조각, 새로고침으로 끊긴 조각)은 pending으로 돌린다.
 * 녹음을 멈춘 뒤에야 생기는 마지막 조각이 빠지지 않게 받아적기 전에 늘 부른다.
 */
export function reconcileSegmentResults(results = [], segments = []) {
  const byIndex = new Map(results.map((r) => [r.index, r.state === "working" ? { ...r, state: "pending" } : { ...r }]));
  for (const seg of segments) {
    if (!byIndex.has(seg.index)) byIndex.set(seg.index, { index: seg.index, startSec: seg.startSec, state: "pending" });
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

/**
 * 조각 결과를 이어 붙인 대본: { entries, sections }.
 * 구간(section)마다 받아적은 모델(modelId)을 붙여, 받아적기 전용 모델이 아닌 구간(화자·시각 짐작)을 화면에 표시할 수 있게 한다.
 */
export function assembleTranscript(results, { team = false } = {}) {
  const { entries, sections } = mergeSegments(
    results.map((r) => ({ index: r.index, startSec: r.startSec, entries: r.state === "done" ? r.entries : null })),
    { team }
  );
  const modelOf = new Map(results.map((r) => [r.index, r.state === "done" ? r.modelId || "" : ""]));
  return { entries, sections: sections.map((s) => ({ ...s, modelId: modelOf.get(s.index) || "" })) };
}

/** 모델에 보낼 번호 붙은 대본. 시각은 짐작한 값이라 빼고, 화자 라벨이 없으면 발언만 보낸다. */
export function numberedTranscriptOf(entries, { unlabeled = false } = {}) {
  return entries.map((e, i) => `[${i + 1}] ${unlabeled ? e.text : `${e.speaker}: ${e.text}`}`).join("\n");
}

/**
 * 대본 구간(조각)마다 읽는 사람이 알아야 할 안내. 돌려주는 값: { text, canSwap } | null
 * - 받아적지 못한 구간, 말소리가 없는 구간, 팀 미션에서 멘토의 말이 없는 구간(team.js), 일반 모델이 받아적어 화자·시각이 짐작인 구간, 이음새에서 화자를 확실히 맞추지 못한 구간
 */
export function sectionNote(section) {
  if (!section) return null;
  const from = `${Math.round((section.startSec || 0) / 60)}분부터`;
  if (section.missing) return { text: `${from}: 아직 받아적지 못한 구간이에요.`, canSwap: false };
  if (section.status === "silent") return { text: `${from}: 말소리를 찾지 못해 비워 둔 구간이에요.`, canSwap: false };
  const parts = [];
  if (section.noMentor) parts.push("멘토로 본 사람의 말이 없어요. 멘토가 말했다면 다른 번호로 적혀 있을 수 있어요");
  if (section.modelId && section.modelId !== TRANSCRIBE_MODEL) parts.push(`일반 모델(${section.modelId})이 받아적어 화자와 시각은 짐작이에요`);
  if (sectionNeedsCheck(section)) {
    parts.push(section.status === "gap" ? "앞 조각을 받아적지 못해 이어진 부분이에요" : "조각 이음새에서 화자를 확실히 맞추지 못한 부분이에요");
  }
  return parts.length ? { text: `${from}: ${parts.join(". ")}.`, canSwap: sectionNeedsCheck(section) } : null;
}

/**
 * 대본을 구간 순서대로 펼친다: [{ note }, { entry, number }, ...]. 안내가 필요한 구간 앞에 note가 온다.
 * 구간이 없는 대본(Chrome 받아적기 글)이면 줄만 돌려준다.
 */
export function transcriptRows({ entries = [], sections = [] }) {
  const rows = [];
  const bySection = new Map();
  entries.forEach((entry, i) => {
    const key = entry.section ?? null;
    if (!bySection.has(key)) bySection.set(key, []);
    bySection.get(key).push({ entry, number: i + 1 });
  });
  const ordered = [...sections].sort((a, b) => a.index - b.index);
  for (const sec of ordered) {
    const note = sectionNote(sec);
    if (note) rows.push({ note: { ...note, section: sec.index } });
    rows.push(...(bySection.get(sec.index) || []));
    bySection.delete(sec.index);
  }
  for (const rest of bySection.values()) rows.push(...rest);
  return rows;
}

/** 복사·내려받기용 대본 글. startedAt: 녹음 시작 시각(ms) */
export function transcriptToText({ entries = [], sections = [], startedAt = null }) {
  const when = Number.isFinite(startedAt)
    ? new Date(startedAt).toLocaleString("ko-KR", { year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "";
  const hasTimes = entries.some((e) => Number.isFinite(e.start));
  const head = [`대화 대본${when ? ` · ${when} 녹음` : ""}`];
  if (hasTimes) head.push("[시작–끝]은 녹음을 시작한 때부터 잰 시각이에요.");
  const body = transcriptRows({ entries, sections }).map((row) => (row.note ? `(${row.note.text})` : formatLabeledLine(row.entry)));
  return `${head.join("\n")}\n\n${body.join("\n")}\n`;
}

function tryParse(text) {
  try {
    return parseModelJson(text);
  } catch {
    return null;
  }
}

/**
 * 초안 + 초안 점검 + 역할 + 말하기 관찰을 한 번에 받는다.
 * 응답이 길이 한도(MAX_TOKENS)에서 잘렸으면 초안은 살리고, 돌아보기 관찰만 한 번 더 부른다.
 * memo: 사용자가 '초안에 참고'를 켠 메모(초안에만 쓰고, 잘린 뒤의 관찰 전용 호출에는 보내지 않는다)
 * edits: 지시문 창에서 고친 구역(초안 쓰는 법에만 쓰여, 관찰 전용 호출에는 보내지 않는다)
 * generate(prompt, { accept }) → { text, modelId, finishReason } — accept(답)는 여러 모델에 함께 보낼 때 온전한 답을 가리는 데 쓴다.
 * 돌려주는 값: { drafts, criteria(없으면 null), analysisRaw, modelId, calls, partial }
 */
export async function analyzeConversation({ entries, sections = [], generate, mission = null, unlabeled = false, memo = "", edits = {}, onLog }) {
  const team = Boolean(mission?.team);
  // 팀 미션의 초안은 화자 라벨이 아니라 "멘토"·"팀" 두 값으로 받는다(team.js).
  const speakers = team ? ["멘토", "팀"] : [...new Set(entries.map((e) => e.speaker).filter(Boolean))];
  const numberedTranscript = numberedTranscriptOf(entries, { unlabeled });
  // 한 사람만 말한 대본이면 초안이 하나뿐인 답도 온전한 것으로 본다.
  const need = !unlabeled && speakers.length < 2 ? 1 : 2;
  const first = await generate(buildFullAnalysisPrompt({ numberedTranscript, mission, unlabeled, memo, edits, team }), {
    accept: (res) => gradeDraftAnswer(res, { need })
  });
  let calls = 1;
  const parsed = first.finishReason === "MAX_TOKENS" ? null : tryParse(first.text);
  if (parsed) {
    const drafts = normalizeDrafts(parsed.drafts, unlabeled && !team ? ["화자1", "화자2"] : speakers);
    return {
      drafts,
      criteria: normalizeCriteria(parsed.criteria, drafts),
      analysisRaw: parsed,
      modelId: first.modelId,
      calls,
      partial: false
    };
  }
  const salvaged = salvageDraftsFromText(first.text);
  if (!salvaged) throw new Error(`모델 응답을 읽지 못했습니다(${first.finishReason || "형식 오류"}).`);
  onLog?.("응답이 길이 한도에서 끊겨 초안만 살리고, 돌아보기 관찰은 따로 한 번 더 받습니다.", "warn");
  calls += 1;
  let analysisRaw = {};
  try {
    const res = await generate(buildHabitAnalysisPrompt({ numberedTranscript, mission, unlabeled, team }), {
      accept: ({ text }) => ({ ok: Boolean(tryParse(text)), score: 0 })
    });
    analysisRaw = tryParse(res.text) || {};
    if (!tryParse(res.text)) onLog?.("돌아보기 관찰 응답을 읽지 못했습니다.", "warn");
  } catch (err) {
    onLog?.(`돌아보기 관찰 실패: ${err.message}`, "warn");
  }
  return {
    drafts: normalizeDrafts(salvaged.drafts, unlabeled && !team ? ["화자1", "화자2"] : speakers),
    criteria: null,
    analysisRaw,
    modelId: first.modelId,
    calls,
    partial: Object.keys(analysisRaw).length === 0
  };
}
