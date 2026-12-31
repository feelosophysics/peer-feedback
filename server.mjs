#!/usr/bin/env node
/**
 * Peer Feedback 로컬 실행기 (Node.js 18+ 기본 모듈만 사용)
 * ES 모듈은 file://에서 열리지 않아, 개발할 때 정해진 정적 파일만 127.0.0.1에서 제공한다.
 */

import http from "node:http";
import fs from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const DEFAULT_PORT = 8765;
const PORT_TRY_COUNT = 11; // 8765..8775
const SAFE_SRC_JS_RE = /^[A-Za-z0-9_-]+\.js$/;
const PATH_TRAVERSAL_RE = /\.\.|\\|%2e|%2f|%5c/i;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const INDEX_HTML_PATH = path.join(__dirname, "index.html");
const STYLES_CSS_PATH = path.join(__dirname, "styles.css");
const SRC_DIR_PATH = path.join(__dirname, "src");
// 폰용 키 QR 페이지와 QR 생성 라이브러리(정해진 두 파일만 제공)
const KEY_QR_HTML_PATH = path.join(__dirname, "key-qr.html");
const QRCODE_JS_PATH = path.join(__dirname, "vendor", "qrcode.js");
// 항해 배경에 쓰는 그림(정해진 파일만 제공)
const OCEAN_IMAGES = new Set(["sailboat-dawn", "sailboat-day", "paper-boat", "whale", "lighthouse"].map((name) => `/images/${name}.webp`));

function parseCliArgs(argv) {
  let port = DEFAULT_PORT;
  let openBrowser = true;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-open") {
      openBrowser = false;
    } else if (arg === "--port" && i + 1 < argv.length) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        console.error(`[오류] 유효하지 않은 포트 번호입니다: ${argv[i]}`);
        process.exit(1);
      }
      port = parsed;
    } else if (arg.startsWith("--port=")) {
      const raw = arg.slice("--port=".length);
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        console.error(`[오류] 유효하지 않은 포트 번호입니다: ${raw}`);
        process.exit(1);
      }
      port = parsed;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "사용법: node server.mjs [--port 8765] [--no-open]"
      );
      process.exit(0);
    }
  }

  return { port, openBrowser };
}

function sendJson(res, statusCode, obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.length),
    "Cache-Control": "no-store"
  });
  res.end(payload);
}

function sendStaticBytes(res, contentType, data) {
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(data.length),
    "Cache-Control": "no-store"
  });
  res.end(data);
}

function hasPathTraversal(rawPath) {
  return PATH_TRAVERSAL_RE.test(rawPath || "");
}

async function resolveAllowedStaticFile(pathname) {
  if (pathname === "/" || pathname === "/index.html") {
    return { ok: true, filePath: INDEX_HTML_PATH, contentType: "text/html; charset=utf-8", label: "index.html" };
  }
  if (pathname === "/styles.css") {
    return { ok: true, filePath: STYLES_CSS_PATH, contentType: "text/css; charset=utf-8", label: "styles.css" };
  }
  if (pathname === "/key-qr.html") {
    return { ok: true, filePath: KEY_QR_HTML_PATH, contentType: "text/html; charset=utf-8", label: "key-qr.html" };
  }
  if (pathname === "/vendor/qrcode.js") {
    return { ok: true, filePath: QRCODE_JS_PATH, contentType: "text/javascript; charset=utf-8", label: "vendor/qrcode.js" };
  }
  if (OCEAN_IMAGES.has(pathname)) {
    return { ok: true, filePath: path.join(__dirname, pathname), contentType: "image/webp", label: pathname.slice(1) };
  }
  if (pathname.startsWith("/src/")) {
    const filename = pathname.slice("/src/".length);
    if (!SAFE_SRC_JS_RE.test(filename)) {
      return { ok: false, status: 403, message: "허용되지 않은 파일 경로입니다." };
    }
    const candidatePath = path.resolve(SRC_DIR_PATH, filename);
    const resolvedBase = path.resolve(SRC_DIR_PATH) + path.sep;
    if (!candidatePath.startsWith(resolvedBase)) {
      return { ok: false, status: 403, message: "허용되지 않은 파일 경로입니다." };
    }
    try {
      const [realBase, realCandidate] = await Promise.all([
        fs.realpath(SRC_DIR_PATH),
        fs.realpath(candidatePath)
      ]);
      if (!realCandidate.startsWith(realBase + path.sep)) {
        return { ok: false, status: 403, message: "허용되지 않은 파일 경로입니다." };
      }
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return { ok: false, status: 404, message: "찾을 수 없는 파일입니다." };
      }
      return { ok: false, status: 500, message: "파일 경로를 확인할 수 없습니다." };
    }
    return { ok: true, filePath: candidatePath, contentType: "text/javascript; charset=utf-8", label: `src/${filename}` };
  }
  return null;
}

