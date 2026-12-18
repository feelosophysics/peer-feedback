// 키 연결 창 동작: 다른 기기(폰·노트북)에 띄운 QR을 웹캠으로 읽거나 붙여넣은 키를 이 탭에만 넣고, 끝내기·미사용·최대 보관 시간 초과 때 지운다.
// 가져가기 QR(키와 고친 지시를 함께 담은 QR, qr-carry.js)도 여기서 읽는다: 키는 연결하고 고친 지시는 onCarry로 넘긴다.
// 여러 사람이 쓰는 PC라 붙여넣은 키도 QR 키와 같은 규칙(qr-key.js)으로 보관한다. 앱 쪽 처리는 app.js가 맡는다(onApply / onEnd).
import { GEMINI_DEFAULT_BASE_URL } from "./constants.js";
import { extractApiKey, parseKeyQrPayload } from "./qr-key.js";
import { carryDateLabel, parseCarry } from "./qr-carry.js";
import { checkGeminiKey } from "./provider-gemini.js";
import { isGeminiBaseUrl } from "./utils.js";

const SCAN_INTERVAL_MS = 250;
const SCAN_TIMEOUT_MS = 2 * 60 * 1000; // 2분 안에 못 읽으면 카메라를 끈다
// 카메라 위 확대 안내: 켠 직후 4초 보이고, 8초 동안 못 읽으면 강조해서 6초 더 보인다(영상을 계속 가리지 않게).
// 사진첩의 QR은 확대해야 읽히는 일이 많았다(2026-12-18 iMac 시험).
const CAM_TIP_FIRST_MS = 4 * 1000;
const CAM_TIP_LATE_AT_MS = 8 * 1000;
const CAM_TIP_LATE_MS = 6 * 1000;
const CAM_TIP_FIRST = "사진첩의 QR은 손가락으로 확대해 틀에 꽉 차게 보여 주세요.";
const CAM_TIP_LATE = "잘 안 읽히면 사진을 두 손가락으로 벌려 QR만 화면에 꽉 차게 확대해 보세요.";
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

