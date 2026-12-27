// 지시문 창: 초안을 쓸 때 AI가 받는 글(system)을 구역별로 보여 주고, 고칠 수 있는 구역은 바로 고치게 한다.
// 보이는 글은 프롬프트 빌더가 쓰는 구역 목록(fullAnalysisSections)에서 그대로 온다. 화면용 글을 따로 두지 않는다.
import { PROMPT_EDITABLE, cleanEdit, fullAnalysisSections } from "./prompts.js";
import { lacksFactRule } from "./prompt-overrides.js";
import { CARRY_MAX_CHARS } from "./qr-carry.js";

// 고칠 수 있는 구역: 창에 보이는 순서대로
const EDITABLE_INFO = {
  tone: { hint: "예: 반말로, 더 담백하게, 이름 대신 ‘동료님’으로" },
  rules: { hint: "한 줄이 규칙 하나예요." },
  example: { hint: "AI가 구조만 참고해요." }
};

// 잠근 구역 묶음: 이름과 잠근 이유. off는 지금 설정에서 보내지 않을 때의 안내.
const LOCKED_INFO = {
  intro: { title: "역할 · 상황 · 자료 읽는 법", note: "어떤 대화이고 자료가 어떤 모양인지 알려 주는 사실이라 잠가 두었어요." },
  mission: {
    title: "미션 참고 쓰는 법",
    note: "대화에 없던 미션 용어가 초안에 들어가지 않게 잠가 두었어요.",
    off: "첫 화면에서 미션을 고르면 보내요."
  },
  analysis: {
    title: "할 일 · 역할 추정 · 초안 점검 · 돌아보기 관찰 · 대화 요약",
    note: "초안 아래 기준 표시와 대화 돌아보기 화면이 이 결과로 만들어져서 잠가 두었어요."
  },
  teamRules: { title: "팀 미션 초안", note: "팀 미션에서 초안 두 개를 멘토 → 팀, 팀 → 멘토로 쓰게 해서 잠가 두었어요." },
  length: { title: "분량", note: "평가란이 2000자까지만 받아서 잠가 두었어요." },
  memo: {
    title: "메모 쓰는 법",
    note: "메모에 적힌 만큼만 쓰도록 잠가 두었어요.",
    off: "메모장에 글을 적고 ‘초안에 참고’를 켜면 보내요."
  },
  output: { title: "출력 형식", note: "바꾸면 앱이 결과를 읽지 못해요." }
};

function node(tag, className, ...children) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  n.append(...children);
  return n;
}

/**
 * el: 화면 요소 모음(promptDialog, promptContext, promptList, promptState, btnPromptResetAll, btnPromptClose, btnCarry, carryHelp, carryGauge, carryGaugeText)
 * overrides: createPromptOverrides 결과 · getContext(): { mission, unlabeled, memo, noKey } 지금 설정
 * onChange(): 고친 구역이 바뀔 때마다(첫 화면 표시를 맞추는 데 쓴다)
 * carry: { hasKey(), measure(): Promise<보관용 QR에 적을 글자 수>, open() } 고친 지시를 키와 함께 QR로 가져가기
 */
