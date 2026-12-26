// 초안·분석 겹쳐 보내기: 늦는 모델을 기다리지 않고, 먼저 흘러오기 시작한 모델을 쓴다.
import test from "node:test";
import assert from "node:assert/strict";
import { GEMINI_ANALYSIS_MODELS, GEMINI_ANALYSIS_THINKING_LEVELS, GEMINI_ANALYSIS_TOGETHER } from "../src/constants.js";
import { partialDraftTexts, raceGemini, readSseJson } from "../src/gemini-race.js";
import { analyzeConversation } from "../src/pipeline.js";
import { normalizeDrafts } from "../src/utils.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const part = (text, thought = false) => ({ candidates: [{ content: { parts: [{ text, ...(thought ? { thought: true } : {}) }] } }] });

/** 모델별 시나리오: { delay, status } 이면 delay 뒤 HTTP 오류, { chunks: [[ms, obj]...] } 이면 스트림 */
function fakeFetch(plan, calls) {
  return async (url, { body, signal }) => {
    const model = decodeURIComponent(url.match(/models\/([^:]+):/)[1]);
    calls.push({ model, body: JSON.parse(body) });
    const p = plan[model];
    const abortable = (ms) =>
      new Promise((res, rej) => {
        const t = setTimeout(res, ms);
        signal.addEventListener("abort", () => {
          clearTimeout(t);
          rej(new DOMException("Aborted", "AbortError"));
        });
      });
    if (p.status) {
      await abortable(p.delay);
      return { ok: false, status: p.status, text: async () => JSON.stringify({ error: { message: "high demand" } }), headers: { get: () => null } };
    }
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      async start(ctrl) {
        try {
          for (const [ms, obj] of p.chunks) {
            await abortable(ms);
            ctrl.enqueue(enc.encode(sse(obj)));
          }
          ctrl.close();
        } catch (e) {
          ctrl.error(e);
        }
      }
    });
    return { ok: true, status: 200, body: stream };
  };
}

const opts = { apiKey: "k", prompt: "p", hedgeMs: 40, firstChunkMaxMs: 400, stallMs: 400, retryRoundMs: 20, tickMs: 10 };

test("a slow-failing first model does not block: the hedged second model wins and the first is cancelled", async () => {
  const calls = [];
  const logs = [];
  const partials = [];
  const res = await raceGemini({
    ...opts,
    models: ["m1", "m2", "m3"],
    onLog: (m) => logs.push(m),
    onPartial: (t) => partials.push(t),
    fetchImpl: fakeFetch(
      {
        m1: { delay: 5000, status: 503 }, // 서버가 오래 붙잡았다 실패
        m2: { chunks: [[10, part("생각", true)], [10, part('{"drafts":[{"text":"안')], [10, part('녕"}]}')]] },
        m3: { chunks: [[10, part("{}")]] }
      },
      calls
    )
  });
  assert.equal(res.modelId, "m2");
  assert.equal(res.text, '{"drafts":[{"text":"안녕"}]}');
  assert.deepEqual(calls.map((c) => c.model), ["m1", "m2"]); // m2가 살아 있어 m3은 보내지 않음
  assert.equal(calls[0].body.generationConfig.thinkingConfig.includeThoughts, true);
  assert.ok(logs.some((l) => /m2가 먼저 응답해 m1 요청을 취소/.test(l)));
  assert.equal(partialDraftTexts(partials.at(-1))[0], "안녕");
});

test("the first model keeps its turn when it starts streaming before the hedge time", async () => {
  const calls = [];
  const res = await raceGemini({
    ...opts,
    models: ["m1", "m2"],
    fetchImpl: fakeFetch({ m1: { chunks: [[5, part("생각", true)], [100, part("{}")]] }, m2: { chunks: [[1, part("{}")]] } }, calls)
  });
  assert.equal(res.modelId, "m1");
  assert.deepEqual(calls.map((c) => c.model), ["m1"]);
});

