// 처리에 걸린 시간 기록: 녹음을 끝낸 뒤(또는 정리를 시작한 뒤) 초안이 나오기까지 어느 구간이 왜 오래 걸렸는지 가른다.
// 모델 호출 함수들이 onTiming(사건)으로 알리고, 여기서는 모은 사건을 요약·글로 바꾸기만 한다(화면 그리기는 timing-view.js).
//
// 사건(event) 형식: { phase, segment?, kind, model?, ms, ok?, cancelled?, status?, tokens? }
// - cancelled: 함께 보낸 모델 중 다른 모델이 먼저 끝나 멈춘 호출. 표에는 보이되 합계·대체 횟수에는 넣지 않는다.
// - phase: "early"(녹음 중 미리 받아적기) | "transcribe"(정리 중 받아적기) | "analysis"(초안·분석)
// - kind: "server"(요청을 보내고 응답이 올 때까지) | "retryWait"(붐빔·분당 한도로 다시 보내기 전 기다림)
//         | "pacerWait"(분당 한도를 넘지 않게 호출 사이를 띄움) | "upload"(Files API 업로드와 처리 확인)
// - tokens: { input, output, thoughts } — 응답에 들어 있는 사용량(없으면 비움)

/** 원인 분류와, 그 시간을 줄일 수 있는지에 대한 안내 */
export const TIMING_KINDS = [
  { key: "server", label: "서버 응답", hint: "모델과 출력량(생각 토큰 포함)에 달림" },
  { key: "retryWait", label: "붐빔 재시도 대기", hint: "설정으로 줄일 수 있음" },
  { key: "pacerWait", label: "분당 한도 간격", hint: "설정으로 줄일 수 있음" },
  { key: "upload", label: "업로드·처리 확인", hint: "대체로 줄이기 어려움" }
];

const PHASE_LABEL = { early: "녹음 중 미리 받아적기", transcribe: "받아적기", analysis: "초안·분석" };

/**
 * 새 기록. origin: 기다림이 시작된 시각(ms, 녹음을 끝낸 때나 정리를 시작한 때), originLabel: 그 이름
 * phases: { transcribe: { start, end }, analysis: { start, end, ok } } — 벽시계 시각(ms)이라 새로고침해도 남는다.
 */
export function createTiming({ origin = Date.now(), originLabel = "녹음 끝" } = {}) {
  return { origin, originLabel, phases: {}, events: [], doneAt: null, notes: [] };
}

/** 단계의 시작·끝을 적는다. 다시 시도하면 시작을 처음 값으로 두고 끝만 늦춘다(쉰 시간은 notes로 알린다). */
export function markPhase(timing, phase, edge, at = Date.now(), extra = {}) {
  if (!timing) return;
  const p = (timing.phases[phase] ||= {});
  if (edge === "start") p.start ??= at;
  else p.end = at;
  Object.assign(p, extra);
}

/** 한 번만 남길 안내(같은 글은 다시 넣지 않는다) */
export function addTimingNote(timing, text) {
  if (timing && !timing.notes.includes(text)) timing.notes.push(text);
}

/** Gemini generateContent 응답의 사용량 */
export function usageOfGenerate(json) {
  const u = json?.usageMetadata;
  if (!u) return null;
  return compactTokens({ input: u.promptTokenCount, output: u.candidatesTokenCount, thoughts: u.thoughtsTokenCount });
}

/** Interactions API(받아적기 전용 모델) 응답의 사용량. 필드 이름을 확인하지 못해 보이는 것만 담는다. */
export function usageOfInteraction(json) {
  const u = json?.usage;
  if (!u) return null;
  return compactTokens({
    input: u.total_input_tokens ?? u.input_tokens,
    output: u.total_output_tokens ?? u.output_tokens,
    thoughts: u.total_thought_tokens ?? u.thought_tokens
  });
}

function compactTokens(t) {
  const out = {};
  for (const [k, v] of Object.entries(t)) if (Number.isFinite(v)) out[k] = v;
  return Object.keys(out).length ? out : null;
}