export function createPromptEditor({ el, overrides, getContext, onChange = () => {}, carry }) {
  let measureSeq = 0;
  const firstLine = (text) => String(text).split("\n").find((line) => line.trim()) || "";
  const head = (title, preview) => node("span", "pe-head", node("b", "", title), preview);
  // 고칠 수 있는 구역의 화면 요소: key → { details, tag, area, count, reset, warn }
  const parts = new Map();

  function editableSection(section) {
    const { key, fixed, body } = section;
    const info = { ...EDITABLE_INFO[key], title: PROMPT_EDITABLE[key].title };
    const max = PROMPT_EDITABLE[key].maxChars;
    const preview = node("small", "pe-preview");
    const tag = node("i", "pe-tag");
    const area = node("textarea", `pe-area pe-area-${key}`);
    area.value = body;
    area.maxLength = max;
    area.setAttribute("aria-label", info.title);
    const count = node("span", "pe-count");
    const reset = node("button", "btn-ghost btn-sm", "기본으로 되돌리기");
    reset.type = "button";
    const body_ = node(
      "div",
      "pe-body",
      node("p", "pe-fixed", fixed.trim()),
      area,
      node("div", "pe-tools", node("span", "", info.hint, " · ", count), reset)
    );
    let warn = null;
    if (key === "rules") {
      warn = node("p", "pe-warn", "‘대본에 없는 내용은 쓰지 않습니다’가 빠졌어요. 대화에 없던 내용이 초안에 들어갈 수 있어요.");
      warn.setAttribute("role", "status");
      area.after(warn);
    }
    const details = node("details", "pe-sec", node("summary", "", head(info.title, preview), tag), body_);
    details.dataset.key = key;

    area.addEventListener("input", () => {
      overrides.set(key, area.value);
      refresh();
      onChange();
    });
    // 비우면 기본 글을 쓴다: 칸에도 기본 글을 도로 채워 무엇을 보내는지 보이게 한다.
    area.addEventListener("blur", () => {
      if (!cleanEdit(key, area.value)) area.value = PROMPT_EDITABLE[key].default;
      refresh();
    });
    reset.addEventListener("click", () => {
      overrides.reset(key);
      area.value = PROMPT_EDITABLE[key].default;
      refresh();
      onChange();
      area.focus();
    });
    parts.set(key, { details, tag, area, count, reset, warn, preview });
    return details;
  }

  function lockedSection(group, sections) {
    const info = LOCKED_INFO[group] || { title: group, note: "" };
    const sent = sections.some((s) => s.sent);
    const tag = node("i", `pe-tag ${sent ? "is-lock" : "is-off"}`, sent ? "잠금" : "지금은 보내지 않음");
    const text = sections.map((s) => s.text).join("\n\n");
    const note = [sent ? "" : info.off, info.note].filter(Boolean).join(" ");
    const details = node(
      "details",
      `pe-sec${sent ? "" : " is-off"}`,
      node("summary", "", head(info.title, node("small", "pe-preview", firstLine(text))), tag),
      node("div", "pe-body", node("pre", "pe-pre", text), node("div", "pe-tools", node("span", "", note)))
    );
    details.dataset.key = group;
    return details;
  }

  function contextLine({ mission, unlabeled, memo, noKey }) {
    const bits = [
      mission ? `미션 ‘${mission.label}’` : "미션 선택 안 함",
      memo ? "메모 보냄" : "메모 보내지 않음",
      unlabeled ? "화자 표시 없는 대본(키 없이 받아적음)" : "화자를 나눈 대본(키로 받아적음)"
    ];
    // ‘자료 읽는 법’은 대본에 화자 표시가 있는지에 따라 글이 달라진다. 키가 없어 화자 없는 글이 보이면 키를 연결했을 때 바뀐다고 알린다.
    return `지금 설정으로 보낼 글이에요: ${bits.join(" · ")}.${
      unlabeled && noKey ? " Gemini API 키를 연결하면 ‘자료 읽는 법’이 화자를 나눈 대본에 맞게 바뀌어요." : ""
    }${noKey ? " 키 없이 쓸 때는 이 가운데 상황·자료 읽는 법·초안 쓰는 법이 복사하는 메시지에 들어가요." : ""}`;
  }

  /** 지금 설정으로 창을 다시 그린다(펼쳐 둔 구역은 그대로 둔다). */
  function render() {
    // 처음에는 모두 접어 둔다: 세 구역이 똑같이 펼칠 수 있는 줄로 보이게.
    const open = new Set([...el.promptList.querySelectorAll("details[open]")].map((d) => d.dataset.key));
    const ctx = getContext();
    const sections = fullAnalysisSections({ mission: ctx.mission, unlabeled: ctx.unlabeled, memo: ctx.memo, edits: overrides.get() });
    parts.clear();
    const editable = Object.keys(EDITABLE_INFO).map((key) => editableSection(sections.find((s) => s.key === key)));
    // 잠근 구역은 묶음별로, 보내는 순서대로
    const groups = new Map();
    for (const s of sections) {
      if (s.editable) continue;
      if (!groups.has(s.group)) groups.set(s.group, []);
      groups.get(s.group).push(s);
    }
    el.promptContext.textContent = contextLine(ctx);
    el.promptList.replaceChildren(
      node("p", "pe-group", "고칠 수 있는 구역", node("small", "", "적는 대로 저장돼요. 회색 머리글은 고정이고, 비워 두면 기본 글을 써요.")),
      ...editable,
      node("p", "pe-group", "잠긴 구역 (읽기 전용)"),
      ...[...groups].map(([group, list]) => lockedSection(group, list))
    );
    for (const d of el.promptList.querySelectorAll("details")) d.open = open.has(d.dataset.key);
    refresh();
  }

  /** 고침 표시·글자 수·경고·아래 안내를 지금 상태로 맞춘다(글 칸은 건드리지 않는다). */
  function refresh() {
    const edits = overrides.get();
    for (const [key, p] of parts) {
      const changed = key in edits;
      p.details.classList.toggle("is-changed", changed);
      p.tag.textContent = changed ? "고침" : "고칠 수 있음";
      p.tag.className = `pe-tag ${changed ? "is-changed" : "is-edit"}`;
      p.reset.disabled = !changed;
      p.count.textContent = `${p.area.value.length}/${PROMPT_EDITABLE[key].maxChars}자`;
      p.preview.textContent = firstLine(p.area.value);
      // 비운 칸은 기본 글을 쓰므로 경고하지 않는다.
      if (p.warn) p.warn.classList.toggle("hidden", !changed || !lacksFactRule(edits[key]));
    }
    const n = Object.keys(edits).length;
    el.promptState.textContent = n ? `${n}곳을 고쳤어요. 30분 동안 쓰지 않으면 기본으로 돌아가요.` : "기본 지시를 쓰고 있어요.";
    el.btnPromptResetAll.disabled = n === 0;
    refreshCarry(n);
  }

  /** 고친 양이 QR 한 장에 담기는지 눈금으로 보여 준다. 재는 일이 비동기라 가장 나중에 잰 값만 쓴다. */
  async function refreshCarry(n) {
    const seq = (measureSeq += 1);
    // 가져가기 QR은 지금 연결된 키와 고친 지시를 함께 담아 새로 만드는 QR이라(키 QR에 덧붙이는 게 아님), 키를 연결한 사람만 쓴다.
    const ready = n > 0 && carry.hasKey();
    el.carryHelp.textContent = carry.hasKey()
      ? "키와 이 지시를 새 QR 한 장에 담아 폰에 두면, 다음에 키 연결 창에서 한 번 비춰 둘 다 불러와요."
      : "Gemini API 키를 연결하면 키와 이 지시를 함께 담은 새 QR을 만들 수 있어요. 다음엔 키 QR 대신 이 QR 하나만 비추면 돼요.";
    el.carryGauge.classList.toggle("hidden", !ready);
    el.carryGaugeText.classList.toggle("hidden", !ready);
    if (!ready) {
      el.btnCarry.disabled = true;
      return;
    }
    let chars = 0;
    try {
      chars = await carry.measure();
    } catch {
      chars = Infinity; // 이 브라우저는 압축을 못 한다
    }
    if (seq !== measureSeq) return;
    const over = chars > CARRY_MAX_CHARS;
    const pct = Math.round((chars / CARRY_MAX_CHARS) * 100);
    el.carryGauge.classList.toggle("is-over", over);
    el.carryGauge.firstElementChild.style.width = `${Math.min(100, pct)}%`;
    el.carryGaugeText.classList.toggle("is-over", over);
    el.carryGaugeText.textContent = !Number.isFinite(chars)
      ? "이 브라우저에서는 QR로 가져갈 수 없어요."
      : over
        ? `QR 한 장에 담기엔 길어요(${pct}%). 고친 글을 줄이면 담을 수 있어요. 여기서는 그대로 쓸 수 있어요.`
        : `QR에 담기는 양: ${pct}%`;
    el.btnCarry.disabled = over;
  }

  el.btnPromptResetAll.addEventListener("click", () => {
    overrides.clear();
    for (const [key, p] of parts) p.area.value = PROMPT_EDITABLE[key].default;
    refresh();
    onChange();
  });
  el.btnPromptClose.addEventListener("click", () => el.promptDialog.close());
  el.btnCarry.addEventListener("click", () => carry.open());
  // 적는 대로 저장되므로 바깥을 눌러도 닫는다.
  el.promptDialog.addEventListener("click", (e) => {
    if (e.target === el.promptDialog) el.promptDialog.close();
  });

  return {
    open() {
      render();
      if (!el.promptDialog.open) el.promptDialog.showModal();
      el.promptList.scrollTop = 0;
    },
    /** 밖에서 저장된 글이 바뀌었을 때 열린 창을 맞춘다. 칸에 적는 중이면 건드리지 않고, force(만료·모두 지우기)면 덮어쓴다. */
    sync({ force = false } = {}) {
      if (el.promptDialog.open && (force || !el.promptList.contains(document.activeElement))) render();
    }
  };
}