test("a quick failure moves on at once, and all failing reports every model", async () => {
  const calls = [];
  const res = await raceGemini({
    ...opts,
    models: ["m1", "m2"],
    fetchImpl: fakeFetch({ m1: { delay: 1, status: 503 }, m2: { chunks: [[1, part("{}")]] } }, calls)
  });
  assert.equal(res.modelId, "m2");

  await assert.rejects(
    raceGemini({ ...opts, models: ["m1", "m2"], fetchImpl: fakeFetch({ m1: { delay: 1, status: 503 }, m2: { delay: 1, status: 500 } }, []) }),
    (err) => err.allModelsFailed && /m1: HTTP 503/.test(err.message) && /m2: HTTP 500/.test(err.message)
  );
});

test("a silent model is cut after the first-chunk limit; a leader that stalls hands over", async () => {
  const res = await raceGemini({
    ...opts,
    models: ["m1", "m2"],
    hedgeMs: 10000, // 겹쳐 보내기 없이 응답 없음 한도만으로 넘어가는지
    fetchImpl: fakeFetch({ m1: { chunks: [[5000, part("{}")]] }, m2: { chunks: [[1, part("{}")]] } }, [])
  });
  assert.equal(res.modelId, "m2");

  const stalled = await raceGemini({
    ...opts,
    models: ["m1", "m2"],
    fetchImpl: fakeFetch({ m1: { chunks: [[1, part("생각", true)], [5000, part("{}")]] }, m2: { chunks: [[1, part("{}")]] } }, [])
  });
  assert.equal(stalled.modelId, "m2");
});

test("a model that rejects thought summaries is resent without them", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.generationConfig.thinkingConfig?.includeThoughts) {
      return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: "includeThoughts is not supported" } }) };
    }
    return fakeFetch({ m1: { chunks: [[1, part("{}")]] } }, [])(url, init);
  };
  const res = await raceGemini({ ...opts, models: ["m1"], fetchImpl });
  assert.equal(res.modelId, "m1");
  assert.equal(calls.length, 2);
});

test("when every model is busy, only the busy ones are tried once more after a pause", async () => {
  const calls = [];
  const waits = [];
  let t0 = 0;
  const fetchImpl = async (url, init) => {
    const model = decodeURIComponent(url.match(/models\/([^:]+):/)[1]);
    if (model === "m1" && calls.some((c) => c.model === "m1")) {
      assert.ok(Date.now() - t0 >= 15); // 쉬었다가 다시 보낸다
      return fakeFetch({ m1: { chunks: [[1, part("{}")]] } }, calls)(url, init);
    }
    t0 = Date.now();
    return fakeFetch({ m1: { delay: 1, status: 503 }, m2: { delay: 1, status: 404 } }, calls)(url, init);
  };
  const res = await raceGemini({ ...opts, models: ["m1", "m2"], fetchImpl, onTiming: (e) => e.kind === "retryWait" && waits.push(e.ms) });
  assert.equal(res.modelId, "m1");
  assert.deepEqual(calls.map((c) => c.model), ["m1", "m2", "m1"]); // 없는 모델(404)은 다시 보내지 않음
  assert.deepEqual(waits, [20]);

  const again = [];
  await assert.rejects(
    raceGemini({ ...opts, models: ["m1", "m2"], fetchImpl: fakeFetch({ m1: { delay: 1, status: 503 }, m2: { delay: 1, status: 503 } }, again) }),
    (err) => err.allModelsFailed && err.message.match(/m1: /g).length === 1
  );
  assert.equal(again.length, 4); // 한 바퀴만 더 돌고 멈춘다
});

test("cancelling during the pause stops the retry", async () => {
  const calls = [];
  const ctrl = new AbortController();
  const run = raceGemini({
    ...opts,
    retryRoundMs: 60,
    models: ["m1"],
    signal: ctrl.signal,
    fetchImpl: fakeFetch({ m1: { delay: 1, status: 503 } }, calls)
  });
  setTimeout(() => ctrl.abort(), 30);
  await assert.rejects(run, (err) => err.name === "AbortError");
  await wait(60);
  assert.equal(calls.length, 1);
});