/** 1234 → "1.2초", 75000 → "1분 15초" */
export function formatMs(ms) {
  if (!Number.isFinite(ms)) return "-";
  if (Math.abs(ms) < 50) return "0초";
  const sec = ms / 1000;
  if (sec < 10) return `${sec.toFixed(1)}초`;
  const s = Math.round(sec);
  if (s < 60) return `${s}초`;
  const m = Math.floor(s / 60);
  return `${m}분 ${s % 60}초`;
}

function sumByKind(events) {
  const out = Object.fromEntries(TIMING_KINDS.map((k) => [k.key, 0]));
  for (const e of events) if (e.kind in out && !e.cancelled && Number.isFinite(e.ms)) out[e.kind] += e.ms;
  return out;
}

/** 시도한 모델 순서(같은 모델이 이어지면 한 번만) */
function modelsTried(events) {
  const out = [];
  for (const e of events) if (e.kind === "server" && !e.cancelled && e.model && out.at(-1) !== e.model) out.push(e.model);
  return out;
}

function durationOf(p) {
  return p && Number.isFinite(p.start) && Number.isFinite(p.end) ? p.end - p.start : null;
}

/**
 * 기록을 화면·글에 쓰기 좋게 요약한다.
 * 돌려주는 값: { totalMs, originLabel, phases: [{ key, label, ms }], slowest, byKind: { phase: {kind: ms} },
 *   fallbacks: { phase: 대체 모델로 넘어간 횟수 }, analysisCalls: [...], segments: [...], earlyCount, notes }
 */
export function summarizeTiming(timing) {
  if (!timing) return null;
  const events = timing.events || [];
  const phaseEvents = (phase) => events.filter((e) => e.phase === phase);
  const phases = ["transcribe", "analysis"]
    .map((key) => ({ key, label: PHASE_LABEL[key], ms: durationOf(timing.phases[key]) }))
    .filter((p) => p.ms !== null);
  const slowest = phases.reduce((a, b) => (b.ms > (a?.ms ?? -1) ? b : a), null);
  const totalMs = Number.isFinite(timing.doneAt) && Number.isFinite(timing.origin) ? timing.doneAt - timing.origin : null;

  const byKind = {};
  const fallbacks = {};
  for (const phase of ["transcribe", "analysis"]) {
    byKind[phase] = sumByKind(phaseEvents(phase));
    // 받아적기는 조각마다 모델 순서가 따로라 조각별로 센다.
    if (phase === "transcribe") {
      const segs = [...new Set(phaseEvents(phase).map((e) => e.segment))];
      fallbacks[phase] = segs.reduce((n, s) => n + Math.max(0, modelsTried(phaseEvents(phase).filter((e) => e.segment === s)).length - 1), 0);
    } else {
      fallbacks[phase] = Math.max(0, modelsTried(phaseEvents(phase)).length - 1);
    }
  }

  const analysisCalls = phaseEvents("analysis")
    .filter((e) => e.kind === "server")
    .map((e) => ({ model: e.model, ms: e.ms, ok: e.ok !== false, cancelled: Boolean(e.cancelled), status: e.status ?? "", tokens: e.tokens || null }));

  const segIndexes = [...new Set(events.filter((e) => e.phase === "transcribe" || e.phase === "early").map((e) => e.segment))]
    .filter((s) => Number.isFinite(s))
    .sort((a, b) => a - b);
  const segments = segIndexes.map((segment) => {
    const evs = events.filter((e) => e.segment === segment && (e.phase === "transcribe" || e.phase === "early"));
    const okServer = evs.filter((e) => e.kind === "server" && e.ok !== false).at(-1);
    return {
      segment,
      early: evs.some((e) => e.phase === "early") && !evs.some((e) => e.phase === "transcribe"),
      model: okServer?.model || "",
      tried: modelsTried(evs),
      byKind: sumByKind(evs.filter((e) => e.phase === "transcribe")),
      earlyMs: sumByKind(evs.filter((e) => e.phase === "early")),
      tokens: okServer?.tokens || null
    };
  });

  return {
    totalMs,
    originLabel: timing.originLabel || "녹음 끝",
    phases,
    slowest,
    byKind,
    fallbacks,
    analysisCalls,
    segments,
    earlyCount: segments.filter((s) => s.early).length,
    notes: timing.notes || []
  };
}

