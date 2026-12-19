// Compare view: puts two versions of a texture, mesh or animation side by side with artist stats.
// Sample projects use generated content; real projects pass the two loaded files in `real`.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

export type CompareKind = "texture" | "mesh" | "anim";

export interface CompareSide {
  label: string; // e.g. "Cloud, 13 Dec 21:10 (Robin)"
  size: number; // bytes
}

export interface RealTexture {
  img: ImageData; // downscaled for comparing
  w: number; // full size
  h: number;
  format: string;
}
export interface RealMesh {
  pos: Float32Array;
  nor: Float32Array;
  idx: Uint32Array;
  uv: Float32Array | null;
  facts: [string, string][];
}

export interface CompareInput {
  name: string;
  path: string;
  kind: CompareKind;
  a: CompareSide; // older version
  b: CompareSide; // newer version
  seed: number;
  real?: { a: RealTexture; b: RealTexture } | { a: RealMesh; b: RealMesh };
  textures?: { path: string; name: string; note: string }[]; // changed textures to list under a mesh
  openFile?: (path: string) => void;
  single?: boolean; // view one file on its own, no before and after
}

const TEX_EXT = ["png", "jpg", "jpeg", "tga", "exr", "tif", "tiff", "psd"];
const MESH_EXT = ["fbx", "obj", "glb", "gltf", "abc"];

export function compareKind(path: string, anim = false): CompareKind | null {
  const e = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (TEX_EXT.includes(e)) return "texture";
  if (MESH_EXT.includes(e)) return anim ? "anim" : "mesh";
  return null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const num = (n: number) => n.toLocaleString("en-GB");

// Colour ramps for the change heatmaps (sRGB stops), shared by the mesh and texture views.
const RAMPS: { id: string; name: string; stops: string[] }[] = [
  { id: "heat", name: "Heat", stops: ["#2b3a55", "#f0b44c", "#f63049"] },
  { id: "rainbow", name: "Rainbow", stops: ["#30123b", "#4686fb", "#1ae4b6", "#a2fc3c", "#fabb39", "#e4460a", "#7a0403"] },
  { id: "viridis", name: "Viridis", stops: ["#440154", "#3b528b", "#21918c", "#5ec962", "#fde725"] },
  { id: "mono", name: "Mono", stops: ["#15171c", "#8a8f9c", "#ffffff"] },
];
const rampRgb = new Map<string, number[][]>();
for (const r of RAMPS) rampRgb.set(r.id, r.stops.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))));
const getRamp = () => {
  const v = localStorage.getItem("duskvault.ramp") || "heat";
  return rampRgb.has(v) ? v : "heat";
};
const setRamp = (id: string) => localStorage.setItem("duskvault.ramp", id);
/** Colour (0 to 255 each) at position t, 0 to 1, along a ramp. */
function rampAt(id: string, t: number, out: number[]) {
  const st = rampRgb.get(id)!;
  const x = Math.min(1, Math.max(0, t)) * (st.length - 1);
  const i = Math.min(st.length - 2, Math.floor(x)), f = x - i;
  for (let k = 0; k < 3; k++) out[k] = st[i][k] + (st[i + 1][k] - st[i][k]) * f;
}
const rampCss = (id: string) => `linear-gradient(90deg, ${RAMPS.find((r) => r.id === id)!.stops.join(", ")})`;
const rampChips = (id: string) => RAMPS.map((r) => `<button class="chip ${r.id === id ? "is-on" : ""}" data-ramp="${r.id}">${r.name}</button>`).join("");

// Matcaps are drawn here, so there is nothing to license or bundle. Each one is a lit sphere.
const MATCAPS: { id: string; name: string }[] = [
  { id: "clay", name: "Clay" },
  { id: "grey", name: "Grey clay" },
  { id: "chrome", name: "Chrome" },
  { id: "wax", name: "Red wax" },
  { id: "skin", name: "Skin" },
  { id: "jade", name: "Jade" },
  { id: "pearl", name: "Pearl" },
  { id: "toon", name: "Toon" },
];
const matcapCache = new Map<string, HTMLCanvasElement>();
function matcapCanvas(id: string): HTMLCanvasElement {
  const hit = matcapCache.get(id);
  if (hit) return hit;
  const S = 256;
  const cv = document.createElement("canvas");
  cv.width = cv.height = S;
  const g = cv.getContext("2d")!;
  const img = g.createImageData(S, S);
  const L = [-0.45, 0.65, 0.62];
  const ll = Math.hypot(L[0], L[1], L[2]);
  L[0] /= ll; L[1] /= ll; L[2] /= ll;
  const H = [L[0], L[1], L[2] + 1];
  const hl = Math.hypot(H[0], H[1], H[2]);
  H[0] /= hl; H[1] /= hl; H[2] /= hl;
  const mix = (a: number, b: number, t: number) => a + (b - a) * t;
  const sm = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let nx = ((x + 0.5) / S) * 2 - 1, ny = 1 - ((y + 0.5) / S) * 2;
      let r2 = nx * nx + ny * ny;
      if (r2 > 1) { const r = Math.sqrt(r2); nx /= r; ny /= r; r2 = 1; }
      const nz = Math.sqrt(1 - r2);
      const dot = nx * L[0] + ny * L[1] + nz * L[2];
      const diff = Math.max(0, dot);
      const wrap = Math.min(1, Math.max(0, (dot + 0.5) / 1.5));
      const sp = (shin: number) => Math.pow(Math.max(0, nx * H[0] + ny * H[1] + nz * H[2]), shin);
      const rim = Math.pow(1 - nz, 3);
      let col = [0, 0, 0];
      if (id === "clay" || id === "grey") {
        const b = id === "clay" ? [0.74, 0.69, 0.62] : [0.6, 0.6, 0.63];
        const k = 0.2 + 0.85 * diff, s = sp(24) * 0.1 + rim * 0.06;
        col = b.map((v) => v * k + s);
      } else if (id === "chrome") {
        const ry = 2 * nz * ny, rx = 2 * nz * nx, rz = 2 * nz * nz - 1;
        const up = sm(-0.04, 0.04, ry);
        const sky = [mix(0.72, 0.22, Math.min(1, ry * 1.4)), mix(0.78, 0.42, Math.min(1, ry * 1.4)), mix(0.88, 0.82, Math.min(1, ry * 1.4))];
        const gr = [mix(0.36, 0.06, Math.min(1, -ry * 1.6)), mix(0.31, 0.055, Math.min(1, -ry * 1.6)), mix(0.28, 0.06, Math.min(1, -ry * 1.6))];
        const box = Math.pow(Math.max(0, rx * L[0] + ry * L[1] + rz * L[2]), 50) * 1.3;
        col = [0, 1, 2].map((i) => mix(gr[i], sky[i], up) + box);
      } else if (id === "wax") {
        const b = [0.8, 0.07, 0.1];
        const k = 0.28 + 0.9 * wrap;
        col = [b[0] * k + (1 - diff) * 0.07 + sp(60) * 0.95, b[1] * k + sp(60) * 0.8, b[2] * k + sp(60) * 0.8];
      } else if (id === "skin") {
        const b = [0.92, 0.69, 0.59];
        const k = 0.3 + 0.8 * wrap;
        col = [b[0] * k + rim * 0.3 + (1 - wrap) * 0.18, b[1] * k + rim * 0.12 + sp(20) * 0.22, b[2] * k + rim * 0.1 + sp(20) * 0.2];
        col[1] += 0;
      } else if (id === "jade") {
        const b = [0.2, 0.62, 0.47];
        const k = 0.25 + 0.8 * wrap;
        col = [b[0] * k + sp(50) * 0.7, b[1] * k + nz * 0.1 + sp(50) * 0.75, b[2] * k + nz * 0.08 + sp(50) * 0.7];
      } else if (id === "pearl") {
        const f = (1 - nz) * 0.8 + 0.1;
        const tint = [0.5 + 0.5 * Math.cos(6.283 * f), 0.5 + 0.5 * Math.cos(6.283 * (f + 0.33)), 0.5 + 0.5 * Math.cos(6.283 * (f + 0.67))];
        const k = 0.5 + 0.55 * wrap;
        col = [0, 1, 2].map((i) => mix(0.93, tint[i], 0.3 * rim * 3 + 0.08) * k + sp(40) * 0.6);
      } else {
        const q = diff < 0.12 ? 0.36 : diff < 0.5 ? 0.62 : 0.95;
        const edge = nz < 0.2 ? 0.45 : 1;
        col = [0.86 * q * edge, 0.86 * q * edge, 0.9 * q * edge];
      }
      const o = (y * S + x) * 4;
      img.data[o] = Math.min(255, Math.max(0, col[0] * 255));
      img.data[o + 1] = Math.min(255, Math.max(0, col[1] * 255));
      img.data[o + 2] = Math.min(255, Math.max(0, col[2] * 255));
      img.data[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  matcapCache.set(id, cv);
  return cv;
}
const matcapTex = new Map<string, THREE.CanvasTexture>();
function matcapTexture(id: string) {
  let t = matcapTex.get(id);
  if (!t) {
    t = new THREE.CanvasTexture(matcapCanvas(id));
    t.colorSpace = THREE.SRGBColorSpace;
    matcapTex.set(id, t);
  }
  return t;
}
const matcapThumb = (id: string) => {
  const t = document.createElement("canvas");
  t.width = t.height = 48;
  const g = t.getContext("2d")!;
  g.beginPath();
  g.arc(24, 24, 20, 0, Math.PI * 2);
  g.clip();
  g.drawImage(matcapCanvas(id), 4, 4, 40, 40); // the whole sphere, with a margin so the button never clips it
  return t.toDataURL();
};

const legendHtml = (lo: string, hi: string) => `<div class="ms-legend"><span>${lo}</span><i style="background:${rampCss(getRamp())}"></i><span>${hi}</span></div>`;

/** Textures that changed elsewhere in the project, listed under a mesh comparison. */
function texList(input: CompareInput) {
  if (!input.textures?.length) return "";
  return `<div class="cmp-stats"><div class="cmp-stats__title">Textures changed in this project</div>
    ${input.textures.map((t) => `<button class="tex-row" data-tex="${esc(t.path)}"><span>${esc(t.name)}</span><small>${esc(t.note)}</small></button>`).join("")}</div>`;
}

// A stats row: label, A, B, and a delta chip when the values differ.
interface Stat {
  k: string;
  a: string | number;
  b: string | number;
  unit?: string;
  better?: "lower" | "higher"; // colours the delta; omitted = neutral
  note?: string;
}
function statsTable(title: string, rows: Stat[]): string {
  return `<div class="cmp-stats"><div class="cmp-stats__title">${title}</div>
    <div class="cmp-stat cmp-stat--head"><span></span><span>Before</span><span>After</span><span>Change</span></div>
    ${rows
      .map((r) => {
        const same = r.a === r.b;
        let delta = "";
        if (!same && typeof r.a === "number" && typeof r.b === "number") {
          const d = r.b - r.a;
          const pct = r.a ? ` (${d > 0 ? "+" : ""}${Math.round((d / r.a) * 100)}%)` : "";
          const good = r.better ? (r.better === "lower" ? d < 0 : d > 0) : null;
          delta = `<span class="delta ${good === null ? "" : good ? "is-good" : "is-bad"}">${d > 0 ? "+" : ""}${num(Math.round(d * 100) / 100)}${r.unit || ""}${pct}</span>`;
        } else if (!same) delta = `<span class="delta">changed</span>`;
        const fa = typeof r.a === "number" ? num(r.a) + (r.unit || "") : r.a;
        const fb = typeof r.b === "number" ? num(r.b) + (r.unit || "") : r.b;
        return `<div class="cmp-stat ${same ? "" : "is-diff"}" ${r.note ? `title="${esc(r.note)}"` : ""}>
          <span class="cmp-stat__k">${r.k}</span><span>${fa}</span><span>${fb}</span><span>${same ? `<span class="same">same</span>` : delta}</span></div>`;
      })
      .join("")}</div>`;
}

let cleanup: (() => void) | null = null;
export function closeCompare() {
  cleanup?.();
  cleanup = null;
}

export function renderCompare(root: HTMLElement, input: CompareInput, onBack: () => void, backLabel: string) {
  closeCompare();
  const kindLabel = { texture: "Texture", mesh: "Mesh", anim: "Animation" }[input.kind];
  root.innerHTML = `
    <header class="head cmp-head">
      <div class="head__info">
        <button class="cmp-back" id="cmp-back">← ${esc(backLabel)}</button>
        <h1 class="head__title">${esc(input.name)} <span class="cmp-kind">${kindLabel}</span></h1>
        <div class="head__meta"><span class="mono">${esc(input.path)}</span></div>
      </div>
      <div class="cmp-sides">
        ${input.single ? "" : `<div class="cmp-side cmp-side--a"><span>Before</span><b>${esc(input.a.label)}</b></div>`}
        <div class="cmp-side cmp-side--b"><span>${input.single ? "Viewing" : "After"}</span><b>${esc(input.b.label)}</b></div>
      </div>
    </header>
    <div class="cmp-body" id="cmp-body"></div>`;
  root.querySelector<HTMLButtonElement>("#cmp-back")!.onclick = () => {
    closeCompare();
    onBack();
  };
  const body = root.querySelector<HTMLElement>("#cmp-body")!;
  body.classList.toggle("is-single-view", !!input.single);
  if (input.kind === "texture") textureCompare(body, input);
  else if (input.kind === "mesh") meshCompare(body, input);
  else animCompare(body, input);
}

// ---------------------------------------------------------------- textures

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

// Smooth value noise for a plausible worn-metal texture.
function noiseField(w: number, seed: number) {
  const r = rng(seed);
  const g = 16;
  const grid = Array.from({ length: (g + 1) * (g + 1) }, () => r());
  return (x: number, y: number) => {
    const fx = (x / w) * g, fy = (y / w) * g;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    const tx = fx - ix, ty = fy - iy;
    const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
    const at = (i: number, j: number) => grid[Math.min(g, j) * (g + 1) + Math.min(g, i)];
    const a = at(ix, iy) + (at(ix + 1, iy) - at(ix, iy)) * sx;
    const b = at(ix, iy + 1) + (at(ix + 1, iy + 1) - at(ix, iy + 1)) * sx;
    return a + (b - a) * sy;
  };
}

function makeTexture(size: number, seed: number, edited: boolean): ImageData {
  const n1 = noiseField(size, seed), n2 = noiseField(size, seed + 7);
  const img = new ImageData(size, size);
  const r = rng(seed + 3);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const v = n1(x, y) * 0.7 + n2(x * 3 % size, y * 3 % size) * 0.3;
      const grain = r() * 14;
      // armour plates: darker seams on a grid
      const seam = x % 128 < 3 || y % 96 < 3 ? 0.55 : 1;
      let R = (70 + v * 70 + grain) * seam, G = (68 + v * 62 + grain) * seam, B = (72 + v * 58 + grain) * seam;
      if (edited) {
        // a painted emblem and some extra edge wear on the newer version
        const dx = x - size * 0.62, dy = y - size * 0.38;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d < size * 0.11 && d > size * 0.07) { R = 205; G = 40; B = 58; }
        if (d < size * 0.05) { R = 220; G = 60; B = 70; }
        if (y > size * 0.78 && n2(x, y) > 0.62) { R += 60; G += 58; B += 55; }
      }
      const i = (y * size + x) * 4;
      img.data[i] = Math.min(255, R); img.data[i + 1] = Math.min(255, G); img.data[i + 2] = Math.min(255, B); img.data[i + 3] = 255;
    }
  return img;
}

