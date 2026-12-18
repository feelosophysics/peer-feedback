// 업데이트 내역: 순서·형식이 어긋난 채 배포되지 않게 본다.
import test from "node:test";
import assert from "node:assert/strict";
import { CHANGE_KINDS, RELEASES, formatReleaseDate, formatReleaseStamp, formatReleaseTime, formatReleaseWeekday, groupByDate } from "../src/changelog.js";

test("releases are newest first, with Korean time and complete entries", () => {
  const times = RELEASES.map((r) => Date.parse(r.at));
  assert.ok(times.every(Number.isFinite));
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  for (const r of RELEASES) {
    assert.match(r.at, /\+09:00$/);
    assert.ok(r.changes.length > 0);
    for (const c of r.changes) assert.ok(CHANGE_KINDS[c.kind] && c.title && c.desc, `${r.at} ${c.title}`);
  }
});

test("dates are shown in Korean time whatever the PC's time zone, with the year only for other years", () => {
  const at = "2026-12-13T00:53:00+09:00"; // UTC로는 12일
  const now = Date.parse("2026-12-17T12:00:00+09:00");
  assert.equal(formatReleaseDate(at, now), "12월 13일");
  assert.equal(formatReleaseWeekday(at), "일");
  assert.equal(formatReleaseTime(at), "00:53");
  assert.equal(formatReleaseDate(at, Date.parse("2027-01-02T12:00:00+09:00")), "2026년 12월 13일");
});

test("the home card always shows the year, weekday and time in Korean time", () => {
  assert.equal(formatReleaseStamp("2026-12-13T00:53:00+09:00"), "2026년 12월 13일 (일) 00:53");
  assert.equal(formatReleaseStamp("2026-12-19T02:32:00+09:00"), "2026년 12월 19일 (토) 02:32");
});

test("releases on the same day share one date heading", () => {
  const days = groupByDate([{ at: "2026-12-13T23:36:00+09:00" }, { at: "2026-12-13T00:53:00+09:00" }, { at: "2026-12-11T19:07:00+09:00" }]);
  assert.deepEqual(days.map((d) => d.releases.length), [2, 1]);
});
