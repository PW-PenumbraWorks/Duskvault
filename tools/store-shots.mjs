// Takes the store screenshots of Duskvault in sample mode by driving Edge over the DevTools protocol.
// Needs the dev server on :1420. node tools/store-shots.mjs <outDir> [url] [only-prefix or "card"]
// node shots.mjs <outDir> [url]
import { spawn } from "node:child_process";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const out = process.argv[2];
const url = process.argv[3] || "http://localhost:1420/";
const only = process.argv[4];
mkdirSync(out, { recursive: true });
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const prof = join(tmpdir(), "dv-shots-" + Date.now());
const port = 9333;
const edge = spawn(EDGE, [`--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, "--headless=new", "--hide-scrollbars", "--no-first-run", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let targets;
for (let i = 0; i < 50; i++) {
  try {
    targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    if (targets.find((t) => t.type === "page")) break;
  } catch {}
  await sleep(200);
}
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const wait = new Map();
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && wait.has(d.id)) {
    wait.get(d.id)(d);
    wait.delete(d.id);
  }
};
const cmd = (method, params = {}) =>
  new Promise((r) => {
    const i = ++id;
    wait.set(i, r);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
const js = async (expr) => {
  const r = await cmd("Runtime.evaluate", { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
const shot = async (name) => {
  await sleep(700);
  const r = await cmd("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  writeFileSync(join(out, name + ".png"), Buffer.from(r.result.data, "base64"));
  console.log("saved", name);
};

async function fresh(w = 1440, h = 900, dpr = 2, theme) {
  await cmd("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: dpr, mobile: false });
  await cmd("Page.navigate", { url });
  await sleep(2500);
  await js(`localStorage.clear(); ${theme ? `localStorage.setItem("duskvault.settings", JSON.stringify({theme:"${theme}"}));` : ""} return 1`);
  await cmd("Page.navigate", { url });
  await sleep(2500);
}

const click = (sel) => js(`const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error("no ${sel.replace(/"/g, "'")}"); e.click(); return 1`);
const rowMenu = (path, act) =>
  js(`const row = document.querySelector('.row[data-path="${path}"]'); const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 360, clientY: r.top + 12 }));
      await new Promise((x) => setTimeout(x, 150)); ${act ? `document.querySelector('#ctx button[data-act=${act}]').click();` : ""} return 1`);

const scenes = {
  async "01_project"() {
    await fresh();
    await rowMenu("Substance/ronin_skin.spp", "lock");
    await sleep(200);
    await js(`document.getElementById('toast').hidden = true; document.getElementById('toast').style.display = 'none'; return 1`);
    await shot("01_project");
  },
  async "02_push"() {
    await fresh();
    for (const p of ["Exports/ronin_bust_high.fbx", "Exports/ronin_idle_breathe_anim.fbx", "Renders/ronin_final_01.png", "Textures/ronin_armor_BaseColor.png", "Textures/ronin_armor_Normal.png"]) {
      await js(`const c = document.querySelector('.row[data-path="${p}"] input[type=checkbox]'); if (c) c.click(); return 1`);
      await sleep(150);
    }
    await sleep(300);
    await click("#push");
    await sleep(500);
    await js(`const n = document.getElementById('c-note'); if (n) { n.value = 'Belt straps retopo, new armor bake'; n.dispatchEvent(new Event('input')); } return 1`);
    await shot("02_push");
  },
  async "03_compare"() {
    await fresh();
    await click('[data-compare]');
    await sleep(2500);
    await shot("03_compare");
  },
  async "04_history"() {
    await fresh();
    await rowMenu("Substance/ronin_armor.spp", "history");
    await shot("04_history");
  },
  async "05_storage"() {
    await fresh();
    await click("#storage");
    await sleep(1200);
    await shot("05_storage");
  },
  async "06_activity"() {
    await fresh();
    await click("#activity");
    await shot("06_activity");
  },
  async "07_menu"() {
    await fresh();
    await rowMenu("Exports/ronin_bust_high.fbx", null);
    await shot("07_menu");
  },
  async "08_settings"() {
    await fresh();
    await click("#open-settings");
    await sleep(400);
    await js(`[...document.querySelectorAll('#settings .section-title')].find((e) => e.textContent === 'Where backups go').scrollIntoView({ block: 'start' }); return 1`);
    await shot("08_settings");
  },
};

scenes["card"] = async () => {
  await cmd("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cmd("Page.navigate", { url: process.env.CARD_URL });
  await sleep(2000);
  await shot("duskvault_card");
};
if (only !== "card") delete scenes["card"];
try {
  for (const [name, f] of Object.entries(scenes)) {
    if (only && !name.startsWith(only)) continue;
    try {
      await f();
    } catch (e) {
      console.log("FAILED", name, e.message);
    }
  }
} finally {
  ws.close();
  edge.kill();
  await sleep(500);
  try { rmSync(prof, { recursive: true, force: true }); } catch {}
}
