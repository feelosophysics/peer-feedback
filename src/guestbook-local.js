// 내 PC에서 띄웠을 때 쓰는 가짜 방명록 저장소: 개발하며 쓴 글이 실제 방명록에 올라가지 않게 한다. 새로고침하면 처음으로 돌아간다.
const MIN = 60_000;

export function createLocalFetch({ now = Date.now } = {}) {
  const say = [
    [0, 12, "말 빠르기 6.1음절 나왔는데 저 원래 이렇게 빨랐나요"],
    [21, 9 * 60, "초안 복사해서 두 줄만 고쳤어요. 잘 쓰고 있습니다"],
    [34, 26 * 60, "대본에 “그니까”가 37번 나왔습니다. 반성합니다"],
    ...Array.from({ length: 27 }, (_, i) => [(i * 7) % 100, (3 + i) * 1440, `이전 글 더 보기를 시험하는 예시 글 ${i + 1}`])
  ];
  const posts = Object.fromEntries(say.map(([who, min, text], i) => [`example-${i}`, { no: say.length - i, who, text, at: now() - min * MIN, emoji: [{ laugh: 7, up: 2, wave: 1 }, { heart: 5, up: 3, whale: 12 }][i] ?? {} }]));
  let gate = { t: 0, last: "", n: say.length };
  let emojiGate = null;
  const reply = (value, status = 200) => ({ ok: status < 400, status, json: async () => structuredClone(value) });

  return async (url, init = {}) => {
    const u = new URL(url);
    if (init.method === "PATCH") {
      const { gate: next, emojiGate: nextEmoji, ...rest } = JSON.parse(init.body);
      if (nextEmoji) {
        const { post, kind } = nextEmoji;
        posts[post].emoji = { ...posts[post].emoji, [kind]: (posts[post].emoji?.[kind] ?? 0) + rest[`posts/${post}/emoji/${kind}`][".sv"].increment };
        emojiGate = nextEmoji;
        return reply({});
      }
      for (const [path, post] of Object.entries(rest)) posts[path.replace("posts/", "")] = { ...post, at: now() };
      gate = next;
      return reply({});
    }
    if (u.pathname.endsWith("/gate.json")) return reply(gate);
    if (u.pathname.endsWith("/emojiGate.json")) return reply(emojiGate);
    if (u.pathname.endsWith("/closed.json")) return reply(null);
    const until = Number(u.searchParams.get("endAt") ?? Infinity);
    const picked = Object.entries(posts).filter(([, p]) => p.at <= until).sort((a, b) => a[1].at - b[1].at).slice(-Number(u.searchParams.get("limitToLast")));
    return reply(picked.length ? Object.fromEntries(picked) : null);
  };
}
