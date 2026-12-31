import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_DIR = path.resolve(__dirname, "..");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

test("server.mjs serves static ES modules and blocks path traversal", async (t) => {
  const startPort = await getFreePort();
  const child = spawn(process.execPath, ["server.mjs", "--no-open", "--port", String(startPort)], {
    cwd: PROJECT_DIR,
    stdio: ["ignore", "pipe", "pipe"]
  });

  let stdoutText = "";
  let stderrText = "";
  child.stdout.on("data", (d) => { stdoutText += d.toString("utf8"); });
  child.stderr.on("data", (d) => { stderrText += d.toString("utf8"); });

  t.after(() => {
    if (!child.killed) {
      child.kill();
    }
  });

  const boundPort = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`server.mjs startup timeout. stdout=${stdoutText} stderr=${stderrText}`));
    }, 5000);

    const checkStdout = () => {
      const match = stdoutText.match(/http:\/\/localhost:(\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(Number.parseInt(match[1], 10));
      }
    };

    child.stdout.on("data", checkStdout);
    child.on("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`server.mjs exited early (${code}). stderr=${stderrText}`));
    });
  });

  await t.test("serves index.html, styles.css, and src/*.js with strict headers", async () => {
    const rootRes = await rawHttpRequest({ port: boundPort, reqPath: "/" });
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers["content-type"], "text/html; charset=utf-8");
    assert.equal(rootRes.headers["cache-control"], "no-store");
    assert.match(rootRes.body, /\.\/styles\.css/);
    assert.match(rootRes.body, /\.\/src\/app\.js/);

    const indexRes = await rawHttpRequest({ port: boundPort, reqPath: "/index.html" });
    assert.equal(indexRes.status, 200);

    const cssRes = await rawHttpRequest({ port: boundPort, reqPath: "/styles.css" });
    assert.equal(cssRes.status, 200);
    assert.equal(cssRes.headers["content-type"], "text/css; charset=utf-8");
    assert.equal(cssRes.headers["cache-control"], "no-store");

    for (const jsPath of ["/src/app.js", "/src/provider-gemini.js", "/src/llm.js", "/src/recorder.js", "/src/recordings.js", "/src/ui.js", "/src/audio.js", "/src/utils.js"]) {
      const jsRes = await rawHttpRequest({ port: boundPort, reqPath: jsPath });
      assert.equal(jsRes.status, 200, `${jsPath} should return 200`);
      assert.equal(jsRes.headers["content-type"], "text/javascript; charset=utf-8");
      assert.equal(jsRes.headers["cache-control"], "no-store");
    }

    const missingJs = await rawHttpRequest({ port: boundPort, reqPath: "/src/not-found.js" });
    assert.equal(missingJs.status, 404);

    // 폰용 키 QR 페이지와 QR 생성 라이브러리
    const keyQrRes = await rawHttpRequest({ port: boundPort, reqPath: "/key-qr.html" });
    assert.equal(keyQrRes.status, 200);
    assert.equal(keyQrRes.headers["content-type"], "text/html; charset=utf-8");
    assert.match(keyQrRes.body, /connect-src 'none'/);
    const qrLibRes = await rawHttpRequest({ port: boundPort, reqPath: "/vendor/qrcode.js" });
    assert.equal(qrLibRes.status, 200);
    assert.equal(qrLibRes.headers["content-type"], "text/javascript; charset=utf-8");
    const otherVendor = await rawHttpRequest({ port: boundPort, reqPath: "/vendor/other.js" });
    assert.notEqual(otherVendor.status, 200);

    // 항해 배경 그림: 코드가 쓰는 그림은 모두 나가고, 목록에 없는 이름은 막힌다
    const scene = readFileSync(path.join(PROJECT_DIR, "src", "ocean-scene.js"), "utf8");
    const names = [...new Set(scene.match(/THEME_IMAGES = \{([\s\S]*?)\};/)[1].match(/"[a-z-]+"/g).map((s) => s.slice(1, -1)))];
    assert.equal(names.length, 5);
    for (const name of names) {
      const res = await rawHttpRequest({ port: boundPort, reqPath: `/images/${name}.webp` });
      assert.equal(res.status, 200, `${name}.webp should return 200`);
      assert.equal(res.headers["content-type"], "image/webp");
    }
    const otherImage = await rawHttpRequest({ port: boundPort, reqPath: "/images/other.webp" });
    assert.equal(otherImage.status, 404);
  });

  await t.test("blocks path traversal and non-allowlisted repository files", async () => {
    const traversalPaths = [
      "/../README.md",
      "/src/..%2fserver.mjs",
      "/src/%2e%2e/server.mjs",
      "/..%5cserver.mjs",
      "/src/nested/app.js"
    ];
    for (const reqPath of traversalPaths) {
      const res = await rawHttpRequest({ port: boundPort, reqPath });
      assert.equal(res.status, 403, `${reqPath} should be blocked with 403`);
    }

    const forbiddenFiles = [
      "/server.mjs",
      "/README.md",
      "/tests/unit.test.mjs",
      "/.gitignore",
      "/.git/HEAD"
    ];
    for (const reqPath of forbiddenFiles) {
      const res = await rawHttpRequest({ port: boundPort, reqPath });
      assert.ok(res.status === 403 || res.status === 404, `${reqPath} should not be served (got ${res.status})`);
    }
  });
});
