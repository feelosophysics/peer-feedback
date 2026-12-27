// 초안·분석 호출을 스트리밍으로 받으며, 붐벼서 응답이 늦는 모델을 오래 기다리지 않는다.
// - 서버가 503을 1–3분 붙잡았다 돌려주는 일이 있어(2026-12-15 로그), "응답이 흘러오기 시작했는가"로 살아 있는지 본다.
// - 앞쪽 together개 모델은 처음부터 함께 보내고, 그 뒤 모델은 HEDGE_MS 동안 아무것도 오지 않을 때 더한다(보험).
//   nextWaveMs를 주면 그 시간이 지나도 끝난 답이 없을 때 다음 nextWave개를 함께 더한다. 앞 모델이 흘러오는 중이어도 보낸다.
//   앞 모델이 모두 실패하면 그 시간을 기다리지 않는다.
// - retryBusyModels에 든 모델은 붐빔(5xx)으로 실패해도 BUSY_RETRY_MS 뒤 한 번 더 보낸다. 다른 모델은 그동안 그대로 달린다.
// - 응답이 없는 모델은 FIRST_CHUNK_MAX_MS가 지나면 '늦은 모델'로 본다. 끊지 않고 계속 기다리되, 다음 모델로 넘어갈 때는 없는 셈 친다.
//   붐빌 때는 첫 응답이 2–4분 걸리기도 한다(2026-12-27 실측: 3.8이 116–231초). 이미 센 한도라 끊어서 얻는 것이 없다.
// - 이기는 쪽: 한 모델씩 시차를 둘 때는 먼저 흘러오기 시작한 모델을 남기고 나머지를 취소한다(앞 모델 우선).
//   firstToFinish면 흘러오기 시작해도 끊지 않고, 가장 먼저 답을 다 보낸 모델을 쓴다. 함께 보낸 요청은 이미 한도에
//   세어졌으니 끝까지 돌리는 편이 빠르다(생각이 긴 모델이 먼저 흘러와도 늦게 끝날 수 있다).
// - 다 보낸 답이 온전하지 않으면(accept) 이긴 것으로 치지 않고 다른 모델을 기다린다. 온전한 답이 끝내 없으면 그중 가장 나은 것을 쓴다.
// - 생각 중에는 글이 오지 않으므로 생각 요약(includeThoughts)도 살아 있다는 신호로 받는다. 거부하면 빼고 다시 보낸다.
// - 모든 모델이 붐빔(429·5xx)으로 실패하면 RETRY_ROUND_MS 쉬고 처음부터 한 번만 더 돈다.
// - 취소한 요청도 하루 한도에 센다(정리 한 번에 최대 모델 수만큼).
import { GEMINI_API_ROOT, buildGeminiRequest } from "./provider-gemini.js";
import { classifyLimitError } from "./model-limits.js";
import { usageOfGenerate } from "./timing.js";

export const HEDGE_MS = 60000; // 함께 보낸 모델 모두 이만큼 아무 응답이 없으면 보험 모델도 보낸다. 짧은 대화도 첫 응답이 약 30초라, 긴 대화에서 매번 출발하지 않게 60초로 둔다(2026-12-19 사용자 결정)
export const FIRST_CHUNK_MAX_MS = 90000; // 이만큼 아무 응답이 없으면 늦은 모델로 보고 다음으로 넘어간다(끊지는 않는다)
export const SILENT_MAX_MS = 5 * 60 * 1000; // 이만큼 아무 응답이 없으면 끊고 실패로 본다
export const STALL_MS = 60000; // 흘러오다 이만큼 멈추면 실패로 본다
export const RETRY_ROUND_MS = 10000; // 모두 붐벼 실패했을 때 한 바퀴 더 돌기 전에 쉬는 시간
export const BUSY_RETRY_MS = 10000; // retryBusyModels를 붐빔 뒤 다시 보내기 전에 쉬는 시간
const BUSY_STATUSES = [429, 500, 502, 503, 504];

