// 키와 고친 지시를 QR 한 장에 담고 푼다(가져가기 QR). 키 없는 QR은 만들지도 받지도 않는다: 들고 다니는 QR은 한 종류다.
// - 고친 구역은 기본 글과 달라진 줄만 담는다: 기본 글의 줄은 번호로, 새로 쓴 줄은 글 그대로.
// - 묶은 JSON을 브라우저 내장 압축(deflate-raw)으로 줄인다. 번역하거나 뜻을 바꾸지 않는다.
// - 보관용 QR은 압축한 바이트를 base45로 옮겨 QR 영숫자 모드에 담는다(한글 깨짐이 없고 칸 수가 가장 적다).
// - iMac이 띄우는 QR은 폰 카메라가 열 수 있게 링크(key-qr.html#c=…)로 담는다. # 뒤는 서버로 가지 않는다.
// - DOM 없이 테스트할 수 있다.
import { PROMPT_EDITABLE, cleanEdit } from "./prompts.js";

export const CARRY_TAG = "PF2:"; // 보관용 QR의 표식(영숫자 모드에 들어가는 글자만 쓴다)
export const CARRY_HASH_KEY = "c"; // 링크의 # 뒤 이름
// 보관용 QR에 담는 글자 수 상한(한 변 85칸). 2026-12-18 iMac 시험에서 93칸(900자)도 읽혔지만 매끄럽지 않아 80%로 낮췄다.
export const CARRY_MAX_CHARS = 720;
const MAX_UNPACKED_BYTES = 64 * 1024; // 압축을 푼 글이 이보다 크면 가져가기 QR이 아니다

const KEYS = Object.keys(PROMPT_EDITABLE);
const B45 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

// ── 줄 단위로 달라진 곳만 담기 ──

/** 고친 글을 [기본 줄 번호 | [첫 번호, 끝 번호] | 새로 쓴 줄] 목록으로 바꾼다. */
export function diffLines(defaultText, text) {
  const base = String(defaultText).split("\n");
  const at = new Map();
  base.forEach((line, i) => {
    if (!at.has(line)) at.set(line, i);
  });
  const out = [];
  for (const line of String(text).split("\n")) {
    const i = at.has(line) ? at.get(line) : -1;
    const last = out[out.length - 1];
    if (i < 0) out.push(line);
    else if (typeof last === "number" && last + 1 === i) out[out.length - 1] = [last, i];
    else if (Array.isArray(last) && last[1] + 1 === i) last[1] = i;
    else out.push(i);
  }
  return out;
}

/** diffLines의 반대. 목록이 기본 글에 없는 줄 번호를 가리키면 null. */
export function applyLines(defaultText, list) {
  const base = String(defaultText).split("\n");
  if (!Array.isArray(list)) return null;
  const lines = [];
  const ok = (n) => Number.isInteger(n) && n >= 0 && n < base.length;
  for (const item of list) {
    if (typeof item === "string") lines.push(item);
    else if (ok(item)) lines.push(base[item]);
    else if (Array.isArray(item) && item.length === 2 && ok(item[0]) && ok(item[1]) && item[0] <= item[1]) lines.push(...base.slice(item[0], item[1] + 1));
    else return null;
  }
  return lines.join("\n");
}

/** 기본 글 세 구역의 지문. 기본 글이 바뀌면 줄 번호가 어긋나므로, 옛 QR의 고친 지시는 불러오지 않는다. */
export function defaultsVersion() {
  let h = 0x811c9dc5;
  for (const ch of KEYS.map((k) => PROMPT_EDITABLE[k].default).join("\u0000")) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

// ── 글자 옮기기 ──

export function toBase45(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 2) {
    if (i + 1 < bytes.length) {
      const n = bytes[i] * 256 + bytes[i + 1];
      s += B45[n % 45] + B45[Math.floor(n / 45) % 45] + B45[Math.floor(n / 2025)];
    } else {
      s += B45[bytes[i] % 45] + B45[Math.floor(bytes[i] / 45)];
    }
  }
  return s;
}

/** 형식이 어긋나면 null */
export function fromBase45(text) {
  const s = String(text);
  if (s.length % 3 === 1) return null;
  const out = [];
  for (let i = 0; i < s.length; i += 3) {
    const d = [...s.slice(i, i + 3)].map((ch) => B45.indexOf(ch));
    if (d.includes(-1)) return null;
    if (d.length === 3) {
      const n = d[0] + d[1] * 45 + d[2] * 2025;
      if (n > 0xffff) return null;
      out.push(n >> 8, n & 0xff);
    } else {
      const n = d[0] + d[1] * 45;
      if (n > 0xff) return null;
      out.push(n);
    }
  }
  return Uint8Array.from(out);
}