/** Scales an image to w × h (nearest pixel). */
function fitImage(img: ImageData, w: number, h: number): ImageData {
  if (img.width === w && img.height === h) return img;
  const out = new ImageData(w, h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.height - 1, Math.floor((y * img.height) / h));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(img.width - 1, Math.floor((x * img.width) / w));
      const i = (sy * img.width + sx) * 4, o = (y * w + x) * 4;
      out.data[o] = img.data[i]; out.data[o + 1] = img.data[i + 1]; out.data[o + 2] = img.data[i + 2]; out.data[o + 3] = img.data[i + 3];
    }
  }
  return out;
}

function textureCompare(body: HTMLElement, input: CompareInput) {
  const R = input.real as { a: RealTexture; b: RealTexture } | undefined;
  const S = 512;
  const A = R ? R.a.img : makeTexture(S, input.seed, false);
  const W = A.width, H = A.height;
  // A newer version at another resolution is scaled to the older one's size to compare pixels.
  const B = R ? fitImage(R.b.img, W, H) : makeTexture(S, input.seed, true);

  // Difference image and stats.
  const D = new ImageData(W, H);
  let changed = 0, sumA = [0, 0, 0], sumB = [0, 0, 0];
  const histA = new Array(64).fill(0), histB = new Array(64).fill(0);
  let minY = H, maxY = 0, minX = W, maxX = 0;
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    const d = Math.abs(A.data[o] - B.data[o]) + Math.abs(A.data[o + 1] - B.data[o + 1]) + Math.abs(A.data[o + 2] - B.data[o + 2]);
    if (d > 12) {
      changed++;
      const x = i % W, y = (i / W) | 0;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
    const t = Math.min(1, d / 120);
    // black for unchanged, accent glow for changed
    D.data[o] = 20 + t * 226; D.data[o + 1] = 20 + t * 28; D.data[o + 2] = 22 + t * 51; D.data[o + 3] = 255;
    for (let c = 0; c < 3; c++) { sumA[c] += A.data[o + c]; sumB[c] += B.data[o + c]; }
    const la = (A.data[o] * 0.2126 + A.data[o + 1] * 0.7152 + A.data[o + 2] * 0.0722) | 0;
    const lb = (B.data[o] * 0.2126 + B.data[o + 1] * 0.7152 + B.data[o + 2] * 0.0722) | 0;
    histA[la >> 2]++; histB[lb >> 2]++;
  }
  const px = W * H;
  const mean = (s: number[]) => s.map((v) => Math.round(v / px));
  const hex = (c: number[]) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
  const ma = mean(sumA), mb = mean(sumB);
  const changedPct = Math.round((changed / px) * 1000) / 10;
  // The sample is 512 px; the stats describe the real 4K file it stands for.
  const scale = R ? R.a.w / W : 4096 / S;
  // Real files: measured, not assumed.
  let alphaA = false, alphaB = false;
  const uniq = (img: ImageData) => {
    const set = new Set<number>();
    for (let i = 0; i < img.data.length; i += 4) set.add((img.data[i] << 16) | (img.data[i + 1] << 8) | img.data[i + 2]);
    return set.size;
  };
  const tileable = (img: ImageData) => {
    let d = 0;
    for (let y = 0; y < H; y++) for (let c = 0; c < 3; c++) d += Math.abs(img.data[(y * W) * 4 + c] - img.data[(y * W + W - 1) * 4 + c]);
    for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) d += Math.abs(img.data[x * 4 + c] - img.data[((H - 1) * W + x) * 4 + c]);
    return d / ((W + H) * 3) < 14 ? "Yes" : "No";
  };
  if (R) {
    for (let i = 3; i < A.data.length; i += 4) if (A.data[i] < 255) { alphaA = true; break; }
    for (let i = 3; i < B.data.length; i += 4) if (B.data[i] < 255) { alphaB = true; break; }
  }

  body.innerHTML = `
    <div class="cmp-main">
      <div class="cmp-toolbar">
        <div class="seg" id="tx-mode">
          <button class="chip is-on" data-mode="side">Side by side</button>
          <button class="chip" data-mode="slider">Slider</button>
          <button class="chip" data-mode="diff">Difference</button>
          <button class="chip" data-mode="flip">Flip</button>
          <button class="chip" data-mode="heat">Heatmap</button>
        </div>
        <div class="seg" id="tx-chan">
          <button class="chip is-on" data-ch="rgb">RGB</button>
          <button class="chip" data-ch="r">R</button>
          <button class="chip" data-ch="g">G</button>
          <button class="chip" data-ch="b">B</button>
          <button class="chip" data-ch="a">A</button>
        </div>
        <div class="seg tx-heat-only" id="tx-ramp" hidden>${rampChips(getRamp())}</div>
        <label class="cmp-slider tx-heat-only" hidden>Sensitivity <input type="range" id="tx-sens" min="1" max="100" value="60"></label>
        <span class="cmp-hint" id="tx-hint"></span>
      </div>
      <div class="tx-stage" id="tx-stage"></div>
    </div>
    <aside class="cmp-aside">
      <div class="cmp-callout"><b>${changedPct}%</b> of pixels changed<span>in a ${Math.round((maxX - minX) * scale)} × ${Math.round((maxY - minY) * scale)} px area</span></div>
      ${R ? statsTable("Image", [
        { k: "Resolution", a: `${num(R.a.w)} × ${num(R.a.h)}`, b: `${num(R.b.w)} × ${num(R.b.h)}` },
        { k: "Format", a: R.a.format, b: R.b.format },
        { k: "Alpha used", a: alphaA ? "Yes" : "No", b: alphaB ? "Yes" : "No" },
        { k: "File size", a: Math.round((input.a.size / 1024 ** 2) * 10) / 10, b: Math.round((input.b.size / 1024 ** 2) * 10) / 10, unit: " MB", better: "lower" },
      ]) : statsTable("Image", [
        { k: "Resolution", a: "4096 × 4096", b: "4096 × 4096" },
        { k: "Format", a: "PNG", b: "PNG" },
        { k: "Bit depth", a: "16 bit", b: "16 bit" },
        { k: "Channels", a: "RGBA", b: "RGBA" },
        { k: "Colour space", a: "sRGB", b: "sRGB" },
        { k: "Alpha used", a: "No", b: "No", note: "Alpha channel is fully opaque in both versions" },
        { k: "Mipmaps", a: "13 levels", b: "13 levels" },
        { k: "File size", a: Math.round(input.a.size / 1024 ** 2), b: Math.round(input.b.size / 1024 ** 2), unit: " MB", better: "lower" },
      ])}
      ${statsTable("Colour", [
        { k: "Average colour", a: `<i class="sw" style="background:${hex(ma)}"></i>${hex(ma)}`, b: `<i class="sw" style="background:${hex(mb)}"></i>${hex(mb)}` },
        { k: "Brightness", a: Math.round((ma[0] * 0.2126 + ma[1] * 0.7152 + ma[2] * 0.0722) / 2.55), b: Math.round((mb[0] * 0.2126 + mb[1] * 0.7152 + mb[2] * 0.0722) / 2.55), unit: "%" },
        { k: "Unique colours", a: R ? uniq(A) : 18432, b: R ? uniq(B) : 21907, note: R ? `Counted at ${W} × ${H}` : undefined },
        { k: "Tileable edges", a: R ? tileable(A) : "Yes", b: R ? tileable(B) : "Yes" },
      ])}
      <div class="cmp-stats"><div class="cmp-stats__title">Histogram</div><canvas id="tx-hist" width="560" height="120"></canvas>
        <div class="legend"><span><i class="sw sw--a"></i>Before</span><span><i class="sw sw--b"></i>After</span></div></div>
    </aside>`;

  const stage = body.querySelector<HTMLElement>("#tx-stage")!;
  let mode = "side", chan = "rgb";

  const toCanvas = (img: ImageData) => {
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const out = new ImageData(W, H);
    for (let i = 0; i < img.data.length; i += 4) {
      const [r, g, b, a] = [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]];
      const v = chan === "r" ? r : chan === "g" ? g : chan === "b" ? b : chan === "a" ? a : -1;
      out.data[i] = v < 0 ? r : v; out.data[i + 1] = v < 0 ? g : v; out.data[i + 2] = v < 0 ? b : v; out.data[i + 3] = 255;
    }
    c.getContext("2d")!.putImageData(out, 0, 0);
    return c;
  };
  const frame = (c: HTMLCanvasElement, tag: string) => {
    const f = document.createElement("div");
    f.className = "tx-frame";
    f.appendChild(c);
    f.insertAdjacentHTML("beforeend", `<span class="tx-tag">${tag}</span>`);
    return f;
  };

  let flipTimer = 0;
  const draw = () => {
    clearInterval(flipTimer);
    stage.innerHTML = "";
    stage.className = "tx-stage tx-stage--" + mode;
    const hint = body.querySelector<HTMLElement>("#tx-hint")!;
    body.querySelectorAll<HTMLElement>(".tx-heat-only").forEach((x) => (x.hidden = mode !== "heat"));
    if (mode === "side") {
      if (input.single) stage.append(frame(toCanvas(B), "Image"));
      else stage.append(frame(toCanvas(A), "Before"), frame(toCanvas(B), "After"));
      hint.textContent = "";
    } else if (mode === "diff") {
      const c = document.createElement("canvas");
      c.width = W; c.height = H;
      c.getContext("2d")!.putImageData(D, 0, 0);
      stage.append(frame(c, "Changed pixels glow"));
      hint.textContent = "Brighter means a bigger change";
    } else if (mode === "heat") {
      const { img, pct } = heatImage(Number(body.querySelector<HTMLInputElement>("#tx-sens")!.value));
      const hc = document.createElement("canvas");
      hc.width = W; hc.height = H;
      hc.getContext("2d")!.putImageData(img, 0, 0);
      const hf = frame(hc, "Heatmap of the changes");
      hf.insertAdjacentHTML("beforeend", legendHtml("Same", "Big change"));
      stage.append(hf);
      hint.textContent = `${pct}% of pixels differ at this sensitivity`;
    } else if (mode === "flip") {
      const ca = toCanvas(A), cb = toCanvas(B);
      const f = frame(cb, "After");
      stage.append(f);
      let on = false;
      flipTimer = window.setInterval(() => {
        on = !on;
        f.replaceChild(on ? ca : cb, f.firstChild!);
        f.querySelector(".tx-tag")!.textContent = on ? "Before" : "After";
      }, 700);
      hint.textContent = "Switches between versions to make small changes pop";
    } else {
      const wrap = document.createElement("div");
      wrap.className = "tx-frame tx-slider";
      const ca = toCanvas(A), cb = toCanvas(B);
      cb.className = "tx-top";
      wrap.append(ca, cb);
      wrap.insertAdjacentHTML("beforeend", `<div class="tx-handle"></div><span class="tx-tag">Before</span><span class="tx-tag tx-tag--r">After</span>`);
      stage.append(wrap);
      const set = (x: number) => {
        const r = wrap.getBoundingClientRect();
        const p = Math.max(0, Math.min(1, (x - r.left) / r.width));
        cb.style.clipPath = `inset(0 0 0 ${p * 100}%)`;
        (wrap.querySelector(".tx-handle") as HTMLElement).style.left = p * 100 + "%";
      };
      requestAnimationFrame(() => set(wrap.getBoundingClientRect().left + wrap.getBoundingClientRect().width / 2));
      let drag = false;
      wrap.onpointerdown = (e) => { drag = true; wrap.setPointerCapture(e.pointerId); set(e.clientX); };
      wrap.onpointermove = (e) => drag && set(e.clientX);
      wrap.onpointerup = () => (drag = false);
      hint.textContent = "Drag across the image";
    }
  };
  // Heatmap: the difference between the two versions painted over a dimmed After image.
  const heatImage = (sens: number) => {
    const full = Math.round(300 - sens * 2.9), floor = full * 0.08;
    const out = new ImageData(W, H);
    const col = [0, 0, 0], ramp = getRamp();
    let hit = 0;
    for (let i = 0; i < W * H; i++) {
      const o = i * 4;
      const d = Math.abs(A.data[o] - B.data[o]) + Math.abs(A.data[o + 1] - B.data[o + 1]) + Math.abs(A.data[o + 2] - B.data[o + 2]);
      const lum = (B.data[o] * 0.2126 + B.data[o + 1] * 0.7152 + B.data[o + 2] * 0.0722) * 0.35;
      if (d <= floor) {
        out.data[o] = out.data[o + 1] = out.data[o + 2] = lum;
      } else {
        hit++;
        const t = Math.min(1, (d - floor) / (full - floor));
        const a = Math.min(1, 0.4 + t * 0.6);
        rampAt(ramp, t, col);
        out.data[o] = lum * (1 - a) + col[0] * a;
        out.data[o + 1] = lum * (1 - a) + col[1] * a;
        out.data[o + 2] = lum * (1 - a) + col[2] * a;
      }
      out.data[o + 3] = 255;
    }
    return { img: out, pct: Math.round((hit / (W * H)) * 1000) / 10 };
  };
  if (input.single) body.querySelector("#tx-mode [data-mode=side]")!.textContent = "Image";
  body.querySelector("#tx-sens")!.addEventListener("input", () => draw());
  body.querySelector("#tx-ramp")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-ramp]");
    if (!b) return;
    setRamp(b.dataset.ramp!);
    body.querySelectorAll("#tx-ramp .chip").forEach((x) => x.classList.toggle("is-on", x === b));
    draw();
  });
  body.querySelector("#tx-mode")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-mode]");
    if (!b) return;
    mode = b.dataset.mode!;
    body.querySelectorAll("#tx-mode .chip").forEach((x) => x.classList.toggle("is-on", x === b));
    draw();
  });
  body.querySelector("#tx-chan")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-ch]");
    if (!b) return;
    chan = b.dataset.ch!;
    body.querySelectorAll("#tx-chan .chip").forEach((x) => x.classList.toggle("is-on", x === b));
    draw();
  });
  draw();

  // Histogram
  const hc = body.querySelector<HTMLCanvasElement>("#tx-hist")!;
  const g = hc.getContext("2d")!;
  const max = Math.max(...histA, ...histB);
  const css = getComputedStyle(document.documentElement);
  const plot = (h: number[], color: string) => {
    g.beginPath();
    g.moveTo(0, hc.height);
    h.forEach((v, i) => g.lineTo((i / 63) * hc.width, hc.height - (v / max) * (hc.height - 6)));
    g.lineTo(hc.width, hc.height);
    g.closePath();
    g.fillStyle = color;
    g.fill();
  };
  plot(histA, "rgba(160,160,160,.45)");
  plot(histB, `rgba(${css.getPropertyValue("--accent-rgb").trim() || "246,48,73"},.45)`);
  cleanup = () => clearInterval(flipTimer);
}

