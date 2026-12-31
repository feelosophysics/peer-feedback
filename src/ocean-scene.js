// 항해 배경을 캔버스에 그린다(WebGL2). 고르기·기억은 ocean-view.js가 맡는다.
// - 그림은 고른 장면에 필요한 것만 내려받는다.
// - WebGL2를 못 쓰거나 그래픽이 끊기면 캔버스를 감춘다. 그 아래의 파란 바탕(styles.css의 body::before)이 보인다.
import { OCEAN_FRAGMENT, OCEAN_VERTEX } from "./ocean-shader.js";

export const OCEAN_THEMES = ["dawn", "whale", "night"];

const THEME_IMAGES = {
  dawn: ["sailboat-dawn", "lighthouse"],
  whale: ["whale", "sailboat-day"],
  night: ["paper-boat"]
};
const UNIFORMS = ["R", "T", "M", "S", "G", "Q", "D", "P0", "P1", "P2", "X0", "X1"];
const COLUMN_PX = 640; // 본문 너비(styles.css의 .container)
const FRAME_MS = 32; // 초당 약 30번이면 물결에 충분하다
const MAX_PIXEL_RATIO = 1.5;
const MIN_SCALE = 0.5;
const CRUISE = 0.35; // 물결이 흘러가는 빠르기
const SPEED = { home: CRUISE, recording: 2.4, process: CRUISE, result: 0.1 };
const DIM = { home: 0, recording: 0, process: 1, result: 1 }; // 글을 읽는 화면에서는 배경을 가라앉힌다

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * 창 크기(w×h)에 맞춰 해·달과 그림을 본문 양옆 빈 곳에 놓는다.
 * 값은 셰이더 좌표다: 창 가운데가 0, 창 높이가 1.
 */
export function oceanLayout(theme, w, h, column = Math.min(COLUMN_PX, w)) {
  const side = Math.max(90, (w - column) / 2);
  const x = (px) => (px - w / 2) / h;
  const left = side / 2;
  const right = w - side / 2;
  const none = [0, 0, 1, 0];
  if (theme === "whale") {
    return {
      light: x(w - side * 0.48),
      // 큰 고래는 오른쪽을 보게 뒤집는다(너비가 음수)
      sprites: [
        [x(side * 0.4), -0.085, -clamp(side * 1.3, 170, h) / h, 0],
        [x(right + side * 0.05), -0.2, clamp(side * 0.66, 100, h * 0.5) / h, 0],
        [x(right), 0, clamp(side * 0.72, 110, h * 0.4) / h, 1]
      ]
    };
  }
  const boat = (scale) => clamp(side * scale, 140, h * 0.74) / h;
  if (theme === "night") return { light: x(w - side * 0.48), sprites: [[x(left), -0.3, boat(0.95), 1], none, none] };
  return {
    // 옆에 빈 곳이 없는 좁은 창에서는 해가 제목 뒤에 놓여 글이 묻히므로 창밖에 둔다
    light: x(w - column < 120 ? -w * 0.15 : side * 0.7),
    sprites: [[x(right), -0.315, boat(1.06), 1], [x(side * 0.27), 0, clamp(side * 0.62, 90, h * 0.4) / h, 0], none]
  };
}

function loadImage(name) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`배경 그림을 불러오지 못했어요(${name})`));
    img.src = `./images/${name}.webp`;
  });
}