test("a model that rejects the thinking level is resent without it, keeping thought summaries", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    const cfg = JSON.parse(init.body).generationConfig.thinkingConfig;
    sent.push(cfg);
    if (cfg?.thinkingLevel) return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: "Unknown name \"thinkingLevel\" at 'generation_config.thinking_config'" } }) };
    return fakeFetch({ m1: { chunks: [[1, part("{}")]] } }, [])(url, init);
  };
  const res = await raceGemini({ ...opts, models: ["m1"], thinkingLevels: { m1: "low" }, fetchImpl });
  assert.equal(res.modelId, "m1");
  assert.deepEqual(sent, [{ thinkingLevel: "low", includeThoughts: true }, { includeThoughts: true }]);

  // 둘 다 거부해도 설정 없이 한 번 더 보내 결과를 받는다
  const bare = [];
  const strict = async (url, init) => {
    const cfg = JSON.parse(init.body).generationConfig.thinkingConfig;
    bare.push(cfg);
    if (cfg) return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: "thinking is not supported" } }) };
    return fakeFetch({ m1: { chunks: [[1, part("{}")]] } }, [])(url, init);
  };
  assert.equal((await raceGemini({ ...opts, models: ["m1"], thinkingLevels: { m1: "low" }, fetchImpl: strict })).modelId, "m1");
  assert.equal(bare.length, 3);
});

test("together sends the first models at once; the first to stream wins and the insurance model is not sent", async () => {
  const calls = [];
  const logs = [];
  const res = await raceGemini({
    ...opts,
    together: 3,
    models: ["m1", "m2", "m3", "m4"],
    onLog: (m) => logs.push(m),
    fetchImpl: fakeFetch(
      {
        m1: { chunks: [[30, part("{}")]] },
        m2: { chunks: [[5, part("생각", true)], [5, part("{}")]] },
        m3: { chunks: [[30, part("{}")]] },
        m4: { chunks: [[1, part("{}")]] }
      },
      calls
    )
  });
  assert.equal(res.modelId, "m2");
  assert.deepEqual(calls.map((c) => c.model), ["m1", "m2", "m3"]);
  assert.ok(logs.some((l) => /m2가 먼저 응답해 m1 요청을 취소/.test(l)));
  assert.ok(logs.some((l) => /m2가 먼저 응답해 m3 요청을 취소/.test(l)));
});

test("firstToFinish keeps every model running and uses the first one to finish, not the first to stream", async () => {
  const calls = [];
  const logs = [];
  const partials = [];
  const res = await raceGemini({
    ...opts,
    together: 3,
    firstToFinish: true,
    models: ["m1", "m2", "m3", "m4"],
    onLog: (m) => logs.push(m),
    onPartial: (t) => partials.push(t),
    fetchImpl: fakeFetch(
      {
        m1: { chunks: [[2, part("생각", true)], [200, part('{"drafts":[{"text":"늦음"}]}')]] }, // 먼저 흘러오지만 늦게 끝남
        m2: { chunks: [[20, part('{"drafts":[{"text":"빠')], [10, part('름"}]}')]] },
        m3: { delay: 1, status: 503 },
        m4: { chunks: [[1, part("{}")]] }
      },
      calls
    )
  });
  assert.equal(res.modelId, "m2");
  assert.deepEqual(calls.map((c) => c.model), ["m1", "m2", "m3"]); // 누군가 살아 있어 보험은 보내지 않음
  assert.ok(!logs.some((l) => /요청을 취소합니다/.test(l)));
  assert.ok(logs.some((l) => /m2가 먼저 다 써서 나머지 요청\(m1\)을 멈춥니다/.test(l)));
  assert.equal(partialDraftTexts(partials.at(-1))[0], "빠름");
});

test("the log shows every model that starts, and models still running when one finishes are timed as stopped", async () => {
  const logs = [];
  const timings = [];
  const res = await raceGemini({
    ...opts,
    together: 3,
    firstToFinish: true,
    models: ["m1", "m2", "m3", "m4"],
    onLog: (m) => logs.push(m),
    onTiming: (e) => timings.push(e),
    fetchImpl: fakeFetch(
      {
        m1: { chunks: [[300, part("{}")]] },
        m2: { delay: 1, status: 503 },
        m3: { chunks: [[300, part("{}")]] },
        m4: { chunks: [[1, part("{}")]] }
      },
      []
    )
  });
  assert.equal(res.modelId, "m4");
  assert.ok(logs.some((l) => l === "m1, m2, m3에 함께 보냅니다."));
  assert.ok(logs.some((l) => /m4에도 함께 보냅니다/.test(l)));
  const stopped = timings.filter((e) => e.cancelled).map((e) => e.model).sort();
  assert.deepEqual(stopped, ["m1", "m3"]);
  assert.ok(timings.some((e) => e.model === "m2" && e.ok === false && !e.cancelled));
});