/** onCarry(edits): 가져가기 QR의 고친 지시를 받아 통째로 바꾸고, 바꾼 구역 이름("말투·표현, …")을 돌려준다(없으면 "") */
export function createQrKeyController({ el, session, onApply, onEnd, onLog, onCarry = () => "", isWorking = () => false }) {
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

  function renderKeyPageLink() {
    const url = new URL("./key-qr.html", window.location.href).href;
    el.qrKeyPhoneUrl.href = url;
    el.qrKeyPhoneUrl.textContent = url.replace(/^https?:\/\//, "");
    // 폰으로 찍어 바로 열 수 있게 페이지 주소를 QR로도 보여 준다(주소는 비밀이 아님).
    if (typeof window.qrcode === "function" && el.qrKeyPhoneQr) {
      const qr = window.qrcode(0, "M");
      qr.addData(url);
      qr.make();
      el.qrKeyPhoneQr.innerHTML = qr.createSvgTag({ cellSize: 3, margin: 12, scalable: true }); // margin은 픽셀: 4모듈 여백
    }
  }

  let tipTimers = [];
  /** 카메라 위 안내를 ms 동안 띄웠다 사라지게 한다. 흐리게 사라지는 동안에는 글을 그대로 둔다. */
  function flashCamTip(text, ms, late = false) {
    const tip = el.qrKeyCamTip;
    tip.textContent = text;
    tip.classList.toggle("is-late", late);
    tip.classList.add("is-shown");
    tipTimers.push(setTimeout(() => tip.classList.remove("is-shown"), ms));
  }
  function clearCamTip() {
    tipTimers.forEach(clearTimeout);
    tipTimers = [];
    el.qrKeyCamTip.classList.remove("is-shown", "is-late");
  }

  function stopScan() {
    clearInterval(scanTimer);
    scanTimer = null;
    clearCamTip();
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    el.qrKeyVideo.srcObject = null;
    el.qrKeyScanner.classList.add("hidden");
    el.btnQrKeyStart.disabled = false;
    // 연결된 채로 QR을 읽던 중이었으면 연결됨 화면으로 돌아간다.
    if (tickTimer) el.qrKeyActive.classList.remove("hidden");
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
        // 촘촘한 QR은 해상도가 높아야 읽힌다(2026-12-18 iMac 시험: 600바이트 QR이 1920x1080에서 1초 안팎, 1280x720에서 7.6초).
        video: { facingMode: "user", width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false
      });
    } catch (err) {
      el.btnQrKeyStart.disabled = false;
      setStatus(cameraErrorMessage(err), "warn");
      return;
    }

    el.qrKeyScanner.classList.remove("hidden");
    el.qrKeyActive.classList.add("hidden");
    syncPanels();
    el.qrKeyVideo.srcObject = stream;
    try {
      await el.qrKeyVideo.play();
    } catch {
      // 자동 재생이 막혀도 detect는 프레임이 들어오면 동작한다
    }
    setStatus("QR을 카메라에 비춰 주세요.");
    scanDeadline = Date.now() + SCAN_TIMEOUT_MS;
    clearCamTip();
    flashCamTip(CAM_TIP_FIRST, CAM_TIP_FIRST_MS);
    tipTimers.push(setTimeout(() => flashCamTip(CAM_TIP_LATE, CAM_TIP_LATE_MS, true), CAM_TIP_LATE_AT_MS));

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
            setStatus("Gemini 키 QR이 아니에요. 키 QR 페이지에서 Gemini 키로 다시 만들어 주세요.", "warn");
            continue;
          }
          if (parsed) {
            stopScan();
            connect(parsed);
            return;
          }
          const carry = await parseCarry(code.rawValue);
          if (carry) {
            stopScan();
            receiveCarry(carry);
            return;
          }
        }
        if (codes.length > 0) setStatus("peer-feedback 키 QR이 아닙니다. 키 QR 페이지에서 만든 QR을 비춰 주세요.", "warn");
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
      el.qrKeyRemain.textContent = `쓰지 않으면 약 ${min}분 뒤, 늦어도 ${hard}에 키를 자동으로 지워요. 녹음하거나 정리하는 동안에는 지우지 않아요.`;
    }
    syncPanels();
  }

  function tick() {
    // 녹음·정리 중에는 화면을 건드리지 않아도 쓰는 중으로 보고, 최대 보관 기한도 일이 끝난 뒤로 미룬다.
    if (isWorking()) session.touchWhileWorking();
    const rec = session.load();
    if (!rec) {
      end("expired");
      return;
    }
    renderActive(rec);
  }

  function apply(parsed, { restored = false } = {}) {
    const rec = restored ? parsed : session.save(parsed);
    // isActive()(= tickTimer)가 참이 된 뒤에 알린다(앱이 받자마자 연결 상태를 다시 그린다).
    clearInterval(tickTimer);
    tickTimer = setInterval(tick, TICK_MS);
    renderActive(rec);
    onApply(rec, { restored });
    setStatus("");
    onLog?.(restored ? "이 탭에 보관 중인 키를 불러왔습니다." : "키를 받았습니다 (이 탭에만 보관).", "ok");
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

  let checking = false;

  /** 받은 키를 Google에 한 번 확인한 뒤 보관한다. 거절된 키는 넣지 않고, 확인을 못 했으면 넣되 알린다. 돌려줌: false | "ok" | "unknown" */
  async function connect(parsed) {
    if (checking) return false;
    checking = true;
    el.btnApplyKey.disabled = true;
    setStatus("키를 확인하고 있어요…");
    try {
      const result = await checkGeminiKey({ apiKey: parsed.apiKey });
      if (result === "invalid") {
        setStatus("Google이 이 키를 받지 않았어요. AI Studio에서 키를 다시 복사해 주세요.", "warn");
        return false;
      }
      apply(parsed);
      if (result === "unknown") {
        setStatus("인터넷이나 Google 서버 문제로 키가 맞는지 확인하지 못했어요. 일단 연결해 두고, 틀리면 정리할 때 알려 드려요.", "warn");
      }
      return result === "unknown" ? "unknown" : "ok";
    } finally {
      checking = false;
      el.btnApplyKey.disabled = false;
    }
  }

  /**
   * 가져가기 QR을 받는다. 키를 연결하고, 고친 지시는 키가 거절돼도 불러온다(키 없이도 쓸 수 있으므로).
   * 기본 글이 그 뒤 바뀐 QR(stale)은 줄 번호가 어긋나 고친 지시를 불러오지 못한다.
   */
  async function receiveCarry(carry) {
    const when = carryDateLabel(carry.date);
    const notes = [];
    let warn = false;
    const result = await connect({ baseUrl: GEMINI_DEFAULT_BASE_URL, apiKey: carry.apiKey });
    if (result === false && checking) return; // 다른 키를 확인하는 중
    if (result === "ok") notes.push("키를 연결했어요.");
    else if (result === "unknown") notes.push("키가 맞는지는 확인하지 못했지만 일단 연결했어요.");
    else notes.push(`키가 맞지 않아요.${when ? ` ${when}에 만든 QR이에요.` : ""} 그 뒤에 키를 새로 받았다면 QR도 새로 만들어 주세요.`);
    warn = result !== "ok";
    if (carry.stale) {
      notes.push("앱의 기본 지시가 바뀌어 고친 지시는 불러오지 못했어요. 다시 고친 뒤 QR을 새로 만들어 주세요.");
      warn = true;
    } else {
      const titles = onCarry(carry.edits);
      notes.push(titles ? `고친 지시(${titles})를 불러왔어요.` : "고친 지시는 들어 있지 않았어요.");
    }
    if (when && !warn) notes.push(`${when}에 만든 QR이에요.`);
    setStatus(notes.join(" "), warn ? "warn" : "ok");
    onLog?.(notes.join(" "), warn ? "warn" : "ok");
  }

  /** 붙여넣은 글에서 키만 꺼내 확인한 뒤 QR 키와 같은 규칙으로 이 탭에 보관한다. 연결되면 true */
  async function applyManual(text) {
    const { key, hint } = extractApiKey(text);
    if (!key) {
      const msg = hint === "short"
        ? "키 일부가 빠진 것 같아요. 키 전체(39자)를 다시 복사해 주세요."
        : hint === "space"
          ? "키 말고 다른 글이 섞였어요. 키만 다시 복사해 주세요."
          : "키를 붙여넣어 주세요.";
      setStatus(msg, "warn");
      return false;
    }
    stopScan();
    return connect({ baseUrl: GEMINI_DEFAULT_BASE_URL, apiKey: key });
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
    renderKeyPageLink();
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

  return { bind, restore, end, isActive, useKey, startScan, stopScan, applyManual, setStatus };
}
