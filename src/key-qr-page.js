// 폰·노트북 같은 다른 기기에서 여는 키 QR 페이지(key-qr.html). 키는 이 페이지 안에서만 QR로 바뀌고 어디로도 전송되지 않는다.
// 앱은 Gemini 키만 받으므로 주소는 Gemini로 고정한다.
import { GEMINI_DEFAULT_BASE_URL } from "./constants.js";
import { buildKeyQrPayload } from "./qr-key.js";

const QR_SHOW_MS = 2 * 60 * 1000; // QR은 2분만 보여 주고 지운다

const $ = (id) => document.getElementById(id);
const keyInput = $("keyInput");
const formError = $("formError");
const formWrap = $("formWrap");
const qrWrap = $("qrWrap");
const qrCanvas = $("qrCanvas");
const qrTimer = $("qrTimer");
const qrBar = $("qrBar");

let hideAt = 0;
let timer = null;

function drawQr(text) {
  const qr = window.qrcode(0, "M");
  qr.addData(text, "Byte");
  qr.make();
  const count = qr.getModuleCount();
  const cell = 8;
  const margin = 4; // QR 규격의 조용한 여백(모듈 4칸)
  const size = (count + margin * 2) * cell;
  qrCanvas.width = size;
  qrCanvas.height = size;
  const ctx = qrCanvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "#000";
  for (let r = 0; r < count; r += 1) {
    for (let c = 0; c < count; c += 1) {
      if (qr.isDark(r, c)) ctx.fillRect((c + margin) * cell, (r + margin) * cell, cell, cell);
    }
  }
}

function clearQr() {
  clearInterval(timer);
  timer = null;
  const ctx = qrCanvas.getContext("2d");
  ctx.clearRect(0, 0, qrCanvas.width, qrCanvas.height);
  qrCanvas.width = 0;
  qrCanvas.height = 0;
  qrWrap.classList.add("hidden");
  formWrap.classList.remove("hidden");
}

function tick() {
  const leftMs = Math.max(0, hideAt - Date.now());
  const left = Math.ceil(leftMs / 1000);
  if (left === 0) {
    clearQr();
    return;
  }
  qrTimer.textContent = `${left}초 뒤 자동으로 지워져요`;
  qrBar.style.width = `${(leftMs / QR_SHOW_MS) * 100}%`;
}

function makeQr() {
  formError.textContent = "";
  const key = keyInput.value.trim();
  if (!key || /\s/.test(key)) {
    formError.textContent = "키를 공백 없이 붙여넣어 주세요.";
    return;
  }
  try {
    drawQr(buildKeyQrPayload({ baseUrl: GEMINI_DEFAULT_BASE_URL, apiKey: key }));
  } catch (err) {
    formError.textContent = `QR을 만들지 못했어요: ${err.message}`;
    return;
  }
  keyInput.value = ""; // QR을 만든 뒤에는 입력칸에 키를 남기지 않는다
  formWrap.classList.add("hidden");
  qrWrap.classList.remove("hidden");
  hideAt = Date.now() + QR_SHOW_MS;
  tick();
  timer = setInterval(tick, 250);
}

$("btnMake").addEventListener("click", makeQr);
$("btnClear").addEventListener("click", clearQr);
keyInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") makeQr();
});
// 다른 앱으로 넘어가면(앱 전환 화면 미리보기 등에 남지 않도록) QR을 지운다.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && timer) clearQr();
});
window.addEventListener("pagehide", () => {
  keyInput.value = "";
  clearQr();
});
