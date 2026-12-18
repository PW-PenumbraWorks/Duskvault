// Squarified treemap, drawn with plain divs: big squares are big folders or files.
// Folders get a thin label strip and hold their children; files are filled with their type color.

export interface TNode {
  name: string;
  path: string; // unique key, "/" separated
  size: number;
  color?: string; // files only
  tip?: string; // extra tooltip line for files
  children?: TNode[];
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Builds folder nodes from "a/b/c.ext" paths. */
export function buildTree(name: string, path: string, files: { path: string; size: number; color: string; tip?: string }[]): TNode {
  const root: TNode = { name, path, size: 0, children: [] };
  for (const f of files) {
    if (f.size <= 0) continue;
    const parts = f.path.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = node.path + "/" + parts[i];
      let next = node.children!.find((c) => c.path === key && c.children);
      if (!next) {
        next = { name: parts[i], path: key, size: 0, children: [] };
        node.children!.push(next);
      }
      node = next;
    }
    node.children!.push({ name: parts[parts.length - 1], path: node.path + "/" + parts[parts.length - 1], size: f.size, color: f.color, tip: f.tip });
  }
  const total = (n: TNode): number => (n.children ? (n.size = n.children.reduce((s, c) => s + total(c), 0)) : n.size);
  total(root);
  return root;
}

export function findNode(root: TNode, path: string): TNode | null {
  if (root.path === path) return root;
  for (const c of root.children || []) if (path === c.path || path.startsWith(c.path + "/")) return findNode(c, path);
  return null;
}

function worst(areas: number[], side: number) {
  const s = areas.reduce((a, b) => a + b, 0);
  const max = Math.max(...areas);
  const min = Math.min(...areas);
  return Math.max((side * side * max) / (s * s), (s * s) / (side * side * min));
}

/** Bruls, Huizing and van Wijk's squarified layout. */
function squarify(nodes: TNode[], r: Rect): { n: TNode; r: Rect }[] {
  const out: { n: TNode; r: Rect }[] = [];
  const total = nodes.reduce((s, n) => s + n.size, 0);
  if (!total || r.w <= 0 || r.h <= 0) return out;
  const scale = (r.w * r.h) / total;
  let { x, y, w, h } = r;
  let row: TNode[] = [];
  let areas: number[] = [];
  const place = () => {
    const s = areas.reduce((a, b) => a + b, 0);
    if (w >= h) {
      const cw = s / h;
      let cy = y;
      row.forEach((n, i) => {
        const ch = areas[i] / cw;
        out.push({ n, r: { x, y: cy, w: cw, h: ch } });
        cy += ch;
      });
      x += cw;
      w -= cw;
    } else {
      const rh = s / w;
      let cx = x;
      row.forEach((n, i) => {
        const cw = areas[i] / rh;
        out.push({ n, r: { x: cx, y, w: cw, h: rh } });
        cx += cw;
      });
      y += rh;
      h -= rh;
    }
    row = [];
    areas = [];
  };
  for (const n of nodes) {
    const a = n.size * scale;
    const side = Math.min(w, h);
    if (!areas.length || worst([...areas, a], side) <= worst(areas, side)) {
      row.push(n);
      areas.push(a);
    } else {
      place();
      row.push(n);
      areas.push(a);
    }
  }
  if (row.length) place();
  return out;
}

const LABEL = 17; // folder label strip height

/**
 * Draws `root` into `el`. Every block carries data-zoom with the folder one level below
 * `root` that it belongs to, so a click can open that folder.
 */
export function drawTreemap(el: HTMLElement, root: TNode, opts: { fmt: (b: number) => string; dim?: (color: string) => boolean }) {
  const W = el.clientWidth;
  const H = el.clientHeight;
  let html = "";
  let count = 0;
  const draw = (n: TNode, r: Rect, depth: number, zoom: string) => {
    if (r.w < 2 || r.h < 2 || count > 4000) return;
    count++;
    const z = depth === 1 && n.children ? n.path : zoom;
    const style = `left:${r.x.toFixed(1)}px;top:${r.y.toFixed(1)}px;width:${r.w.toFixed(1)}px;height:${r.h.toFixed(1)}px`;
    const tip = `${n.path.split("/").slice(1).join("/") || n.name}\n${opts.fmt(n.size)}${n.tip ? "\n" + n.tip : ""}`;
    if (!n.children) {
      const dim = opts.dim?.(n.color!) ? " is-dim" : "";
      const label = r.w > 70 && r.h > 30 ? `<span class="tm__name">${esc(n.name)}</span><span class="tm__size">${opts.fmt(n.size)}</span>` : "";
      html += `<div class="tm__file${dim}" style="${style};--c:${n.color}" title="${esc(tip)}" data-path="${esc(n.path)}" ${z ? `data-zoom="${esc(z)}"` : ""}>${label}</div>`;
      return;
    }
    const roomy = r.w > 48 && r.h > LABEL + 14;
    if (depth > 0)
      html += `<div class="tm__dir ${roomy ? "" : "is-tight"}" style="${style}" title="${esc(tip)}" data-path="${esc(n.path)}" data-dir="1" ${z ? `data-zoom="${esc(z)}"` : ""}>${
        roomy ? `<span class="tm__label">${esc(n.name)} <b>${opts.fmt(n.size)}</b></span>` : ""
      }</div>`;
    const inner = depth === 0 ? r : roomy ? { x: r.x + 2, y: r.y + LABEL, w: r.w - 4, h: r.h - LABEL - 2 } : { x: r.x + 1, y: r.y + 1, w: r.w - 2, h: r.h - 2 };
    const kids = [...n.children].filter((c) => c.size > 0).sort((a, b) => b.size - a.size);
    for (const k of squarify(kids, inner)) draw(k.n, k.r, depth + 1, z);
  };
  draw(root, { x: 0, y: 0, w: W, h: H }, 0, "");
  el.innerHTML = html;
}
