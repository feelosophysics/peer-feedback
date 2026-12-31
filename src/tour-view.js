// 둘러보기 창: 녹음하기 전에 지어낸 예시로 결과를 미리 보여 준다.
// 결과 화면과 같은 그리기 함수를 쓰되 앱의 대화 상태는 읽지도 쓰지도 않는다(모델 호출·저장 없음).
import { buildAnalysis } from "./habits.js";
import { renderDraftCriteria, renderReflectionView, renderTranscriptView } from "./reflection-view.js";
import { TOUR_SAMPLE } from "./tour-sample.js";

const STEPS = ["glance", "drafts", "reflection", "transcript"];
const NEXT_LABEL = { glance: "초안 전체 보기", drafts: "돌아보기 보기", reflection: "대본 보기", transcript: "닫기" };

function node(tag, className, ...children) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  n.append(...children);
  return n;
}

/** 초안에서 첫머리가 맞는 목록 항목 한 줄("- "는 뺌) */
export function draftBullet(text, prefix) {
  return text.split("\n").map((l) => l.replace(/^- /, "")).find((l) => l.startsWith(prefix)) || "";
}

const badge = (speaker, speakers) => node("span", `who-badge wb-${speakers.indexOf(speaker) === 0 ? "a" : "b"}`, speaker);

function renderGlance(panel, { entries, drafts, glance }, { speakers, roles }) {
  const who = (s) => [badge(s, speakers), roles[s].role];
  const talk = node("div", "tour-talk", ...glance.lines.map((line) => {
    const e = entries[line - 1];
    return node("p", "", badge(e.speaker, speakers), node("span", "", e.text));
  }));
  const results = drafts.map((d, i) =>
    node("div", "tour-result", node("p", "tour-to", ...who(d.from), node("span", "", "→"), ...who(d.to)), node("p", "", draftBullet(d.text, glance.bullets[i])))
  );
  panel.replaceChildren(node("h3", "tour-label", "이렇게 나눈 대화가"), talk, node("h3", "tour-label", "서로에게 남길 글이 돼요"), ...results);
}

function renderDrafts(panel, { drafts, criteria }, analysis) {
  panel.replaceChildren(
    ...drafts.map((d, i) => {
      const crit = node("div");
      renderDraftCriteria(crit, { criteria: criteria[i], text: d.text, analysis, from: d.from, to: d.to });
      const title = `${analysis.roles[d.from].role} → ${analysis.roles[d.to].role} (${d.from} → ${d.to})`;
      return node("section", "tour-draft", node("h3", "draft-title", title), node("p", "tour-draft-text", d.text), crit);
    })
  );
}

/** el: 화면 요소 모음(btnTour, tourDialog, tourBody, tourTabs, btnTourNext, tourGlance·tourDrafts·tourReflection·tourTranscript) */
export function setupTour(el, sample = TOUR_SAMPLE) {
  const panels = { glance: el.tourGlance, drafts: el.tourDrafts, reflection: el.tourReflection, transcript: el.tourTranscript };
  const tabs = [...el.tourTabs.querySelectorAll("[data-tour]")];
  let step = STEPS[0];
  let drawn = false;

  function show(next) {
    step = next;
    for (const tab of tabs) {
      const on = tab.dataset.tour === step;
      tab.classList.toggle("is-active", on);
      tab.setAttribute("aria-selected", String(on));
    }
    for (const [key, panel] of Object.entries(panels)) panel.classList.toggle("hidden", key !== step);
    el.btnTourNext.textContent = NEXT_LABEL[step];
    el.tourBody.scrollTop = 0;
  }

  /** 돌아보기에서 시각을 누르면 결과 화면처럼 대본의 그 줄로 간다. */
  function jumpTo(line) {
    show("transcript");
    for (const li of panels.transcript.querySelectorAll(".transcript-line")) {
      const on = li.value === line;
      li.classList.toggle("is-target", on);
      if (on) li.scrollIntoView({ block: "center" });
    }
  }

  function draw() {
    const analysis = buildAnalysis(sample.entries, sample.analysisRaw, sample.sections, sample.mission);
    renderGlance(panels.glance, sample, analysis);
    renderDrafts(panels.drafts, sample, analysis);
    renderReflectionView(panels.reflection, { analysis, roles: analysis.roles, onJump: jumpTo });
    renderTranscriptView(panels.transcript, { entries: sample.entries, sections: sample.sections });
    drawn = true;
  }

  el.btnTour.addEventListener("click", () => {
    if (!drawn) draw();
    el.tourDialog.showModal();
    show(STEPS[0]);
  });
  for (const tab of tabs) tab.addEventListener("click", () => show(tab.dataset.tour));
  el.btnTourNext.addEventListener("click", () => {
    const next = STEPS[STEPS.indexOf(step) + 1];
    if (next) show(next);
    else el.tourDialog.close();
  });
  // 읽기만 하는 창이라 바깥을 눌러도 닫는다.
  el.tourDialog.addEventListener("click", (e) => {
    if (e.target === el.tourDialog) el.tourDialog.close();
  });
}
