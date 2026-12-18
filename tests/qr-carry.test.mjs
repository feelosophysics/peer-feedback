import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { DEFAULT_TONE_INSTRUCTION, DRAFT_RULES_BODY, PROMPT_EDITABLE } from "../src/prompts.js";
import {
  CARRY_MAX_CHARS,
  CARRY_TAG,
  applyLines,
  bytesFromHash,
  carryDate,
  carryDateLabel,
  carryLink,
  carryQrText,
  diffLines,
  fromBase45,
  fromBase64Url,
  packCarry,
  parseCarry,
  toBase45,
  toBase64Url,
  unpackCarry
} from "../src/qr-carry.js";

const FAKE_KEY = "AIzaSyD-FAKEfakeFAKEfakeFAKEfakeFAKE0000"; // 가짜 키
const rulesLines = DRAFT_RULES_BODY.split("\n");
const editedRules = [...rulesLines.slice(0, 3), "- 다음에 읽어 볼 자료를 하나 제안합니다.", ...rulesLines.slice(4)].join("\n");
const edits = { tone: "반말로 편하게 씁니다. 문장은 짧게 끊습니다.", rules: editedRules };

// QR 라이브러리(브라우저 전역 스크립트)를 테스트에서 불러온다
const ctx = {};
vm.createContext(ctx);
vm.runInContext(`${fs.readFileSync(new URL("../vendor/qrcode.js", import.meta.url), "utf8")};this.qrcode=qrcode;`, ctx);
const moduleCount = (text, mode, type = 0) => {
  const qr = ctx.qrcode(type, "M");
  qr.addData(text, mode);
  qr.make();
  return qr.getModuleCount();
};

test("line diff keeps default lines as numbers and round-trips any edit", () => {
  const base = "가\n나\n다\n라\n나";
  assert.deepEqual(diffLines(base, base), [[0, 3], 1]);
  for (const text of ["가\n새 줄\n다\n라\n나", "라\n다\n나\n가", "나\n나\n\n나", "전부 새 글", "가\n나\n다\n라\n나\n덧붙임", ""]) {
    assert.equal(applyLines(base, diffLines(base, text)), text);
  }
  assert.deepEqual(diffLines(base, "가\n새 줄\n다\n라"), [0, "새 줄", [2, 3]]);
  // 기본 글에 없는 줄 번호나 이상한 값은 거절한다
  for (const bad of [[9], [[2, 1]], [[0, 9]], [-1], [1.5], [null], "글"]) assert.equal(applyLines(base, bad), null);
});

test("base45 and base64url round-trip bytes and reject broken text", () => {
  for (const len of [0, 1, 2, 3, 255, 256]) {
    const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 37 + 11) % 256);
    assert.deepEqual(fromBase45(toBase45(bytes)), bytes);
    if (len) assert.deepEqual(fromBase64Url(toBase64Url(bytes)), bytes);
    assert.match(toBase45(bytes), /^[0-9A-Z $%*+\-./:]*$/);
  }
  assert.deepEqual(fromBase45(toBase45(Uint8Array.of(255, 255))), Uint8Array.of(255, 255));
  for (const bad of ["a", "AAAA", ":::", "0#0"]) assert.equal(fromBase45(bad), null);
  for (const bad of ["", "a b", "가"]) assert.equal(fromBase64Url(bad), null);
});

test("a key and edits survive both QR forms", async () => {
  const bytes = await packCarry({ apiKey: FAKE_KEY, edits, date: "261218" });
  const want = { apiKey: FAKE_KEY, date: "261218", edits, stale: false };
  assert.deepEqual(await unpackCarry(bytes), want);
  const qrText = carryQrText(bytes);
  assert.ok(qrText.startsWith(CARRY_TAG));
  assert.deepEqual(await parseCarry(qrText), want);
  const link = carryLink("https://example.com/app/key-qr.html", bytes);
  assert.match(link, /^https:\/\/example\.com\/app\/key-qr\.html#c=[A-Za-z0-9_-]+$/);
  assert.deepEqual(await parseCarry(link), want);
  assert.deepEqual(bytesFromHash(new URL(link).hash), bytes);
});

test("default sections are left out, and a QR is never made without a key", async () => {
  const bytes = await packCarry({ apiKey: FAKE_KEY, edits: { tone: "반말", rules: DRAFT_RULES_BODY, example: "   " }, date: "261218" });
  assert.deepEqual(await unpackCarry(bytes), { apiKey: FAKE_KEY, date: "261218", edits: { tone: "반말" }, stale: false });
  await assert.rejects(packCarry({ edits: { tone: "반말" } }), /키가 필요/);
});

test("other QR codes are not mistaken for a carry QR", async () => {
  for (const raw of ["", "https://example.com/", "https://example.com/#c=AAAA", `${CARRY_TAG}0000`, '{"t":"pfkey1","base":"https://x","key":"k"}', `${CARRY_TAG}소문자`]) {
    assert.equal(await parseCarry(raw), null, raw);
  }
});

test("a QR made before the default text changed gives the key but not the edits", async () => {
  const saved = PROMPT_EDITABLE.tone.default;
  const bytes = await packCarry({ apiKey: FAKE_KEY, edits, date: "261218" });
  PROMPT_EDITABLE.tone.default = `${saved} 바뀐 기본 글.`;
  try {
    assert.deepEqual(await unpackCarry(bytes), { apiKey: FAKE_KEY, date: "261218", edits: null, stale: true });
  } finally {
    PROMPT_EDITABLE.tone.default = saved;
  }
});

test("dates are short and readable", () => {
  assert.equal(carryDate(new Date(2026, 11, 8)), "261208");
  assert.equal(carryDateLabel("261208"), "12월 8일");
  assert.equal(carryDateLabel("어제"), "");
});

test("the storage QR fits alphanumeric mode and the size limit matches the tested QR size", async () => {
  const text = carryQrText(await packCarry({ apiKey: FAKE_KEY, edits, date: "261218" }));
  assert.ok(text.length < CARRY_MAX_CHARS);
  assert.ok(moduleCount(text, "Alphanumeric") <= 85);
  // 상한까지 채워도 한 변 85칸(버전 17)에 들어간다. 시험에서 읽힌 가장 큰 크기(93칸)보다 두 단계 작다.
  assert.equal(moduleCount(CARRY_TAG + "A".repeat(CARRY_MAX_CHARS - CARRY_TAG.length), "Alphanumeric"), 85);
});

test("the default tone stays a single line so a small tone edit stays small", () => {
  assert.equal(DEFAULT_TONE_INSTRUCTION.includes("\n"), false);
});

test("edits loaded from a QR replace what was stored instead of merging", async () => {
  const { createPromptOverrides } = await import("../src/prompt-overrides.js");
  const map = new Map();
  const storage = { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
  const overrides = createPromptOverrides({ storage });
  overrides.set("tone", "반말");
  overrides.set("example", "내 예시");
  overrides.replace({ rules: editedRules });
  assert.deepEqual(overrides.get(), { rules: editedRules });
  overrides.replace({});
  assert.equal(overrides.count(), 0);
});