// ---------------------------------------------------------------- meshes

function sculpt(geo: THREE.BufferGeometry, seed: number, edit: boolean) {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const ph = (seed % 97) / 10;
  const v = new THREE.Vector3();
  const bump = (p: THREE.Vector3, cx: number, cy: number, cz: number, r: number) => {
    const d2 = (p.x - cx) ** 2 + (p.y - cy) ** 2 + (p.z - cz) ** 2;
    return Math.exp(-d2 / (r * r));
  };
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const { x, y, z } = v;
    // head-like shape with smooth sculpted forms: brow, nose, cheekbones, jaw, narrower neck
    let s = 1 + 0.025 * Math.sin(5 * x + ph) * Math.sin(4 * y + ph) * Math.sin(6 * z);
    s += 0.07 * bump(v, 0, 0.28, 0.95, 0.22) * (z > 0 ? 1 : 0); // brow
    s += 0.16 * bump(v, 0, 0.02, 1, 0.13); // nose
    s += 0.05 * bump(v, 0.45, 0.0, 0.85, 0.2) + 0.05 * bump(v, -0.45, 0.0, 0.85, 0.2); // cheekbones
    s -= 0.06 * bump(v, 0.3, 0.2, 0.92, 0.12) + 0.06 * bump(v, -0.3, 0.2, 0.92, 0.12); // eye sockets
    s -= 0.22 * (1 / (1 + Math.exp((y + 0.45) * 9))); // neck
    if (edit) {
      // the newer version pulls the cheek out and cuts a scar across the brow
      s += 0.09 * bump(v, 0.55, -0.1, 0.75, 0.28);
      const along = x * 0.9 + y * 0.45;
      s -= 0.03 * Math.exp(-((along - 0.05) ** 2) / 0.0012) * bump(v, -0.25, 0.3, 0.9, 0.35);
    }
    v.multiplyScalar(s);
    v.y *= 1.25;
    pos.setXYZ(i, v.x, v.y, v.z);
  }
  geo.computeVertexNormals();
  return geo;
}

