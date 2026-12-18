// Background loader for big meshes and float/TGA textures, so parsing never freezes the window.
// It sends back plain arrays (merged geometry or a small RGBA image) and the stats.
import * as THREE from "three";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { TGALoader } from "three/examples/jsm/loaders/TGALoader.js";
import { EXRLoader } from "three/examples/jsm/loaders/EXRLoader.js";

// Loaders try to fetch the textures a model points to, which needs a DOM. We only want the
// geometry, so give them a do-nothing image element.
const fakeEl = () => ({ style: {}, addEventListener() {}, removeEventListener() {}, setAttribute() {}, getContext: () => null });
(self as any).document = { createElementNS: fakeEl, createElement: fakeEl };

const num = (n: number) => n.toLocaleString("en-GB");
const MAX_TRIS = 8_000_000; // past this, the rest of the model is left out of the preview

async function mesh(buf: ArrayBuffer, ext: string) {
  let root: THREE.Object3D;
  let clips: THREE.AnimationClip[] = [];
  if (ext === "fbx") {
    const g = new FBXLoader().parse(buf, "");
    root = g;
    clips = g.animations || [];
  } else if (ext === "obj") root = new OBJLoader().parse(new TextDecoder().decode(buf));
  else {
    const g = await new GLTFLoader().parseAsync(buf, "");
    root = g.scene;
    clips = g.animations || [];
  }
  root.updateMatrixWorld(true);

  let tris = 0, verts = 0, uvs = 0, objects = 0, partial = false;
  const mats = new Set<string>();
  const bones = new Set<string>();
  const parts: { pos: Float32Array; nor: Float32Array; idx: Uint32Array; uv: Float32Array }[] = [];
  root.traverse((o) => {
    if ((o as THREE.Bone).isBone) bones.add(o.uuid);
    const m = o as THREE.Mesh;
    if (!m.isMesh || !m.geometry) return;
    const src = m.geometry as THREE.BufferGeometry;
    if (!src.attributes.position) return;
    objects++;
    const n = src.attributes.position.count;
    const t = src.index ? src.index.count / 3 : n / 3;
    verts += n;
    tris += t;
    uvs = Math.max(uvs, Object.keys(src.attributes).filter((k) => /^uv\d*$/.test(k)).length);
    (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => x && mats.add(x.name || x.uuid));
    if (tris > MAX_TRIS) {
      partial = true;
      return;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", src.attributes.position.clone());
    if (src.attributes.normal) g.setAttribute("normal", src.attributes.normal.clone());
    if (src.index) g.setIndex(src.index.clone());
    g.applyMatrix4(m.matrixWorld);
    if (!g.attributes.normal) g.computeVertexNormals();
    const p = g.attributes.position, nr = g.attributes.normal;
    const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      pos[i * 3] = p.getX(i); pos[i * 3 + 1] = p.getY(i); pos[i * 3 + 2] = p.getZ(i);
      nor[i * 3] = nr.getX(i); nor[i * 3 + 1] = nr.getY(i); nor[i * 3 + 2] = nr.getZ(i);
    }
    const idx = g.index ? Uint32Array.from(g.index.array as ArrayLike<number>) : Uint32Array.from({ length: n }, (_, i) => i);
    const uv = new Float32Array(n * 2);
    const su = src.attributes.uv;
    if (su) for (let i = 0; i < n; i++) { uv[i * 2] = su.getX(i); uv[i * 2 + 1] = su.getY(i); }
    parts.push({ pos, nor, idx, uv });
  });

  // Merge into one geometry.
  const nv = parts.reduce((s, x) => s + x.pos.length / 3, 0);
  const ni = parts.reduce((s, x) => s + x.idx.length, 0);
  const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), idx = new Uint32Array(ni), uv = new Float32Array(nv * 2);
  let ov = 0, oi = 0;
  for (const x of parts) {
    pos.set(x.pos, ov * 3);
    nor.set(x.nor, ov * 3);
    uv.set(x.uv, ov * 2);
    for (let i = 0; i < x.idx.length; i++) idx[oi + i] = x.idx[i] + ov;
    ov += x.pos.length / 3;
    oi += x.idx.length;
  }
  const facts: [string, string][] = [["Triangles", num(Math.round(tris))], ["Vertices", num(verts)], ["Objects", num(objects)], ["UV sets", String(uvs)], ["Materials", num(mats.size)]];
  if (bones.size) facts.push(["Bones", num(bones.size)]);
  if (clips.length) facts.push(["Animation", `${clips[0].name || "clip"}, ${clips[0].duration.toFixed(1)} s${clips.length > 1 ? ` (+${clips.length - 1} more)` : ""}`]);
  if (partial) facts.push(["Preview", `first ${num(MAX_TRIS)} triangles`]);
  return { facts, pos, nor, idx, uv, hasUv: uvs > 0 };
}

function texture(buf: ArrayBuffer, ext: string, max = 480) {
  let data: ArrayLike<number>, w: number, h: number, isFloat = false;
  if (ext === "tga") {
    const t = new TGALoader().parse(buf) as unknown as { data: Uint8Array; width: number; height: number };
    ({ data, width: w, height: h } = t);
  } else {
    const t = new EXRLoader().setDataType(THREE.FloatType).parse(buf) as unknown as { data: Float32Array; width: number; height: number };
    ({ data, width: w, height: h } = t);
    isFloat = true;
  }
  // Downscale to at most `max` px, flip (both loaders store bottom row first) and tone map floats.
  const s = Math.min(1, max / Math.max(w, h));
  const ow = Math.max(1, Math.round(w * s)), oh = Math.max(1, Math.round(h * s));
  const out = new Uint8ClampedArray(ow * oh * 4);
  for (let y = 0; y < oh; y++) {
    const sy = h - 1 - Math.min(h - 1, Math.floor(y / s));
    for (let x = 0; x < ow; x++) {
      const sx = Math.min(w - 1, Math.floor(x / s));
      const i = (sy * w + sx) * 4, o = (y * ow + x) * 4;
      for (let k = 0; k < 4; k++) {
        const v = data[i + k];
        out[o + k] = k === 3 ? (isFloat ? v * 255 : v) : isFloat ? Math.pow(v / (1 + v), 1 / 2.2) * 255 : v;
      }
    }
  }
  const facts: [string, string][] = [["Resolution", `${num(w)} × ${num(h)}`], ["Format", isFloat ? "EXR, 32 bit float" : "TGA"]];
  return { facts, rgba: out, w: ow, h: oh, fullW: w, fullH: h };
}

self.onmessage = async (e: MessageEvent<{ id: number; url: string; ext: string; kind: "mesh" | "texture"; max?: number }>) => {
  const { id, url, ext, kind, max } = e.data;
  try {
    const buf = await (await fetch(url)).arrayBuffer();
    if (kind === "texture") {
      const r = texture(buf, ext, max);
      (self as any).postMessage({ id, ok: true, ...r }, [r.rgba.buffer]);
    } else {
      const r = await mesh(buf, ext);
      (self as any).postMessage({ id, ok: true, ...r }, [r.pos.buffer, r.nor.buffer, r.idx.buffer, r.uv.buffer]);
    }
  } catch (err) {
    (self as any).postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