/** 한 줄 요약: "녹음 끝 → 초안 3분 12초 · 가장 오래 걸린 단계: 초안·분석 2분 40초" */
export function timingHeadline(summary) {
  if (!summary) return "";
  const parts = [];
  if (summary.totalMs !== null) parts.push(`${summary.originLabel} → 초안 ${formatMs(summary.totalMs)}`);
  if (summary.slowest) parts.push(`가장 오래 걸린 단계: ${summary.slowest.label} ${formatMs(summary.slowest.ms)}`);
  return parts.join(" · ");
}

/** 초안·분석 호출 한 건의 결과 글. 다른 모델이 먼저 끝나 멈춘 호출은 실패와 구분한다. */
export function callResult(c) {
  if (c.ok) return "성공";
  if (c.cancelled) return "멈춤(다른 모델이 먼저 끝남)";
  return `실패(${c.status || "오류"})`;
}

function tokensText(t) {
  if (!t) return "-";
  const parts = [];
  if (t.input !== undefined) parts.push(`입력 ${t.input.toLocaleString("ko-KR")}`);
  if (t.output !== undefined) parts.push(`출력 ${t.output.toLocaleString("ko-KR")}`);
  if (t.thoughts !== undefined) parts.push(`생각 ${t.thoughts.toLocaleString("ko-KR")}`);
  return parts.join(" · ") || "-";
}

export { tokensText as formatTokens };

/** 복사용 글: 다음 개선을 판단할 수 있게 표 내용을 그대로 담는다. */
export function timingToText(summary) {
  if (!summary) return "";
  const lines = ["처리에 걸린 시간"];
  const head = timingHeadline(summary);
  if (head) lines.push(head);
  for (const n of summary.notes) lines.push(`※ ${n}`);
  lines.push("", "[단계]");
  for (const p of summary.phases) lines.push(`- ${p.label}: ${formatMs(p.ms)}`);
  if (summary.earlyCount) lines.push(`- 녹음 중 미리 받아적은 조각: ${summary.earlyCount}개(기다린 시간에 들지 않음)`);
  lines.push("", "[원인별 합계] 받아적기 · 초안·분석 — 줄일 수 있나");
  for (const k of TIMING_KINDS) {
    lines.push(`- ${k.label}: ${formatMs(summary.byKind.transcribe[k.key])} · ${formatMs(summary.byKind.analysis[k.key])} — ${k.hint}`);
  }
  lines.push(`- 대체 모델로 넘어감: ${summary.fallbacks.transcribe}번 · ${summary.fallbacks.analysis}번`);
  if (summary.analysisCalls.length) {
    lines.push("", "[초안·분석 호출]");
    summary.analysisCalls.forEach((c, i) => {
      lines.push(`${i + 1}. ${c.model} · ${formatMs(c.ms)} · ${callResult(c)} · 토큰 ${tokensText(c.tokens)}`);
    });
  }
  if (summary.segments.length) {
    lines.push("", "[조각별 받아적기]");
    for (const s of summary.segments) {
      const waits = s.byKind.retryWait + s.byKind.pacerWait;
      const what = s.early
        ? `녹음 중 미리 받아적음 · 서버 ${formatMs(s.earlyMs.server)}`
        : `서버 ${formatMs(s.byKind.server)} · 대기 ${formatMs(waits)} · 업로드 ${formatMs(s.byKind.upload)}`;
      const models = s.tried.length > 1 ? s.tried.join(" → ") : s.model || s.tried[0] || "-";
      lines.push(`- 조각 ${s.segment + 1}: ${models} · ${what}`);
    }
  }
  if (summary.segments.filter((s) => !s.early).length > 1) lines.push("", "받아적기는 조각 2개를 동시에 보내서, 원인별 합계가 단계 시간보다 클 수 있어요.");
  return `${lines.join("\n")}\n`;
}
