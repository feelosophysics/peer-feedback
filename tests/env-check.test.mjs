// 환경 경고: 컴퓨터 Chrome에서는 아무것도 띄우지 않고, 폰·다른 브라우저만 가린다.
import test from "node:test";
import assert from "node:assert/strict";
import { detectEnvIssue } from "../src/env-check.js";

const CHROME_BRANDS = [{ brand: "Chromium" }, { brand: "Google Chrome" }, { brand: "Not_A Brand" }];

test("desktop Chrome on Mac and Windows shows nothing", () => {
  assert.equal(detectEnvIssue({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/143.0", maxTouchPoints: 0, userAgentData: { mobile: false, brands: CHROME_BRANDS } }), null);
  assert.equal(detectEnvIssue({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/143.0", maxTouchPoints: 0, userAgentData: { mobile: false, brands: CHROME_BRANDS } }), null);
});

test("phones and iPad are mobile", () => {
  assert.equal(detectEnvIssue({ userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/143.0 Mobile", userAgentData: { mobile: true, brands: CHROME_BRANDS } }), "mobile");
  assert.equal(detectEnvIssue({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) CriOS/143.0 Mobile/15E148" }), "mobile");
  // iPadOS Safari는 Mac처럼 소개하지만 터치가 있다
  assert.equal(detectEnvIssue({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15", maxTouchPoints: 5 }), "mobile");
});

test("other desktop browsers get the browser warning", () => {
  assert.equal(detectEnvIssue({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15", maxTouchPoints: 0 }), "browser");
  assert.equal(detectEnvIssue({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0", maxTouchPoints: 0 }), "browser");
  assert.equal(detectEnvIssue({ userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/143.0 Edg/143.0", maxTouchPoints: 0, userAgentData: { mobile: false, brands: [{ brand: "Chromium" }, { brand: "Microsoft Edge" }] } }), "browser");
});
