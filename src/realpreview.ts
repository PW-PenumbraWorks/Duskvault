// Hover previews of the real files on disk: meshes (FBX, OBJ, glTF) and textures.
// Files are read through Tauri's asset protocol, which only allows the tracked project folders.
//
// Small meshes load right away and play their animation. Big ones load on a background worker,
// so the window never freezes; the result (a picture and the stats) is kept, so every later
// hover is instant.
import * as THREE from "three";
import { convertFileSrc } from "@tauri-apps/api/core";

export type Fact = [string, string];
export interface Preview {
  media: HTMLElement;
  facts: Fact[];
}

const QUICK_MESH = 30 * 1024 ** 2; // up to this: load at once, with animation
const MAX_MESH = 1.5 * 1024 ** 3; // past this: no preview
const QUICK_TEX = 40 * 1024 ** 2;
const MAX_TEX = 1024 ** 3;
const num = (n: number) => n.toLocaleString("en-GB");

/** What the hover card says while a preview is coming. */
export function loadingText(kind: string, size: number) {
  const big = kind === "texture" ? size > QUICK_TEX : size > QUICK_MESH;
  return big ? "Big file, loading in the background. You can keep working; it will be ready when you hover again." : "";
}

function note(text: string): HTMLElement {
  const d = document.createElement("div");
  d.className = "hp__note";
  d.textContent = text;
  return d;
}

// ---------- remembered previews (IndexedDB) ----------

interface Saved {
  thumb: string;
  facts: Fact[];
}
const db = new Promise<IDBDatabase | null>((res) => {
  try {
    const r = indexedDB.open("duskvault-previews", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("p");
    r.onsuccess = () => res(r.result);
    r.onerror = () => res(null);
  } catch {
    res(null);
  }
});
async function getSaved(key: string): Promise<Saved | undefined> {
  const d = await db;
  if (!d) return;
  return new Promise((res) => {
    const q = d.transaction("p").objectStore("p").get(key);
    q.onsuccess = () => res(q.result);
    q.onerror = () => res(undefined);
  });
}
async function save(key: string, v: Saved) {
  const d = await db;
  if (d) d.transaction("p", "readwrite").objectStore("p").put(v, key);
}
function img(src: string) {
  const i = document.createElement("img");
  i.src = src;
  return i;
}

// ---------- background worker ----------

let worker: Worker | null = null;
let seq = 0;
const waiting = new Map<number, (r: any) => void>();
const inFlight = new Map<string, Promise<any>>();
export function work(kind: "mesh" | "texture", url: string, ext: string, max?: number): Promise<any> {
  if (!worker) {
    worker = new Worker(new URL("./meshworker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e) => {
      waiting.get(e.data.id)?.(e.data);
      waiting.delete(e.data.id);
    };
  }
  const id = ++seq;
  return new Promise((res) => {
    waiting.set(id, res);
    worker!.postMessage({ id, url, ext, kind, max });
  });
}

// ---------- textures ----------

function canvasFrom(w: number, h: number, draw: (ctx: CanvasRenderingContext2D, cw: number, ch: number) => void) {
  const c = document.createElement("canvas");
  const s = Math.min(1, 480 / Math.max(w, h));
  c.width = Math.max(1, Math.round(w * s));
  c.height = Math.max(1, Math.round(h * s));
  draw(c.getContext("2d")!, c.width, c.height);
  return c;
}

async function texturePreview(key: string, url: string, ext: string, size: number): Promise<Preview> {
  if (size > MAX_TEX) return { media: note("Too big to preview"), facts: [] };
  let c: HTMLCanvasElement;
  let facts: Fact[];
  if (["png", "jpg", "jpeg", "webp", "bmp", "gif"].includes(ext)) {
    const im = new Image();
    im.src = url;
    await im.decode(); // decoded off the main thread
    c = canvasFrom(im.naturalWidth, im.naturalHeight, (ctx, w, h) => ctx.drawImage(im, 0, 0, w, h));
    facts = [["Resolution", `${num(im.naturalWidth)} × ${num(im.naturalHeight)}`], ["Format", ext.toUpperCase()]];
  } else if (ext === "tga" || ext === "exr") {
    const r = await work("texture", url, ext);
    if (!r.ok) throw new Error(r.error);
    c = document.createElement("canvas");
    c.width = r.w;
    c.height = r.h;
    c.getContext("2d")!.putImageData(new ImageData(r.rgba, r.w, r.h), 0, 0);
    facts = r.facts;
  } else return { media: note(`No preview for .${ext} files yet`), facts: [["Format", ext.toUpperCase()]] };
  save(key, { thumb: c.toDataURL("image/webp", 0.85), facts });
  return { media: c, facts };
}

// ---------- meshes ----------

type View = { renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera; holder: THREE.Group; raf: number; mixer?: THREE.AnimationMixer };
let view: View | null = null; // the one in the hover card
let shot: View | null = null; // off screen, for remembered pictures
const cache = new Map<string, { obj: THREE.Object3D; facts: Fact[]; clips: THREE.AnimationClip[] }>();
const clay = new THREE.MeshStandardMaterial({ color: 0xc9c1b6, roughness: 0.55, side: THREE.DoubleSide });

function makeView(): View {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  renderer.setSize(240, 240);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x222233, 1.1));
  const key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(2, 3, 4);
  scene.add(key);
  const camera = new THREE.PerspectiveCamera(30, 1, 0.01, 1000);
  const holder = new THREE.Group();
  scene.add(holder);
  return { renderer, scene, camera, holder, raf: 0 };
}
const viewer = () => (view ??= makeView());

