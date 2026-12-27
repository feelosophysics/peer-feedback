// index.html의 CSP가 앱이 실제로 쓰는 주소·코드와 어긋나지 않게 본다. 어긋나면 화면에는 오류 없이 기능만 막힌다.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";

const read = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const html = read("index.html");
const csp = Object.fromEntries(html.match(/Content-Security-Policy" content="([^"]+)"/)[1].split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)]));

test("every address the code connects to is allowed, and nothing else is", () => {
  const files = fs.readdirSync(new URL("../src/", import.meta.url)).filter((f) => f.endsWith(".js"));
  const used = new Set(files.flatMap((f) => read(`src/${f}`).match(/(?:https|wss):\/\/[a-z0-9.-]+\.(?:googleapis\.com|firebasedatabase\.app)/g) ?? []));
  used.add("https://generativelanguage.googleapis.com");
  assert.deepEqual(csp["connect-src"].filter((s) => s !== "'self'").sort(), [...used].sort());
});

test("the inline script matches its hash, and there is no other inline code or style", () => {
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const hashes = inline.map((code) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`);
  assert.deepEqual(csp["script-src"].filter((s) => s.startsWith("'sha256-")), hashes);
  assert.doesNotMatch(html, /<style|\sstyle="|\son[a-z]+="|unsafe-/);
});
