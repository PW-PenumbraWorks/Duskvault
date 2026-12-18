// Loads two real versions of a texture or mesh for the Compare view.
// Files on this PC are read straight from the project folder; cloud versions are downloaded once
// into Duskvault's cache by the engine (fetch_version) and read from there.
import { convertFileSrc } from "@tauri-apps/api/core";
import { work } from "./realpreview";
import type { RealMesh, RealTexture } from "./compare";

const MAX_SIDE = 1024; // textures are compared at up to this size
export const MAX_COMPARE_MESH = 1.5 * 1024 ** 3;

const extOf = (p: string) => p.slice(p.lastIndexOf(".") + 1).toLowerCase();

export async function loadTexture(full: string): Promise<RealTexture> {
  const ext = extOf(full);
  const url = convertFileSrc(full);
  if (["png", "jpg", "jpeg", "webp", "bmp", "gif"].includes(ext)) {
    const im = new Image();
    im.src = url;
    await im.decode();
    const s = Math.min(1, MAX_SIDE / Math.max(im.naturalWidth, im.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(im.naturalWidth * s));
    c.height = Math.max(1, Math.round(im.naturalHeight * s));
    const g = c.getContext("2d", { willReadFrequently: true })!;
    g.drawImage(im, 0, 0, c.width, c.height);
    return { img: g.getImageData(0, 0, c.width, c.height), w: im.naturalWidth, h: im.naturalHeight, format: ext.toUpperCase() };
  }
  if (ext === "tga" || ext === "exr") {
    const r = await work("texture", url, ext, MAX_SIDE);
    if (!r.ok) throw new Error(r.error);
    return { img: new ImageData(r.rgba, r.w, r.h), w: r.fullW, h: r.fullH, format: ext === "exr" ? "EXR, 32 bit float" : "TGA" };
  }
  throw new Error(`Compare can't read .${ext} files yet. PNG, JPG, TGA and EXR work.`);
}

export async function loadMesh(full: string): Promise<RealMesh> {
  const r = await work("mesh", convertFileSrc(full), extOf(full));
  if (!r.ok) throw new Error(r.error);
  return { pos: r.pos, nor: r.nor, idx: r.idx, uv: r.hasUv ? r.uv : null, facts: r.facts };
}