test("models skipped for the day are named in the log", async () => {
  const logs = [];
  const skipMemory = { filter: (ms) => ms.filter((m) => m !== "m1"), remember: () => null };
  await raceGemini({ ...opts, together: 2, models: ["m1", "m2"], skipMemory, onLog: (m) => logs.push(m), fetchImpl: fakeFetch({ m2: { chunks: [[1, part("{}")]] } }, []) });
  assert.ok(logs.some((l) => /^m1: 오늘 한도를 다 썼거나/.test(l)));
  assert.ok(logs.some((l) => l === "m2에 보냅니다."));
});

test("firstToFinish moves the preview to another model when the previewing one fails", async () => {
  const partials = [];
  const res = await raceGemini({
    ...opts,
    together: 2,
    firstToFinish: true,
    models: ["m1", "m2"],
    onPartial: (t) => partials.push(t),
    fetchImpl: fakeFetch(
      {
        m1: { chunks: [[2, part('{"drafts":[{"text":"하나')], [500, part('"}]}')]] }, // 쓰다가 멈춤
        m2: { chunks: [[100, part('{"drafts":[{"text":"둘"}]}')]] }
      },
      []
    ),
    stallMs: 50
  });
  assert.equal(res.modelId, "m2");
  assert.equal(partialDraftTexts(partials.at(-1))[0], "둘");
});

test("the insurance model waits while the others run, and starts after the hedge time when all stay silent", async () => {
  const calls = [];
  const t0 = Date.now();
  let m4At = 0;
  const plan = {
    m1: { delay: 1, status: 503 }, // 하나가 바로 실패해도 보험은 아직 출발하지 않는다
    m2: { chunks: [[300, part("{}")]] },
    m3: { chunks: [[300, part("{}")]] },
    m4: { chunks: [[5, part("{}")]] }
  };
  const fetchImpl = fakeFetch(plan, calls);
  const res = await raceGemini({
    ...opts,
    together: 3,
    models: ["m1", "m2", "m3", "m4"],
    fetchImpl: (url, init) => {
      if (url.includes("m4")) m4At = Date.now() - t0;
      return fetchImpl(url, init);
    }
  });
  assert.equal(res.modelId, "m4");
  assert.ok(m4At >= opts.hedgeMs - 5, `보험 모델이 ${m4At}ms에 출발`);
});

test("when every model sent together fails, the insurance model starts at once", async () => {
  const calls = [];
  const t0 = Date.now();
  const res = await raceGemini({
    ...opts,
    hedgeMs: 10000,
    together: 3,
    models: ["m1", "m2", "m3", "m4"],
    fetchImpl: fakeFetch(
      { m1: { delay: 1, status: 503 }, m2: { delay: 2, status: 503 }, m3: { delay: 3, status: 500 }, m4: { chunks: [[1, part("{}")]] } },
      calls
    )
  });
  assert.equal(res.modelId, "m4");
  assert.ok(Date.now() - t0 < 1000);
});

test("analysis sends hydrogen, helium, 3.8 and 3.6 together and keeps a later insurance model", () => {
  assert.equal(GEMINI_ANALYSIS_TOGETHER, 4);
  assert.deepEqual(GEMINI_ANALYSIS_MODELS.slice(0, 4), ["gemini-4-hydrogen", "gemini-helium", "gemini-3.8-flash", "gemini-3.6-flash"]);
  assert.equal(GEMINI_ANALYSIS_MODELS.at(-1), "gemini-3-flash-preview");
  assert.ok(GEMINI_ANALYSIS_MODELS.length > GEMINI_ANALYSIS_TOGETHER);
});

