// 항해 배경의 고르기 메뉴와 기억. 그리는 일은 ocean-scene.js가 맡는다.
// - 고른 배경은 대화 내용이 아니라서 기한 없이 이 브라우저에 두고, '모두 지우기'로도 지우지 않는다.
import { OCEAN_STORAGE } from "./constants.js";
import { OCEAN_THEMES, createOceanScene } from "./ocean-scene.js";

/** 저장소를 주입받아 DOM 없이 테스트할 수 있다. reducedMotion: 운영체제의 '동작 줄이기' 설정 */
export function createOceanPref({ storage, reducedMotion = false } = {}) {
  let rec = { theme: OCEAN_THEMES[0], moving: !reducedMotion };
  try {
    const saved = JSON.parse(storage.getItem(OCEAN_STORAGE) || "null");
    if (OCEAN_THEMES.includes(saved?.theme)) rec.theme = saved.theme;
    if (typeof saved?.moving === "boolean") rec.moving = saved.moving;
  } catch {
    // 저장소가 막혔거나 기록이 깨졌으면 기본값
  }
  const write = (patch) => {
    rec = { ...rec, ...patch };
    try {
      storage.setItem(OCEAN_STORAGE, JSON.stringify(rec));
    } catch {
      // 저장소를 못 쓰면 이번 탭에서만 적용
    }
  };
  return {
    get: () => ({ ...rec }),
    setTheme: (theme) => {
      if (OCEAN_THEMES.includes(theme)) write({ theme });
    },
    setMoving: (moving) => write({ moving: Boolean(moving) })
  };
}

/** 배경을 켜고 메뉴를 잇는다. 그릴 수 없는 브라우저면 메뉴를 보이지 않고 파란 바탕으로 둔다. */
export function setupOcean({ storage, onLog = () => {} }) {
  const $ = (id) => document.getElementById(id);
  const scene = createOceanScene($("oceanCanvas"), { onLog });
  if (!scene) {
    onLog("이 브라우저에서는 항해 배경을 그릴 수 없어 파란 배경으로 보여 줘요", "info");
    return { setScreen() {} };
  }

  const button = $("btnOcean");
  const menu = $("oceanMenu");
  const moving = $("oceanMoving");
  const radios = [...menu.querySelectorAll('input[name="oceanTheme"]')];
  const pref = createOceanPref({ storage, reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches });
  let thumbsDrawn = false;

  function apply() {
    const { theme } = pref.get();
    return scene.setTheme(theme).then(
      () => {
        // 그림을 받는 사이 다른 배경을 골랐으면 그쪽이 맡는다.
        if (pref.get().theme === theme) document.body.dataset.ocean = theme;
      },
      (err) => onLog(err.message, "warn")
    );
  }

  function setOpen(open) {
    menu.classList.toggle("hidden", !open);
    button.setAttribute("aria-expanded", String(open));
    if (!open || thumbsDrawn) return;
    thumbsDrawn = true;
    const targets = Object.fromEntries(radios.map((r) => [r.value, r.parentElement.querySelector("canvas")]));
    scene.drawThumbs(targets).catch((err) => {
      thumbsDrawn = false; // 다음에 열 때 다시 그린다
      onLog(err.message, "warn");
    });
  }

  button.addEventListener("click", () => setOpen(menu.classList.contains("hidden")));
  document.addEventListener("pointerdown", (e) => {
    if (!menu.contains(e.target) && !button.contains(e.target)) setOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || menu.classList.contains("hidden")) return;
    setOpen(false);
    button.focus();
  });
  for (const radio of radios) {
    radio.checked = radio.value === pref.get().theme;
    radio.addEventListener("change", () => {
      pref.setTheme(radio.value);
      apply();
    });
  }
  const showMoving = () => {
    document.body.classList.toggle("ocean-still", !moving.checked);
    scene.setMoving(moving.checked);
  };
  moving.checked = pref.get().moving;
  moving.addEventListener("change", () => {
    pref.setMoving(moving.checked);
    showMoving();
  });

  button.classList.remove("hidden");
  showMoving();
  apply();
  return { setScreen: scene.setScreen };
}
