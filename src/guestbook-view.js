// 방명록 화면: 최근 글 3개와 한 줄짜리 쓰는 칸, 글마다 이모지. 남이 쓴 글이므로 언제나 textContent로만 그린다.
import { GUESTBOOK_EMOJI, GUESTBOOK_EMOJI_PER_POST, GUESTBOOK_TEXT_MAX } from "./constants.js";
import { cleanText, nameOf, postTime, randomWho } from "./guestbook.js";

const PEEK = 3; // 펼치기 전에 보이는 글 수
const REFRESH_GAP_MS = 60 * 1000;
const EMOJI_SEND_MS = 800; // 연타를 모아 한 번에 보내기까지 기다리는 시간
const EMOJI_BUSY_MS = 3000; // 이모지를 누른 직후에는 화면을 바꾸지 않는다(연타하다 결과 화면을 잘못 누르지 않게)

/**
 * el: guestbook, gbForm, gbText, gbMore, gbName, btnGbName, gbCount, btnGbPost, gbState, gbList, btnGbMore, btnGbFold
 * book: createGuestbook()의 결과. 돌려주는 값: { refresh, fold, isBusy }
 */
export function setupGuestbook(el, book, { onLog, now = Date.now } = {}) {
  let posts = [];
  let more = false; // 받아 둔 것보다 오래된 글이 있는가
  let shown = PEEK;
  let who = randomWho();
  let sending = false;
  let openAt = 0; // 꽉 찼을 때 다시 쓸 수 있는 시각
  let closed = false;
  let loadedAt = 0;
  let timer = null;

  const emojiRows = new Map(); // 글 번호 → { draw }. 지금 화면에 있는 글만
  const used = new Map(); // 글 번호 → 내가 누른 횟수. 공용 PC라 페이지를 새로 열면 잊는다.
  const mine = new Map(); // "글 번호 이모지" → 내가 누른 횟수
  const waiting = new Map(); // "글 번호 이모지" → 아직 보내지 않은 횟수
  const unsaved = new Map(); // "글 번호 이모지" → 저장이 확인되지 않은 횟수(보내는 중 포함). 화면에는 더해서 보여 준다.
  let picker = null; // 펼쳐 둔 글과 그때 달려 있지 않던 이모지: { id, kinds }
  let emojiNote = null; // 글 아래 한 줄 알림: { id, text }
  let emojiOpenAt = 0; // 다 찼을 때 다시 누를 수 있는 시각
  let emojiTimer = null;
  let sendTimer = null;
  let sendingEmoji = false;
  let tappedAt = 0;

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
    el.gbName.textContent = nameOf(who);
    el.gbCount.textContent = `${el.gbText.value.length}/${GUESTBOOK_TEXT_MAX}`;
    el.btnGbPost.disabled = !canPost();
    el.btnGbPost.textContent = sending ? "올리는 중…" : "올리기";
    clearTimeout(timer);
    if (left > 0) timer = setTimeout(renderForm, Math.min(left, 20000));
  }

  const add = (map, key, n) => (map.get(key) || 0) + n > 0 ? map.set(key, (map.get(key) || 0) + n) : map.delete(key);
  const drawEmoji = () => emojiRows.forEach((row) => row.draw());

  function openPicker(id, kinds) {
    picker = kinds ? { id, kinds } : null;
    drawEmoji();
  }

  /** 글 하나의 이모지 줄. 연타하는 단추가 손 밑에서 바뀌지 않게, 단추를 새로 만들지 않고 글자만 고친다. */
  function emojiRow(id) {
    const box = document.createElement("div");
    box.className = "gb-emoji";
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "이모지");
    const pick = document.createElement("span");
    pick.className = "gb-pick";
    const more = document.createElement("button");
    more.type = "button";
    more.className = "gb-add";
    const note = document.createElement("span");
    note.className = "gb-emoji-note";
    note.setAttribute("role", "status");
    const buttons = new Map(
      GUESTBOOK_EMOJI.map(([kind]) => {
        const b = document.createElement("button");
        b.type = "button";
        b.addEventListener("click", () => tapEmoji(id, kind));
        return [kind, b];
      })
    );
    const place = (parent, kids) => {
      if (kids.length === parent.childNodes.length && kids.every((k, i) => k === parent.childNodes[i])) return;
      const focused = box.contains(document.activeElement) ? document.activeElement : null;
      parent.replaceChildren(...kids);
      if (focused && box.contains(focused)) focused.focus({ preventScroll: true });
    };
    const draw = () => {
      const saved = posts.find((p) => p.id === id)?.emoji ?? {};
      const count = (kind) => (saved[kind] || 0) + (unsaved.get(`${id} ${kind}`) || 0);
      const full = emojiOpenAt > now();
      const maxed = (used.get(id) || 0) >= GUESTBOOK_EMOJI_PER_POST;
      const blocked = closed || full || maxed;
      for (const [kind, face, label] of GUESTBOOK_EMOJI) {
        const b = buttons.get(kind);
        const n = count(kind);
        b.textContent = n ? `${face} ${n}` : face;
        b.setAttribute("aria-label", `${label} ${n}개`);
        b.title = maxed ? `한 글에는 ${GUESTBOOK_EMOJI_PER_POST}번까지 누를 수 있어요` : label;
        b.classList.toggle("is-mine", mine.has(`${id} ${kind}`));
        b.disabled = blocked;
      }
      // 펼쳐 둔 동안에는 누른 이모지도 그 자리에 둔다. 옮기면 연타가 옆 이모지로 간다.
      const open = picker?.id === id ? picker.kinds : null;
      const on = GUESTBOOK_EMOJI.map(([kind]) => kind).filter((kind) => count(kind) > 0 && !open?.includes(kind));
      const rest = open ?? GUESTBOOK_EMOJI.map(([kind]) => kind).filter((kind) => !on.includes(kind));
      place(pick, open ? open.map((kind) => buttons.get(kind)) : []);
      more.textContent = open ? "닫기" : on.length ? "+" : "+ 이모지";
      more.setAttribute("aria-label", open ? "이모지 고르기 닫기" : "이모지 고르기");
      more.setAttribute("aria-expanded", String(Boolean(open)));
      more.disabled = blocked && !open;
      more.onclick = () => {
        tappedAt = now();
        openPicker(id, open ? null : rest);
      };
      note.textContent = emojiNote?.id === id ? emojiNote.text : "";
      // 펼치는 단추는 제자리에 둔다. 두 번 눌러도 그 자리에 나타난 이모지가 눌리지 않게.
      place(box, [...on.map((kind) => buttons.get(kind)), ...(rest.length ? [more] : []), ...(open ? [pick] : []), note]);
    };
    draw();
    return { box, draw };
  }

  function tapEmoji(id, kind) {
    const key = `${id} ${kind}`;
    tappedAt = now();
    emojiNote = null;
    add(used, id, 1);
    add(waiting, key, 1);
    add(unsaved, key, 1);
    add(mine, key, 1);
    drawEmoji();
    clearTimeout(sendTimer);
    sendTimer = setTimeout(sendEmoji, EMOJI_SEND_MS);
  }

  /** 모아 둔 이모지를 하나씩 보낸다. 받아들여지지 않은 만큼은 화면에서도 되돌린다. */
  async function sendEmoji() {
    if (sendingEmoji) return;
    sendingEmoji = true;
    while (waiting.size) {
      const [key, count] = waiting.entries().next().value;
      waiting.delete(key);
      const [id, kind] = key.split(" ");
      let added = 0;
      try {
        const res = await book.react({ id, kind, count });
        added = res.added;
        if (res.closed) {
          closed = true;
          renderForm();
        }
        if (res.waitMs > 0) {
          emojiOpenAt = now() + res.waitMs;
          emojiNote = { id, text: `이모지가 잠시 동났어요 🧊 ${Math.ceil(res.waitMs / 60000)}분 뒤에 다시 누를 수 있어요.` };
          clearTimeout(emojiTimer);
          emojiTimer = setTimeout(() => {
            emojiNote = null;
            drawEmoji();
          }, res.waitMs + 50);
        }
      } catch (err) {
        emojiNote = { id, text: "이모지를 보내지 못했어요. 잠시 뒤 다시 눌러 주세요." };
        onLog?.(`이모지를 보내지 못했어요: ${err.message}`, "warn");
      }
      add(unsaved, key, -count);
      add(used, id, added - count);
      add(mine, key, added - count);
      const post = posts.find((p) => p.id === id);
      if (post && added) post.emoji = { ...post.emoji, [kind]: (post.emoji[kind] || 0) + added };
      drawEmoji();
    }
    sendingEmoji = false;
  }

  function renderList() {
    emojiRows.clear();
    el.gbList.replaceChildren(
      ...posts.slice(0, shown).map((p) => {
        const item = document.createElement("li");
        const head = document.createElement("div");
        head.className = "gb-head";
        const name = document.createElement("b");
        name.textContent = p.name;
        const no = document.createElement("span");
        no.className = "gb-no";
        no.textContent = `#${p.no}`;
        no.title = `${p.no}번째 글`;
        const time = document.createElement("time");
        time.dateTime = new Date(p.at).toISOString();
        time.title = new Date(p.at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "long", timeStyle: "short" });
        time.textContent = postTime(p.at, now());
        head.append(name, no, time);
        const text = document.createElement("p");
        text.textContent = p.text;
        const row = emojiRow(p.id);
        emojiRows.set(p.id, row);
        item.append(head, text, row.box);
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

  /** 최근 글을 다시 읽는다. 처음부터 못 읽으면 방명록을 감춘 채 둔다(녹음 기능과 상관없다). */
  async function refresh({ force = false } = {}) {
    if (!book.enabled || unsaved.size || (!force && now() - loadedAt < REFRESH_GAP_MS)) return;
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
    sending = true;
    el.gbError.textContent = "";
    el.gbText.readOnly = true;
    renderForm();
    try {
      const res = await book.add({ who, text: el.gbText.value });
      if (res.post) {
        posts = [res.post, ...posts];
        if (shown > PEEK) shown += 1;
        el.gbText.value = "";
        setOpen(false);
        el.gbText.blur();
        renderList();
      } else if (res.closed) {
        closed = true;
        drawEmoji();
      } else openAt = now() + res.full;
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
  el.btnGbName.addEventListener("click", () => {
    who = randomWho();
    renderForm();
  });
  el.btnGbMore.addEventListener("click", showMore);
  function fold() {
    shown = PEEK;
    picker = null;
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
    /** 글을 쓰는 중이거나 이전 글을 펼쳐 보는 중이거나 방금 이모지를 눌렀는가. 이때는 초안이 완성돼도 화면을 바로 바꾸지 않는다. */
    isBusy: () => sending || Boolean(el.gbText.value) || shown > PEEK || now() - tappedAt < EMOJI_BUSY_MS || (el.guestbook.contains(document.activeElement) && !document.activeElement.closest(".gb-emoji"))
  };
}
