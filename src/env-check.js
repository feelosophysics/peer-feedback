// 이 앱은 컴퓨터의 Chrome에서 쓰도록 만들었다. 폰이나 다른 브라우저로 열었을 때만 첫 화면에 경고 한 줄을 띄운다.
// - 녹음은 막지 않는다(판별이 틀려도 쓸 수 있게).
// - 기능 확인만으로는 음성인식이 있지만 확인하지 않은 브라우저(Safari 등)를 놓치므로 브라우저 이름으로 가린다.

export const ENV_WARNINGS = {
  mobile: {
    title: "컴퓨터의 Chrome에서 열어 주세요",
    desc: "폰에서는 화면이 꺼지거나 다른 앱으로 넘어가면 녹음이 멈출 수 있어요. 키 QR 만들기는 폰에서 해도 돼요."
  },
  browser: {
    title: "이 앱은 컴퓨터의 Chrome에서 쓰도록 만들었어요",
    desc: "지금 브라우저에서는 녹음이나 받아적기가 안 될 수 있어요."
  }
};

/** 경고할 환경이면 "mobile" 또는 "browser", 아니면 null */
export function detectEnvIssue(nav) {
  const ua = nav?.userAgent || "";
  const uaData = nav?.userAgentData;
  const mobile =
    uaData?.mobile === true ||
    /Android|iPhone|iPod|iPad|Mobile/i.test(ua) ||
    // iPadOS의 Safari는 Mac처럼 자기를 소개한다. iMac은 터치가 없다.
    (/Macintosh/.test(ua) && (nav?.maxTouchPoints || 0) > 1);
  if (mobile) return "mobile";
  // Chrome은 userAgentData.brands에 "Google Chrome"을 넣는다. Safari·Firefox에는 userAgentData가 없다.
  const isChrome = Array.isArray(uaData?.brands) && uaData.brands.some((b) => b.brand === "Google Chrome");
  return isChrome ? null : "browser";
}