/** A still picture of a model, taken off screen so the card's viewer is never disturbed. */
function picture(obj: THREE.Object3D) {
  const v = (shot ??= makeView());
  v.holder.clear();
  v.holder.add(obj);
  v.holder.rotation.y = 0.5;
  v.camera.position.set(0.4, 0.6, 5.2);
  v.camera.lookAt(0, 0, 0);
  v.renderer.render(v.scene, v.camera);
  const url = v.renderer.domElement.toDataURL("image/webp", 0.85);
  v.holder.clear();
  return url;
}

/** Centres a model and scales it to a unit size so anything fits the view. */
function fit(root: THREE.Object3D) {
  const box = new THREE.Box3().setFromObject(root);
  const s = box.getSize(new THREE.Vector3());
  const c = box.getCenter(new THREE.Vector3());
  const pivot = new THREE.Group();
  root.position.sub(c);
  pivot.add(root);
  pivot.scale.setScalar(2 / Math.max(s.x, s.y, s.z, 1e-6));
  return pivot;
}

function factsOf(root: THREE.Object3D, clips: THREE.AnimationClip[]): Fact[] {
  let tris = 0, verts = 0, uvs = 0, objects = 0;
  const mats = new Set<string>();
  const bones = new Set<string>();
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if ((o as THREE.Bone).isBone) bones.add(o.uuid);
    if (!m.isMesh || !m.geometry) return;
    const g = m.geometry as THREE.BufferGeometry;
    const pos = g.attributes.position;
    if (!pos) return;
    objects++;
    verts += pos.count;
    tris += g.index ? g.index.count / 3 : pos.count / 3;
    uvs = Math.max(uvs, Object.keys(g.attributes).filter((k) => /^uv\d*$/.test(k)).length);
    (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => x && mats.add(x.name || x.uuid));
  });
  const f: Fact[] = [["Triangles", num(Math.round(tris))], ["Vertices", num(verts)], ["Objects", num(objects)], ["UV sets", String(uvs)], ["Materials", num(mats.size)]];
  if (bones.size) f.push(["Bones", num(bones.size)]);
  if (clips.length) f.push(["Animation", `${clips[0].name || "clip"}, ${clips[0].duration.toFixed(1)} s${clips.length > 1 ? ` (+${clips.length - 1} more)` : ""}`]);
  return f;
}

