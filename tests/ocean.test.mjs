import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createOceanPref } from "../src/ocean-view.js";
import { OCEAN_THEMES, oceanLayout } from "../src/ocean-scene.js";
import { OCEAN_STORAGE } from "../src/constants.js";

function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)) };
}

test("the background starts at dawn and moving, and remembers the choice", () => {
  const storage = fakeStorage();
  const pref = createOceanPref({ storage });
  assert.deepEqual(pref.get(), { theme: "dawn", moving: true });
  pref.setTheme("night");
  pref.setMoving(false);
  assert.deepEqual(createOceanPref({ storage }).get(), { theme: "night", moving: false });
});

test("reduced motion starts still, but an explicit choice wins", () => {
  const storage = fakeStorage();
  const pref = createOceanPref({ storage, reducedMotion: true });
  assert.equal(pref.get().moving, false);
  pref.setMoving(true);
  assert.equal(createOceanPref({ storage, reducedMotion: true }).get().moving, true);
});

test("broken or unknown records fall back to the default, and blocked storage still works in this tab", () => {
  for (const raw of ["{", '"x"', "null", '{"theme":"storm","moving":"yes"}']) {
    assert.deepEqual(createOceanPref({ storage: fakeStorage({ [OCEAN_STORAGE]: raw }) }).get(), { theme: "dawn", moving: true });
  }
  const blocked = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
  const pref = createOceanPref({ storage: blocked });
  pref.setTheme("whale");
  pref.setTheme("storm");
  assert.equal(pref.get().theme, "whale");
});

test("the menu offers exactly the scenes that can be drawn", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.deepEqual([...html.matchAll(/name="oceanTheme" value="([a-z]+)"/g)].map((m) => m[1]), OCEAN_THEMES);
});

test("on a phone-width window the sun is off screen, so it never sits behind the white title", () => {
  assert.ok(oceanLayout("dawn", 390, 800).light < -390 / 2 / 800);
});

test("on a wide window the boats stay beside the 640px column", () => {
  for (const [w, h] of [[1920, 1080], [1580, 1080], [2240, 1260]]) {
    const edge = 320 / h;
    const [dawn] = oceanLayout("dawn", w, h).sprites;
    const [night] = oceanLayout("night", w, h).sprites;
    // 그림 가장자리의 빈 여백(약 11%)을 뺀 배의 끝
    assert.ok(dawn[0] - dawn[2] * 0.39 >= edge, `dawn ${w}x${h}`);
    assert.ok(night[0] + night[2] * 0.5 <= -edge, `night ${w}x${h}`);
  }
});
