import test from "node:test";
import assert from "node:assert/strict";
import { TAB_ICONS, createTabAlert } from "../src/tab-alert.js";

function fakeDoc() {
  const listeners = {};
  return {
    title: "동료평가 피드백",
    visibilityState: "visible",
    addEventListener: (type, f) => (listeners[type] ||= []).push(f),
    show(state) {
      this.visibilityState = state;
      for (const f of listeners.visibilitychange || []) f();
    }
  };
}

test("tab alert changes title and icon only while the tab is hidden, and restores them on return", () => {
  const doc = fakeDoc();
  const icon = { href: "" };
  const alert = createTabAlert({ doc, iconLink: icon });
  assert.equal(icon.href, TAB_ICONS.base);

  assert.equal(alert.notify("done"), false); // 보고 있는 중이면 화면이 곧 알림
  assert.equal(doc.title, "동료평가 피드백");

  doc.show("hidden");
  assert.equal(alert.notify("done"), true);
  assert.equal(doc.title, "✅ 초안 완료 · 동료평가 피드백");
  assert.equal(icon.href, TAB_ICONS.done);

  doc.show("visible");
  assert.equal(doc.title, "동료평가 피드백");
  assert.equal(icon.href, TAB_ICONS.base);
  assert.equal(alert.current(), null);
});

test("a stop that needs the user is not overwritten by a later completion", () => {
  const doc = fakeDoc();
  const icon = { href: "" };
  const alert = createTabAlert({ doc, iconLink: icon });
  doc.show("hidden");
  alert.notify("redone");
  alert.notify("attention");
  assert.equal(doc.title, "⚠️ 확인 필요 · 동료평가 피드백");
  assert.equal(alert.notify("done"), false);
  assert.equal(icon.href, TAB_ICONS.attention);
  assert.equal(alert.notify("unknown"), false);
});
