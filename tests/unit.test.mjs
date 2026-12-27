import test from "node:test";
import assert from "node:assert/strict";

import {
  escapeHtml,
  formatBytes,
  formatDuration,
  formatMMSS,
  isNetworkOrCorsError,
  normalizeAudioMimeType,
  parseModelJson,
  sanitizeDraftText
} from "../src/utils.js";
import {
  buildFullAnalysisPrompt,
  buildRefinePrompt,
  buildWebLlmPrompt
} from "../src/prompts.js";
import {
  QR_KEY_SESSION_STORAGE,
  buildKeyQrPayload,
  createQrKeySession,
  parseKeyQrPayload
} from "../src/qr-key.js";
import { groupKeptSegments, recordingFileName, summarizeKeptChunks } from "../src/storage.js";
import { formatClock, parseClock, parseLabeledTranscript } from "../src/transcript.js";
import { createSpeechController } from "../src/speech.js";

test("parseModelJson handles raw JSON, fenced code blocks, and wrapped prose", () => {
  assert.deepEqual(parseModelJson('{"a":1}'), { a: 1 });
  assert.deepEqual(parseModelJson('```json\n{"a":2,"b":"ok"}\n```'), { a: 2, b: "ok" });
  assert.deepEqual(parseModelJson('Here is the result:\n{"a":3}\nDone.'), { a: 3 });
  assert.throws(() => parseModelJson("not json at all"));
});

test("error helpers and formatters behave consistently", () => {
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
  assert.match(system, /대본에 없는 내용은 쓰지 않습니다/);
  assert.match(system, /정중한 해요체로 씁니다\./);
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

  // 한 번의 호출에 초안 점검·역할·돌아보기 관찰이 함께 들어 있고, 모든 줄에 기호를 붙이게 하지 않는다
  for (const key of ['"criteria"', '"roles"', '"flow"', '"questions"', '"confusions"', '"feedbacks"', '"explanations"', '"summary"']) {
    assert.ok(full.system.includes(key), key);
  }
  // 화면에 쓰지 않는 관찰은 더 받지 않는다
  for (const key of ['\n  "points"', '"paraphrases"', '"vagueRefs"', '"pointFirst"', '"terms"', '"topicStarts"', "[긴 발언]"]) {
    assert.ok(!full.system.includes(key), key);
  }
  assert.ok(!full.system.includes('"lines"'));
  assert.match(full.system, /물음표가 없어도/);
  assert.match(full.system, /점수·비율을 매기지 않고/);
  assert.match(full.system, /건설성.*구체성.*기술적 정확성/);
  // 초안을 맨 앞에 두고 점검은 초안 뒤에 둔다(잘려도 초안은 살림)
  assert.ok(full.system.indexOf('"drafts"') < full.system.indexOf('"criteria"'));
  assert.ok(full.system.indexOf('"criteria"') < full.system.indexOf('"questions"'));
  // 다시 쓰기도 점검을 함께 받는다
  assert.ok(refine.system.includes('"criteria"'));
});

