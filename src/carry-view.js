// 고친 지시를 폰에 담아 가는 창: 연결된 키와 고친 구역을 링크 QR로 띄운다. 키를 연결한 사람만 쓴다(QR은 늘 키가 든 한 종류).
// 폰 기본 카메라로 그 링크를 열면 key-qr.html이 보관용 QR을 선명하게 다시 그린다. 묶는 법은 qr-carry.js.
import { PROMPT_EDITABLE } from "./prompts.js";
import { carryLink, carryQrText, packCarry } from "./qr-carry.js";

const SHOW_MS = 2 * 60 * 1000; // 키 QR 페이지와 같이 2분만 보여 준다

/** 고친 구역 이름을 "말투·표현, 초안 작성 규칙"처럼 잇는다 */
export function editedTitles(edits) {
  return Object.keys(PROMPT_EDITABLE)
    .filter((key) => key in (edits || {}))
    .map((key) => PROMPT_EDITABLE[key].title)
    .join(", ");
}

/**
 * el: 화면 요소 모음(carryDialog, carryQr, carryWhat)
 * overrides: createPromptOverrides 결과 · getKey(): 연결된 키(없으면 "")
 */
export function createCarryView({ el, overrides, getKey }) {
  let closeTimer = null;

  /** 보관용 QR에 적을 글자 수(지시 창의 눈금이 쓴다) */
  async function measure() {
    return carryQrText(await packCarry({ apiKey: getKey(), edits: overrides.get() })).length;
  }

  async function open() {
    const edits = overrides.get();
    const apiKey = getKey();
    if (!apiKey) return; // 그사이 키가 지워졌다
    const bytes = await packCarry({ apiKey, edits });
    const qr = window.qrcode(0, "M");
    qr.addData(carryLink(new URL("./key-qr.html", window.location.href).href, bytes), "Byte");
    qr.make();
    el.carryQr.innerHTML = qr.createSvgTag({ cellSize: 3, margin: 12, scalable: true }); // margin은 픽셀: 4모듈 여백
    const n = Object.keys(edits).length;
    el.carryWhat.textContent = `키와 고친 지시 ${n}곳(${editedTitles(edits)})이 들어 있어요. 폰에 남긴 사진은 키와 같으니 다른 사람에게 보내지 마세요. 2분 뒤 이 창이 닫혀요.`;
    if (!el.carryDialog.open) el.carryDialog.showModal();
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => el.carryDialog.close(), SHOW_MS);
  }

  // 닫으면 QR을 화면에 남기지 않는다.
  el.carryDialog.addEventListener("close", () => {
    clearTimeout(closeTimer);
    el.carryQr.innerHTML = "";
  });
  el.carryDialog.addEventListener("click", (e) => {
    if (e.target === el.carryDialog) el.carryDialog.close();
  });

  return { measure, open };
}
