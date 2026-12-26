// 사용 횟수: 한국 날짜로 세고, 저장된 값이 이상해도 화면이 깨지지 않는다.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { USAGE_DAILY_CAP } from "../src/constants.js";
import { createCountGate, createUsageCounter, dayLabel, kstDayNumber, shouldCount, summarizeUsage } from "../src/usage-count.js";

test("the day changes at midnight in Korea", () => {
  const before = Date.parse("2026-12-26T23:59:59+09:00");
  assert.equal(kstDayNumber(before + 1000), kstDayNumber(before) + 1);
  assert.equal(dayLabel(kstDayNumber(before)), "12월 26일");
});

test("short recordings and local runs are not counted", () => {
  assert.equal(shouldCount({ durationSec: 60, hostname: "example.com" }), true);
  assert.equal(shouldCount({ durationSec: 59, hostname: "example.com" }), false);
  assert.equal(shouldCount({ durationSec: 600, hostname: "localhost" }), false);
  assert.equal(shouldCount({ durationSec: 600, hostname: "127.0.0.1" }), false);
});

test("each recording is counted once, when it reaches one minute", () => {
  const gate = createCountGate();
  const hostname = "example.com";
  const hits = [];
  for (let sec = 1; sec <= 180; sec++) if (gate({ recId: "a", durationSec: sec, hostname })) hits.push(sec);
  assert.deepEqual(hits, [60]);
  assert.equal(gate({ recId: "a", durationSec: 181, hostname }), false); // 끝낼 때 다시 불러도
  assert.equal(gate({ recId: "b", durationSec: 59, hostname }), false);
  assert.equal(gate({ recId: "b", durationSec: 61, hostname }), true); // 60초를 건너뛰어도
  assert.equal(gate({ recId: null, durationSec: 90, hostname }), false);
});

test("summary fills missing days, sums every day, and ignores odd values", () => {
  const now = Date.parse("2026-12-26T12:00:00+09:00");
  const d = kstDayNumber(now);
  const s = summarizeUsage({ [`d${d}`]: 3, [`d${d - 13}`]: 2, [`d${d - 100}`]: 5, other: 9, [`d${d - 1}`]: "x" }, now);
  assert.equal(s.today, 3);
  assert.equal(s.total, 10);
  assert.equal(s.days.length, 14);
  assert.deepEqual([s.days[0].count, s.days[12].count, s.days[13].count], [2, 0, 3]);
  assert.deepEqual([summarizeUsage(null, now).today, summarizeUsage(null, now).total], [0, 0]);
});

test("add sends only an increment for today, and a refusal rejects", async () => {
  const now = Date.parse("2026-12-26T12:00:00+09:00");
  const calls = [];
  const counter = createUsageCounter({ baseUrl: "https://db.example.com", now: () => now, fetchFn: async (url, init) => (calls.push({ url, init }), { ok: true, json: async () => 1 }) });
  await counter.add();
  assert.equal(calls[0].url, `https://db.example.com/usage/days/d${kstDayNumber(now)}.json`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { ".sv": { increment: 1 } });
  const refused = createUsageCounter({ baseUrl: "https://db.example.com", fetchFn: async () => ({ ok: false, status: 401 }) });
  await assert.rejects(refused.add(), /401/);
  assert.equal(createUsageCounter({ baseUrl: "" }).enabled, false);
});

test("the stored rule and the screen use the same daily cap", () => {
  const rules = fs.readFileSync(new URL("../firebase/database.rules.json", import.meta.url), "utf8");
  assert.ok(rules.includes(`newData.val() <= ${USAGE_DAILY_CAP} &&`));
});
