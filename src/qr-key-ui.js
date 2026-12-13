// 키 연결 창 동작: 폰 QR을 웹캠으로 읽거나 붙여넣은 키를 이 탭에만 넣고, 끝내기·미사용·최대 보관 시간 초과 때 지운다.
// 여러 사람이 쓰는 PC라 붙여넣은 키도 QR 키와 같은 규칙(qr-key.js)으로 보관한다. 앱 쪽 처리는 app.js가 맡는다(onApply / onEnd).
import { GEMINI_DEFAULT_BASE_URL } from "./constants.js";
import { parseKeyQrPayload } from "./qr-key.js";
import { isGeminiBaseUrl } from "./utils.js";

const SCAN_INTERVAL_MS = 250;
const SCAN_TIMEOUT_MS = 2 * 60 * 1000; // 2분 안에 못 읽으면 카메라를 끈다
const TICK_MS = 15 * 1000; // 남은 시간 표시·만료 확인 주기
const ACTIVITY_THROTTLE_MS = 10 * 1000;

function cameraErrorMessage(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "카메라 권한이 막혀 있습니다. 주소창 왼쪽 아이콘에서 카메라를 허용한 뒤 다시 누르세요.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "연결된 카메라를 찾지 못했습니다. '직접 붙여넣기'를 써 주세요.";
  }
  if (name === "NotReadableError") {
    return "다른 앱이 카메라를 쓰고 있습니다. 그 앱을 닫고 다시 누르세요.";
  }
  return `카메라를 켜지 못했습니다 (${err?.message || name || "알 수 없는 오류"}).`;
}

