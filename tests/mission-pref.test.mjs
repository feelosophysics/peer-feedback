// 고른 미션 기억: 공용 PC라 30분 동안 쓰지 않으면 잊는다.
import test from "node:test";
import assert from "node:assert/strict";
import { MISSION_PREF_STORAGE } from "../src/constants.js";
import { createMissionPref } from "../src/mission-pref.js";

function memoryStorage(init = {}) {
  const map = new Map(Object.entries(init));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

const MIN = 60 * 1000;

test("a chosen mission is remembered across reloads until 30 idle minutes pass", () => {
  let t = 0;
  const storage = memoryStorage();
  createMissionPref({ storage, now: () => t }).set("B3");
  const pref = createMissionPref({ storage, now: () => t });
  t = 29 * MIN;
  assert.equal(pref.get(), "B3");
  assert.equal(pref.isExpired(), false);
  t = 30 * MIN;
  assert.equal(pref.get(), "");
  assert.equal(pref.isExpired(), true);
});

test("touching while the screen is in use pushes the deadline back", () => {
  let t = 0;
  const pref = createMissionPref({ storage: memoryStorage(), now: () => t });
  pref.set("A1");
  t = 25 * MIN;
  pref.touch();
  t = 50 * MIN;
  assert.equal(pref.get(), "A1");
});

test("choosing no mission or clearing forgets it, and touching nothing stays empty", () => {
  const storage = memoryStorage();
  const pref = createMissionPref({ storage, now: () => 0 });
  pref.set("A1");
  pref.set("");
  assert.equal(storage.getItem(MISSION_PREF_STORAGE), null);
  pref.touch();
  assert.equal(storage.getItem(MISSION_PREF_STORAGE), null);
  pref.set("A1");
  pref.clear();
  assert.equal(pref.get(), "");
  assert.equal(pref.isExpired(), false);
});

test("an old record without a time (plain mission id) is treated as expired", () => {
  const storage = memoryStorage({ [MISSION_PREF_STORAGE]: "B3" });
  const pref = createMissionPref({ storage, now: () => 0 });
  assert.equal(pref.get(), "");
  assert.equal(pref.isExpired(), true);
});
