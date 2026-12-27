// 방명록 화면: 최근 글 3개와 한 줄짜리 쓰는 칸. 남이 쓴 글이므로 언제나 textContent로만 그린다.
import { GUESTBOOK_TEXT_MAX } from "./constants.js";
import { cleanName, cleanText, postTime, randomName } from "./guestbook.js";

const PEEK = 3; // 펼치기 전에 보이는 글 수
const REFRESH_GAP_MS = 60 * 1000;

/**
 * el: guestbook, gbForm, gbText, gbMore, gbName, gbNameInput, btnGbName, gbCount, btnGbPost, gbState, gbList, btnGbMore, btnGbFold
 * book: createGuestbook()의 결과. 돌려주는 값: { refresh, fold, isBusy }
 */
export function setupGuestbook(el, book, { onLog, now = Date.now } = {}) {
  let posts = [];
  let more = false; // 받아 둔 것보다 오래된 글이 있는가
  let shown = PEEK;
  let name = randomName();
  let sending = false;
  let openAt = 0; // 꽉 찼을 때 다시 쓸 수 있는 시각
  let closed = false;
  let loadedAt = 0;
  let timer = null;

  const canPost = () => !sending && !closed && openAt <= now() && Boolean(cleanText(el.gbText.value));

  function renderForm() {
    const left = openAt - now();
    el.gbState.textContent = closed
      ? "지금은 글쓰기를 잠시 쉬고 있어요. 올라온 글은 볼 수 있어요."
      : left > 0
        ? `방명록이 꽉 찼어요 🧊 ${Math.ceil(left / 60000)}분 뒤에 한 자리가 녹아요.`
        : "";
    el.gbState.classList.toggle("hidden", !el.gbState.textContent);
    // 쓰던 글이 있으면 칸을 치우지 않는다(다시 열리면 그대로 올릴 수 있게).
    el.gbForm.classList.toggle("hidden", Boolean(el.gbState.textContent) && !el.gbText.value);
    el.gbName.textContent = name;
    el.gbCount.textContent = `${el.gbText.value.length}/${GUESTBOOK_TEXT_MAX}`;
    el.btnGbPost.disabled = !canPost();
    el.btnGbPost.textContent = sending ? "올리는 중…" : "올리기";
    clearTimeout(timer);
    if (left > 0) timer = setTimeout(renderForm, Math.min(left, 20000));
  }

  function renderList() {
    el.gbList.replaceChildren(
      ...posts.slice(0, shown).map((p) => {
        const item = document.createElement("li");
        const head = document.createElement("div");
        head.className = "gb-head";
        const who = document.createElement("b");
        who.textContent = p.name;
        const time = document.createElement("time");
        time.dateTime = new Date(p.at).toISOString();
        time.title = new Date(p.at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "long", timeStyle: "short" });
        time.textContent = postTime(p.at, now());
        head.append(who, time);
        const text = document.createElement("p");
        text.textContent = p.text;
        item.append(head, text);
        return item;
      })
    );
    el.gbEmpty.classList.toggle("hidden", posts.length > 0);
    el.btnGbMore.classList.toggle("hidden", !(more || posts.length > shown));
    el.btnGbFold.classList.toggle("hidden", shown === PEEK);
  }

  function setOpen(open) {
    el.gbForm.classList.toggle("is-open", open);
    el.gbText.rows = open ? 3 : 1;
  }

  function editName(on) {
    if (!on) name = cleanName(el.gbNameInput.value) || name;
    else el.gbNameInput.value = name;
    el.gbNameInput.classList.toggle("hidden", !on);
    el.gbName.classList.toggle("hidden", on);
    el.btnGbName.textContent = on ? "확인" : "바꾸기";
    if (on) el.gbNameInput.select();
    renderForm();
  }

  /** 최근 글을 다시 읽는다. 처음부터 못 읽으면 방명록을 감춘 채 둔다(녹음 기능과 상관없다). */
  async function refresh({ force = false } = {}) {
    if (!book.enabled || (!force && now() - loadedAt < REFRESH_GAP_MS)) return;
    loadedAt = now();
    try {
      const [page, status] = await Promise.all([book.load(), book.status()]);
      // 새로 받은 범위는 통째로 바꾸고(주인이 지운 글도 사라지게), 그보다 오래된 글은 펼쳐 둔 그대로 남긴다.
      const oldest = page.more ? page.posts.at(-1)?.at ?? 0 : 0;
      const older = page.more ? posts.filter((p) => p.at < oldest) : [];
      if (older.length === 0) more = page.more;
      posts = [...page.posts, ...older];
      closed = status.closed;
      openAt = status.waitMs > 0 ? now() + status.waitMs : 0;
      renderList();
      renderForm();
      el.guestbook.classList.remove("hidden");
    } catch (err) {
      loadedAt = 0;
      onLog?.(`방명록을 읽지 못했어요: ${err.message}`, "warn");
    }
  }

  async function post() {
    if (!canPost()) return;
    if (!el.gbNameInput.classList.contains("hidden")) editName(false);
    sending = true;
    el.gbError.textContent = "";
    el.gbText.readOnly = true;
    renderForm();
    try {
      const res = await book.add({ name, text: el.gbText.value });
      if (res.post) {
        posts = [res.post, ...posts];
        if (shown > PEEK) shown += 1;
        el.gbText.value = "";
        setOpen(false);
        el.gbText.blur();
        renderList();
      } else if (res.closed) closed = true;
      else openAt = now() + res.full;
    } catch (err) {
      el.gbError.textContent = `올리지 못했어요. 쓴 글은 그대로 있어요. (${err.message})`;
    } finally {
      sending = false;
      el.gbText.readOnly = false;
      renderForm();
    }
  }

  async function showMore() {
    const target = shown === PEEK ? 20 : shown + 20;
    if (posts.length < target && more) {
      el.btnGbMore.disabled = true;
      try {
        const page = await book.load({ before: posts.at(-1).at });
        posts = [...posts, ...page.posts];
        more = page.more;
      } catch (err) {
        onLog?.(`이전 글을 읽지 못했어요: ${err.message}`, "warn");
        if (posts.length <= shown) return;
      } finally {
        el.btnGbMore.disabled = false;
      }
    }
    shown = Math.min(target, Math.max(PEEK, posts.length));
    renderList();
  }

  el.gbText.maxLength = GUESTBOOK_TEXT_MAX;
  el.gbText.addEventListener("focus", () => setOpen(true));
  el.gbText.addEventListener("input", renderForm);
  // 아무것도 쓰지 않고 방명록 밖을 누르면 한 줄로 되돌린다.
  document.addEventListener("pointerdown", (e) => {
    if (!el.gbForm.contains(e.target) && !el.gbText.value && !sending) setOpen(false);
  });
  el.gbForm.addEventListener("submit", (e) => {
    e.preventDefault(); // 페이지를 새로 열지 않는다(녹음·정리가 끊기지 않게)
    post();
  });
  el.btnGbName.addEventListener("click", () => editName(el.gbNameInput.classList.contains("hidden")));
  el.gbNameInput.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    editName(false);
  });
  el.btnGbMore.addEventListener("click", showMore);
  function fold() {
    shown = PEEK;
    renderList();
  }

  el.btnGbFold.addEventListener("click", () => {
    fold();
    el.guestbook.scrollIntoView({ block: "nearest" });
  });
  renderForm();

  return {
    refresh,
    /** 펼친 글을 접는다(화면을 옮기면 처음 모습으로) */
    fold,
    /** 글을 쓰는 중이거나 이전 글을 펼쳐 보는 중인가. 이때는 초안이 완성돼도 화면을 바로 바꾸지 않는다. */
    isBusy: () => sending || Boolean(el.gbText.value) || shown > PEEK || el.guestbook.contains(document.activeElement)
  };
}