export function createQrKeyController({ el, session, onApply, onEnd, onLog, isRecording = () => false }) {
  let stream = null;
  let scanTimer = null;
  let scanDeadline = 0;
  let tickTimer = null;
  let lastActivityTouch = 0;

  const setStatus = (text, level = "") => {
    el.qrKeyStatus.textContent = text;
    el.qrKeyStatus.dataset.level = level;
  };

  // 연결 방법 고르기 · QR 읽는 중 · 연결됨 가운데 하나만 보인다.
  function syncPanels() {
    const scanning = !el.qrKeyScanner.classList.contains("hidden");
    const active = !el.qrKeyActive.classList.contains("hidden");
    el.keyChoose.classList.toggle("hidden", scanning || active);
  }

  function renderPhonePageLink() {
    const url = new URL("./key-qr.html", window.location.href).href;
    el.qrKeyPhoneUrl.textContent = url;
    // 폰으로 찍어 바로 열 수 있게 폰 페이지 주소를 QR로도 보여 준다(주소는 비밀이 아님).
    if (typeof window.qrcode === "function" && el.qrKeyPhoneQr) {
      const qr = window.qrcode(0, "M");
      qr.addData(url);
      qr.make();
      el.qrKeyPhoneQr.innerHTML = qr.createSvgTag({ cellSize: 3, margin: 12, scalable: true }); // margin은 픽셀: 4모듈 여백
    }
  }

  function stopScan() {
    clearInterval(scanTimer);
    scanTimer = null;
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    el.qrKeyVideo.srcObject = null;
    el.qrKeyScanner.classList.add("hidden");
    el.btnQrKeyStart.disabled = false;
    syncPanels();
  }

  async function startScan() {
    if (typeof window.BarcodeDetector === "undefined") {
      setStatus("이 브라우저는 QR 읽기를 지원하지 않습니다(macOS·Android의 Chrome에서 됩니다). '직접 붙여넣기'를 써 주세요.", "warn");
      return;
    }
    let detector;
    try {
      const formats = await window.BarcodeDetector.getSupportedFormats();
      if (!formats.includes("qr_code")) throw new Error("qr_code 미지원");
      detector = new window.BarcodeDetector({ formats: ["qr_code"] });
    } catch {
      setStatus("이 브라우저는 QR 읽기를 지원하지 않습니다(macOS·Android의 Chrome에서 됩니다). '직접 붙여넣기'를 써 주세요.", "warn");
      return;
    }
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setStatus("카메라는 HTTPS 주소나 localhost에서만 쓸 수 있습니다.", "warn");
      return;
    }

    el.btnQrKeyStart.disabled = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      });
    } catch (err) {
      el.btnQrKeyStart.disabled = false;
      setStatus(cameraErrorMessage(err), "warn");
      return;
    }

    renderPhonePageLink();
    el.qrKeyScanner.classList.remove("hidden");
    syncPanels();
    el.qrKeyVideo.srcObject = stream;
    try {
      await el.qrKeyVideo.play();
    } catch {
      // 자동 재생이 막혀도 detect는 프레임이 들어오면 동작한다
    }
    setStatus("폰 화면의 QR을 카메라에 비춰 주세요.");
    scanDeadline = Date.now() + SCAN_TIMEOUT_MS;

    let busy = false;
    scanTimer = setInterval(async () => {
      if (busy || !stream) return;
      if (Date.now() > scanDeadline) {
        stopScan();
        setStatus("2분 동안 QR을 읽지 못해 카메라를 껐습니다. 다시 누르세요.", "warn");
        return;
      }
      if (el.qrKeyVideo.readyState < 2) return;
      busy = true;
      try {
        const codes = await detector.detect(el.qrKeyVideo);
        for (const code of codes) {
          const parsed = parseKeyQrPayload(code.rawValue);
          if (parsed && !isGeminiBaseUrl(parsed.baseUrl)) {
            setStatus("Gemini 키 QR이 아니에요. 폰 페이지에서 Gemini 키로 다시 만들어 주세요.", "warn");
            continue;
          }
          if (parsed) {
            stopScan();
            apply(parsed);
            return;
          }
        }
        if (codes.length > 0) setStatus("peer-feedback 키 QR이 아닙니다. 폰의 키 QR 페이지에서 만든 QR을 비춰 주세요.", "warn");
      } catch {
        // 한 프레임 인식 실패는 무시하고 다음 프레임을 본다
      } finally {
        busy = false;
      }
    }, SCAN_INTERVAL_MS);
  }

  function renderActive(rec) {
    const active = Boolean(rec);
    el.qrKeyActive.classList.toggle("hidden", !active);
    if (active) {
      const min = Math.max(1, Math.ceil(session.remainingMs() / 60000));
      const hard = new Date(session.hardExpiresAt()).toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });
      el.qrKeyRemain.textContent = `쓰지 않으면 약 ${min}분 뒤, 늦어도 ${hard}에 키와 대화 데이터를 자동으로 지워요.`;
    }
    syncPanels();
  }

  function tick() {
    if (isRecording()) {
      // 녹음 중에는 화면을 건드리지 않아도 쓰는 중으로 본다
      session.touch();
    }
    const rec = session.load();
    if (!rec) {
      end("expired");
      return;
    }
    renderActive(rec);
  }

  function apply(parsed, { restored = false } = {}) {
    const rec = restored ? parsed : session.save(parsed);
    // isActive()가 참이 된 뒤에 알린다(앱이 받자마자 연결 상태를 다시 그린다).
    renderActive(rec);
    onApply(rec, { restored });
    setStatus("");
    onLog?.(restored ? "이 탭에 보관 중인 키를 불러왔습니다." : "키를 받았습니다 (이 탭에만 보관).", "ok");
    clearInterval(tickTimer);
    tickTimer = setInterval(tick, TICK_MS);
  }

  /** reason: "user" | "expired" | "purge" */
  function end(reason = "user") {
    const wasActive = Boolean(tickTimer) || !el.qrKeyActive.classList.contains("hidden");
    clearInterval(tickTimer);
    tickTimer = null;
    session.clear();
    stopScan();
    renderActive(null);
    if (!wasActive) return;
    onEnd(reason);
    const msg = reason === "expired"
      ? "보관 시간이 지나 키를 지웠어요. 계속 쓰려면 다시 연결해 주세요."
      : "키를 지웠어요.";
    setStatus(msg, reason === "expired" ? "warn" : "ok");
    onLog?.(msg, "ok");
  }

  /** 붙여넣은 키를 QR 키와 같은 규칙으로 이 탭에 보관한다. 형식이 이상하면 false */
  function applyManual(apiKey) {
    const key = String(apiKey || "").trim();
    if (!key || /\s/.test(key)) {
      setStatus("키 형식이 이상해요. 공백 없이 키만 붙여넣어 주세요.", "warn");
      return false;
    }
    stopScan();
    apply({ baseUrl: GEMINI_DEFAULT_BASE_URL, apiKey: key });
    return true;
  }

  function isActive() {
    return Boolean(tickTimer);
  }

  /** 키를 쓸 때마다 부른다. 만료됐으면 지우고 "" */
  function useKey() {
    if (!isActive()) return "";
    const rec = session.touch();
    if (!rec) {
      end("expired");
      return "";
    }
    return rec.apiKey;
  }

  function onActivity() {
    if (!isActive()) return;
    const now = Date.now();
    if (now - lastActivityTouch < ACTIVITY_THROTTLE_MS) return;
    lastActivityTouch = now;
    if (!session.touch()) end("expired");
  }

  function bind() {
    el.btnQrKeyStart.addEventListener("click", startScan);
    el.btnQrKeyCancel.addEventListener("click", () => {
      stopScan();
      setStatus("카메라를 껐습니다.");
    });
    el.btnQrKeyEnd.addEventListener("click", () => end("user"));
    document.addEventListener("pointerdown", onActivity, { passive: true });
    document.addEventListener("keydown", onActivity);
    // 백그라운드 탭은 타이머가 늦게 돌 수 있어, 다시 보일 때 만료를 바로 확인한다.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && isActive()) tick();
    });
    window.addEventListener("pagehide", stopScan);
  }

  /** 새로 고침 뒤 같은 탭에 남은 키가 있으면(만료 전) 이어 쓴다. */
  function restore() {
    const rec = session.load();
    if (rec) apply(rec, { restored: true });
    return Boolean(rec);
  }

  return { bind, restore, end, isActive, useKey, stopScan, applyManual, setStatus };
}