/** 그릴 수 없는 브라우저면 null. */
export function createOceanScene(canvas, { onLog = () => {} } = {}) {
  const gl = canvas.getContext("webgl2", { antialias: false, alpha: false });
  if (!gl) return null;

  const images = new Map(); // 이름 → 내려받는 중이거나 받은 그림
  let textures = new Map();
  let uniforms = null;
  let theme = ""; // 지금 그리는 장면. 그림이 준비되기 전에는 비어 있다
  let wanted = "";
  let screen = "home";
  let moving = true;
  let time = 20;
  let travel = 0;
  let speed = CRUISE;
  let dim = 0;
  let scale = 1;
  let last = 0;
  let frame = 0;
  let seen = 0;
  let slow = 0;

  function setup() {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, OCEAN_VERTEX], [gl.FRAGMENT_SHADER, OCEAN_FRAGMENT]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const at = gl.getAttribLocation(program, "p");
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
    uniforms = Object.fromEntries(UNIFORMS.map((k) => [k, gl.getUniformLocation(program, k)]));
    gl.uniform1i(uniforms.X0, 0);
    gl.uniform1i(uniforms.X1, 1);
    textures = new Map();
    return true;
  }

  function upload(name, img) {
    if (textures.has(name)) return;
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    textures.set(name, texture);
  }

  async function prepare(name) {
    await Promise.all(THEME_IMAGES[name].map(async (file) => {
      if (!images.has(file)) images.set(file, loadImage(file));
      try {
        const img = await images.get(file);
        if (!gl.isContextLost()) upload(file, img);
      } catch (err) {
        images.delete(file); // 다음에 고르면 다시 받는다
        throw err;
      }
    }));
  }

  /** w×h는 배치 기준 크기, width×height는 실제로 그릴 화소 수 */
  function paint(name, w, h, width, height, { column, dark = 0 } = {}) {
    const { light, sprites } = oceanLayout(name, w, h, column);
    gl.viewport(0, 0, width, height);
    gl.uniform2f(uniforms.R, width, height);
    gl.uniform1f(uniforms.T, time);
    gl.uniform1f(uniforms.M, OCEAN_THEMES.indexOf(name));
    gl.uniform1f(uniforms.S, light);
    gl.uniform1f(uniforms.G, travel);
    gl.uniform1f(uniforms.Q, clamp((speed - CRUISE) / (SPEED.recording - CRUISE), 0, 1));
    gl.uniform1f(uniforms.D, dark);
    sprites.forEach((p, i) => gl.uniform4f(uniforms[`P${i}`], ...p));
    THEME_IMAGES[name].forEach((file, i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, textures.get(file));
    });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function draw() {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!theme || !w || !h || gl.isContextLost()) return;
    const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO) * scale;
    const width = Math.round(w * ratio);
    const height = Math.round(h * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    paint(theme, w, h, width, height, { dark: dim });
  }

  /** 느린 컴퓨터에서는 그리는 해상도를 한 단계씩 낮춘다. */
  function watchPace(gap) {
    seen += 1;
    if (gap > 55) slow += 1;
    if (seen < 45) return;
    if (slow > 22 && scale > MIN_SCALE) {
      scale = Math.max(MIN_SCALE, scale - 0.17);
      onLog(`배경이 버벅여 그리는 해상도를 ${Math.round(scale * 100)}%로 낮췄어요`, "info");
    }
    seen = 0;
    slow = 0;
  }

  function tick(now) {
    frame = requestAnimationFrame(tick);
    const gap = now - last;
    if (gap < FRAME_MS) return;
    last = now;
    // 탭이 가려졌다 돌아온 틈은 느린 것으로 세지 않는다.
    if (gap < 1000) watchPace(gap);
    const dt = Math.min(gap / 1000, 0.1);
    speed += (SPEED[screen] - speed) * dt * 0.8;
    dim += (DIM[screen] - dim) * Math.min(1, dt * 3);
    time += dt * 0.8;
    travel += dt * speed;
    draw();
  }

  function sync() {
    const run = moving && Boolean(theme) && !gl.isContextLost();
    if (run && !frame) {
      last = performance.now();
      frame = requestAnimationFrame(tick);
    } else if (!run && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    if (!moving) {
      speed = CRUISE;
      dim = DIM[screen];
      draw();
    }
  }

  if (!setup()) return null;

  const scene = {
    /** 그림을 받은 뒤 바꾼다. 받는 동안에는 앞의 배경이 그대로 보인다. */
    async setTheme(name) {
      wanted = name;
      await prepare(name);
      if (wanted !== name || gl.isContextLost()) return; // 받는 사이 다른 배경을 골랐다
      theme = name;
      draw();
      canvas.classList.add("is-ready");
      sync();
    },
    setMoving(on) {
      moving = on;
      sync();
    },
    /** home | recording | process | result */
    setScreen(name) {
      screen = name;
      sync();
    },
    /** 고르는 칸의 작은 그림({ 배경 이름: 캔버스 }). 같은 장면을 작게 그려 옮긴다. */
    async drawThumbs(targets) {
      await Promise.all(Object.keys(targets).map(prepare));
      if (gl.isContextLost()) throw new Error("그래픽이 끊겨 배경 그림을 그리지 못했어요");
      canvas.width = 480;
      canvas.height = 360;
      for (const [name, target] of Object.entries(targets)) {
        paint(name, 1200, 900, 480, 360, { column: name === "whale" ? -60 : 60 });
        target.getContext("2d").drawImage(canvas, 0, 0, target.width, target.height);
      }
      draw();
    }
  };

  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault(); // 막아 두어야 브라우저가 되살려 준다
    canvas.classList.remove("is-ready");
    theme = "";
    sync();
    onLog("그래픽이 끊겨 배경을 잠시 껐어요", "warn");
  });
  canvas.addEventListener("webglcontextrestored", () => {
    if (setup() && wanted) scene.setTheme(wanted).catch((err) => onLog(err.message, "warn"));
  });
  new ResizeObserver(draw).observe(canvas);
  return scene;
}
