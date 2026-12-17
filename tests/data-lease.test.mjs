import test from "node:test";
import assert from "node:assert/strict";
import { createDataLease } from "../src/data-lease.js";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

const MIN = 60 * 1000;

test("data lease expires after 30 idle minutes, or 5 hours after recording ended", () => {
  let t = 0;
  const lease = createDataLease({ storage: memoryStorage(), now: () => t });
  assert.equal(lease.expiresAt(), 0);
  assert.equal(lease.isExpired(), false); // 기록이 없으면 지킬 데이터도 없다

  lease.start();
  t = 29 * MIN;
  assert.equal(lease.isExpired(), false);
  lease.touch(); // 녹음 중 조작 → 미사용 기한이 밀린다
  t = 50 * MIN;
  assert.equal(lease.isExpired(), false);

  lease.markEnded(); // 녹음 끝: 50분
  // 계속 쓰고 있어도 녹음을 끝낸 지 5시간이면 만료
  for (t = 60 * MIN; t < 50 * MIN + 300 * MIN; t += 20 * MIN) lease.touch();
  t = 50 * MIN + 300 * MIN;
  assert.equal(lease.isExpired(), true);
});

test("idle expiry applies after recording ended, and clear removes the lease", () => {
  let t = 0;
  const lease = createDataLease({ storage: memoryStorage(), now: () => t });
  lease.start();
  t = 10 * MIN;
  lease.markEnded();
  t = 39 * MIN;
  assert.equal(lease.isExpired(), false);
  t = 40 * MIN;
  assert.equal(lease.isExpired(), true);
  lease.clear();
  assert.equal(lease.isExpired(), false);
  lease.touch(); // 기록이 없으면 새로 만들지 않는다
  assert.equal(lease.expiresAt(), 0);
});