test("analysis asks every model for low thinking", () => {
  for (const m of GEMINI_ANALYSIS_MODELS) assert.equal(GEMINI_ANALYSIS_THINKING_LEVELS[m], "low");
});

test("SSE reader joins events split across reads", async () => {
  const enc = new TextEncoder();
  const text = sse({ a: 1 }) + sse({ a: 2 });
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(text.slice(0, 7)));
      c.enqueue(enc.encode(text.slice(7)));
      c.close();
    }
  });
  const got = [];
  await readSseJson(stream, (j) => got.push(j.a));
  assert.deepEqual(got, [1, 2]);
});

test("partial draft texts are read from unfinished JSON", () => {
  assert.deepEqual(partialDraftTexts('{"drafts":[{"from":"화자1","text":"줄1\\n줄2"},{"text":"쓰는 중\\'), ["줄1\n줄2", "쓰는 중"]);
  assert.deepEqual(partialDraftTexts('{"roles":[]'), []);
});

const draftJson = (...texts) =>
  JSON.stringify({ drafts: texts.map((text, i) => (i === 0 ? { from: "화자1", to: "화자2", text } : { from: "화자2", to: "화자1", text })) });
const stop = (text, finishReason = "STOP") => ({ candidates: [{ content: { parts: [{ text }] }, finishReason }] });
const talk = [{ speaker: "화자1", text: "안녕하세요" }, { speaker: "화자2", text: "네" }];
/** 초안을 세 모델에 함께 보낸다. plan: 모델별 [끝나는 때(ms), 답, finishReason] 또는 { delay, status } */
async function draftWith(plan, logs = [], timings = []) {
  const calls = [];
  const scenario = Object.fromEntries(Object.entries(plan).map(([m, p]) => [m, Array.isArray(p) ? { chunks: [[p[0], stop(p[1], p[2])]] } : p]));
  const generate = (prompt, { accept } = {}) =>
    raceGemini({ ...opts, prompt, accept, together: 3, firstToFinish: true, models: Object.keys(plan), onLog: (m) => logs.push(m), onTiming: (e) => timings.push(e), fetchImpl: fakeFetch(scenario, calls) });
  return { res: await analyzeConversation({ entries: talk, generate }), calls: calls.map((c) => c.model) };
}

test("a broken or one-draft answer that finishes first does not win: the other models are kept running", async () => {
  const cut = draftJson("첫 초안", "둘째 초안").slice(0, -12);
  for (const first of [['{"drafts": [ {"from": "화자1"', "STOP"], [draftJson("첫 초안"), "STOP"], [cut, "MAX_TOKENS"]]) {
    const logs = [];
    const timings = [];
    const { res, calls } = await draftWith({ m1: [5, ...first], m2: [60, draftJson("좋은 A", "좋은 B")], m3: [300, draftJson("늦음", "늦음2")] }, logs, timings);
    assert.equal(res.modelId, "m2");
    assert.deepEqual(res.drafts.map((d) => d.text), ["좋은 A", "좋은 B"]);
    assert.deepEqual(calls, ["m1", "m2", "m3"]); // 한 번 보낸 것으로 끝난다
    assert.ok(logs.some((l) => /^m1의 답이 온전하지 않아/.test(l)));
    assert.equal(timings.find((e) => e.model === "m1").status, "답이 온전하지 않음");
  }
});

test("when no model gives a whole answer, the one with the most drafts is used; with nothing usable it fails", async () => {
  const { res } = await draftWith({ m1: [5, "깨짐"], m2: [10, draftJson("하나")], m3: { delay: 20, status: 503 } });
  assert.equal(res.modelId, "m2");
  assert.deepEqual(res.drafts.map((d) => d.text), ["하나", ""]);
  await assert.rejects(draftWith({ m1: [5, "깨짐"], m2: [6, "{}"], m3: [7, "[]"] }), /답이 온전하지 않음/);
});

test("a single draft written in the other direction is not shown as the first person's draft", () => {
  const drafts = normalizeDrafts([{ from: "화자2", to: "화자1", text: "B가 A에게" }], ["화자1", "화자2"]);
  assert.deepEqual(drafts.map((d) => d.text), ["", "B가 A에게"]);
});
