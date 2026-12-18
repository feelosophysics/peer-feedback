// 폰·노트북 같은 다른 기기에서 여는 키 QR 페이지(key-qr.html). 키는 이 페이지 안에서만 QR로 바뀌고 어디로도 전송되지 않는다.
// 앱은 Gemini 키만 받으므로 주소는 Gemini로 고정한다.
// 앱의 ‘QR로 가져가기’ 링크(#c=…)로 열리면, 받은 묶음(키와 고친 지시)을 보관용 QR로 선명하게 다시 그린다(qr-carry.js).
import { GEMINI_DEFAULT_BASE_URL } from "./constants.js";
import { buildKeyQrPayload } from "./qr-key.js";
import { bytesFromHash, carryDateLabel, carryQrText, unpackCarry } from "./qr-carry.js";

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
let saving = false; // 저장 창(공유 시트)이 떠 있는 동안에는 QR을 지우지 않는다

function drawQr(text, mode = "Byte") {
  const qr = window.qrcode(0, "M");
  qr.addData(text, mode);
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
  showQr();
}

function showQr() {
  formWrap.classList.add("hidden");
  qrWrap.classList.remove("hidden");
  hideAt = Date.now() + QR_SHOW_MS;
  tick();
  clearInterval(timer);
  timer = setInterval(tick, 250);
}

/** 앱이 띄운 링크로 열렸을 때: 받은 묶음을 보관용 QR로 그리고 스크린샷을 권한다. */
async function showCarry(bytes) {
  try {
    drawQr(carryQrText(bytes), "Alphanumeric");
  } catch (err) {
    formError.textContent = `QR을 만들지 못했어요: ${err.message}`;
    return;
  }
  $("qrSave").classList.remove("hidden");
  $("qrTitle").textContent = "내 키와 지시 QR";
  $("qrSub").textContent = "다음에 앱을 연 컴퓨터 카메라에 비추면 돼요.";
  $("qrNote").textContent = "";
  showQr();
  // 무엇이 담겼는지는 풀어 볼 수 있을 때만 적는다(못 풀어도 QR은 그대로 쓸 수 있다).
  const carry = await unpackCarry(bytes).catch(() => null);
  if (!carry) return;
  const n = carry.edits ? Object.keys(carry.edits).length : 0;
  const when = carryDateLabel(carry.date);
  $("qrNote").textContent = [
    [when && `${when}에 만듦`, "키", n && `고친 지시 ${n}곳`].filter(Boolean).join(" · "),
    "이 사진은 키와 같아요. 다른 사람에게 보내지 마세요."
  ].join("\n");
}

// 링크의 # 뒤에 묶음이 있으면 바로 QR을 그린다. 키가 주소에 남지 않도록 # 뒤는 곧바로 지운다.
const carried = bytesFromHash(window.location.hash);
if (carried) {
  window.history.replaceState(null, "", window.location.pathname);
  showCarry(carried);
}

/**
 * QR을 사진으로 저장한다. 폰에서는 공유 창을 띄워 ‘이미지 저장’으로 사진첩에 넣게 하고(파일 내려받기는 사진첩으로 가지 않는다),
 * 공유를 못 하는 브라우저에서는 PNG 파일로 내려받는다.
 */
async function saveQr() {
  const note = $("saveNote");
  note.textContent = "";
  const blob = await new Promise((resolve) => qrCanvas.toBlob(resolve, "image/png"));
  if (!blob) return;
  const file = new File([blob], "peer-feedback-qr.png", { type: "image/png" });
  if (navigator.canShare?.({ files: [file] })) {
    saving = true;
    try {
      await navigator.share({ files: [file] });
      note.textContent = "공유 창에서 ‘이미지 저장’을 골랐다면 사진첩에 들어갔어요.";
    } catch {
      // 사용자가 공유 창을 닫음
    } finally {
      saving = false;
    }
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  note.textContent = "QR을 파일로 내려받았어요.";
}

$("btnSaveQr").addEventListener("click", saveQr);
$("btnMake").addEventListener("click", makeQr);
$("btnClear").addEventListener("click", clearQr);
keyInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") makeQr();
});
// 다른 앱으로 넘어가면(앱 전환 화면 미리보기 등에 남지 않도록) QR을 지운다.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && timer && !saving) clearQr();
});
window.addEventListener("pagehide", () => {
  keyInput.value = "";
  clearQr();
});