async function loadQuick(url: string, ext: string) {
  let root: THREE.Object3D;
  let clips: THREE.AnimationClip[] = [];
  if (ext === "fbx") {
    const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
    root = await new FBXLoader().loadAsync(url);
    clips = root.animations || [];
  } else if (ext === "obj") {
    const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
    root = await new OBJLoader().loadAsync(url);
  } else {
    const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
    const g = await new GLTFLoader().loadAsync(url);
    root = g.scene;
    clips = g.animations || [];
  }
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).material = clay;
  });
  return { obj: fit(root), facts: factsOf(root, clips), clips };
}

async function loadBig(url: string, ext: string) {
  const r = await work("mesh", url, ext);
  if (!r.ok) throw new Error(r.error);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(r.pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(r.nor, 3));
  g.setIndex(new THREE.BufferAttribute(r.idx, 1));
  return { obj: fit(new THREE.Mesh(g, clay)), facts: r.facts as Fact[], clips: [] as THREE.AnimationClip[] };
}

/** Puts a model in the card's viewer, rotating and playing its animation. */
function show(hit: { obj: THREE.Object3D; clips: THREE.AnimationClip[] }) {
  const v = viewer();
  cancelAnimationFrame(v.raf);
  v.holder.clear();
  v.holder.add(hit.obj);
  v.holder.rotation.y = 0.5;
  v.camera.position.set(0.4, 0.6, 5.2);
  v.camera.lookAt(0, 0, 0);
  v.mixer = undefined;
  if (hit.clips.length) {
    v.mixer = new THREE.AnimationMixer(hit.obj.children[0]);
    v.mixer.clipAction(hit.clips[0]).play();
  }
  const clock = new THREE.Clock();
  const tick = () => {
    v.holder.rotation.y += 0.006;
    v.mixer?.update(clock.getDelta());
    v.renderer.render(v.scene, v.camera);
    v.raf = requestAnimationFrame(tick);
  };
  tick();
}

async function meshPreview(key: string, url: string, ext: string, size: number, still: () => boolean): Promise<Preview> {
  if (size > MAX_MESH) return { media: note("Too big to preview"), facts: [] };
  if (!["fbx", "obj", "glb", "gltf"].includes(ext)) return { media: note(`No preview for .${ext} files yet`), facts: [] };
  let hit = cache.get(key);
  if (!hit) {
    // Big files: one background load per file, even if hovered again while it runs.
    let p = inFlight.get(key);
    if (!p) {
      p = (size > QUICK_MESH ? loadBig(url, ext) : loadQuick(url, ext)).finally(() => inFlight.delete(key));
      inFlight.set(key, p);
    }
    hit = await p;
    cache.set(key, hit!);
    if (cache.size > 4) cache.delete(cache.keys().next().value!);
    save(key, { thumb: picture(hit!.obj), facts: hit!.facts });
  }
  if (!still()) return { media: note(""), facts: hit!.facts };
  show(hit!);
  return { media: viewer().renderer.domElement, facts: hit!.facts };
}

/**
 * Loads a preview of the file at `fullPath`. `key` must change when the file changes.
 * `still()` says whether the card is still showing this file.
 */
export async function realPreview(fullPath: string, key: string, kind: "texture" | "mesh" | "anim", size: number, still: () => boolean): Promise<Preview> {
  const ext = fullPath.slice(fullPath.lastIndexOf(".") + 1).toLowerCase();
  const url = convertFileSrc(fullPath);
  try {
    // A remembered preview shows at once. Small meshes still load live, to spin and animate.
    const saved = await getSaved(key);
    const live = kind !== "texture" && size <= QUICK_MESH;
    if (saved && !live) return { media: img(saved.thumb), facts: saved.facts };
    return kind === "texture" ? await texturePreview(key, url, ext, size) : await meshPreview(key, url, ext, size, still);
  } catch (e) {
    return { media: note(String(e instanceof Error ? e.message : e).slice(0, 140) || "Could not read this file"), facts: [] };
  }
}

export function stopRealPreview() {
  if (view) cancelAnimationFrame(view.raf);
}
