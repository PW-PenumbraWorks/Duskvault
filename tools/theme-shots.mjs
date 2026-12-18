// Takes advertising screenshots of Duskvault in every theme, in sample mode (no real data),
// by driving Edge over the DevTools protocol. Needs the dev server on :1420 (npm run dev).
// node tools/theme-shots.mjs <outDir> [url] [only-theme-id]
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
  await js(`localStorage.clear(); ${theme ? `localStorage.setItem("duskvault.theme", "${theme}");` : ""} return 1`);
  await cmd("Page.navigate", { url });
  await sleep(2500);
}

const click = (sel) => js(`const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error("no ${sel.replace(/"/g, "'")}"); e.click(); return 1`);
const rowMenu = (path, act) =>
  js(`const row = document.querySelector('.row[data-path="${path}"]'); const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 360, clientY: r.top + 12 }));
      await new Promise((x) => setTimeout(x, 150)); ${act ? `document.querySelector('#ctx button[data-act=${act}]').click();` : ""} return 1`);

const THEMES = ["dusk", "midnight", "graphite", "nebula", "void", "daylight"];
const scenes = {};
for (const t of THEMES) {
  scenes[`${t}-1-project`] = async () => {
    await fresh(1440, 900, 2, t);
    await js(`document.getElementById('toast').hidden = true; document.getElementById('toast').style.display = 'none'; return 1`);
    await shot(`${t}-1-project`);
  };
  scenes[`${t}-2-compare`] = async () => {
    await fresh(1440, 900, 2, t);
    await click("[data-compare]");
    await sleep(2500);
    await shot(`${t}-2-compare`);
  };
  scenes[`${t}-3-storage`] = async () => {
    await fresh(1440, 900, 2, t);
    await click("#storage");
    await sleep(1200);
    await shot(`${t}-3-storage`);
  };
}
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