export function toBase64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 형식이 어긋나면 null */
export function fromBase64Url(text) {
  const s = String(text);
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

// ── 묶고 풀기 ──

/** 오늘 날짜를 "YYMMDD"로 */
export function carryDate(at = new Date()) {
  const two = (n) => String(n).padStart(2, "0");
  return `${two(at.getFullYear() % 100)}${two(at.getMonth() + 1)}${two(at.getDate())}`;
}

/** "YYMMDD" → "12월 18일". 모양이 다르면 "" */
export function carryDateLabel(date) {
  const m = /^(\d\d)(\d\d)(\d\d)$/.exec(String(date || ""));
  return m ? `${Number(m[2])}월 ${Number(m[3])}일` : "";
}

/**
 * 키와 고친 구역을 압축한 바이트로 묶는다.
 * edits: { tone, rules, example } 가운데 고친 것만(prompt-overrides의 get()).
 */
export async function packCarry({ apiKey = "", edits = {}, date = carryDate() } = {}) {
  if (!apiKey || /\s/.test(apiKey)) throw new Error("키가 필요합니다.");
  const p = {};
  for (const key of KEYS) {
    const text = cleanEdit(key, edits?.[key]);
    if (text && text !== PROMPT_EDITABLE[key].default) p[key] = diffLines(PROMPT_EDITABLE[key].default, text);
  }
  const data = { k: String(apiKey), d: date, v: defaultsVersion(), p };
  return pipe(new TextEncoder().encode(JSON.stringify(data)), new CompressionStream("deflate-raw"));
}

/**
 * packCarry의 반대. 가져가기 QR이 아니면 null.
 * 돌려줌: { apiKey, date, edits, stale }
 * - edits: 고친 구역만 담은 객체. stale(기본 글이 그 뒤 바뀜)이면 null이고 키만 쓸 수 있다.
 */
export async function unpackCarry(bytes) {
  let data;
  try {
    const raw = await pipe(bytes, new DecompressionStream("deflate-raw"));
    if (raw.length > MAX_UNPACKED_BYTES) return null;
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || !data.p || typeof data.p !== "object") return null;
  const apiKey = typeof data.k === "string" && data.k && !/\s/.test(data.k) ? data.k : "";
  if (!apiKey) return null;
  const date = /^\d{6}$/.test(String(data.d || "")) ? String(data.d) : "";
  if (data.v !== defaultsVersion()) return { apiKey, date, edits: null, stale: true };
  const edits = {};
  for (const key of KEYS) {
    if (!(key in data.p)) continue;
    const text = applyLines(PROMPT_EDITABLE[key].default, data.p[key]);
    if (text === null) return null;
    const clean = cleanEdit(key, text);
    if (clean && clean !== PROMPT_EDITABLE[key].default) edits[key] = clean;
  }
  return { apiKey, date, edits, stale: false };
}

// ── QR에 적는 글 ──

/** 보관용 QR에 적는 글(영숫자 모드) */
export function carryQrText(bytes) {
  return CARRY_TAG + toBase45(bytes);
}

/** iMac이 띄우는 링크. pageUrl은 key-qr.html의 주소 */
export function carryLink(pageUrl, bytes) {
  return `${String(pageUrl).split("#")[0]}#${CARRY_HASH_KEY}=${toBase64Url(bytes)}`;
}

/** 링크의 # 뒤(또는 링크 전체)에서 묶음을 꺼낸다. 없으면 null */
export function bytesFromHash(text) {
  const m = new RegExp(`#(?:.*&)?${CARRY_HASH_KEY}=([A-Za-z0-9_-]+)`).exec(String(text || ""));
  return m ? fromBase64Url(m[1]) : null;
}

/** QR에서 읽은 글(보관용 QR이든 링크든)을 푼다. 가져가기 QR이 아니면 null */
export async function parseCarry(raw) {
  const text = String(raw || "").trim();
  const bytes = text.startsWith(CARRY_TAG) ? fromBase45(text.slice(CARRY_TAG.length)) : bytesFromHash(text);
  return bytes && bytes.length ? unpackCarry(bytes) : null;
}