function createAppServer() {
  return http.createServer(async (req, res) => {
    const rawTarget = req.url || "/";
    const rawPathPart = rawTarget.split("?")[0].split("#")[0];
    if (hasPathTraversal(rawPathPart)) {
      sendJson(res, 403, { error: { message: "허용되지 않은 파일 경로입니다." } });
      return;
    }

    let reqUrl;
    try {
      reqUrl = new URL(rawTarget, "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: { message: "잘못된 요청 URL입니다." } });
      return;
    }

    const pathname = reqUrl.pathname;

    if (req.method === "GET") {
      const staticTarget = await resolveAllowedStaticFile(pathname);
      if (staticTarget) {
        if (!staticTarget.ok) {
          sendJson(res, staticTarget.status, { error: { message: staticTarget.message } });
          return;
        }
        try {
          const data = await fs.readFile(staticTarget.filePath);
          sendStaticBytes(res, staticTarget.contentType, data);
        } catch (err) {
          if (err && err.code === "ENOENT") {
            sendJson(res, 404, { error: { message: `${staticTarget.label} 파일을 찾을 수 없습니다.` } });
          } else {
            sendJson(res, 500, { error: { message: `${staticTarget.label} 파일을 읽을 수 없습니다.` } });
          }
        }
        return;
      }
    }

    if (
      pathname.startsWith("/.") ||
      pathname === "/server.mjs" ||
      pathname === "/README.md" ||
      pathname.startsWith("/tests/")
    ) {
      sendJson(res, 403, { error: { message: "허용되지 않은 경로입니다." } });
      return;
    }

    sendJson(res, 404, { error: { message: "찾을 수 없는 경로입니다." } });
  });
}

function listenWithFallback(server, startPort) {
  return new Promise((resolve, reject) => {
    let attempt = 0;

    function tryNext() {
      const candidatePort = startPort + attempt;
      if (candidatePort > 65535 || attempt >= PORT_TRY_COUNT) {
        reject(new Error(`사용 가능한 로컬 포트를 찾지 못했습니다 (${startPort}–${Math.min(65535, startPort + PORT_TRY_COUNT - 1)}).`));
        return;
      }

      const onError = (err) => {
        server.removeListener("listening", onListening);
        if (err && err.code === "EADDRINUSE") {
          attempt += 1;
          tryNext();
        } else {
          reject(err);
        }
      };

      const onListening = () => {
        server.removeListener("error", onError);
        resolve(candidatePort);
      };

      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(candidatePort, "127.0.0.1");
    }

    tryNext();
  });
}

function openBrowserUrl(url) {
  try {
    if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // Ignore browser auto-launch errors; user can open URL manually.
  }
}

async function main() {
  const { port, openBrowser } = parseCliArgs(process.argv.slice(2));
  const server = createAppServer();

  let boundPort;
  try {
    boundPort = await listenWithFallback(server, port);
  } catch (err) {
    console.error(`[오류] 서버 시작 실패: ${err.message}`);
    process.exit(1);
  }

  const localUrl = `http://localhost:${boundPort}`;
  console.log("============================================================");
  console.log("  동료평가 상호 피드백 초안 생성기 — 로컬 실행기 (Node.js)");
  console.log("============================================================");
  console.log(`  접속 주소 : ${localUrl}`);
  console.log("  종료 방법 : Ctrl+C");
  console.log("  권장 팁   : 실시간 한국어 대본(Web Speech API)은 일반 Google Chrome에서 열면 가장 잘 동작합니다.");
  console.log("============================================================");

  if (openBrowser) {
    openBrowserUrl(localUrl);
  }
}

export {
  DEFAULT_PORT,
  PORT_TRY_COUNT,
  hasPathTraversal,
  resolveAllowedStaticFile,
  createAppServer,
  listenWithFallback
};

function isDirectEntryRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
}

if (isDirectEntryRun()) {
  main();
}