test("sanitizeDraftText strips markdown the feedback box cannot render", () => {
  const raw = "## 오늘 이야기\n**정말** 좋았어요\n* 첫째\n• 둘째\n- 셋째\n\n\n\n끝  ";
  assert.equal(sanitizeDraftText(raw), "오늘 이야기\n정말 좋았어요\n- 첫째\n- 둘째\n- 셋째\n\n끝");
  assert.equal(sanitizeDraftText("`코드`는 유지"), "`코드`는 유지");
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
  const payload = buildKeyQrPayload({ baseUrl: "https://generativelanguage.googleapis.com", apiKey: "AIza-test-0000" });
  assert.deepEqual(parseKeyQrPayload(payload), {
    baseUrl: "https://generativelanguage.googleapis.com",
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

  session.save({ baseUrl: "https://generativelanguage.googleapis.com", apiKey: "AIza-test-0000" });
  assert.equal(storage.map.size, 1);
  assert.ok(storage.map.has(QR_KEY_SESSION_STORAGE));
  assert.equal(session.load().apiKey, "AIza-test-0000");

  // 29분 뒤 사용 → 만료 시각이 다시 30분 뒤로 밀린다
  clock += 29 * 60 * 1000;
  assert.equal(session.touch().apiKey, "AIza-test-0000");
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
  session.save({ baseUrl: "https://generativelanguage.googleapis.com", apiKey: "AIza-test-0000" });
  assert.equal(session.hardExpiresAt(), 1_000_000 + 5 * 60 * 60 * 1000);

  // 10분마다 계속 써도 받은 지 5시간이 되기 전까지만 산다
  for (let i = 0; i < 29; i += 1) {
    clock += 10 * 60 * 1000;
    assert.equal(session.touch().apiKey, "AIza-test-0000");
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
  session.save({ baseUrl: "https://generativelanguage.googleapis.com", apiKey: "AIza-test-0000" });

  // 4시간 55분째에 시작한 1시간짜리 녹음: 5시간을 넘겨도 키가 살아 있다
  for (let m = 0; m < 295; m += 5) {
    clock += 5 * MIN;
    session.touch();
  }
  for (let m = 0; m < 60; m += 1) {
    assert.equal(session.touchWhileWorking()?.apiKey, "AIza-test-0000");
    clock += MIN;
  }
  assert.equal(session.load()?.apiKey, "AIza-test-0000");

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
  session.save({ baseUrl: "https://generativelanguage.googleapis.com", apiKey: "AIza-test-0000" });
  const before = session.hardExpiresAt();
  clock += 60 * 1000;
  session.touchWhileWorking();
  assert.equal(session.hardExpiresAt(), before);
});

test("QR key session treats an old record without receivedAt as expired", () => {
  const storage = makeFakeStorage();
  storage.setItem(QR_KEY_SESSION_STORAGE, JSON.stringify({ baseUrl: "https://generativelanguage.googleapis.com", apiKey: "AIza-test-0000", lastUsedAt: 1_800_000_000_000 }));
  const session = createQrKeySession({ storage, now: () => 1_800_000_000_000 });
  assert.equal(session.load(), null);
  assert.equal(storage.map.size, 0);
});

test("QR key session clear() removes the key immediately and tolerates broken records", () => {
  const storage = makeFakeStorage();
  const session = createQrKeySession({ storage, now: () => 5 });
  session.save({ baseUrl: "https://generativelanguage.googleapis.com", apiKey: "AIza-test-0000" });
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
    session.save({ baseUrl: "https://generativelanguage.googleapis.com", apiKey: "AIza-test-0000" });
    session.touch();
    session.clear();
    assert.equal(local.map.size, 0);
  } finally {
    if (hadLocal) globalThis.localStorage = prevLocal;
    else delete globalThis.localStorage;
  }
});

import { recordingCapPhase } from "../src/utils.js";
import { MAX_RECORDING_SEC, RECORDING_CAP_WARN_SEC } from "../src/constants.js";

test("recording cap warns 10 minutes before 5 hours and stops at 5 hours", () => {
  assert.equal(MAX_RECORDING_SEC, 5 * 3600);
  assert.equal(recordingCapPhase(0), "ok");
  assert.equal(recordingCapPhase(MAX_RECORDING_SEC - RECORDING_CAP_WARN_SEC - 1), "ok");
  assert.equal(recordingCapPhase(MAX_RECORDING_SEC - RECORDING_CAP_WARN_SEC), "warn");
  assert.equal(recordingCapPhase(MAX_RECORDING_SEC - 1), "warn");
  assert.equal(recordingCapPhase(MAX_RECORDING_SEC), "stop");
  assert.equal(recordingCapPhase(70, { maxSec: 60, warnSec: 10 }), "stop");
});

import { mergeRefinedDrafts, pauseOverLimit } from "../src/utils.js";
import { MAX_PAUSE_MS } from "../src/constants.js";

test("a rewrite that returns only one draft keeps the other draft as it was", () => {
  const current = [
    { from: "화자1", to: "화자2", text: "첫 초안" },
    { from: "화자2", to: "화자1", text: "둘째 초안" }
  ];
  const onlySecond = mergeRefinedDrafts([{ from: "화자 2", to: "화자 1", text: "고친 둘째" }], current);
  assert.deepEqual(onlySecond.drafts.map((d) => d.text), ["첫 초안", "고친 둘째"]);
  assert.equal(onlySecond.received, 1);

  // 초안이 없거나 빈 글이면 아무것도 바꾸지 않는다(부르는 쪽이 오류로 알린다).
  assert.deepEqual(mergeRefinedDrafts(undefined, current), { drafts: current, received: 0 });
  const blank = mergeRefinedDrafts([{ from: "화자1", to: "화자2", text: "  " }, { from: "화자2", to: "화자1", text: "" }], current);
  assert.deepEqual(blank.drafts.map((d) => d.text), ["첫 초안", "둘째 초안"]);
  assert.equal(blank.received, 0);

  // 방향 표시가 없으면 개수가 같을 때만 순서대로 맞춘다.
  const positional = mergeRefinedDrafts([{ text: "새 첫째" }, { text: "새 둘째" }], current);
  assert.deepEqual(positional.drafts.map((d) => d.text), ["새 첫째", "새 둘째"]);
  assert.equal(mergeRefinedDrafts([{ text: "하나뿐" }], current).received, 0);
});

test("a pause ends the recording once it has lasted 2 hours", () => {
  assert.equal(MAX_PAUSE_MS, 2 * 60 * 60 * 1000);
  assert.equal(pauseOverLimit(null, 5_000_000), false);
  assert.equal(pauseOverLimit(1000, 1000 + MAX_PAUSE_MS - 1), false);
  assert.equal(pauseOverLimit(1000, 1000 + MAX_PAUSE_MS), true);
});

test("the summary comes last in the answer, also when the analysis is asked again, and never in a rewrite", async () => {
  const { buildFullAnalysisPrompt, buildHabitAnalysisPrompt, buildRefinePrompt } = await import("../src/prompts.js");
  for (const build of [buildFullAnalysisPrompt, buildHabitAnalysisPrompt]) {
    for (const unlabeled of [false, true]) {
      const { system } = build({ numberedTranscript: "[1] 화자1: 안녕", unlabeled });
      const at = system.lastIndexOf('"summary"');
      for (const key of ['"roles"', '"explanations"', ...(unlabeled ? ['"lines"'] : [])]) assert.ok(at > system.lastIndexOf(key), key);
      assert.match(system, /대화 요약 규칙/);
    }
  }
  assert.doesNotMatch(buildRefinePrompt({ numberedTranscript: "[1] 화자1: 안녕" }).system, /"summary"/);
});