/** SSE 본문을 읽어 data 줄의 JSON을 차례로 넘긴다. */
export async function readSseJson(body, onJson) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const flush = (block) => {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .join("");
    if (data && data !== "[DONE]") onJson(JSON.parse(data));
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const m = buf.slice(i).match(/^\r?\n\r?\n/);
      flush(buf.slice(0, i));
      buf = buf.slice(i + m[0].length);
    }
  }
  if (buf.trim()) flush(buf);
}

function httpError(status, message, extra = {}) {
  const err = new Error(`HTTP ${status}: ${message}`);
  return Object.assign(err, { status, serverMessage: message, ...extra });
}

async function readHttpError(res) {
  const raw = await res.text().catch(() => "");
  let message = raw.slice(0, 260);
  let reason = "";
  let quotaIds = [];
  try {
    const data = JSON.parse(raw);
    const e = Array.isArray(data) ? data[0]?.error : data?.error;
    message = e?.message || message;
    const details = e?.details || [];
    reason = details.map((d) => d.reason).filter(Boolean).join(",");
    quotaIds = details
      .flatMap((d) => (Array.isArray(d.violations) ? d.violations : []))
      .map((v) => [v.quotaId, v.quotaMetric].filter(Boolean).join(" "))
      .filter(Boolean);
  } catch {
    // 본문이 JSON이 아니면 앞부분만
  }
  return httpError(res.status, message, { reason, quotaIds });
}

/**
 * 한 모델에 스트리밍으로 보낸다. onChunk(kind: "thought" | "text")는 무엇이든 받을 때마다 불린다.
 * 돌려주는 값: { text, finishReason, usage }
 */