function flipPatch(g: THREE.BufferGeometry, c: THREE.Vector3, r: number) {
  const pos = g.attributes.position as THREE.BufferAttribute;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), d = new THREE.Vector3();
  for (let t = 0; t < pos.count; t += 3) {
    a.fromBufferAttribute(pos, t).add(b.fromBufferAttribute(pos, t + 1)).add(d.fromBufferAttribute(pos, t + 2)).multiplyScalar(1 / 3);
    a.y /= 1.25;
    if (a.distanceTo(c) > r) continue;
    // swap the 2nd and 3rd corner to reverse the winding
    for (const name of ["position", "normal", "uv"]) {
      const at = g.attributes[name] as THREE.BufferAttribute | undefined;
      if (!at) continue;
      for (let k = 0; k < at.itemSize; k++) {
        const v1 = at.array[(t + 1) * at.itemSize + k];
        (at.array as Float32Array)[(t + 1) * at.itemSize + k] = at.array[(t + 2) * at.itemSize + k];
        (at.array as Float32Array)[(t + 2) * at.itemSize + k] = v1;
      }
      at.needsUpdate = true;
    }
  }
}

function faceMaterial() {
  return new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    vertexShader: `varying vec3 vN; void main(){ vN = normalize(normalMatrix * normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `varying vec3 vN; void main(){ float l = 0.45 + 0.55 * abs(dot(normalize(vN), normalize(vec3(0.4,0.6,1.0))));
      vec3 c = gl_FrontFacing ? vec3(0.29,0.49,0.94) : vec3(0.9,0.22,0.31); gl_FragColor = vec4(c * l, 1.0); }`,
  });
}

let checkerTex: THREE.Texture | null = null;
function checkerMaterial() {
  if (!checkerTex) {
    const c = document.createElement("canvas");
    c.width = c.height = 512;
    const g = c.getContext("2d")!;
    for (let y = 0; y < 16; y++)
      for (let x = 0; x < 16; x++) {
        g.fillStyle = (x + y) % 2 ? "#e8e8e8" : "#3a3a3a";
        g.fillRect(x * 32, y * 32, 32, 32);
      }
    g.fillStyle = "#f63049";
    g.font = "bold 14px sans-serif";
    for (let y = 0; y < 16; y += 2) for (let x = 0; x < 16; x += 2) g.fillText(String.fromCharCode(65 + x / 2) + (y / 2 + 1), x * 32 + 6, y * 32 + 20);
    checkerTex = new THREE.CanvasTexture(c);
    checkerTex.wrapS = checkerTex.wrapT = THREE.RepeatWrapping;
    checkerTex.repeat.set(4, 2);
    checkerTex.colorSpace = THREE.SRGBColorSpace;
  }
  return new THREE.MeshStandardMaterial({ map: checkerTex, roughness: 0.7 });
}

// Short lines along the vertex normals, every few vertices so it stays readable.
function normalLines(g: THREE.BufferGeometry) {
  const pos = g.attributes.position as THREE.BufferAttribute, nor = g.attributes.normal as THREE.BufferAttribute;
  const pts: number[] = [];
  const p = new THREE.Vector3(), n = new THREE.Vector3();
  const step = Math.max(1, Math.ceil(pos.count / 2500));
  for (let i = 0; i < pos.count; i += step) {
    p.fromBufferAttribute(pos, i);
    n.fromBufferAttribute(nor, i);
    pts.push(p.x, p.y, p.z, p.x + n.x * 0.06, p.y + n.y * 0.06, p.z + n.z * 0.06);
  }
  const lg = new THREE.BufferGeometry();
  lg.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  const l = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x3fc7c9, transparent: true, opacity: 0.55 }));
  l.visible = false;
  return l;
}

// ---------------------------------------------------------------- hover previews

const texCache = new Map<number, HTMLCanvasElement>();
let pv: { renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera; mesh: THREE.Mesh; raf: number } | null = null;
const geoCache = new Map<number, THREE.BufferGeometry>();

export function previewHtml(kind: CompareKind, seed: number): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "hp__media";
  if (kind === "texture") {
    let c = texCache.get(seed);
    if (!c) {
      c = document.createElement("canvas");
      c.width = c.height = 256;
      c.getContext("2d")!.putImageData(makeTexture(256, seed, true), 0, 0);
      texCache.set(seed, c);
    }
    wrap.append(c);
    return wrap;
  }
  if (!pv) {
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    renderer.setSize(240, 240);
    const scene = new THREE.Scene();
    scene.add(new THREE.HemisphereLight(0xffffff, 0x222233, 1.1));
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(2, 3, 4);
    scene.add(key);
    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
    camera.position.set(0.9, 0.4, 8.6);
    camera.lookAt(0, 0, 0);
    const mesh = new THREE.Mesh(undefined, new THREE.MeshStandardMaterial({ color: 0xc9c1b6, roughness: 0.55 }));
    scene.add(mesh);
    pv = { renderer, scene, camera, mesh, raf: 0 };
  }
  let g = geoCache.get(seed);
  if (!g) {
    g = sculpt(new THREE.IcosahedronGeometry(1, 20), seed, true);
    geoCache.set(seed, g);
  }
  pv.mesh.geometry = g;
  cancelAnimationFrame(pv.raf);
  const p = pv;
  const tick = () => {
    p.mesh.rotation.y += 0.006;
    p.renderer.render(p.scene, p.camera);
    p.raf = requestAnimationFrame(tick);
  };
  tick();
  wrap.append(pv.renderer.domElement);
  return wrap;
}

export function stopPreview() {
  if (pv) cancelAnimationFrame(pv.raf);
}

function geoOf(m: RealMesh) {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(m.pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(m.nor, 3));
  if (m.uv) g.setAttribute("uv", new THREE.BufferAttribute(m.uv, 2));
  g.setIndex(new THREE.BufferAttribute(m.idx, 1));
  return g;
}

const HINT_3D = "Drag to orbit, right drag to pan, scroll to zoom. Double-click to reset.";

function meshCompare(body: HTMLElement, input: CompareInput) {
  const R = input.real as { a: RealMesh; b: RealMesh } | undefined;
  const base = () => new THREE.IcosahedronGeometry(1, 48);
  const gA = R ? geoOf(R.a) : sculpt(base(), input.seed, false);
  const gB = R ? geoOf(R.b) : sculpt(base(), input.seed, true);
  // Real models: measure in their own units, then centre and scale both by the same amount,
  // so a change in size or position still shows.
  const rawSize = (g: THREE.BufferGeometry) => { g.computeBoundingBox(); return g.boundingBox!.getSize(new THREE.Vector3()); };
  const realA = R ? rawSize(gA) : null, realB = R ? rawSize(gB) : null;
  let kScale = 1; // model units to scene units, so the legend can say real distances
  if (R) {
    const box = gA.boundingBox!.clone().union(gB.boundingBox!);
    const c = box.getCenter(new THREE.Vector3()), sz = box.getSize(new THREE.Vector3());
    const k = 2 / Math.max(sz.x, sz.y, sz.z, 1e-6);
    kScale = k;
    for (const g of [gA, gB]) g.translate(-c.x, -c.y, -c.z).scale(k, k, k);
  }
  const sameTopo = !R || gA.attributes.position.count === gB.attributes.position.count;

  // Per-vertex distance for the heatmap and stats.
  const pa = gA.attributes.position as THREE.BufferAttribute, pb = gB.attributes.position as THREE.BufferAttribute;
  const dist = new Float32Array(pa.count);
  let moved = 0, maxD = 0;
  const va = new THREE.Vector3(), vb = new THREE.Vector3();
  if (sameTopo) for (let i = 0; i < pa.count; i++) {
    va.fromBufferAttribute(pa, i); vb.fromBufferAttribute(pb, i);
    dist[i] = va.distanceTo(vb);
    if (dist[i] > 1e-4) moved++;
    maxD = Math.max(maxD, dist[i]);
  }
  // Paints the heatmap: points that moved less than `thr` (a share of the biggest move) stay cold.
  const heatAttr = new THREE.BufferAttribute(new Float32Array(pa.count * 3), 3);
  const paint = (rampId: string, thr: number) => {
    const lim = Math.max(thr * maxD, 1e-4), col = [0, 0, 0], c = new THREE.Color();
    let above = 0;
    for (let i = 0; i < pa.count; i++) {
      let t = 0;
      if (maxD && dist[i] > lim) { t = (dist[i] - lim) / Math.max(maxD - lim, 1e-9); above++; }
      rampAt(rampId, t, col);
      c.setRGB(col[0] / 255, col[1] / 255, col[2] / 255, THREE.SRGBColorSpace);
      heatAttr.setXYZ(i, c.r, c.g, c.b);
    }
    heatAttr.needsUpdate = true;
    return above;
  };
  paint(getRamp(), 0);
  // The older export had a patch of flipped faces on the left cheek; the newer one fixed it.
  if (!R) flipPatch(gA, new THREE.Vector3(-0.62, -0.2, 0.6), 0.2);
  const gHeat = gB.clone();
  gHeat.setAttribute("color", heatAttr);

  const tris = gA.index ? gA.index.count / 3 : pa.count / 3;
  const bbox = (g: THREE.BufferGeometry) => { g.computeBoundingBox(); const s = new THREE.Vector3(); g.boundingBox!.getSize(s); return s.multiplyScalar(18); };
  const sa = bbox(gA), sb = bbox(gB);
  const cm = (v: number) => Math.round(v * 10) / 10;
  // The sample sphere stands in for a real bust export; the counts describe that file.
  const real = { verts: 48210, tris: 96402, quads: 47880 };

  body.innerHTML = `
    <div class="cmp-main">
      <div class="cmp-toolbar">
        <div class="seg" id="ms-mode">
          <button class="chip is-on" data-mode="side">Side by side</button>
          <button class="chip" data-mode="ghost">Ghost overlay</button>
          <button class="chip" data-mode="heat" ${sameTopo ? "" : `disabled title="The two versions have different topology, so points can't be matched"`}>Change heatmap</button>
          <button class="chip" data-mode="uv">UVs</button>
        </div>
        <div class="seg ms-3d-only" id="uv-mode" hidden>
          <button class="chip is-on" data-uv="side">Side by side</button>
          <button class="chip" data-uv="overlay">Overlay</button>
          <button class="chip" data-uv="checker">Checker</button>
        </div>
        <div class="seg" id="uv-set" hidden ${R ? 'data-off="1"' : ""}>
          <button class="chip is-on" data-set="0">UV0</button>
          <button class="chip" data-set="1">UV1 (lightmap)</button>
        </div>
        <div class="seg ms-3d" id="ms-shade">
          <button class="chip is-on" data-shade="clay">Studio light</button>
          <button class="chip" data-shade="normals">Normals</button>
          <button class="chip" data-shade="faces">Face orientation</button>
          <button class="chip" data-shade="checker">UV checker</button>
        </div>
        <div class="mc-row ms-3d" id="ms-matcaps" title="Matcaps: the surface looks the same from any angle, so shape reads clearly">
          ${MATCAPS.map((m) => `<button class="mc-sw" data-mc="${m.id}" title="${m.name}" aria-label="${m.name} matcap" style="background-image:url(${matcapThumb(m.id)})"></button>`).join("")}
        </div>
        <div class="seg ms-heat-only" id="ms-ramp" hidden>${rampChips(getRamp())}</div>
        <label class="cmp-slider ms-heat-only" hidden>Ignore small changes <input type="range" id="ms-thr" min="0" max="60" value="0"><b id="ms-thr-v">Off</b></label>
        <label class="check ms-3d"><input type="checkbox" id="ms-nlines"><span class="check__box"></span><span>Normal lines</span></label>
        <label class="check ms-3d"><input type="checkbox" id="ms-wire"><span class="check__box"></span><span>Wireframe</span></label>
        <label class="check ms-3d"><input type="checkbox" id="ms-spin" checked><span class="check__box"></span><span>Turntable</span></label>
        <button class="chip ms-3d" id="ms-reset" title="Or double-click the model">Reset view</button>
        <span class="cmp-hint" id="ms-hint">${HINT_3D}</span>
      </div>
      <div class="ms-stage" id="ms-stage">
        <div class="ms-view" id="ms-a"><span class="tx-tag">Before</span></div>
        <div class="ms-view" id="ms-b"><span class="tx-tag">After</span></div>
        <div class="ms-legend ms-legend--faces" id="ms-faces-key" hidden><span><i class="sw" style="background:#4a7cf0"></i>Front</span><span><i class="sw" style="background:#e5384f"></i>Back (flipped)</span></div>
        <div class="ms-legend" id="ms-legend" hidden><span id="ms-lg-lo">No change</span><i id="ms-lg-bar"></i><span id="ms-lg-hi"></span></div>
      </div>
      <div class="uv-stage" id="uv-stage" hidden></div>
    </div>
    <aside class="cmp-aside">
      ${R ? realMeshAside(R, realA!, realB!, sameTopo, moved, input) : `<div class="cmp-callout"><b>${num(Math.round((moved / pa.count) * real.verts))}</b> vertices moved<span>up to ${(maxD * 180).toFixed(1)} mm, same topology</span></div>
      ${statsTable("Geometry", [
        { k: "Vertices", a: real.verts, b: real.verts },
        { k: "Triangles", a: real.tris, b: real.tris, better: "lower" },
        { k: "Quads", a: real.quads, b: real.quads },
        { k: "N-gons", a: 0, b: 0, better: "lower" },
        { k: "Objects", a: 3, b: 3 },
        { k: "Non-manifold edges", a: 4, b: 0, better: "lower", note: "Edges shared by more than two faces, usually a modelling error" },
        { k: "Loose vertices", a: 0, b: 0, better: "lower" },
        { k: "Flipped normals", a: 212, b: 0, better: "lower", note: "Faces pointing inwards. Switch to Face orientation to see them in red." },
        { k: "Normals", a: "Smooth", b: "Smooth + hard edges" },
        { k: "Tangents", a: "No", b: "Yes" },
      ])}
      ${statsTable("UVs and materials", [
        { k: "UV sets", a: 1, b: 2, note: "A second UV set was added, often for lightmaps" },
        { k: "UV islands", a: 38, b: 38 },
        { k: "Overlapping UVs", a: "0.4%", b: "0%" },
        { k: "Texel density", a: "10.2 px/cm", b: "10.2 px/cm" },
        { k: "Materials", a: 3, b: 4 },
      ])}
      ${statsTable("Size", [
        { k: "Bounds W", a: cm(sa.x), b: cm(sb.x), unit: " cm" },
        { k: "Bounds H", a: cm(sa.y), b: cm(sb.y), unit: " cm" },
        { k: "Bounds D", a: cm(sa.z), b: cm(sb.z), unit: " cm" },
        { k: "File size", a: Math.round(input.a.size / 1024 ** 2), b: Math.round(input.b.size / 1024 ** 2), unit: " MB", better: "lower" },
      ])}
      <p class="cmp-foot">Preview uses ${num(tris)} sample triangles.</p>`}
    </aside>`;

  const css = getComputedStyle(document.documentElement);
  const bg = new THREE.Color(css.getPropertyValue("--surface").trim() || "#181818");
  const accent = new THREE.Color(css.getPropertyValue("--accent").trim() || "#f63049");

  const make = (el: HTMLElement) => {
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    el.prepend(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = bg;
    scene.add(new THREE.HemisphereLight(0xffffff, 0x222233, 1.1));
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(2, 3, 4);
    scene.add(key);
    const rim = new THREE.DirectionalLight(0xffffff, 0.6);
    rim.position.set(-3, 1, -2);
    scene.add(rim);
    return { el, renderer, scene };
  };
  const vA = make(body.querySelector("#ms-a")!);
  const vB = make(body.querySelector("#ms-b")!);
  const camera = new THREE.PerspectiveCamera(30, 1, 0.01, 200);
  camera.position.set(0.9, 0.4, 8.6);
  // Left drag orbits, right or middle drag pans, the wheel zooms towards the pointer.
  // Both views share one camera, so their controls share one target too.
  const setup = (el: HTMLElement) => {
    const c = new OrbitControls(camera, el);
    c.enableDamping = true;
    c.zoomToCursor = true;
    c.screenSpacePanning = true;
    c.minDistance = 0.15;
    c.maxDistance = 40;
    c.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
    return c;
  };
  const controls = setup(vB.renderer.domElement);
  const controlsA = setup(vA.renderer.domElement);
  const home = { pos: camera.position.clone(), target: controls.target.clone() };
  let syncing = false;
  const sync = (from: OrbitControls, to: OrbitControls) => () => {
    if (syncing) return;
    syncing = true;
    to.target.copy(from.target);
    syncing = false;
  };
  controls.addEventListener("change", sync(controls, controlsA));
  controlsA.addEventListener("change", sync(controlsA, controls));
  // Grabbing the model stops the turntable, so it stays where you put it.
  const stopSpin = () => {
    const spin = body.querySelector<HTMLInputElement>("#ms-spin");
    if (spin?.checked) spin.checked = false;
  };
  controls.addEventListener("start", stopSpin);
  controlsA.addEventListener("start", stopSpin);
  const resetView = () => {
    camera.position.copy(home.pos);
    controls.target.copy(home.target);
    controlsA.target.copy(home.target);
    groupA.rotation.y = groupB.rotation.y = 0;
    controls.update();
    controlsA.update();
  };
  for (const v of [vA, vB]) v.renderer.domElement.addEventListener("dblclick", resetView);
  for (const v of [vA, vB]) v.renderer.domElement.addEventListener("contextmenu", (e) => e.preventDefault());

  const clay = (color: number | THREE.Color) => new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.05 });
  const mats = {
    clay: [clay(0xb9b2a8), clay(0xc9c1b6)],
    normals: [new THREE.MeshNormalMaterial(), new THREE.MeshNormalMaterial()],
    faces: [faceMaterial(), faceMaterial()],
    checker: [checkerMaterial(), checkerMaterial()],
  } as Record<string, THREE.Material[]>;
  const meshA = new THREE.Mesh(gA, mats.clay[0]);
  const meshB = new THREE.Mesh(gB, mats.clay[1]);
  const nlA = normalLines(gA), nlB = normalLines(gB);
  const heat = new THREE.Mesh(gHeat, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6 }));
  const ghost = new THREE.Mesh(gA, new THREE.MeshBasicMaterial({ color: accent, wireframe: true, transparent: true, opacity: 0.18 }));
  const groupA = new THREE.Group(), groupB = new THREE.Group();
  groupA.add(meshA, nlA);
  groupB.add(meshB, heat, ghost, nlB);
  vA.scene.add(groupA);
  vB.scene.add(groupB);

  const stage = body.querySelector<HTMLElement>("#ms-stage")!;
  const uvView = R ? realUvCompare(body, gA, gB, !!input.single) : uvCompare(body, input.seed);
  let mode = "side", shade = "clay", ramp = getRamp(), thr = 0;
  const ensureMat = (s: string) => {
    if (mats[s] || !s.startsWith("mc:")) return;
    const m = new THREE.MeshMatcapMaterial({ matcap: matcapTexture(s.slice(3)) });
    mats[s] = [m, m.clone()];
  };
  const fmtDist = (d: number) => (R ? `${Number((d / kScale).toPrecision(3))} units` : `${(d * 180).toFixed(1)} mm`);
  const repaintHeat = () => {
    const above = paint(ramp, thr);
    body.querySelector<HTMLElement>("#ms-lg-bar")!.style.background = rampCss(ramp);
    body.querySelector("#ms-lg-lo")!.textContent = thr > 0 ? `Under ${fmtDist(thr * maxD)}` : "No change";
    body.querySelector("#ms-lg-hi")!.textContent = fmtDist(maxD);
    body.querySelector("#ms-thr-v")!.textContent = thr > 0 ? fmtDist(thr * maxD) : "Off";
    if (mode === "heat") {
      body.querySelector("#ms-hint")!.textContent = `${num(above)} of ${num(pa.count)} points moved more than ${thr > 0 ? fmtDist(thr * maxD) : "a hair"}`;
    }
  };
  const apply = () => {
    const wire = body.querySelector<HTMLInputElement>("#ms-wire")!.checked;
    ensureMat(shade);
    meshA.material = mats[shade][0];
    meshB.material = mats[shade][1];
    nlA.visible = nlB.visible = body.querySelector<HTMLInputElement>("#ms-nlines")!.checked && mode !== "heat";
    const uv = mode === "uv";
    stage.hidden = uv;
    body.querySelector<HTMLElement>("#uv-stage")!.hidden = !uv;
    body.querySelector<HTMLElement>("#uv-mode")!.hidden = !uv;
    body.querySelector<HTMLElement>("#uv-set")!.hidden = !uv || !!R;
    body.querySelectorAll<HTMLElement>(".ms-3d").forEach((x) => (x.hidden = uv));
    body.querySelector<HTMLElement>("#ms-hint")!.textContent = uv
      ? R
        ? "Every triangle drawn in UV space. Overlay puts both versions on top of each other."
        : "Red outlines are islands that moved or changed. Hatched red is overlapping UVs."
      : HINT_3D;
    if (uv) uvView.draw();
    body.querySelectorAll<HTMLElement>(".ms-heat-only").forEach((x) => (x.hidden = mode !== "heat"));
    if (mode === "heat") repaintHeat();
    stage.classList.toggle("is-single", mode !== "side" || !!input.single);
    meshB.visible = mode !== "heat";
    heat.visible = mode === "heat";
    ghost.visible = mode === "ghost";
    [meshA, meshB, heat].forEach((m) => ((m.material as THREE.MeshStandardMaterial).wireframe = wire));
    body.querySelector<HTMLElement>("#ms-faces-key")!.hidden = shade !== "faces" || mode === "heat" || mode === "uv";
    body.querySelector<HTMLElement>("#ms-legend")!.hidden = mode !== "heat";
    body.querySelector<HTMLElement>("#ms-b .tx-tag")!.textContent =
      mode === "side" ? "After" : mode === "ghost" ? "After, with Before as a ghost" : "After, coloured by how far each point moved";
    resize();
  };
  body.querySelector("#ms-mode")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-mode]");
    if (!b) return;
    mode = b.dataset.mode!;
    body.querySelectorAll("#ms-mode .chip").forEach((x) => x.classList.toggle("is-on", x === b));
    apply();
  });
  body.querySelector("#ms-wire")!.addEventListener("change", apply);
  body.querySelector("#ms-nlines")!.addEventListener("change", apply);
  body.querySelector("#ms-shade")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-shade]");
    if (!b) return;
    shade = b.dataset.shade!;
    body.querySelectorAll("#ms-shade .chip").forEach((x) => x.classList.toggle("is-on", x === b));
    body.querySelectorAll("#ms-matcaps .mc-sw").forEach((x) => x.classList.remove("is-on"));
    apply();
  });
  body.querySelector("#ms-matcaps")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-mc]");
    if (!b) return;
    shade = "mc:" + b.dataset.mc!;
    body.querySelectorAll("#ms-shade .chip").forEach((x) => x.classList.remove("is-on"));
    body.querySelectorAll("#ms-matcaps .mc-sw").forEach((x) => x.classList.toggle("is-on", x === b));
    apply();
  });
  body.querySelector("#ms-ramp")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-ramp]");
    if (!b) return;
    ramp = b.dataset.ramp!;
    setRamp(ramp);
    body.querySelectorAll("#ms-ramp .chip").forEach((x) => x.classList.toggle("is-on", x === b));
    repaintHeat();
  });
  body.querySelector<HTMLInputElement>("#ms-thr")!.addEventListener("input", (e) => {
    thr = Number((e.target as HTMLInputElement).value) / 100;
    repaintHeat();
  });
  if (input.single) body.querySelector("#ms-mode [data-mode=side]")!.textContent = "3D view";
  body.querySelector("#ms-reset")!.addEventListener("click", () => resetView());
  body.querySelector(".cmp-aside")!.insertAdjacentHTML("beforeend", texList(input));
  body.querySelectorAll<HTMLElement>("[data-tex]").forEach((b) => (b.onclick = () => input.openFile?.(b.dataset.tex!)));

  const resize = () => {
    for (const v of [vA, vB]) {
      const r = v.el.getBoundingClientRect();
      if (!r.width) continue;
      v.renderer.setSize(r.width, r.height, false);
      v.renderer.domElement.style.width = "100%";
      v.renderer.domElement.style.height = "100%";
    }
    const r = vB.el.getBoundingClientRect();
    camera.aspect = r.width / Math.max(1, r.height);
    camera.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(stage);

  let raf = 0;
  const tick = () => {
    raf = requestAnimationFrame(tick);
    if (body.querySelector<HTMLInputElement>("#ms-spin")?.checked) {
      groupA.rotation.y += 0.004;
      groupB.rotation.y = groupA.rotation.y;
    }
    controls.update();
    controlsA.update();
    if (mode === "uv") return;
    if (mode === "side") vA.renderer.render(vA.scene, camera);
    vB.renderer.render(vB.scene, camera);
  };
  apply();
  tick();

  cleanup = () => {
    cancelAnimationFrame(raf);
    ro.disconnect();
    controls.dispose();
    controlsA.dispose();
    for (const v of [vA, vB]) v.renderer.dispose();
    [gA, gB, gHeat].forEach((g) => g.dispose());
    Object.values(mats).flat().forEach((m) => m.dispose());
  };
}

function realMeshAside(R: { a: RealMesh; b: RealMesh }, sa: THREE.Vector3, sb: THREE.Vector3, sameTopo: boolean, moved: number, input: CompareInput) {
  const fa = new Map(R.a.facts), fb = new Map(R.b.facts);
  const val = (v: string | undefined) => {
    if (v === undefined) return "none";
    const n = Number(v.replace(/,/g, ""));
    return Number.isFinite(n) && /^[\d,.]+$/.test(v) ? n : v;
  };
  const keys = ["Triangles", "Vertices", "Objects", "UV sets", "Materials", "Bones", "Animation"].filter((k) => fa.has(k) || fb.has(k));
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const ta = Number((fa.get("Triangles") || "0").replace(/,/g, "")), tb = Number((fb.get("Triangles") || "0").replace(/,/g, ""));
  const callout = sameTopo
    ? moved
      ? `<b>${num(moved)}</b> vertices moved<span>same topology</span>`
      : `<b>No shape change</b><span>same topology, every vertex in place</span>`
    : `<b>${tb >= ta ? "+" : ""}${num(tb - ta)}</b> triangles<span>topology changed, so the heatmap is off</span>`;
  return `<div class="cmp-callout">${callout}</div>
    ${statsTable("Geometry", keys.map((k) => ({ k, a: val(fa.get(k)), b: val(fb.get(k)), better: k === "Triangles" ? ("lower" as const) : undefined })))}
    ${statsTable("Size (model units)", [
      { k: "Bounds W", a: r1(sa.x), b: r1(sb.x) },
      { k: "Bounds H", a: r1(sa.y), b: r1(sb.y) },
      { k: "Bounds D", a: r1(sa.z), b: r1(sb.z) },
      { k: "File size", a: r1(input.a.size / 1024 ** 2), b: r1(input.b.size / 1024 ** 2), unit: " MB", better: "lower" },
    ])}`;
}

/** UVs of the real files: every triangle drawn in UV space, side by side or on top of each other. */
function realUvCompare(body: HTMLElement, gA: THREE.BufferGeometry, gB: THREE.BufferGeometry, single = false) {
  let mode = "side";
  const stage = body.querySelector<HTMLElement>("#uv-stage")!;
  const paint = (c: HTMLCanvasElement, g: THREE.BufferGeometry, color: string, clear = true) => {
    const x = c.getContext("2d")!;
    const S = c.width;
    if (clear) {
      x.fillStyle = "#141414";
      x.fillRect(0, 0, S, S);
      x.strokeStyle = "rgba(255,255,255,.08)";
      for (let i = 1; i < 8; i++) {
        x.beginPath(); x.moveTo((i * S) / 8, 0); x.lineTo((i * S) / 8, S); x.moveTo(0, (i * S) / 8); x.lineTo(S, (i * S) / 8); x.stroke();
      }
    }
    const uv = g.attributes.uv as THREE.BufferAttribute | undefined;
    if (!uv) {
      if (clear) {
        x.fillStyle = "#8a8a8a"; x.font = "600 34px Mona Sans, sans-serif"; x.textAlign = "center";
        x.fillText("No UVs in this version", S / 2, S / 2);
      }
      return;
    }
    const idx = g.index!.array;
    const step = Math.max(1, Math.floor(idx.length / 3 / 300000)) * 3; // draw at most ~300k triangles
    x.strokeStyle = color;
    x.lineWidth = 1;
    x.beginPath();
    for (let i = 0; i + 2 < idx.length; i += step) {
      const a = idx[i], b = idx[i + 1], cc = idx[i + 2];
      x.moveTo(uv.getX(a) * S, (1 - uv.getY(a)) * S);
      x.lineTo(uv.getX(b) * S, (1 - uv.getY(b)) * S);
      x.lineTo(uv.getX(cc) * S, (1 - uv.getY(cc)) * S);
      x.closePath();
    }
    x.stroke();
  };
  const canvas = (tag: string) => {
    const f = document.createElement("div");
    f.className = "tx-frame uv-frame";
    const c = document.createElement("canvas");
    c.width = c.height = 1024;
    f.append(c);
    f.insertAdjacentHTML("beforeend", `<span class="tx-tag">${tag}</span>`);
    stage.append(f);
    return c;
  };
  const draw = () => {
    stage.innerHTML = "";
    stage.className = "uv-stage tx-stage tx-stage--" + (mode === "overlay" ? "diff" : "side");
    if (mode === "overlay") {
      const c = canvas("Before in grey, After in red");
      paint(c, gA, "rgba(170,170,170,.55)");
      paint(c, gB, "rgba(246,48,73,.75)", false);
      return;
    }
    if (single) {
      stage.className = "uv-stage tx-stage tx-stage--diff";
      paint(canvas("UV layout"), gB, "rgba(210,210,210,.7)");
      return;
    }
    paint(canvas("Before"), gA, "rgba(210,210,210,.7)");
    paint(canvas("After"), gB, "rgba(210,210,210,.7)");
  };
  body.querySelector("#uv-mode")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-uv]");
    if (!b) return;
    mode = b.dataset.uv === "checker" ? "side" : b.dataset.uv!;
    body.querySelectorAll("#uv-mode .chip").forEach((x) => x.classList.toggle("is-on", x === b));
    draw();
  });
  body.querySelector<HTMLElement>('#uv-mode [data-uv="checker"]')?.remove();
  return { draw };
}

// ---------------------------------------------------------------- UV layouts

interface Island { x: number; y: number; w: number; h: number; cols: number; rows: number; bend: number; tag?: "moved" | "new" | "overlap" }

function uvLayouts(seed: number) {
  const r = rng(seed + 11);
  // Shelf-pack a set of islands into 0..1 with a small margin, like an unwrap of a bust.
  const sizes = [
    [0.42, 0.36], [0.3, 0.34], [0.24, 0.22], [0.22, 0.2], [0.2, 0.14], [0.16, 0.18], [0.14, 0.12],
    [0.12, 0.1], [0.1, 0.12], [0.1, 0.08], [0.08, 0.08], [0.07, 0.06], [0.06, 0.06], [0.05, 0.04],
  ];
  const A: Island[] = [];
  let x = 0.02, y = 0.02, shelf = 0;
  for (const [w, h] of sizes) {
    if (x + w > 0.98) { x = 0.02; y += shelf + 0.02; shelf = 0; }
    A.push({ x, y, w, h, cols: Math.max(3, Math.round(w * 40)), rows: Math.max(3, Math.round(h * 40)), bend: (r() - 0.5) * 0.04 });
    x += w + 0.02;
    shelf = Math.max(shelf, h);
  }
  // Before: two islands overlap. After: they were fixed and one island was scaled up and re-packed.
  A[8] = { ...A[8], x: A[7].x + A[7].w * 0.5, tag: "overlap" };
  A[7] = { ...A[7], tag: "overlap" };
  const B: Island[] = A.map((i) => ({ ...i, tag: undefined }));
  B[8] = { ...B[8], x: 0.02, y: 0.86, tag: "moved" };
  B[10] = { ...B[10], x: 0.5, y: 0.84, w: B[10].w * 1.6, h: B[10].h * 1.6, tag: "moved" };
  B.push({ x: 0.3, y: 0.88, w: 0.1, h: 0.08, cols: 4, rows: 3, bend: 0, tag: "new" });
  // Lightmap set only exists after: evenly packed, no overlaps.
  const L: Island[] = A.map((i, k) => ({ ...i, tag: undefined, x: 0.03 + (k % 4) * 0.24, y: 0.03 + Math.floor(k / 4) * 0.24, w: 0.2, h: 0.2 * (i.h / i.w > 1.4 ? 1 : i.h / i.w) }));
  const used = (is: Island[]) => Math.round(is.reduce((s, i) => s + i.w * i.h, 0) * 1000) / 10;
  return { A, B, L, used };
}

function drawIslands(c: HTMLCanvasElement, islands: Island[], o: { color: string; alpha: number; checker?: boolean; highlight?: boolean; clear?: boolean }) {
  const g = c.getContext("2d")!;
  const S = c.width;
  if (o.clear !== false) {
    g.fillStyle = "#141414";
    g.fillRect(0, 0, S, S);
    g.strokeStyle = "rgba(255,255,255,.06)";
    g.lineWidth = 1;
    for (let k = 1; k < 8; k++) {
      g.beginPath(); g.moveTo((k * S) / 8, 0); g.lineTo((k * S) / 8, S); g.moveTo(0, (k * S) / 8); g.lineTo(S, (k * S) / 8); g.stroke();
    }
    g.strokeStyle = "rgba(255,255,255,.25)";
    g.strokeRect(0.5, 0.5, S - 1, S - 1);
  }
  for (const i of islands) {
    const P = (u: number, v: number): [number, number] => {
      const px = i.x + u * i.w + Math.sin(v * Math.PI) * i.bend;
      const py = i.y + v * i.h + Math.sin(u * Math.PI) * i.bend * 0.6;
      return [px * S, (1 - py) * S];
    };
    // fill
    g.beginPath();
    for (let k = 0; k <= 20; k++) g.lineTo(...P(k / 20, 0));
    for (let k = 0; k <= 20; k++) g.lineTo(...P(1, k / 20));
    for (let k = 20; k >= 0; k--) g.lineTo(...P(k / 20, 1));
    for (let k = 20; k >= 0; k--) g.lineTo(...P(0, k / 20));
    g.closePath();
    if (o.checker) {
      const pat = document.createElement("canvas");
      pat.width = pat.height = 16;
      const pg = pat.getContext("2d")!;
      pg.fillStyle = "#d9d9d9"; pg.fillRect(0, 0, 16, 16);
      pg.fillStyle = "#3a3a3a"; pg.fillRect(0, 0, 8, 8); pg.fillRect(8, 8, 8, 8);
      // Density follows island scale, so stretched or shrunk islands show bigger or smaller squares.
      const p = g.createPattern(pat, "repeat")!;
      const sc = (i.w * 40) / i.cols;
      p.setTransform(new DOMMatrix().scale(sc, sc));
      g.fillStyle = p;
      g.fill();
    } else {
      g.fillStyle = o.highlight && i.tag === "overlap" ? "rgba(246,48,73,.35)" : o.highlight && i.tag ? "rgba(246,48,73,.16)" : `rgba(${o.color},${o.alpha * 0.25})`;
      g.fill();
    }
    // edge grid
    g.strokeStyle = o.checker ? "rgba(0,0,0,.35)" : `rgba(${o.color},${o.alpha})`;
    g.lineWidth = 1;
    g.beginPath();
    for (let a = 0; a <= i.cols; a++) for (let k = 0; k <= 10; k++) (k ? g.lineTo : g.moveTo).call(g, ...P(a / i.cols, k / 10));
    for (let b = 0; b <= i.rows; b++) for (let k = 0; k <= 10; k++) (k ? g.lineTo : g.moveTo).call(g, ...P(k / 10, b / i.rows));
    g.stroke();
    if (o.highlight && i.tag) {
      g.strokeStyle = "#f63049";
      g.lineWidth = 2;
      const [x0, y0] = P(0, 1), [x1, y1] = P(1, 0);
      g.strokeRect(x0 - 3, y0 - 3, x1 - x0 + 6, y1 - y0 + 6);
      g.fillStyle = "#f63049";
      g.font = "600 11px Mona Sans, sans-serif";
      g.fillText(i.tag === "overlap" ? "overlap" : i.tag, x0, y0 - 6);
    }
  }
}

function uvCompare(body: HTMLElement, seed: number) {
  const { A, B, L, used } = uvLayouts(seed);
  let mode = "side", set = 0;
  const stage = body.querySelector<HTMLElement>("#uv-stage")!;
  const canvas = (tag: string) => {
    const f = document.createElement("div");
    f.className = "tx-frame uv-frame";
    const c = document.createElement("canvas");
    c.width = c.height = 1024;
    f.append(c);
    f.insertAdjacentHTML("beforeend", `<span class="tx-tag">${tag}</span>`);
    stage.append(f);
    return c;
  };
  const draw = () => {
    stage.innerHTML = "";
    stage.className = "uv-stage tx-stage tx-stage--" + (mode === "overlay" ? "diff" : "side");
    if (set === 1) {
      const a = canvas("Before: no UV1");
      const g = a.getContext("2d")!;
      drawIslands(a, [], { color: "200,200,200", alpha: 0.8 });
      g.fillStyle = "#8a8a8a"; g.font = "600 34px Mona Sans, sans-serif"; g.textAlign = "center";
      g.fillText("This UV set did not exist", 512, 512);
      drawIslands(canvas(`After: ${used(L)}% of the space used`), L, { color: "90,169,240", alpha: 0.9, checker: mode === "checker", highlight: false });
      return;
    }
    if (mode === "overlay") {
      const c = canvas("Before in grey, After in red");
      drawIslands(c, A, { color: "170,170,170", alpha: 0.7 });
      drawIslands(c, B, { color: "246,48,73", alpha: 0.9, clear: false });
      return;
    }
    drawIslands(canvas(`Before: ${used(A)}% used`), A, { color: "200,200,200", alpha: 0.8, checker: mode === "checker", highlight: mode !== "checker" });
    drawIslands(canvas(`After: ${used(B)}% used`), B, { color: "200,200,200", alpha: 0.8, checker: mode === "checker", highlight: mode !== "checker" });
  };
  body.querySelector("#uv-mode")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-uv]");
    if (!b) return;
    mode = b.dataset.uv!;
    body.querySelectorAll("#uv-mode .chip").forEach((x) => x.classList.toggle("is-on", x === b));
    draw();
  });
  body.querySelector("#uv-set")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-set]");
    if (!b) return;
    set = Number(b.dataset.set);
    body.querySelectorAll("#uv-set .chip").forEach((x) => x.classList.toggle("is-on", x === b));
    draw();
  });
  return { draw };
}

// ---------------------------------------------------------------- animations

function animCompare(body: HTMLElement, input: CompareInput) {
  const r = rng(input.seed);
  const FA: number = 120, FB: number = 135; // frames before and after (30 fps)
  const bones = ["root", "pelvis", "spine_01", "spine_02", "chest", "neck", "head", "jaw", "eye_L", "eye_R", "clavicle_L", "upperarm_L", "clavicle_R", "upperarm_R"];
  type Lane = { bone: string; a: number[]; b: number[]; state: "same" | "changed" | "added" };
  const lanes: Lane[] = bones.map((bone, i) => {
    const step = 6 + ((r() * 10) | 0);
    const a = i === 0 ? [0, FA] : Array.from({ length: Math.floor(FA / step) + 1 }, (_, k) => Math.min(FA, k * step));
    let b = a.map((f) => Math.round((f * FB) / FA));
    let state: Lane["state"] = "same";
    if (bone === "head" || bone === "neck") { b = [...b, 64, 71, 78].sort((x, y) => x - y); state = "changed"; }
    if (bone === "jaw") { b = [0, 18, 24, 30, 90, 96, FB]; state = "changed"; }
    if (bone === "eye_L" || bone === "eye_R") { b = [0, 40, 42, 44, 100, 102, 104, FB]; state = a.length ? "changed" : "added"; }
    return { bone, a, b, state };
  });
  const keysA = lanes.reduce((s, l) => s + l.a.length, 0), keysB = lanes.reduce((s, l) => s + l.b.length, 0);

  // A rotation curve for the selected bone, before and after.
  const curve = (bone: string, frames: number, edited: boolean) => {
    const pts: [number, number][] = [];
    const seed = bone.length * 13;
    for (let f = 0; f <= frames; f++) {
      const t = f / frames;
      let v = Math.sin(t * Math.PI * 2 + seed) * 12 + Math.sin(t * Math.PI * 6 + seed) * 3;
      if (edited && (bone === "head" || bone === "neck")) v += Math.exp(-((t - 0.52) ** 2) / 0.004) * 14;
      if (edited && bone === "jaw") v = Math.max(0, Math.sin(t * Math.PI * 4)) * 18;
      pts.push([f, v]);
    }
    return pts;
  };

  body.innerHTML = `
    <div class="cmp-main">
      <div class="cmp-toolbar">
        <div class="seg"><button class="chip is-on">idle_breathe</button></div>
        <span class="cmp-hint">Grey diamonds are keys before, red are keys after. Edited bones are tagged. Click a bone to see its curve.</span>
      </div>
      <div class="an-wrap">
        <div class="an-ruler"><span></span><div class="an-scale">${Array.from({ length: 10 }, (_, i) => `<i style="left:${(i * 15 / FB) * 100}%">${i * 15}</i>`).join("")}</div></div>
        <div class="an-lanes">${lanes
          .map(
            (l, i) => `<button class="an-lane ${l.state !== "same" ? "is-" + l.state : ""} ${i === 6 ? "is-on" : ""}" data-bone="${l.bone}">
              <span class="an-bone">${l.bone}${l.state === "changed" ? ' <span class="tag tag--warn">changed</span>' : ""}</span>
              <span class="an-track">
                <span class="an-range" style="width:${(FA / FB) * 100}%"></span>
                ${l.a.map((f) => `<i class="k k--a" style="left:${(f / FB) * 100}%"></i>`).join("")}
                ${l.b.map((f) => `<i class="k k--b" style="left:${(f / FB) * 100}%"></i>`).join("")}
              </span>
            </button>`,
          )
          .join("")}</div>
        <div class="an-curve"><div class="an-curve__head"><b id="an-bone">head</b> rotation X, degrees</div><svg id="an-svg" viewBox="0 0 1000 220" preserveAspectRatio="none"></svg>
          <div class="legend"><span><i class="sw sw--a"></i>Before</span><span><i class="sw sw--b"></i>After</span></div></div>
      </div>
    </div>
    <aside class="cmp-aside">
      <div class="cmp-callout"><b>${lanes.filter((l) => l.state !== "same").length} of ${lanes.length}</b> bones edited<span>new keys on head, jaw and eyes. The whole clip was stretched 0.5 s longer.</span></div>
      ${statsTable("Clip", [
        { k: "Clips", a: 1, b: 1 },
        { k: "Frame rate", a: "30 fps", b: "30 fps" },
        { k: "Frames", a: FA, b: FB },
        { k: "Duration", a: FA / 30, b: FB / 30, unit: " s" },
        { k: "Root motion", a: "No", b: "No" },
        { k: "Loops cleanly", a: "Yes", b: "Yes", note: "First and last frame match" },
      ])}
      ${statsTable("Rig", [
        { k: "Bones", a: 64, b: 64 },
        { k: "Animated bones", a: 31, b: 33 },
        { k: "Keyframes", a: keysA * 9, b: keysA * 9 + Math.max(0, keysB - keysA) * 9 + 54 },
        { k: "Blend shapes", a: 12, b: 14 },
        { k: "Curve channels", a: 279, b: 297 },
      ])}
      ${statsTable("Mesh", [
        { k: "Skinned vertices", a: 48210, b: 48210 },
        { k: "Max influences", a: 4, b: 4 },
        { k: "File size", a: Math.round(input.a.size / 1024 ** 2), b: Math.round(input.b.size / 1024 ** 2), unit: " MB", better: "lower" },
      ])}
    </aside>`;

  const svg = body.querySelector<SVGSVGElement>("#an-svg")!;
  const drawCurve = (bone: string) => {
    body.querySelector("#an-bone")!.textContent = bone;
    const a = curve(bone, FA, false), b = curve(bone, FB, true);
    const all = [...a, ...b].map((p) => p[1]);
    const lo = Math.min(...all) - 2, hi = Math.max(...all) + 2;
    const path = (pts: [number, number][]) =>
      pts.map(([f, v], i) => `${i ? "L" : "M"}${((f / FB) * 1000).toFixed(1)},${(210 - ((v - lo) / (hi - lo)) * 200).toFixed(1)}`).join("");
    svg.innerHTML = `
      <line x1="0" x2="1000" y1="${210 - ((0 - lo) / (hi - lo)) * 200}" y2="${210 - ((0 - lo) / (hi - lo)) * 200}" class="an-zero"/>
      <path d="${path(a)}" class="an-a"/><path d="${path(b)}" class="an-b"/>`;
  };
  body.querySelector(".an-lanes")!.addEventListener("click", (e) => {
    const l = (e.target as HTMLElement).closest<HTMLElement>("[data-bone]");
    if (!l) return;
    body.querySelectorAll(".an-lane").forEach((x) => x.classList.toggle("is-on", x === l));
    drawCurve(l.dataset.bone!);
  });
  drawCurve("head");
}
