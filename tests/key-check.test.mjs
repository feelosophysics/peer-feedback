import test from "node:test";
import assert from "node:assert/strict";

import { extractApiKey } from "../src/qr-key.js";
import { checkGeminiKey } from "../src/provider-gemini.js";

// 진짜 키가 아닌 모양만 맞춘 더미 값(AIza + 35자)
const DUMMY = "AIza" + "0".repeat(17) + "dummyTestKey_-0000";

test("붙여넣은 글에서 Gemini 키 모양만 꺼낸다", () => {
  assert.equal(DUMMY.length, 39);
  assert.deepEqual(extractApiKey(DUMMY), { key: DUMMY, hint: "" });
  assert.equal(extractApiKey(`  "${DUMMY}"\n`).key, DUMMY);
  assert.equal(extractApiKey(`GEMINI_API_KEY=${DUMMY}`).key, DUMMY);
  assert.equal(extractApiKey(`내 키는 ${DUMMY} 입니다.`).key, DUMMY);
});

test("키가 잘렸거나 다른 글이 섞이면 쓰지 않고 이유를 알려 준다", () => {
  assert.deepEqual(extractApiKey(DUMMY.slice(0, 30)), { key: "", hint: "short" });
  assert.deepEqual(extractApiKey("키 두 개 abc def"), { key: "", hint: "space" });
  assert.deepEqual(extractApiKey("   "), { key: "", hint: "" });
  // 형식이 다른 키도 막지 않고 서버 확인에 맡긴다
  assert.deepEqual(extractApiKey("'other-format-key-0000'"), { key: "other-format-key-0000", hint: "" });
});

test("키 확인: 200은 ok, 400·403은 invalid, 429·5xx·연결 실패는 unknown", async () => {
  const fake = (status) => async () => ({ ok: status >= 200 && status < 300, status });
  assert.equal(await checkGeminiKey({ apiKey: DUMMY, fetchImpl: fake(200) }), "ok");
  assert.equal(await checkGeminiKey({ apiKey: DUMMY, fetchImpl: fake(400) }), "invalid");
  assert.equal(await checkGeminiKey({ apiKey: DUMMY, fetchImpl: fake(403) }), "invalid");
  assert.equal(await checkGeminiKey({ apiKey: DUMMY, fetchImpl: fake(429) }), "unknown");
  assert.equal(await checkGeminiKey({ apiKey: DUMMY, fetchImpl: fake(503) }), "unknown");
  const offline = async () => {
    throw new TypeError("Failed to fetch");
  };
  assert.equal(await checkGeminiKey({ apiKey: DUMMY, fetchImpl: offline }), "unknown");
});