export async function streamGenerate({ apiKey, model, body, signal, onChunk, fetchImpl = fetch }) {
  const res = await fetchImpl(`${GEMINI_API_ROOT}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal
  });
  if (!res.ok) throw await readHttpError(res);
  let text = "";
  let finishReason = "";
  let usage = null;
  await readSseJson(res.body, (json) => {
    if (json?.error) throw httpError(json.error.code || 500, json.error.message || "stream error");
    if (json?.promptFeedback?.blockReason) throw new Error(`Gemini가 요청을 거절했습니다 (${json.promptFeedback.blockReason}).`);
    const cand = json?.candidates?.[0];
    for (const p of cand?.content?.parts || []) {
      if (typeof p.text !== "string") continue;
      if (p.thought) onChunk?.("thought", p.text);
      else {
        text += p.text;
        onChunk?.("text", text);
      }
    }
    if (cand?.finishReason) finishReason = cand.finishReason;
    usage = usageOfGenerate(json) || usage;
  });
  if (!text.trim()) throw new Error(`Gemini 응답에 글이 없습니다 (${finishReason || "empty"}).`);
  return { text, finishReason, usage };
}

const isKeyError = (err) =>
  /API_KEY_INVALID/.test(err.reason || "") || (err.status === 400 && /api key/i.test(err.message)) || err.status === 403;
const isThinkingRejection = (err) => err.status === 400 && /thought|thinking/i.test(String(err.serverMessage || err.message || ""));

/**
 * 모델들을 겹쳐 보내, 먼저 흘러오기 시작한 모델의 결과를 받는다.
 * together: 처음부터 함께 보낼 앞쪽 모델 수(1이면 한 모델씩 시차를 둔다). 나머지는 hedgeMs마다 하나씩 더한다.
 * accept({ text, finishReason }) → { ok, score }: 답이 온전한지. ok가 아니면 실패처럼 다루고, score가 0보다 크면 마지막 대안으로 남겨 둔다.
 * onPartial(text): 남은 모델이 쓰는 중인 글(초안 미리 보기용).
 * 돌려주는 값: { modelId, text, finishReason }
 */
export async function raceGemini({
  apiKey,
  models,
  prompt,
  json = true,
  thinkingLevels = {},
  signal,
  onLog,
  onModelUsed,
  onPartial,
  onTiming = null,
  skipMemory = null,
  together = 1,
  firstToFinish = false,
  accept = null,
  hedgeMs = HEDGE_MS,
  firstChunkMaxMs = FIRST_CHUNK_MAX_MS,
  silentMaxMs = SILENT_MAX_MS,
  stallMs = STALL_MS,
  retryRoundMs = RETRY_ROUND_MS,
  nextWave = 0,
  nextWaveMs = 0,
  retryBusyModels = [],
  busyRetryMs = BUSY_RETRY_MS,
  tickMs = 1000,
  now = () => Date.now(),
  fetchImpl = fetch
}) {
  if (!apiKey) throw new Error("Gemini 키를 먼저 넣어 주세요.");
  const usable = skipMemory ? skipMemory.filter(models) : [...models];
  let errors = models.filter((m) => !usable.includes(m)).map((m) => `${m}: 오늘 한도를 다 썼거나 쓸 수 없는 모델 (건너뜀)`);
  for (const m of models) if (!usable.includes(m)) onLog?.(`${m}: 오늘 한도를 다 썼거나 쓸 수 없는 모델이라 보내지 않습니다.`, "warn");
  if (usable.length === 0) throw Object.assign(new Error(`쓸 수 있는 모델이 없어요.\n- ${errors.join("\n- ")}`), { allModelsFailed: true });

  return await new Promise((resolve, reject) => {
    const queue = [...usable];
    const lanes = new Map(); // model → { ctrl, startedAt, alive, lastAt, noThoughts }
    let leader = null; // 살아 있다고 처음 알린 모델(이 모델이 있으면 보험을 보내지 않는다)
    let previewer = null; // 초안 미리 보기를 보여 주는 모델(firstToFinish에서 처음 글을 보낸 모델)
    let settled = false;
    let hedgeTimer = null;
    let waveTimer = null; // 다음 묶음(nextWave)의 출발을 기다리는 타이머
    const comeback = new Map(); // 붐벼서 다시 보내기를 기다리는 모델 → 타이머
    const cameBack = new Set(); // 이미 한 번 다시 보낸 모델
    const noThoughts = new Set(); // 생각 요약을 거부한 모델
    const noLevel = new Set(); // 생각 수준을 거부한 모델
    const busy = new Set(); // 붐빔으로 실패한 모델
    let retried = false;
    let resting = false; // 한 바퀴 더 돌기 전에 쉬는 중
    const running = () => [...lanes.values()].filter((l) => !l.late).length; // 늦은 모델을 뺀, 달리는 모델 수
    let spare = null; // 온전하지는 않지만 쓸 수는 있는 답 가운데 가장 나은 것: { score, answer }

    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedgeTimer);
      clearTimeout(waveTimer);
      for (const t of comeback.values()) clearTimeout(t);
      clearInterval(watch);
      signal?.removeEventListener?.("abort", onAbort);
      for (const lane of lanes.values()) lane.ctrl.abort();
      fn(v);
    };
    function onAbort() {
      finish(reject, signal.reason ?? new DOMException("Aborted", "AbortError"));
    }
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.("abort", onAbort, { once: true });

    const failAll = () => {
      if (spare) {
        onLog?.(`온전한 답을 준 모델이 없어 ${spare.answer.modelId}의 답에서 쓸 수 있는 부분을 씁니다.`, "warn");
        onModelUsed?.(spare.answer.modelId);
        finish(resolve, spare.answer);
        return;
      }
      const err = new Error(`Gemini 모델 호출에 모두 실패했습니다.\n- ${errors.join("\n- ")}`);
      err.allModelsFailed = true;
      finish(reject, err);
    };

    // 붐벼서 실패한 모델만 모아 잠시 쉬고 한 바퀴 더 돈다. 응답 없음·멈춤은 이미 오래 기다린 것이라 다시 보내지 않는다.
    // 쉬는 동안 늦은 모델이 응답하기 시작하면 다시 보내기를 미룬다(onChunk).
    function retryRound() {
      retried = true;
      resting = true;
      const again = usable.filter((m) => busy.has(m));
      onLog?.(`모델이 모두 붐벼 ${Math.round(retryRoundMs / 1000)}초 뒤 처음부터 한 번 더 시도합니다.`, "warn");
      hedgeTimer = setTimeout(() => {
        resting = false;
        errors = errors.filter((e) => !again.some((m) => e.startsWith(`${m}: `)));
        onTiming?.({ kind: "retryWait", model: again[0], ms: retryRoundMs });
        queue.push(...again);
        launchTogether();
      }, retryRoundMs);
    }

    // 앞쪽 together개를 한꺼번에 띄우고, 마지막 하나는 launchNext로 띄워 그 뒤 모델의 대기 시간을 건다.
    function launchTogether() {
      // 출발을 로그에 남긴다: 함께 보낸 모델 중 먼저 끝난 하나만 결과에 보여서, 나머지가 출발했는지 알 수 없었다.
      const starting = queue.slice(0, Math.max(1, Math.min(together, queue.length)));
      if (starting.length) onLog?.(`${starting.join(", ")}에 ${starting.length > 1 ? "함께 " : ""}보냅니다.`, "info");
      for (let i = 1; i < together && queue.length > 1; i += 1) startLane(queue.shift());
      // 묶음 타이머를 먼저 걸어 두면 보험 대기(armHedge)는 그 묶음이 출발한 뒤부터 센다.
      if (nextWave > 0 && nextWaveMs > 0 && queue.length > 1) waveTimer = setTimeout(() => launchWave(true), nextWaveMs);
      launchNext();
    }

    // 다음 묶음을 함께 띄운다. waited: 정해 둔 시간이 지나서인지(아니면 앞 모델이 모두 실패해서)
    function launchWave(waited) {
      clearTimeout(waveTimer);
      waveTimer = null;
      if (settled) return;
      const wave = queue.splice(0, nextWave);
      onLog?.(`${waited ? `${Math.round(nextWaveMs / 1000)}초 동안 끝난 답이 없어 ` : "앞 모델이 모두 실패하거나 늦어 "}${wave.join(", ")}에도 보냅니다.`, "info");
      for (const model of wave) startLane(model);
      if (!leader) armHedge();
    }

    // 붐빔으로 실패한 모델을 잠시 뒤 한 번 더 보낸다.
    function scheduleComeback(model) {
      cameBack.add(model);
      onLog?.(`${model}는 붐벼서 ${Math.round(busyRetryMs / 1000)}초 뒤 한 번 더 보냅니다.`, "info");
      comeback.set(model, setTimeout(() => {
        comeback.delete(model);
        if (settled) return;
        busy.delete(model);
        errors = errors.filter((e) => !e.startsWith(`${model}: `));
        startLane(model);
      }, busyRetryMs));
    }

    // 다음 모델을 띄운다. 띄울 모델이 없고 달리는 모델도 없으면 한 바퀴 더 돌거나 실패.
    function launchNext() {
      if (resting) return;
      clearTimeout(hedgeTimer);
      hedgeTimer = null;
      if (settled || leader) return;
      const model = queue.shift();
      if (!model) {
        if (running() > 0 || comeback.size > 0) return;
        // 쓸 수 있는 답이 이미 있으면 붐빈 모델을 다시 기다리지 않는다.
        if (!retried && busy.size > 0 && !spare) retryRound();
        // 늦은 모델이 남았으면 그 답을 기다린다. 쓸 수 있는 답이 이미 있으면 기다리지 않고 그것을 쓴다.
        else if (spare || lanes.size === 0) failAll();
        return;
      }
      startLane(model);
      armHedge();
    }

    // 달리는 모델이 모두 hedgeMs 동안 조용하면 다음(보험) 모델을 더한다.
    function armHedge() {
      if (!queue.length || hedgeTimer || waveTimer) return;
      hedgeTimer = setTimeout(() => {
        hedgeTimer = null;
        if (settled || leader) return;
        onLog?.(`${Math.round(hedgeMs / 1000)}초 동안 응답이 없어 ${queue[0]}에도 함께 보냅니다.`, "info");
        launchNext();
      }, hedgeMs);
    }

    // 한 모델이 실패했을 때: 다른 모델이 아직 달리면 보험 모델은 정해 둔 때를 기다리고, 아무도 없으면 바로 다음으로.
    function moveOn() {
      if (running() === 0 && waveTimer) launchWave(false);
      else if (running() === 0) launchNext();
      else if (!leader) armHedge();
    }

    // 실패한 모델이 살아 있던 대표·미리 보기였으면 아직 살아 있는 다른 모델에 넘긴다.
    function handOver(model) {
      const alive = [...lanes.entries()].find(([, l]) => l.alive)?.[0] || null;
      if (leader === model) leader = alive;
      if (previewer === model) previewer = null;
    }

    function dropLane(model, why, { requeue = false, record = true } = {}) {
      const lane = lanes.get(model);
      if (!lane) return;
      lanes.delete(model);
      lane.dropped = true;
      lane.ctrl.abort();
      if (record) onTiming?.({ kind: "server", model, ms: now() - lane.startedAt, ok: false, status: why });
      if (requeue) queue.push(model);
    }

    function startLane(model) {
      const ctrl = new AbortController();
      const lane = { ctrl, startedAt: now(), alive: false, lastAt: now(), dropped: false, late: false };
      lanes.set(model, lane);
      const thinkingLevel = noLevel.has(model) ? "" : thinkingLevels?.[model] || "";
      const body = buildGeminiRequest({ prompt, json, thinkingLevel });
      if (!noThoughts.has(model)) {
        body.generationConfig.thinkingConfig = { ...(body.generationConfig.thinkingConfig || {}), includeThoughts: true };
      }
      const onChunk = (kind, text) => {
        if (lane.dropped || settled) return;
        lane.lastAt = now();
        if (!lane.alive) {
          lane.alive = true;
          lane.late = false;
          onLog?.(`${model} 응답이 흘러오기 시작했어요 (${Math.round((now() - lane.startedAt) / 1000)}초${kind === "thought" ? " · 생각 중" : ""})`, "info");
          if (!leader) {
            leader = model;
            clearTimeout(hedgeTimer);
            hedgeTimer = null;
            if (resting) resting = retried = false; // 이 모델이 끝내 실패하면 그때 다시 돈다
            if (!firstToFinish) for (const other of [...lanes.keys()]) {
              if (other === model) continue;
              onLog?.(`${model}가 먼저 응답해 ${other} 요청을 취소합니다.`, "info");
              dropLane(other, "늦어 취소", { requeue: true });
            }
          }
        }
        if (kind !== "text") return;
        if (firstToFinish && !previewer) previewer = model;
        if ((firstToFinish ? previewer : leader) === model) onPartial?.(text);
      };
      streamGenerate({ apiKey, model, body, signal: ctrl.signal, onChunk, fetchImpl }).then(
        (res) => {
          if (lane.dropped || settled) return;
          lanes.delete(model);
          if (res.finishReason === "MAX_TOKENS") onLog?.(`${model}: 응답이 길이 한도에서 잘렸습니다.`, "warn");
          const answer = { modelId: model, text: res.text, finishReason: res.finishReason };
          const verdict = accept ? accept(answer) : { ok: true };
          onTiming?.({ kind: "server", model, ms: now() - lane.startedAt, ok: verdict.ok, tokens: res.usage, ...(verdict.ok ? {} : { status: "답이 온전하지 않음" }) });
          if (!verdict.ok) {
            errors.push(`${model}: 답이 온전하지 않음`);
            onLog?.(`${model}의 답이 온전하지 않아 쓰지 않습니다${lanes.size ? `(${[...lanes.keys()].join(", ")}를 기다립니다)` : ""}.`, "warn");
            if (verdict.score > (spare?.score || 0)) spare = { score: verdict.score, answer };
            handOver(model);
            moveOn();
            return;
          }
          onModelUsed?.(model);
          // 아직 달리던 모델은 여기서 멈춘다. 시간표에도 '멈춤'으로 남겨 출발했던 모델이 모두 보이게 한다.
          for (const [other, l] of lanes) onTiming?.({ kind: "server", model: other, ms: now() - l.startedAt, ok: false, cancelled: true, status: "멈춤" });
          if (firstToFinish && lanes.size) onLog?.(`${model}가 먼저 다 써서 나머지 요청(${[...lanes.keys()].join(", ")})을 멈춥니다.`, "info");
          finish(resolve, answer);
        },
        (err) => {
          if (lane.dropped || settled) return;
          lanes.delete(model);
          if (err.name === "AbortError") return;
          if (isKeyError(err)) {
            finish(reject, new Error(`Gemini 키를 쓸 수 없어요. 키를 다시 연결해 주세요. (${err.message})`));
            return;
          }
          // 생각 설정을 거부하면 거부한 쪽을 빼고 다시 보낸다. 어느 쪽인지 모르면 수준부터 뺀다.
          if (isThinkingRejection(err)) {
            const aboutThoughts = /include_?thoughts/i.test(String(err.serverMessage || ""));
            const dropLevel = Boolean(thinkingLevel) && !(aboutThoughts && !noThoughts.has(model));
            if (dropLevel || !noThoughts.has(model)) {
              (dropLevel ? noLevel : noThoughts).add(model);
              onLog?.(`${model}: ${dropLevel ? "생각 수준 설정" : "생각 요약"}을 받지 않아 빼고 다시 보냅니다.`, "warn");
              startLane(model);
              return;
            }
          }
          onTiming?.({ kind: "server", model, ms: now() - lane.startedAt, ok: false, status: err.status ?? "error" });
          const limit = skipMemory ? skipMemory.remember(model, err) : classifyLimitError(err);
          if (!limit && BUSY_STATUSES.includes(err.status)) busy.add(model);
          errors.push(`${model}: ${err.status ? `HTTP ${err.status} · ${String(err.serverMessage || "").slice(0, 120)}` : err.message}`);
          onLog?.(`${model} 실패(${err.status ? `HTTP ${err.status}` : err.message})${limit === "daily" ? " · 오늘 한도 다 씀" : ""}`, "warn");
          if (!limit && err.status >= 500 && retryBusyModels.includes(model) && !cameBack.has(model)) scheduleComeback(model);
          handOver(model);
          moveOn();
        }
      );
    }

    // 살아 있는지 감시: 처음 응답이 늦으면 기다리면서 다음으로, 끝내 없거나 흘러오다 멈추면 실패로 보고 다음으로.
    const watch = setInterval(() => {
      if (settled) return;
      const t = now();
      for (const [model, lane] of [...lanes.entries()]) {
        const silentFor = t - lane.lastAt;
        if (!lane.alive && !lane.late && silentFor >= firstChunkMaxMs && silentFor < silentMaxMs) {
          lane.late = true;
          onLog?.(`${model}가 붐벼서 ${Math.round(firstChunkMaxMs / 1000)}초째 응답이 없어요. 끊지 않고 계속 기다려요.`, "info");
          moveOn();
        } else if (!lane.alive && silentFor >= silentMaxMs) {
          errors.push(`${model}: ${Math.round(silentMaxMs / 1000)}초 동안 응답 없음`);
          onLog?.(`${model}: ${Math.round(silentMaxMs / 1000)}초 동안 응답이 없어 끊습니다.`, "warn");
          dropLane(model, "응답 없음");
          moveOn();
        } else if (lane.alive && silentFor >= stallMs) {
          errors.push(`${model}: 응답이 ${Math.round(stallMs / 1000)}초 멈춤`);
          onLog?.(`${model}: 응답이 ${Math.round(stallMs / 1000)}초 멈춰 끊습니다.`, "warn");
          dropLane(model, "멈춤");
          handOver(model);
          moveOn();
        }
      }
    }, tickMs);

    launchTogether();
  });
}

/** 쓰는 중인 JSON에서 초안 글(drafts[].text)을 꺼낸다. 닫히지 않은 마지막 글도 꺼낸다. */
export function partialDraftTexts(raw) {
  const start = String(raw || "").indexOf('"drafts"');
  if (start < 0) return [];
  const out = [];
  const re = /"text"\s*:\s*"((?:[^"\\]|\\.)*)("?)/g;
  re.lastIndex = start;
  let m;
  while ((m = re.exec(raw)) && out.length < 2) {
    const body = m[1].replace(/\\(u[0-9a-fA-F]{0,3})?$/, "");
    try {
      out.push(JSON.parse(`"${body}"`));
    } catch {
      out.push(body);
    }
  }
  return out;
}
