// Duskvault by Penumbra Works. The UI; sample projects show when no storage is connected.
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { loadMesh, loadTexture, MAX_COMPARE_MESH } from "./realcompare";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { realPreview, stopRealPreview, loadingText } from "./realpreview";
import { buildTree, drawTreemap, findNode, type TNode } from "./treemap";
import { type LogLine, live, inTauri, pickFolder, pickSave, ago, type Conn, type ProjectView, type CloudProject, type RunResult } from "./live";
import { compareKind, renderCompare, closeCompare, previewHtml, stopPreview } from "./compare";

type Status = "local" | "remote" | "new" | "cloud" | "conflict" | "same" | "deleted";

interface FileEntry {
  path: string;
  size: number; // bytes
  local: string | null; // last modified on this PC (ISO time)
  remote: string | null; // last pushed to the cloud (ISO time)
  remoteBy?: string;
  status: Status;
  versions: number; // how many versions of this file sit in the cloud (0 = not backed up)
  history?: Version[]; // newest first; filled in from the sample data on first use
  cloudBytes?: number; // real projects: bytes in the bucket after compression and shared copies
  lockedBy?: string | null; // someone is working on it
}

interface Version {
  v?: string; // version id in the cloud (real projects)
  at: string; // ISO time it was pushed
  by: string;
  size: number;
  note?: string | null; // push note
  pin?: string | null; // milestone name, never trimmed
}

interface Project {
  id: string;
  name: string;
  folder: string;
  lastPush: string;
  lastPushBy: string;
  daysSincePush: number;
  keep: number; // how many versions of each file this project keeps in the cloud
  skipJunk?: boolean; // don't back up autosaves and backups
  remind?: number | "off"; // reminder override in days; unset uses the app setting
  files: FileEntry[];
  log?: LogLine[]; // newest first: pushes, pulls and deletes by anyone
  encrypted?: boolean; // new versions are encrypted on the PC
  unlocked?: boolean; // the passphrase is saved on this PC
}

/** Folder layouts a new project can start with. */
const TEMPLATES: { id: string; name: string; dirs: string[] }[] = [
  { id: "character", name: "Character", dirs: ["Reference", "Blender", "ZBrush", "Substance", "Textures/Source", "Textures/Export", "Exports", "Renders"] },
  { id: "environment", name: "Environment kit", dirs: ["Reference", "Blender", "Substance", "Textures/Source", "Textures/Export", "Exports/FBX", "Unreal", "Renders"] },
  { id: "texturing", name: "Texturing only", dirs: ["Reference", "Substance", "Textures/Source", "Textures/Export", "Renders"] },
];

type ProviderId = "b2" | "gdrive" | "folder";
/** Where backups can go. Prices are list prices for standard storage (December 2026). */
const PROVIDERS: Record<ProviderId, { doc: string; name: string; short: string; perTB: number; freeGB: number; minTB?: number; endpoint: string; region?: boolean; help: string }> = {
  b2: { doc: "backblaze-b2", name: "Backblaze B2", short: "B2", perTB: 6.95, freeGB: 10, endpoint: "s3.<region>.backblazeb2.com", help: "The cheapest to store. The endpoint is on the bucket's page. Make an application key limited to one bucket." },
  gdrive: { doc: "google-drive", name: "Google Drive", short: "Drive", perTB: 5, freeGB: 15, endpoint: "", help: "15 GB free, then a Google One plan (2 TB is about $10 a month). Duskvault only sees the files it makes, in a folder called Duskvault. No share links here." },
  folder: { doc: "a-folder", name: "A folder or network drive", short: "the folder", perTB: 0, freeGB: 0, endpoint: "", help: "A NAS share, a second drive or a synced folder. Nothing is billed, and share links don't work here." },
};
const GB = 1024 ** 3;
/** Your name as others see it. Sample mode, before a name is set, uses "Alex". */
const me = (): string => state.settings.user || "Alex";
const MB = 1024 ** 2;

const STATUS: Record<Status, { label: string; cls: string; push: boolean; pull: boolean }> = {
  local: { label: "Changed on this PC", cls: "st-local", push: true, pull: false },
  new: { label: "Only on this PC", cls: "st-new", push: true, pull: false },
  remote: { label: "Newer in cloud", cls: "st-remote", push: false, pull: true },
  cloud: { label: "Only in cloud", cls: "st-cloud", push: false, pull: true },
  conflict: { label: "Changed on both", cls: "st-conflict", push: true, pull: true },
  same: { label: "Up to date", cls: "st-same", push: false, pull: false },
  deleted: { label: "Deleted on this PC", cls: "st-deleted", push: true, pull: true },
};

const projects: Project[] = [
  {
    id: "ronin",
    name: "Ronin Bust",
    folder: "D:\\Penumbra\\Projects\\Ronin_Bust",
    lastPush: "3 days ago",
    lastPushBy: "Alex",
    daysSincePush: 3,
    keep: 3,
    files: [
      { path: "ZBrush/ronin_sculpt_v12.zpr", size: 2.4 * GB, local: "2026-12-16T18:42", remote: "2026-12-13T21:10", status: "local", versions: 3 },
      { path: "ZBrush/ronin_hair_cards.ztl", size: 640 * MB, local: "2026-12-16T17:05", remote: "2026-12-13T21:10", status: "local", versions: 2 },
      { path: "ZBrush/ronin_armor_kitbash.zpr", size: 1.1 * GB, local: "2026-12-16T16:20", remote: null, status: "new", versions: 0 },
      { path: "Substance/ronin_armor.spp", size: 3.2 * GB, local: "2026-12-12T14:00", remote: "2026-12-16T11:30", remoteBy: "Robin", status: "remote", versions: 2 },
      { path: "Substance/ronin_skin.spp", size: 1.8 * GB, local: "2026-12-16T15:12", remote: "2026-12-16T10:48", remoteBy: "Robin", status: "conflict", versions: 2 },
      { path: "Blender/ronin_turntable.blend", size: 420 * MB, local: "2026-12-13T20:55", remote: "2026-12-13T21:10", status: "same", versions: 2 },
      { path: "Blender/ronin_lookdev.blend", size: 310 * MB, local: null, remote: "2026-12-16T09:15", remoteBy: "Robin", status: "cloud", versions: 1 },
      { path: "Textures/ronin_armor_BaseColor.png", size: 64 * MB, local: "2026-12-16T18:01", remote: "2026-12-13T21:10", status: "local", versions: 2 },
      { path: "Textures/ronin_armor_Normal.png", size: 96 * MB, local: "2026-12-16T18:01", remote: "2026-12-13T21:10", status: "local", versions: 2 },
      { path: "Textures/ronin_armor_ORM.png", size: 48 * MB, local: "2026-12-13T20:30", remote: "2026-12-13T21:10", status: "same", versions: 1 },
      { path: "Substance/autosave/ronin_skin_autosave_03.spp", size: 1.7 * GB, local: "2026-12-16T15:40", remote: "2026-12-16T10:50", status: "local", versions: 3 },
      { path: "Substance/autosave/ronin_skin_autosave_02.spp", size: 1.7 * GB, local: "2026-12-16T14:10", remote: "2026-12-16T10:50", status: "same", versions: 2 },
      { path: "ZBrush/QuickSave/QuickSave0.zpr", size: 2.1 * GB, local: "2026-12-16T18:30", remote: "2026-12-13T21:10", status: "local", versions: 3 },
      { path: "Blender/ronin_turntable.blend1", size: 418 * MB, local: "2026-12-13T20:50", remote: "2026-12-13T21:10", status: "same", versions: 2 },
      { path: "Exports/ronin_bust_high.fbx", size: 412 * MB, local: "2026-12-16T17:20", remote: "2026-12-13T21:10", status: "local", versions: 2 },
      { path: "Exports/ronin_idle_breathe_anim.fbx", size: 38 * MB, local: "2026-12-16T17:45", remote: "2026-12-14T11:05", remoteBy: "Robin", status: "local", versions: 2 },
      { path: "Renders/ronin_final_01.png", size: 22 * MB, local: "2026-12-16T18:50", remote: null, status: "new", versions: 0 },
    ],
  },
  {
    id: "forest",
    name: "Forest Kit",
    folder: "D:\\Penumbra\\Projects\\Forest_Kit",
    lastPush: "Yesterday",
    lastPushBy: "Robin",
    daysSincePush: 1,
    keep: 2,
    files: [
      { path: "Blender/forest_kit_master.blend", size: 5.6 * GB, local: "2026-12-15T19:20", remote: "2026-12-15T19:22", status: "same", versions: 2 },
      { path: "Substance/bark_tiling.sbsar", size: 38 * MB, local: "2026-12-15T18:00", remote: "2026-12-15T19:22", status: "same", versions: 2 },
      { path: "Substance/autosave/moss_blend_autosave_01.spp", size: 950 * MB, local: "2026-12-16T11:55", remote: "2026-12-15T19:22", status: "local", versions: 2 },
      { path: "Blender/forest_kit_master.blend1", size: 5.5 * GB, local: "2026-12-15T19:10", remote: "2026-12-15T19:22", status: "same", versions: 2 },
      { path: "Substance/moss_blend.spp", size: 980 * MB, local: "2026-12-16T12:10", remote: "2026-12-15T19:22", status: "local", versions: 1 },
    ],
  },
  {
    id: "edge",
    name: "Edge Decal",
    folder: "D:\\Penumbra\\Projects\\Edge_Decal",
    lastPush: "5 Dec",
    lastPushBy: "Alex",
    daysSincePush: 11,
    keep: 5,
    files: [
      { path: "Blender/edge_decal_demo.blend", size: 760 * MB, local: "2026-12-05T16:40", remote: "2026-12-05T16:45", status: "same", versions: 4 },
      { path: "Docs/promo_shots.psd", size: 1.3 * GB, local: "2026-12-05T15:10", remote: "2026-12-05T16:45", status: "same", versions: 2 },
    ],
  },
];

type Tab = "changes" | "push" | "pull" | "conflict" | "all";
const TABS: { id: Tab; label: string; test: (f: FileEntry) => boolean }[] = [
  { id: "changes", label: "Changes", test: (f) => f.status !== "same" },
  { id: "push", label: "To push", test: (f) => STATUS[f.status].push && f.status !== "conflict" },
  { id: "pull", label: "To pull", test: (f) => STATUS[f.status].pull && f.status !== "conflict" },
  { id: "conflict", label: "Changed on both", test: (f) => f.status === "conflict" },
  { id: "all", label: "All tracked", test: () => true },
];

const THEMES = [
  { id: "dusk", name: "Dusk", bg: "#101010", panel: "#202020", accent: "#f63049" },
  { id: "midnight", name: "Midnight", bg: "#0b0e14", panel: "#18202d", accent: "#5b8cff" },
  { id: "graphite", name: "Graphite", bg: "#141414", panel: "#242424", accent: "#f0a23c" },
  { id: "nebula", name: "Nebula", bg: "#0f0c16", panel: "#1e1829", accent: "#a77bff" },
  { id: "void", name: "Void (OLED)", bg: "#000000", panel: "#141414", accent: "#ededed" },
  { id: "daylight", name: "Daylight", bg: "#f4f4f3", panel: "#ffffff", accent: "#e0283f" },
];

function applyTheme(id: string) {
  if (id === "dusk") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = id;
  localStorage.setItem("duskvault.theme", id);
}

const state = {
  projectId: projects[0].id,
  tab: "changes" as Tab,
  query: "",
  selected: new Set<string>(),
  busy: false,
  sort: { col: "file" as ColId, dir: 1 },
  filtersOpen: false,
  view: "project" as "project" | "storage" | "compare",
  // Non-secret settings live in localStorage; the key itself only ever goes to Windows Credential Manager.
  settings: {
    provider: "b2" as ProviderId,
    region: "", // only for AWS and self-hosted S3; read from the endpoint otherwise
    folder: "", // the backup folder when provider is "folder"
    keyId: "",
    gclient: "", // Google Client ID (not secret); the Client secret and sign-in are in Credential Manager
    gaccount: "", // the signed-in Google account, to show in Settings
    bucket: "",
    endpoint: "",
    user: "", // the name shown to the other person; the sample projects call you Alex
    defaultKeep: 2,
    remind: true,
    remindDays: 2,
    tray: true,
    budget: 0, // monthly budget in dollars, 0 = none
    readOnly: false, // the key can read but not write (someone who only pulls)
    upMB: 0, // upload speed limit in MB/s, 0 = none
    downMB: 0,
    theme: localStorage.getItem("duskvault.theme") || "dusk",
    ...(JSON.parse(localStorage.getItem("duskvault.settings") || "{}") as object),
  },
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- never tracked (ignore rules) ----------
// Folders and files Duskvault never looks at. Same pattern rules as clean-up.
const DEFAULT_IGNORE = ["**/Saved/**", "**/Intermediate/**", "**/DerivedDataCache/**", "**/.git/**", "**/__pycache__/**", "*.lock", "*.log"];
let ignoreRules: string[] = JSON.parse(localStorage.getItem("duskvault.ignore") || "null") || DEFAULT_IGNORE;
const saveIgnore = () => localStorage.setItem("duskvault.ignore", JSON.stringify(ignoreRules));

// Per-project choices that live on this PC only.
type Auto = "off" | "hourly" | `daily-${number}`;
const pprefs: Record<string, { skipJunk?: boolean; remind?: number | "off"; auto?: Auto; compress?: boolean; archived?: boolean }> = JSON.parse(localStorage.getItem("duskvault.pprefs") || "{}");
function savePrefs(p: Project) {
  pprefs[p.id] = { ...pprefs[p.id], skipJunk: p.skipJunk, remind: p.remind };
  localStorage.setItem("duskvault.pprefs", JSON.stringify(pprefs));
}
/** What the engine should skip for a project: the ignore rules, plus clean-up rules if it skips autosaves. */
function ignoreFor(id: string) {
  return [...ignoreRules, ...(pprefs[id]?.skipJunk ? rules.filter((r) => r.on).map((r) => r.pattern) : [])];
}

// ---------- real projects (the Rust engine) ----------
// Until a real project is added, the app shows its sample projects.
let isLive = false;
let goLiveDone: Promise<void> = Promise.resolve();
const loading = new Map<string, number>(); // project id -> files counted so far
let rowLimit = 400; // rows drawn at once; "Show more" adds to it
const conn = (): Conn => {
  const s = state.settings;
  if (s.provider === "gdrive") return { kind: "gdrive", keyId: s.gclient, bucket: "", endpoint: "" };
  return s.provider === "folder"
    ? { kind: "folder", keyId: "", bucket: "", endpoint: "", folder: s.folder }
    : { kind: "s3", keyId: s.keyId, bucket: s.bucket, endpoint: s.endpoint, region: s.region || null };
};
/** Whether a place to back up to is set up. */
const connected = () => (state.settings.provider === "folder" ? !!state.settings.folder : state.settings.provider === "gdrive" ? !!state.settings.gclient && !!state.settings.gaccount : !!state.settings.keyId);

function fromView(v: ProjectView, prev?: Project): Project {
  return {
    id: v.id,
    name: v.name,
    folder: v.folder,
    keep: v.keep,
    lastPush: v.lastPushAt ? ago(v.lastPushAt) : "never",
    lastPushBy: v.lastPushBy || "nobody yet",
    daysSincePush: v.lastPushAt ? Math.floor((Date.now() - Date.parse(v.lastPushAt)) / 86400000) : 0,
    skipJunk: prev?.skipJunk ?? pprefs[v.id]?.skipJunk,
    remind: prev?.remind ?? pprefs[v.id]?.remind,
    files: v.files.map((f) => ({
      path: f.path,
      size: f.size,
      local: f.local,
      remote: f.remote,
      remoteBy: f.remoteBy ?? undefined,
      status: f.status,
      versions: f.versions,
      history: f.history,
      cloudBytes: f.cloudBytes,
      lockedBy: f.lockedBy,
    })),
    log: v.log,
    encrypted: v.encrypted,
    unlocked: v.unlocked,
  };
}

async function loadProject(id: string) {
  loading.set(id, loading.get(id) ?? 0);
  if (id === state.projectId) renderList();
  let v: ProjectView;
  try {
    v = await live.status(conn(), id, ignoreFor(id));
  } finally {
    loading.delete(id);
  }
  const i = projects.findIndex((p) => p.id === id);
  const p = fromView(v, projects[i]);
  if (i >= 0) projects[i] = p;
  else projects.push(p);
  return p;
}

async function goLive() {
  if (!inTauri()) return;
  let list;
  try {
    list = await live.listProjects();
  } catch {
    return;
  }
  document.querySelector(".side__label")!.textContent = list.length ? "Projects" : "Sample projects";
  if (!list.length) return;
  isLive = true;
  live.onScan(({ id, files, hashed, toHash }) => {
    if (!loading.has(id)) return;
    if (files) loading.set(id, files);
    const el = document.getElementById("scan-n");
    if (!el || id !== state.projectId) return;
    el.textContent = toHash
      ? `Checking fingerprints: ${(hashed || 0).toLocaleString("en-GB")} of ${toHash.toLocaleString("en-GB")} files`
      : `${files.toLocaleString("en-GB")} files found so far`;
  });
  const prevId = localStorage.getItem("duskvault.current");
  projects.length = 0;
  for (const info of list) projects.push({ ...info, lastPush: "checking", lastPushBy: "", daysSincePush: 0, files: [] });
  if (!projects.some((p) => p.id === state.projectId)) state.projectId = list.some((p) => p.id === prevId) ? prevId! : list[0].id;
  state.selected.clear();
  render();
  await Promise.all(list.map((p) => loadProject(p.id).catch((e) => toast(`${p.name}: ${e}`))));
  render();
}

function showFailures(title: string, failed: [string, string][]) {
  const dlg = $<HTMLDialogElement>("confirm");
  dlg.innerHTML = `<div class="modal__body">
      <h2>${esc(title)}</h2>
      <div class="modal__list">${failed.map(([f, e]) => `<b>${esc(f)}</b><br><span class="dim">${esc(e)}</span>`).join("<br><br>")}</div>
    </div>
    <div class="modal__foot"><button class="btn btn--accent" id="f-ok">OK</button></div>`;
  dlg.showModal();
  $("f-ok").onclick = () => dlg.close();
}

function fmtEta(sec: number) {
  if (sec < 60) return "under a minute left";
  const m = Math.round(sec / 60);
  if (m < 60) return `about ${m} minute${m === 1 ? "" : "s"} left`;
  const h = Math.floor(m / 60), r = m % 60;
  return `about ${h} h ${r ? `${r} min ` : ""}left`;
}

async function runLive(kind: "push" | "pull", files: FileEntry[]) {
  files = [...files];
  const id = state.projectId;
  if (kind === "push") {
    // Files deleted on this PC: drop them from the cloud, or just stop expecting them here.
    const gone = files.filter((f) => f.status === "deleted").map((f) => f.path);
    if (gone.length) {
      try {
        if (pushOpts.dropGone) await live.deleteCloud(conn(), id, gone, me());
        else await live.forgetBase(id, gone);
      } catch (e) {
        toast(String(e));
      }
      files = files.filter((f) => f.status !== "deleted");
      if (!files.length) {
        await loadProject(id).catch(() => {});
        state.selected.clear();
        render();
        return toast(pushOpts.dropGone ? `Deleted ${gone.length} file${gone.length === 1 ? "" : "s"} from the cloud` : `${gone.length} file${gone.length === 1 ? "" : "s"} kept in the cloud only`);
      }
    }
  }
  const paths = files.map((f) => f.path);
  const total = files.reduce((s, f) => s + f.size, 0) || 1;
  const before: number[] = [];
  files.reduce((acc, f, i) => ((before[i] = acc), acc + f.size), 0);
  const bar = $("transfer");
  const fill = $("transfer-fill");
  const text = $("transfer-text");
  state.busy = true;
  renderActions();
  bar.hidden = false;
  fill.style.width = "0%";
  text.innerHTML = `<span>${kind === "push" ? "Starting upload" : "Starting download"}</span>`;
  // Speed over the last ~10 seconds, for a time estimate that settles quickly but doesn't jump.
  const samples: [number, number][] = [];
  const un = await live.onProgress((pr) => {
    if (pr.kind === "pack") {
      text.innerHTML = `<span>Compressing <b>${esc(pr.path)}</b> before upload (${pr.index + 1} of ${pr.count})</span><span>${Math.round((pr.done / Math.max(1, pr.total)) * 100)}%</span>`;
      return;
    }
    const done = (before[pr.index] || 0) + Math.min(pr.done, files[pr.index]?.size ?? pr.done);
    const now = performance.now();
    samples.push([now, done]);
    while (samples.length > 2 && now - samples[0][0] > 10000) samples.shift();
    const [t0, d0] = samples[0];
    const rate = now - t0 > 1500 ? ((done - d0) / (now - t0)) * 1000 : 0;
    const eta = rate > 0 ? fmtEta((total - done) / rate) : "";
    fill.style.width = Math.min(100, (done / total) * 100) + "%";
    text.innerHTML = `<span>${kind === "push" ? "Uploading" : "Downloading"} <b>${esc(pr.path)}</b> (${pr.index + 1} of ${pr.count})</span><span>${fmtSize(done)} of ${fmtSize(total)}${rate ? `, ${fmtSize(rate)}/s, ${eta}` : ""}</span>`;
  });
  let r: RunResult | null = null;
  try {
    r =
      kind === "push"
        ? await live.push(conn(), id, paths, me(), pushOpts.note, state.settings.upMB * 1024 ** 2, pprefs[id]?.compress !== false)
        : await live.pull(conn(), id, paths, state.settings.downMB * 1024 ** 2, me());
    await loadProject(id);
  } catch (e) {
    toast(String(e));
  } finally {
    un();
    state.busy = false;
    state.selected.clear();
    setTimeout(() => (bar.hidden = true), 400);
    render();
  }
  if (!r) return;
  const okBytes = files.filter((f) => r!.done.includes(f.path)).reduce((s, f) => s + f.size, 0);
  if (r.done.length) toast(`${kind === "push" ? "Pushed" : "Pulled"} ${r.done.length} file${r.done.length > 1 ? "s" : ""}, ${fmtSize(okBytes)}${r.removedVersions ? `. Removed ${r.removedVersions} old version${r.removedVersions > 1 ? "s" : ""}` : ""}`);
  if (r.failed.length) showFailures(`${r.failed.length} file${r.failed.length > 1 ? "s" : ""} could not be ${kind === "push" ? "pushed" : "pulled"}`, r.failed);
}

function openAddProject(prefill = "") {
  if (!inTauri()) return toast("Adding real folders works in the Duskvault app, not in a browser");
  if (!connected() || !state.settings.user) {
    toast(connected() ? "Add your name in Settings first, so the others see who pushed" : "Choose where backups go in Settings first");
    return openSettings();
  }
  const dlg = $<HTMLDialogElement>("confirm");
  let folder = prefill;
  let fromCloud: CloudProject | null = null;
  const others = projects.filter((p) => p.files.length);
  dlg.innerHTML = `<div class="modal__body">
      <h2>Add a project</h2>
      <p>Track a folder on this PC, or open a project that is already in the cloud.</p>
      <div class="field"><label for="ap-name">Project name</label><input id="ap-name" placeholder="Ronin Bust" spellcheck="false"></div>
      <div class="field"><label>Folder on this PC</label>
        <div class="field__row"><input id="ap-folder" readonly class="mono-input" placeholder="Choose a folder"><button class="btn btn--ghost btn--sm" id="ap-browse">Browse</button></div>
        <small id="ap-hint"></small></div>
      <div class="field" id="ap-tplwrap"><label for="ap-tpl">Folder layout</label>
        <select id="ap-tpl"><option value="">Keep the folder as it is</option>${TEMPLATES.map((t) => `<option value="${t.id}">${t.name}: ${t.dirs.join(", ")}</option>`).join("")}${others
          .map((p) => `<option value="copy:${esc(p.id)}">Same folders as ${esc(p.name)}</option>`)
          .join("")}</select>
        <small>Makes the folders that are missing. Nothing is moved or deleted.</small></div>
      <div class="section-title">Open from the cloud</div>
      <div id="ap-cloud" class="ap-cloud"><span class="dim">Checking the cloud...</span></div>
    </div>
    <div class="modal__foot">
      <button class="btn btn--ghost" id="ap-cancel">Cancel</button>
      <button class="btn btn--accent" id="ap-go" disabled>Add project</button>
    </div>`;
  dlg.showModal();
  const nameIn = $<HTMLInputElement>("ap-name");
  if (prefill) {
    $<HTMLInputElement>("ap-folder").value = prefill;
    nameIn.value = prefill.split(/[\\/]/).filter(Boolean).pop() || "";
  }
  const check = () => ($<HTMLButtonElement>("ap-go").disabled = !(nameIn.value.trim() && folder));
  nameIn.oninput = () => {
    if (fromCloud && nameIn.value.trim() !== fromCloud.name) {
      fromCloud = null;
      dlg.querySelectorAll(".ap-proj").forEach((b) => b.classList.remove("is-on"));
      $("ap-hint").textContent = "";
    }
    check();
  };
  $("ap-browse").onclick = async () => {
    const f = await pickFolder(fromCloud ? `Choose an empty folder for ${fromCloud.name}` : "Choose the project folder");
    if (!f) return;
    folder = f;
    $<HTMLInputElement>("ap-folder").value = f;
    if (!nameIn.value.trim()) nameIn.value = f.split(/[\\/]/).filter(Boolean).pop() || "";
    check();
  };
  live
    .cloudProjects(conn())
    .then((list) => {
      const mine = new Set(projects.map((p) => p.id));
      const rest = list.filter((c) => !isLive || !mine.has(c.id));
      $("ap-cloud").innerHTML = rest.length
        ? rest
            .map(
              (c) => `<button class="ap-proj" data-cid="${esc(c.id)}"><b>${esc(c.name)}</b>
                <span>${c.files} files, ${fmtSize(c.size)}${c.lastPushAt ? `, pushed ${ago(c.lastPushAt)} by ${esc(c.lastPushBy || "")}` : ""}</span></button>`,
            )
            .join("")
        : `<span class="dim">No other projects in ${esc(state.settings.bucket)} yet.</span>`;
      $("ap-cloud").onclick = (e) => {
        const b = (e.target as HTMLElement).closest<HTMLElement>(".ap-proj");
        if (!b) return;
        fromCloud = list.find((c) => c.id === b.dataset.cid) || null;
        dlg.querySelectorAll(".ap-proj").forEach((x) => x.classList.toggle("is-on", x === b));
        $("ap-tplwrap").hidden = !!fromCloud;
        if (fromCloud) {
          nameIn.value = fromCloud.name;
          $("ap-hint").textContent = "Pick an empty folder. Nothing downloads until you pull.";
        }
        check();
      };
    })
    .catch((e) => ($("ap-cloud").innerHTML = `<span class="dim">${esc(String(e))}</span>`));
  check();
  $("ap-cancel").onclick = () => dlg.close();
  $("ap-go").onclick = async () => {
    const go = $<HTMLButtonElement>("ap-go");
    go.disabled = true;
    go.textContent = "Adding...";
    try {
      const tpl = fromCloud ? "" : $<HTMLSelectElement>("ap-tpl").value;
      const dirs = tpl.startsWith("copy:")
        ? [...new Set((projects.find((p) => p.id === tpl.slice(5))?.files || []).map((f) => f.path.split("/").slice(0, -1).join("/")).filter(Boolean))]
        : TEMPLATES.find((t) => t.id === tpl)?.dirs || [];
      if (dirs.length) await live.makeFolders(folder, dirs);
      const info = await live.addProject(conn(), folder, nameIn.value.trim(), state.settings.defaultKeep);
      dlg.close();
      state.projectId = info.id;
      localStorage.setItem("duskvault.current", info.id);
      state.view = "project";
      if (!isLive) await goLive();
      else {
        await loadProject(info.id);
        render();
      }
      const p = project();
      const toPull = p.files.filter((f) => f.status === "cloud");
      if (toPull.length) {
        state.tab = "pull";
        state.selected = new Set(toPull.map((f) => f.path));
        render();
        toast(`${toPull.length} files are ready to pull`);
      } else toast(`Now tracking ${p.files.length} files in ${p.name}`);
    } catch (e) {
      toast(String(e));
      go.disabled = false;
      go.textContent = "Add project";
    }
  };
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function fmtSize(b: number): string {
  if (b >= GB) return (b / GB).toFixed(b >= 10 * GB ? 0 : 1) + " GB";
  if (b >= MB) return Math.round(b / MB) + " MB";
  return Math.max(1, Math.round(b / 1024)) + " KB";
}

function fmtDate(iso: string | null): string {
  if (!iso) return "\u2013";
  const d = new Date(iso);
  const now = new Date();
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff === 0) return "Today " + time;
  if (diff === 1) return "Yesterday " + time;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" }) + " " + time;
}

const extOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
};
const pushedBy = (f: FileEntry) => (f.remote ? f.remoteBy || me() : "");

// Columns. "file" takes the space left over; the others can be dragged wider or narrower.
type ColId = "file" | "status" | "size" | "local" | "remote" | "by" | "backups";
const COLS: { id: ColId; label: string; w: number; min: number; right?: boolean; sort?: (f: FileEntry) => string | number }[] = [
  { id: "file", label: "File", w: 0, min: 160, sort: (f) => f.path.toLowerCase() },
  { id: "status", label: "Status", w: 158, min: 110, sort: (f) => STATUS[f.status].label },
  { id: "size", label: "Size", w: 96, min: 72, right: true, sort: (f) => f.size },
  { id: "local", label: "On this PC", w: 118, min: 90, sort: (f) => f.local || "" },
  { id: "remote", label: "In cloud", w: 118, min: 90, sort: (f) => f.remote || "" },
  { id: "by", label: "Pushed by", w: 104, min: 72, sort: (f) => pushedBy(f).toLowerCase() },
  { id: "backups", label: "Backups", w: 84, min: 60, sort: (f) => f.versions },
];
const colW: Record<string, number> = { ...Object.fromEntries(COLS.map((c) => [c.id, c.w])), ...JSON.parse(localStorage.getItem("duskvault.cols.v2") || "{}") };
const gridTemplate = () => "28px " + COLS.map((c) => (c.id === "file" ? `minmax(${c.min}px, 1fr)` : `${colW[c.id]}px`)).join(" ");

const filters = {
  types: new Set<string>(),
  by: new Set<string>(),
  size: 0, // minimum bytes
  changed: 0, // days, 0 = any
};
const activeFilters = () => filters.types.size + filters.by.size + (filters.size ? 1 : 0) + (filters.changed ? 1 : 0);

function passesFilters(f: FileEntry): boolean {
  if (filters.types.size && !filters.types.has(extOf(f.path))) return false;
  if (filters.by.size && !filters.by.has(pushedBy(f) || "Not pushed")) return false;
  if (filters.size && f.size < filters.size) return false;
  if (filters.changed) {
    const t = Math.max(f.local ? Date.parse(f.local) : 0, f.remote ? Date.parse(f.remote) : 0);
    if (Date.now() - t > filters.changed * 86400000) return false;
  }
  return true;
}

const project = () => projects.find((p) => p.id === state.projectId)!;
const changesOf = (p: Project) => p.files.filter((f) => f.status !== "same").length;

function visibleFiles(): FileEntry[] {
  const t = TABS.find((x) => x.id === state.tab)!;
  const q = state.query.trim().toLowerCase();
  const files = project().files.filter((f) => t.test(f) && (!q || f.path.toLowerCase().includes(q)) && passesFilters(f));
  const col = COLS.find((c) => c.id === state.sort.col)!;
  const dir = state.sort.dir;
  return files.sort((a, b) => {
    const x = col.sort!(a), y = col.sort!(b);
    return (x < y ? -1 : x > y ? 1 : 0) * dir;
  });
}

// Donut ring for the collapsed sidebar: one arc per category, total in the middle.
function ringHtml(rows: { bytes: number; color: string }[], total: number, cost: number) {
  const r = 17, c = 2 * Math.PI * r, gap = rows.length > 1 ? 1.5 : 0;
  let off = 0;
  const arcs = rows
    .map((x) => {
      const len = total ? (x.bytes / total) * c : 0;
      const a = `<circle cx="22" cy="22" r="${r}" fill="none" stroke="${x.color}" stroke-width="4" stroke-dasharray="${Math.max(0, len - gap).toFixed(2)} ${c.toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}"></circle>`;
      off += len;
      return a;
    })
    .join("");
  const gb = total / GB;
  const label = gb >= 100 ? Math.round(gb) : gb >= 10 ? Math.round(gb) : gb.toFixed(1);
  return `<span class="ring">
    <svg viewBox="0 0 44 44" aria-hidden="true"><circle cx="22" cy="22" r="${r}" fill="none" stroke="var(--surface-3)" stroke-width="4"></circle><g transform="rotate(-90 22 22)">${arcs}</g></svg>
    <span class="ring__n">${label}<small>GB</small></span>
  </span><span class="ring__cost">$${cost.toFixed(2)}</span>`;
}

function renderProjects() {
  $("projects").innerHTML = projects
    .map((p) => {
      const n = changesOf(p);
      const ini = p.name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
      return `<button class="proj ${p.id === state.projectId && state.view === "project" ? "is-active" : ""}" data-id="${p.id}" title="${esc(p.name)}${n ? `, ${n} changes` : ", in sync"}">
        <span class="proj__ini">${esc(ini)}<i class="${n ? "" : "is-clean"}"></i></span>
        <span class="proj__name">${esc(p.name)}</span>
        <span class="proj__badge ${n ? "" : "is-clean"}" title="${n ? n + " files differ" : "In sync"}">${n || "\u2713"}</span>
        <span class="proj__sub">${pprefs[p.id]?.archived ? "Archived, in the cloud only" : `Pushed ${esc(p.lastPush)} by ${esc(p.lastPushBy)}`}</span>
      </button>`;
    })
    .join("");

  const all = projects.flatMap((p) => p.files);
  const total = cloudTotal();
  $("storage").innerHTML = `
    <div class="storage__top"><span class="side__txt">Cloud storage</span><b>${fmtSize(total)}</b></div>
    <div class="storage__cost"><span><span class="side__txt">About </span>$${monthly(total).toFixed(2)}<span class="side__txt"> a month</span><span class="rail__txt">/mo</span></span><span class="storage__more">Dashboard</span></div>`;
  $("storage").insertAdjacentHTML("beforeend", ringHtml(breakdown(all, "cloud"), total, monthly(total)));
  $("storage").title = `Cloud storage: ${fmtSize(total)}, about $${monthly(total).toFixed(2)} a month. Click for details.`;
  $("storage").classList.toggle("is-active", state.view === "storage");
  $("storage").classList.toggle("is-over", overBudget());
  if (overBudget()) $("storage").title = `Over your $${state.settings.budget} a month budget. ` + $("storage").title;
}

// Storage breakdown. "Cloud" counts every kept version of a file; "This PC" counts the local copy.

// Clean-up rules: editable patterns for autosaves, backup saves and caches.
// "*" matches inside one folder, "**" across folders. A pattern without "/" matches the file name anywhere.
interface CleanRule {
  pattern: string;
  on: boolean;
  note: string;
}
const DEFAULT_RULES: CleanRule[] = [
  { pattern: "*.blend1", on: true, note: "Blender backup saves" },
  { pattern: "*.blend2", on: true, note: "Older Blender backup saves" },
  { pattern: "**/autosave/**", on: true, note: "Substance Painter autosave folders" },
  { pattern: "*_autosave_*", on: true, note: "Autosave copies" },
  { pattern: "**/QuickSave/**", on: true, note: "ZBrush QuickSave" },
  { pattern: "*.tmp", on: true, note: "Temporary files" },
  { pattern: "*.bak", on: true, note: "Backup copies" },
  { pattern: "**/cache/**", on: false, note: "Simulation and render caches" },
];
let rules: CleanRule[] = (() => {
  try {
    return JSON.parse(localStorage.getItem("duskvault.clean") || "null") || structuredClone(DEFAULT_RULES);
  } catch {
    return structuredClone(DEFAULT_RULES);
  }
})();
const saveRules = () => localStorage.setItem("duskvault.clean", JSON.stringify(rules));

const reCache = new Map<string, RegExp | null>();
function globRe(pattern: string): RegExp | null {
  if (reCache.has(pattern)) return reCache.get(pattern)!;
  let re: RegExp | null = null;
  const p = pattern.trim().replace(/\\/g, "/");
  if (p) {
    const body = p
      .replace(/[.+^${}()|[\]]/g, "\\$&")
      .replace(/\*\*\//g, "\u0001")
      .replace(/\*\*/g, "\u0002")
      .replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]")
      .replace(/\u0001/g, "(.*/)?")
      .replace(/\u0002/g, ".*");
    try {
      re = new RegExp((p.includes("/") ? "^" : "(^|/)") + body + "$", "i");
    } catch {
      re = null;
    }
  }
  reCache.set(pattern, re);
  return re;
}
const ruleOf = (path: string) => rules.find((r) => r.on && globRe(r.pattern)?.test(path));
const isJunk = (path: string) => !!ruleOf(path);

const CATS: { id: string; label: string; color: string; exts: string[] }[] = [
  { id: "junk", label: "Autosaves and backups", color: "#f0b44c", exts: [] },
  { id: "zbrush", label: "ZBrush", color: "#f63049", exts: ["zpr", "ztl"] },
  { id: "substance", label: "Substance", color: "#5aa9f0", exts: ["spp", "sbsar", "sbs"] },
  { id: "blender", label: "Blender", color: "#4cc38a", exts: ["blend"] },
  { id: "tex", label: "Textures and renders", color: "#a77bff", exts: ["png", "jpg", "jpeg", "tga", "exr", "tif", "tiff", "psd"] },
  { id: "mesh", label: "Meshes", color: "#3fc7c9", exts: ["fbx", "obj", "glb", "gltf", "abc"] },
  { id: "other", label: "Other", color: "#9a9a9a", exts: [] },
];
// Calm, theme-matched colors: every type is a shade between the panel color and the theme
// accent, and only autosaves (the thing to clean up) get the full accent.
const TONE: Record<string, number> = { junk: 78, zbrush: 40, substance: 32, blender: 25, tex: 19, mesh: 13, other: 7 };
for (const c of CATS) c.color = `color-mix(in srgb, var(--accent) ${TONE[c.id]}%, var(--surface-3))`;
function catOf(f: FileEntry): string {
  if (isJunk(f.path)) return "junk";
  const e = extOf(f.path);
  return CATS.find((c) => c.exts.includes(e))?.id || "other";
}

type Where = "cloud" | "local";
const bytesOf = (f: FileEntry, where: Where) =>
  where === "cloud" ? (f.remote ? f.cloudBytes ?? f.size * Math.max(1, f.versions) : 0) : f.local ? f.size : 0;
const cloudTotal = () => projects.reduce((s, p) => s + p.files.reduce((a, f) => a + bytesOf(f, "cloud"), 0), 0);
const prov = () => PROVIDERS[state.settings.provider] || PROVIDERS.b2;
/** Monthly bill for this many bytes stored, at the chosen service's price. */
const monthly = (b: number) => {
  const p = prov();
  const tb = Math.max(0, b / GB - p.freeGB) / 1024;
  return (p.minTB && b > 0 ? Math.max(p.minTB, tb) : tb) * p.perTB;
};
/** Price of this many bytes a month, with no free tier (for "frees about $x"). */
const priceOf = (b: number) => (b / GB / 1024) * prov().perTB;

function breakdown(files: FileEntry[], where: Where) {
  return CATS.map((c) => {
    const fs = files.filter((f) => catOf(f) === c.id && bytesOf(f, where) > 0);
    return { ...c, files: fs.length, bytes: fs.reduce((s, f) => s + bytesOf(f, where), 0) };
  }).filter((c) => c.bytes > 0);
}


const dash = {
  project: "all" as string, // "all" or a project id
  where: "cloud" as Where,
  cat: "" as string, // category picked in the list, "" = all
  types: new Set<string>(),
  zoom: "", // treemap folder being shown, "" = the top
};

function dashFiles(): { p: Project; f: FileEntry }[] {
  return projects
    .filter((p) => dash.project === "all" || p.id === dash.project)
    .flatMap((p) => p.files.map((f) => ({ p, f })))
    .filter(({ f }) => bytesOf(f, dash.where) > 0);
}

function dashTree(): TNode {
  const ofProject = (p: Project) =>
    buildTree(
      p.name,
      "@/" + p.id,
      p.files.map((f) => ({
        path: f.path,
        size: bytesOf(f, dash.where),
        color: CATS.find((c) => c.id === catOf(f))!.color,
        tip: dash.where === "cloud" && f.versions > 1 ? `${f.versions} versions kept` : undefined,
      })),
    );
  if (dash.project !== "all") return ofProject(projects.find((p) => p.id === dash.project)!);
  const kids = projects.map(ofProject).filter((n) => n.size > 0);
  return { name: "All projects", path: "@", size: kids.reduce((s, k) => s + k.size, 0), children: kids };
}

function drawDashMap() {
  const el = document.getElementById("tm");
  if (!el) return;
  const root = dashTree();
  const shown = (dash.zoom && findNode(root, dash.zoom)) || root;
  const catColor = dash.cat ? CATS.find((c) => c.id === dash.cat)?.color : "";
  drawTreemap(el, shown, { fmt: fmtSize, dim: (c) => !!catColor && c !== catColor });
  // Breadcrumb: the top, then each folder down to the one shown.
  const crumbs: TNode[] = [root];
  if (shown !== root) {
    const parts = shown.path.split("/");
    for (let i = 2; i <= parts.length; i++) {
      const n = findNode(root, parts.slice(0, i).join("/"));
      if (n && n !== root) crumbs.push(n);
    }
  }
  $("tm-crumbs").innerHTML = crumbs
    .map((n, i) => (i === crumbs.length - 1 ? `<b>${esc(n.name)}</b>` : `<button data-crumb="${esc(n.path)}">${esc(n.name)}</button>`))
    .join(`<span class="tm-sep">/</span>`) + `<span class="tm-crumb-size">${fmtSize(shown.size)}</span>`;
}
window.addEventListener("resize", () => {
  if (state.view === "storage") drawDashMap();
});

// ---------- file history: restore, milestones ----------

function openHistory(f: FileEntry) {
  const p = project();
  const h = isLive ? f.history || [] : historyOf(f);
  const name = f.path.slice(f.path.lastIndexOf("/") + 1);
  const dlg = $<HTMLDialogElement>("confirm");
  const pinned = h.filter((v) => v.pin).length;
  dlg.innerHTML = `<div class="modal__body modal__body--wide">
      <h2>History of ${esc(name)}</h2>
      <p>Keeps the last ${p.keep} version${p.keep === 1 ? "" : "s"}${pinned ? `, plus ${pinned === 1 ? "1 milestone that is" : `${pinned} milestones that are`} never replaced` : ""}. Restoring puts that version on this PC; the current file goes to the Recycle Bin, and you can push the restored one as the newest.</p>
      ${
        h.length
          ? `<div class="hist">${h
              .map(
                (v, i) => `<div class="hist__row ${v.pin ? "is-pin" : ""}">
              <div class="hist__when"><b>${fmtDate(v.at)}</b>${i === 0 ? ` <span class="tag tag--ok">latest</span>` : ""}${v.pin ? ` <span class="tag tag--pin">${esc(v.pin)}</span>` : ""}
                <small>${esc(v.by === me() ? "You" : v.by)}, ${fmtSize(v.size)}${v.note ? `. ${esc(v.note)}` : ""}</small></div>
              ${compareKind(f.path, false) ? `<button class="btn btn--ghost btn--sm" data-hcmp="${i}" title="Compare with ${f.local ? "the file on this PC" : "the newest version"}">Compare</button>` : ""}
              <button class="btn btn--ghost btn--sm" data-hpin="${i}">${v.pin ? "Unpin" : "Pin as milestone"}</button>
              <button class="btn btn--ghost btn--sm" data-hrestore="${i}">Restore</button>
            </div>`,
              )
              .join("")}</div>`
          : `<p class="faint">No versions in the cloud yet.</p>`
      }
    </div>
    <div class="modal__foot"><button class="btn btn--accent" id="h-close">Close</button></div>`;
  dlg.showModal();
  $("h-close").onclick = () => dlg.close();
  dlg.querySelectorAll<HTMLButtonElement>("[data-hpin]").forEach((b) => {
    b.onclick = async () => {
      const v = h[Number(b.dataset.hpin)];
      let label: string | null = null;
      if (!v.pin) {
        const ok = await ask(
          "Pin as a milestone",
          `<p>A milestone is kept for good, outside the ${p.keep} versions kept, until you unpin it.</p>
           <div class="field"><label for="pin-name">Name</label><input id="pin-name" value="Client review" maxlength="60"></div>`,
          "Pin",
        );
        label = ($<HTMLInputElement>("pin-name").value || "").trim() || "Milestone";
        if (!ok) return openHistory(f);
      }
      if (isLive) {
        try {
          await live.pin(conn(), p.id, f.path, v.v!, label);
          await loadProject(p.id);
        } catch (e) {
          return toast(String(e));
        }
        const nf = project().files.find((x) => x.path === f.path);
        render();
        return nf ? openHistory(nf) : dlg.close();
      }
      v.pin = label;
      openHistory(f);
    };
  });
  dlg.querySelectorAll<HTMLButtonElement>("[data-hcmp]").forEach((b) => {
    b.onclick = () => {
      dlg.close();
      openCompare(f, h[Number(b.dataset.hcmp)]);
    };
  });
  dlg.querySelectorAll<HTMLButtonElement>("[data-hrestore]").forEach((b) => {
    b.onclick = async () => {
      const v = h[Number(b.dataset.hrestore)];
      dlg.close();
      const ok = await ask(
        `Restore ${esc(name)} from ${fmtDate(v.at)}?`,
        `<p>${f.local ? "The file on this PC goes to the Recycle Bin and this version takes its place." : "This version is downloaded to this PC."} Nothing changes in the cloud until you push.</p>`,
        "Restore",
      );
      if (!ok) return;
      if (isLive) {
        try {
          await live.restore(conn(), p.id, f.path, v.v!);
          await loadProject(p.id);
        } catch (e) {
          return toast(String(e));
        }
      } else {
        f.local = new Date().toISOString();
        f.size = v.size;
        f.status = "local";
      }
      render();
      toast(`Restored ${name} from ${fmtDate(v.at)}`);
    };
  });
}

function openRowMenu(e: MouseEvent, f: FileEntry) {
  const p = project();
  showMenu(e, "row:" + f.path, f.path.slice(f.path.lastIndexOf("/") + 1), fmtSize(f.size), [
    { act: "history", label: "History", sub: f.versions ? `${f.versions} version${f.versions === 1 ? "" : "s"} in the cloud` : "Not in the cloud yet", on: f.versions > 0 },
    { act: "view", label: "View", sub: "Matcaps, UVs and channels", on: !!compareKind(f.path, false) },
    { act: "compare", label: "Compare", on: !!compareKind(f.path, false) },
    { act: "reveal", label: "Show in Explorer", on: !!f.local },
    { sep: true },
    f.lockedBy
      ? { act: "unlock", label: "Unlock", sub: f.lockedBy === me() ? "Others can edit it again" : `Locked by ${f.lockedBy}`, on: f.lockedBy === me() }
      : { act: "lock", label: "Lock for editing", sub: "Tells the others you're working on it", on: !state.settings.readOnly },
    { act: "share", label: "Copy share link", sub: p.encrypted ? "Not for encrypted projects" : f.remote ? "A private download link" : "Push it first", on: !!f.remote && !p.encrypted },
    { act: "export", label: state.selected.has(f.path) && state.selected.size > 1 ? `Export ${state.selected.size} files as a zip` : "Export as a zip", sub: "For a client or a store", on: !!f.local },
    { sep: true },
    { act: "cloudonly", label: "Keep in the cloud only", sub: f.status === "same" ? `Frees ${fmtSize(f.size)} on this PC` : "Push it first", on: f.status === "same" && !!f.local },
    { act: "trash", label: "Move to Recycle Bin", sub: f.local ? `${fmtSize(f.size)} on this PC` : "Not on this PC", on: !!f.local },
    { act: "cloud", label: "Delete from the cloud", sub: f.remote ? "All versions" : "Not in the cloud", on: !!f.remote, cls: "is-danger" },
  ]);
  void p;
}

async function checkBackups(p: Project) {
  toast("Checking every version in the cloud...");
  let r: { checked: number; issues: { path: string; issue: string }[] };
  if (isLive) {
    try {
      r = await live.verify(conn(), p.id);
    } catch (e) {
      return toast(String(e));
    }
  } else {
    r = { checked: p.files.reduce((s, f) => s + f.versions, 0), issues: [] };
  }
  await ask(
    r.issues.length ? `${r.issues.length} problem${r.issues.length === 1 ? "" : "s"} in ${esc(p.name)}` : `${esc(p.name)} is safe in the cloud`,
    r.issues.length
      ? `<p>Checked ${r.checked} versions. These are not as expected. Push the file again to make a fresh copy.</p><div class="modal__list">${r.issues.map((x) => `${esc(x.path)}: ${esc(x.issue)}`).join("<br>")}</div>`
      : `<p>All ${r.checked} versions are in ${esc(state.settings.bucket)}, each at the size it was pushed.</p>`,
    "OK",
  );
}

// ---------- team: activity, locks, share links ----------

async function setLock(f: FileEntry, on: boolean) {
  const name = f.path.slice(f.path.lastIndexOf("/") + 1);
  if (isLive) {
    try {
      const refused = await live.lock(conn(), state.projectId, [f.path], me(), on);
      if (refused.length) return toast(`Not changed: ${refused[0]}`);
      await loadProject(state.projectId);
    } catch (e) {
      return toast(String(e));
    }
  } else f.lockedBy = on ? me() : null;
  render();
  toast(on ? `${name} is locked. The others see you're working on it.` : `${name} is unlocked`);
}

async function openShare(f: FileEntry) {
  const name = f.path.slice(f.path.lastIndexOf("/") + 1);
  const ok = await ask(
    `Share ${esc(name)}`,
    `<p>Anyone with the link can download the newest version, without a Backblaze account, until it expires. Nobody can see your other files.</p>
     <div class="field"><label for="sh-h">Link works for</label><select id="sh-h"><option value="24">1 day</option><option value="72">3 days</option><option value="168" selected>7 days</option></select></div>`,
    "Copy link",
  );
  if (!ok) return;
  const hours = Number($<HTMLSelectElement>("sh-h").value);
  let url = "https://example.invalid/sample-link";
  if (isLive) {
    try {
      url = await live.share(conn(), state.projectId, f.path, null, hours);
    } catch (e) {
      return toast(String(e));
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast(`Link copied. It works for ${hours === 24 ? "1 day" : `${hours / 24} days`}.`);
  } catch {
    showFailures("Copy this link", [[url, ""]]);
  }
}

function sampleLog(p: Project): LogLine[] {
  const now = Date.now(), h = 3600000;
  const other = me() === "Robin" ? "Alex" : "Robin";
  const out: LogLine[] = [
    { at: new Date(now - 3 * h).toISOString(), by: other, kind: "push", note: "New belt UVs, fixed the strap normals", files: 4, bytes: 3.2 * GB },
    { at: new Date(now - 26 * h).toISOString(), by: me(), kind: "pull", note: null, files: 2, bytes: 410 * MB },
    { at: new Date(now - 50 * h).toISOString(), by: me(), kind: "push", note: "Blockout done", files: 11, bytes: 9.8 * GB },
    { at: new Date(now - 74 * h).toISOString(), by: other, kind: "delete", note: null, files: 6, bytes: 2.1 * GB },
    { at: new Date(now - 120 * h).toISOString(), by: other, kind: "push", note: null, files: 23, bytes: 14 * GB },
  ];
  return p.files.length ? out : [];
}

function openActivity() {
  const p = project();
  const log = isLive ? p.log || [] : sampleLog(p);
  const verb = { push: "pushed", pull: "pulled", delete: "deleted from the cloud" } as const;
  const dlg = $<HTMLDialogElement>("confirm");
  dlg.innerHTML = `<div class="modal__body modal__body--wide">
      <h2>Activity in ${esc(p.name)}</h2>
      ${
        log.length
          ? `<div class="hist">${log
              .map(
                (e) => `<div class="hist__row act-row act--${e.kind}"><span class="act-dot"></span>
              <span class="hist__when"><b>${esc(e.by === me() ? "You" : e.by)} ${verb[e.kind]} ${e.files} file${e.files === 1 ? "" : "s"}, ${fmtSize(e.bytes)}</b>
                <small>${fmtDate(e.at)}${e.note ? `. ${esc(e.note)}` : ""}</small></span></div>`,
              )
              .join("")}</div>`
          : `<p class="faint">Nothing yet. Pushes, pulls and deletes by anyone show up here.</p>`
      }
    </div>
    <div class="modal__foot"><button class="btn btn--accent" id="act-ok">Close</button></div>`;
  dlg.showModal();
  $("act-ok").onclick = () => dlg.close();
}

// ---------- updates ----------

const DOWNLOADS = "https://github.com/PW-PenumbraWorks/Duskvault/releases/latest";
/** The help pages (GitHub Pages). The one place to change when the public repo has its final address. */
const DOCS = "https://pw-penumbraworks.github.io/Duskvault/";
const openDocs = (page = "", anchor = "") => {
  const url = `${DOCS}${page}${anchor ? "#" + anchor : ""}`;
  openUrl(url).catch(() => window.open(url, "_blank"));
};

/** Looks for a newer version, at most once a day unless asked. The free installer is on the
 *  GitHub release page; nothing is downloaded by itself. */
async function checkUpdate(manual = false) {
  if (!inTauri()) return manual ? toast("Updates are checked in the Duskvault app") : undefined;
  const last = Number(localStorage.getItem("duskvault.updChecked") || 0);
  if (!manual && Date.now() - last < 86400000) return showUpdate(JSON.parse(localStorage.getItem("duskvault.upd") || "null"));
  try {
    const u = await live.checkUpdate();
    localStorage.setItem("duskvault.updChecked", String(Date.now()));
    localStorage.setItem("duskvault.upd", JSON.stringify(u));
    showUpdate(u);
    if (manual) toast(u ? `Version ${u.version} is out` : "You have the newest version");
  } catch (e) {
    if (manual) toast(`Couldn't check for updates: ${e}`);
  }
}

function showUpdate(u: { version: string; notes: string } | null) {
  const b = $<HTMLButtonElement>("upd");
  b.hidden = !u || u.version === appVersion;
  if (!u) return;
  b.innerHTML = `<span class="upd__dot"></span><span class="side__txt">Version ${esc(u.version)} is out</span>`;
  b.title = `${u.notes ? u.notes + "\n\n" : ""}Download the free installer from the release page`;
  b.onclick = () => import("@tauri-apps/plugin-opener").then((o) => o.openUrl(DOWNLOADS));
}

let appVersion = "";

// ---------- workflow: export package, Explorer, encryption ----------

async function exportZip(p: Project, paths: string[]) {
  if (!paths.length) return toast("Nothing on this PC to export");
  const bytes = paths.reduce((a, x) => a + (p.files.find((f) => f.path === x)?.size || 0), 0);
  if (!isLive) return toast(`Would export ${paths.length} file${paths.length === 1 ? "" : "s"}, ${fmtSize(bytes)}, as a zip`);
  const one = paths.length === 1 ? paths[0].slice(paths[0].lastIndexOf("/") + 1).replace(/\.[^.]+$/, "") : p.name;
  const dest = await pickSave("Save the package as", `${p.folder.replace(/[\\/]+$/, "")}\\..\\${one}.zip`);
  if (!dest) return;
  state.busy = true;
  render();
  const { listen } = await import("@tauri-apps/api/event");
  const stop = await listen<{ done: number; total: number }>("dv-export", (e) => toast(`Packing ${fmtSize(e.payload.done)} of ${fmtSize(e.payload.total)}`));
  try {
    const n = await live.exportPackage(p.folder, paths, dest);
    toast(`Saved ${fmtSize(n)} to ${dest.split(/[\\/]/).pop()}`);
  } catch (e) {
    toast(String(e));
  } finally {
    stop();
    state.busy = false;
    render();
  }
}

/** A folder from Explorer's right-click: open its project, or offer to add it. */
function openFolder(path: string) {
  const norm = (x: string) => x.replace(/[\\/]+$/, "").toLowerCase();
  const p = projects.find((q) => norm(path) === norm(q.folder) || norm(path).startsWith(norm(q.folder) + "\\"));
  if (p && isLive) {
    state.projectId = p.id;
    state.view = "project";
    localStorage.setItem("duskvault.current", p.id);
    loadProject(p.id).then(render).catch((e) => toast(String(e)));
    render();
  } else openAddProject(path);
}

async function encryptionBox(p: Project) {
  const box = $("ps-enc");
  if (p.encrypted && p.unlocked) {
    box.innerHTML = `<small>On. New versions are encrypted on this PC before they leave it, and this PC has the passphrase. Someone else needs the same passphrase to pull. Without it, encrypted files can't be restored by anyone, Penumbra Works included.</small>`;
    return;
  }
  box.innerHTML = p.encrypted
    ? `<label for="ps-pass">Passphrase</label><div class="pick"><input id="ps-pass" type="password" autocomplete="off"><button class="btn btn--ghost btn--sm" id="ps-encgo" type="button">Unlock</button></div>
       <small>This project is encrypted. Enter its passphrase once on this PC to pull and push.</small>`
    : `<div class="field--two"><div><label for="ps-pass">Passphrase</label><input id="ps-pass" type="password" autocomplete="off"></div>
       <div><label for="ps-pass2">Repeat it</label><input id="ps-pass2" type="password" autocomplete="off"></div></div>
       <div class="field__row" style="margin-top:8px"><button class="btn btn--ghost btn--sm" id="ps-encgo" type="button">Encrypt new versions</button></div>
       <small>Files are encrypted on this PC before upload, so the storage company can't read them. Versions already in the cloud stay as they are. It can't be turned off, share links stop working, and a lost passphrase means lost files: keep it in a password manager.</small>`;
  $("ps-encgo").onclick = async () => {
    const pass = $<HTMLInputElement>("ps-pass").value;
    if (!p.encrypted && pass !== $<HTMLInputElement>("ps-pass2").value) return toast("The two passphrases are different");
    if (!isLive) return toast("Encryption works in the Duskvault app with a real project");
    try {
      const turnedOn = await live.setPassphrase(conn(), p.id, pass);
      p.encrypted = true;
      p.unlocked = true;
      toast(turnedOn ? "Encryption is on. New versions are encrypted before upload." : "Unlocked on this PC");
      encryptionBox(p);
    } catch (e) {
      toast(String(e));
    }
  };
}

// ---------- space: cloud-only files, archive, budget ----------

const STALE_DAYS = 14;
/** Backed-up files untouched for two weeks: safe to keep in the cloud only. */
function freeable(p: Project) {
  const cut = Date.now() - STALE_DAYS * 86400000;
  return p.files.filter((f) => f.status === "same" && f.local && Date.parse(f.local) < cut).sort((a, b) => b.size - a.size);
}

/** Moves local copies of backed-up files to the Recycle Bin and marks them "Only in cloud". */
async function cloudOnly(p: Project, files: FileEntry[]) {
  const paths = files.map((f) => f.path);
  if (isLive) {
    await live.trash(p.id, paths);
    await live.forgetBase(p.id, paths);
    await loadProject(p.id);
  } else
    for (const f of files) {
      f.local = null;
      f.status = "cloud";
    }
}

async function openFreeUp(p: Project) {
  const list = freeable(p);
  const pick = new Set(list.map((f) => f.path));
  const dlg = $<HTMLDialogElement>("confirm");
  const draw = () => {
    const b = list.filter((f) => pick.has(f.path)).reduce((s, f) => s + f.size, 0);
    dlg.innerHTML = `<div class="modal__body modal__body--wide">
      <h2>Free up space in ${esc(p.name)}</h2>
      <p>These files are safely in the cloud and nobody touched them for ${STALE_DAYS} days. Their copies on this PC go to the Recycle Bin and they show as "Only in cloud"; pull one whenever you need it again.</p>
      ${
        list.length
          ? `<div class="hist">${list
              .slice(0, 200)
              .map(
                (f) => `<label class="hist__row fu-row"><span class="check"><input type="checkbox" data-fu="${esc(f.path)}" ${pick.has(f.path) ? "checked" : ""}><span class="check__box"></span></span>
                <span class="hist__when"><b>${esc(f.path.slice(f.path.lastIndexOf("/") + 1))}</b><small>${esc(f.path)}, last changed ${fmtDate(f.local!)}</small></span><span class="sv-num">${fmtSize(f.size)}</span></label>`,
              )
              .join("")}</div>`
          : `<p class="faint">Nothing to free up: every file is either recent or not backed up yet.</p>`
      }
    </div>
    <div class="modal__foot"><button class="btn btn--ghost" id="fu-no">Cancel</button>
      <button class="btn btn--accent" id="fu-go" ${pick.size ? "" : "disabled"}>Free up ${fmtSize(b)}</button></div>`;
    $("fu-no").onclick = () => dlg.close();
    dlg.querySelectorAll<HTMLInputElement>("[data-fu]").forEach((c) => (c.onchange = () => (c.checked ? pick.add(c.dataset.fu!) : pick.delete(c.dataset.fu!), draw())));
    $("fu-go").onclick = async () => {
      dlg.close();
      const go = list.filter((f) => pick.has(f.path));
      try {
        await cloudOnly(p, go);
      } catch (e) {
        return toast(String(e));
      }
      render();
      toast(`Freed ${fmtSize(go.reduce((s, f) => s + f.size, 0))} on this PC. The files are still in the cloud.`);
    };
  };
  dlg.showModal();
  draw();
}

async function archive(p: Project) {
  const open = p.files.filter((f) => ["local", "new", "conflict", "deleted"].includes(f.status));
  if (open.length) return toast(`Push the ${open.length} changed file${open.length === 1 ? "" : "s"} in ${p.name} first, then archive it`);
  const here = p.files.filter((f) => f.local);
  const b = here.reduce((s, f) => s + f.size, 0);
  const ok = await ask(
    `Archive ${esc(p.name)}?`,
    `<p>Duskvault checks every backup first. Then ${here.length} files, ${fmtSize(b)}, leave this PC for the Recycle Bin. The project stays in the list, and "Bring back to this PC" pulls everything again.</p>`,
    "Check and archive",
  );
  if (!ok) return;
  if (isLive) {
    toast("Checking every version in the cloud...");
    try {
      const r = await live.verify(conn(), p.id);
      if (r.issues.length) return showFailures(`Not archived: ${r.issues.length} backup problem${r.issues.length === 1 ? "" : "s"}`, r.issues.map((x) => [x.path, x.issue]));
    } catch (e) {
      return toast(String(e));
    }
  }
  try {
    await cloudOnly(p, here);
  } catch (e) {
    return toast(String(e));
  }
  pprefs[p.id] = { ...pprefs[p.id], archived: true };
  localStorage.setItem("duskvault.pprefs", JSON.stringify(pprefs));
  render();
  toast(`${p.name} is archived. ${fmtSize(b)} freed on this PC.`);
}

function unarchive(p: Project) {
  pprefs[p.id] = { ...pprefs[p.id], archived: false };
  localStorage.setItem("duskvault.pprefs", JSON.stringify(pprefs));
  state.projectId = p.id;
  state.view = "project";
  state.selected = new Set(p.files.filter((f) => STATUS[f.status].pull).map((f) => f.path));
  render();
  confirmTransfer("pull");
}

/** Monthly budget: a warning on the sidebar, and one Windows notification a month. */
function overBudget() {
  const cap = state.settings.budget;
  return cap > 0 && monthly(cloudTotal()) > cap;
}
function budgetTick() {
  if (!overBudget()) return;
  const month = new Date().toISOString().slice(0, 7);
  if (localStorage.getItem("duskvault.budgetTold") === month) return;
  localStorage.setItem("duskvault.budgetTold", month);
  notify("Cloud storage is over budget", `About $${monthly(cloudTotal()).toFixed(2)} a month, over your $${state.settings.budget} budget. Open Storage to see where it goes.`);
}

// ---------- right-click menu on the map ----------

function mapTarget(path: string) {
  const parts = path.split("/");
  const p = projects.find((x) => x.id === parts[1]);
  return p ? { p, rel: parts.slice(2).join("/") } : null;
}
const under = (p: Project, rel: string) => p.files.filter((f) => !rel || f.path === rel || f.path.startsWith(rel + "/"));

function ask(title: string, body: string, go: string, danger = false): Promise<boolean> {
  const dlg = $<HTMLDialogElement>("confirm");
  dlg.innerHTML = `<div class="modal__body"><h2>${title}</h2>${body}</div>
    <div class="modal__foot"><button class="btn btn--ghost" id="a-no">Cancel</button><button class="btn ${danger ? "btn--danger" : "btn--accent"}" id="a-yes">${go}</button></div>`;
  dlg.showModal();
  return new Promise((res) => {
    $("a-no").onclick = () => (dlg.close(), res(false));
    $("a-yes").onclick = () => (dlg.close(), res(true));
    dlg.onclose = () => res(false);
  });
}

function hideMenu() {
  const m = document.getElementById("ctx");
  if (m) m.hidden = true;
}

type MenuItem = { act?: string; label?: string; sub?: string; on?: boolean; cls?: string; sep?: boolean };
function showMenu(e: MouseEvent, key: string, title: string, sub: string, items: MenuItem[]) {
  let m = document.getElementById("ctx");
  if (!m) {
    m = document.createElement("div");
    m.id = "ctx";
    m.className = "ctx";
    document.body.append(m);
    m.addEventListener("click", (ev) => {
      const b = (ev.target as HTMLElement).closest<HTMLButtonElement>("button[data-act]");
      if (!b || b.disabled) return;
      hideMenu();
      const k = m!.dataset.path!;
      if (k.startsWith("row:")) rowAction(b.dataset.act!, k.slice(4));
      else mapAction(b.dataset.act!, k);
    });
    document.addEventListener("click", (ev) => !(ev.target as HTMLElement).closest("#ctx") && hideMenu());
    document.addEventListener("keydown", (ev) => ev.key === "Escape" && hideMenu());
    window.addEventListener("blur", hideMenu);
  }
  m.dataset.path = key;
  m.innerHTML =
    `<div class="ctx__head">${esc(title)}<small>${esc(sub)}</small></div>` +
    items
      .map((i) =>
        i.sep
          ? "<hr>"
          : `<button data-act="${i.act}" class="${i.cls || ""}" ${i.on === false ? "disabled" : ""}><span>${i.label}</span>${i.sub ? `<small>${i.sub}</small>` : ""}</button>`,
      )
      .join("");
  m.hidden = false;
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.min(e.clientX, window.innerWidth - w - 8) + "px";
  m.style.top = Math.min(e.clientY, window.innerHeight - h - 8) + "px";
}

function rowAction(act: string, path: string) {
  const f = project().files.find((x) => x.path === path);
  if (!f) return;
  if (act === "history") return openHistory(f);
  if (act === "view") return openCompare(f, null, true);
  if (act === "compare") return openCompare(f);
  if (act === "lock" || act === "unlock") return setLock(f, act === "lock");
  if (act === "share") return openShare(f);
  if (act === "export") {
    const p = project();
    const paths = state.selected.has(f.path) && state.selected.size > 1 ? [...state.selected].filter((x) => p.files.find((g) => g.path === x)?.local) : [f.path];
    return exportZip(p, paths);
  }
  if (act === "cloudonly")
    return cloudOnly(project(), [f])
      .then(() => (render(), toast(`${f.path.slice(f.path.lastIndexOf("/") + 1)} is now in the cloud only`)))
      .catch((e) => toast(String(e)));
  // The rest work the same as on the map.
  mapAction(act, `@/${state.projectId}/${path}`);
}

function openMapMenu(e: MouseEvent, path: string, isDir: boolean) {
  const t = mapTarget(path);
  if (!t) return;
  const { p, rel } = t;
  const files = under(p, rel);
  const local = files.filter((f) => f.local);
  const cloud = files.filter((f) => f.remote);
  const lb = local.reduce((s, f) => s + f.size, 0);
  const cb = cloud.reduce((s, f) => s + bytesOf(f, "cloud"), 0);
  const name = rel ? rel.slice(rel.lastIndexOf("/") + 1) : p.name;
  showMenu(e, path, name, `${files.length} file${files.length === 1 ? "" : "s"}`, [
    ...(isDir ? [{ act: "open", label: "Open in the map" }] : []),
    { act: "reveal", label: "Show in Explorer", on: local.length > 0 },
    { sep: true },
    { act: "trash", label: "Move to Recycle Bin", sub: local.length ? `${local.length} file${local.length === 1 ? "" : "s"}, ${fmtSize(lb)} on this PC` : "Not on this PC", on: local.length > 0 && !!rel },
    { act: "cloud", label: "Delete from the cloud", sub: cloud.length ? `All versions, ${fmtSize(cb)}` : "Not in the cloud", on: cloud.length > 0, cls: "is-danger" },
  ]);
}

async function mapAction(act: string, path: string) {
  const t = mapTarget(path);
  if (!t) return;
  const { p, rel } = t;
  const files = under(p, rel);
  const name = rel ? rel.slice(rel.lastIndexOf("/") + 1) : p.name;
  if (act === "open") {
    dash.zoom = path;
    return drawDashMap();
  }
  if (act === "reveal") {
    const full = p.folder.replace(/[\\/]+$/, "") + (rel ? "\\" + rel.replace(/\//g, "\\") : "");
    if (!isLive) return toast("Show in Explorer works on real projects");
    return revealItemInDir(full).catch((e) => toast(String(e)));
  }
  if (act === "trash") {
    const local = files.filter((f) => f.local);
    const b = local.reduce((s, f) => s + f.size, 0);
    const ok = await ask(
      `Move ${esc(name)} to the Recycle Bin?`,
      `<p>${local.length} file${local.length === 1 ? "" : "s"}, ${fmtSize(b)}, leave this PC. You can restore them from the Windows Recycle Bin. Copies in the cloud are not touched.</p>`,
      "Move to Recycle Bin",
    );
    if (!ok) return;
    if (isLive) {
      try {
        await live.trash(p.id, [rel]);
        await loadProject(p.id);
      } catch (e) {
        return toast(String(e));
      }
    } else {
      for (const f of local) {
        f.local = null;
        f.status = f.remote ? "cloud" : "same";
      }
      p.files = p.files.filter((f) => f.local || f.remote);
    }
    render();
    return toast(`Moved ${local.length} file${local.length === 1 ? "" : "s"} to the Recycle Bin, ${fmtSize(b)} freed on this PC`);
  }
  if (act === "cloud") {
    const cloud = files.filter((f) => f.remote);
    const b = cloud.reduce((s, f) => s + bytesOf(f, "cloud"), 0);
    const onlyCloud = cloud.filter((f) => !f.local).length;
    const ok = await ask(
      `Delete ${esc(name)} from the cloud?`,
      `<p>Every kept version of ${cloud.length} file${cloud.length === 1 ? "" : "s"} is deleted from ${esc(state.settings.bucket)}, freeing ${fmtSize(b)} (about $${priceOf(b).toFixed(2)} a month). Files on this PC stay.</p>
       <div class="modal__warn">This can't be undone.${onlyCloud ? ` ${onlyCloud} of these files are not on this PC, so they will be gone for good.` : ""}</div>`,
      "Delete from the cloud",
      true,
    );
    if (!ok) return;
    if (isLive) {
      try {
        await live.deleteCloud(conn(), p.id, [rel], me());
        await loadProject(p.id);
      } catch (e) {
        return toast(String(e));
      }
    } else {
      for (const f of cloud) {
        f.remote = null;
        f.versions = 0;
        f.history = [];
        f.status = "new";
      }
      p.files = p.files.filter((f) => f.local || f.remote);
    }
    render();
    return toast(`Deleted ${cloud.length} file${cloud.length === 1 ? "" : "s"} from the cloud, ${fmtSize(b)} freed`);
  }
}

let filesOpen = localStorage.getItem("duskvault.dashFiles") === "1";

function renderDash() {
  const pool = dashFiles();
  const files = pool.map((x) => x.f);
  const total = files.reduce((s, f) => s + bytesOf(f, dash.where), 0);
  const cats = breakdown(files, dash.where);
  const junk = cats.find((c) => c.id === "junk");
  const pct = (b: number) => (total ? Math.round((b / total) * 100) : 0);
  const chip = (attr: string, val: string, label: string, on: boolean) =>
    `<button class="chip ${on ? "is-on" : ""}" data-${attr}="${esc(val)}">${esc(label)}</button>`;

  const types = [...new Set(pool.filter(({ f }) => !dash.cat || catOf(f) === dash.cat).map(({ f }) => extOf(f.path)))].sort();
  const list = pool
    .filter(({ f }) => (!dash.cat || catOf(f) === dash.cat) && (!dash.types.size || dash.types.has(extOf(f.path))))
    .sort((x, y) => bytesOf(y.f, dash.where) - bytesOf(x.f, dash.where));
  const listBytes = list.reduce((s, x) => s + bytesOf(x.f, dash.where), 0);
  const catLabel = dash.cat ? CATS.find((c) => c.id === dash.cat)!.label : "All files";


  $("view-storage").innerHTML = `
    <header class="head">
      <div class="head__info">
        <h1 class="head__title">Storage</h1>
        <div class="head__meta"><span>Where your gigabytes go, ${dash.where === "cloud" ? `on ${esc(prov().name)}, counting every kept version` : "in your project folders on this PC"}.</span></div>
      </div>
    </header>
    <div class="dash__filters">
      <div class="seg">${chip("where", "cloud", "In the cloud", dash.where === "cloud")}${chip("where", "local", "On this PC", dash.where === "local")}</div>
      <div class="chips">${chip("proj", "all", "All projects", dash.project === "all")}${projects.map((p) => chip("proj", p.id, p.name, dash.project === p.id)).join("")}</div>
    </div>
    <div class="dash">
      <div class="cards">
        <div class="card"><span class="card__k">Total</span><b class="card__v">${fmtSize(total)}</b><span class="card__s">${files.length} files</span></div>
        <div class="card"><span class="card__k">${dash.where === "cloud" ? "Monthly cost" : `Would cost in ${esc(prov().short)}`}</span><b class="card__v">$${monthly(dash.where === "cloud" && dash.project === "all" ? total : total + 10 * GB).toFixed(2)}</b><span class="card__s">${
          dash.where === "cloud" && dash.project === "all"
            ? state.settings.budget
              ? `${overBudget() ? "over" : "within"} your $${state.settings.budget} budget`
              : prov().freeGB ? `first ${prov().freeGB} GB free` : prov().minTB ? `billed as at least ${prov().minTB} TB` : prov().perTB ? "standard storage" : "nothing billed"
            : prov().perTB ? `per month at $${prov().perTB} per TB` : "nothing billed"
        }</span></div>
        ${
          dash.where === "local"
            ? (() => {
                const ps = dash.project === "all" ? projects : projects.filter((p) => p.id === dash.project);
                const fb = ps.flatMap(freeable).reduce((s, f) => s + f.size, 0);
                return `<div class="card ${fb ? "" : "is-empty"}"><span class="card__k">Can be cloud only</span><b class="card__v">${fb ? fmtSize(fb) : "None"}</b>
                  <span class="card__s">Backed up and untouched for ${STALE_DAYS} days</span>
                  ${fb ? ps.map((p) => (freeable(p).length ? `<button class="btn btn--sm card__btn" data-freeup="${esc(p.id)}">Free up ${ps.length > 1 ? esc(p.name) : "space"}</button>` : "")).join("") : ""}</div>`;
              })()
            : ""
        }
        <div class="card card--warn ${junk ? "" : "is-empty"}">
          <span class="card__k">Autosaves and backups</span>
          <b class="card__v">${junk ? fmtSize(junk.bytes) : "None"}</b>
          <span class="card__s">${junk ? `${pct(junk.bytes)}% of this, in ${junk.files} files` : "Nothing to clean up"}</span>
          ${junk ? `<button class="btn btn--sm card__btn" id="dash-junk">Stop backing these up</button>` : ""}
        </div>
      </div>

      <section class="panel">
        <div class="panel__head"><h2>Where it goes</h2><span>Bigger square, more space. Click a folder to open it, hover for details.</span></div>
        <div class="tm-crumbs" id="tm-crumbs"></div>
        <div class="tm" id="tm"></div>
        <div class="tm-legend">${cats
          .map(
            (c) => `<button class="tm-key ${dash.cat === c.id ? "is-on" : ""}" data-cat="${c.id}" title="Highlight ${esc(c.label.toLowerCase())}">
              <i style="background:${c.color}"></i>${c.label}${c.id === "junk" ? ` <span class="tag">cleanable</span>` : ""}<b>${fmtSize(c.bytes)}</b><span>${pct(c.bytes)}%</span></button>`,
          )
          .join("")}</div>
      </section>

      <section class="panel fold-panel ${filesOpen ? "" : "is-shut"}">
        <div class="panel__head fold-head" id="dash-files-toggle"><span class="group__chev" aria-hidden="true"></span><h2>${esc(catLabel === "All files" ? "Biggest files" : catLabel)}</h2><span>${list.length} files, ${fmtSize(listBytes)}</span>
          ${dash.cat ? `<button class="btn btn--ghost btn--sm" data-cat="">Show all types</button>` : ""}</div>
        <div class="fold-body">
        <div class="chips dash__types">${types.map((t) => chip("type", t, "." + t, dash.types.has(t))).join("")}</div>
        <div class="dfiles">${list
          .slice(0, 40)
          .map(({ p, f }) => {
            const c = CATS.find((x) => x.id === catOf(f))!;
            const b = bytesOf(f, dash.where);
            return `<div class="dfile">
              <span class="sv-dot" style="background:${c.color}"></span>
              <span class="dfile__name" title="${esc(f.path)}">${esc(f.path.slice(f.path.lastIndexOf("/") + 1))}<small>${esc(p.name)} / ${esc(f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "")}</small></span>
              <span class="dfile__v">${dash.where === "cloud" && f.versions > 1 ? `${f.versions} versions` : ""}</span>
              <span class="sv-num">${fmtSize(b)}</span>
            </div>`;
          })
          .join("")}</div>
        </div>
      </section>
    </div>`;
  requestAnimationFrame(drawDashMap);
}

function openDash(projectId = "all") {
  dash.zoom = "";
  dash.project = projectId;
  dash.cat = "";
  dash.types.clear();
  state.view = "storage";
  render();
}

const clean = { scope: "project" as "project" | "all", rulesOpen: false, skip: new Set<string>(), cloud: true, stop: true };

function openClean(rulesOpen = false) {
  clean.scope = "project";
  clean.rulesOpen = rulesOpen;
  clean.skip.clear();
  clean.cloud = true;
  clean.stop = true;
  const dlg = $<HTMLDialogElement>("clean");
  drawClean();
  if (!dlg.open) dlg.showModal();
}

function cleanMatches() {
  return projects
    .filter((p) => clean.scope === "all" || p.id === state.projectId)
    .flatMap((p) => p.files.filter((f) => f.local).map((f) => ({ p, f, rule: ruleOf(f.path) })))
    .filter((x) => x.rule) as { p: Project; f: FileEntry; rule: CleanRule }[];
}

function drawClean() {
  const dlg = $<HTMLDialogElement>("clean");
  const all = cleanMatches();
  const key = (x: { p: Project; f: FileEntry }) => x.p.id + ":" + x.f.path;
  const picked = all.filter((x) => !clean.skip.has(key(x)));
  const localBytes = picked.reduce((s, x) => s + x.f.size, 0);
  const cloudBytes = picked.reduce((s, x) => s + (x.f.remote ? x.f.size * Math.max(1, x.f.versions) : 0), 0);
  const inCloud = picked.filter((x) => x.f.remote).length;
  const counts = new Map<CleanRule, number>();
  for (const x of all) counts.set(x.rule, (counts.get(x.rule) || 0) + 1);

  const groups = rules
    .filter((r) => r.on)
    .map((r) => ({ r, items: all.filter((x) => x.rule === r) }))
    .filter((g) => g.items.length);

  const scroll = dlg.querySelector(".clean__list")?.scrollTop || 0;
  dlg.innerHTML = `<div class="modal__body">
      <h2>Clean up</h2>
      <p>Files matching your clean-up rules. They go to the Windows Recycle Bin, so you can still get them back.</p>
      <div class="clean__top">
        <div class="seg">
          <button class="chip ${clean.scope === "project" ? "is-on" : ""}" data-scope="project">${esc(project().name)}</button>
          <button class="chip ${clean.scope === "all" ? "is-on" : ""}" data-scope="all">All projects</button>
        </div>
        <button class="btn btn--ghost btn--sm" id="cl-rules">${clean.rulesOpen ? "Hide rules" : "Edit rules"}</button>
      </div>
      ${
        clean.rulesOpen
          ? `<div class="rules">
          <div class="rules__head"><span></span><span>Pattern</span><span>What it is</span><span>Matches</span><span></span></div>
          ${rules
            .map(
              (r, i) => `<div class="rule ${r.on ? "" : "is-off"} ${globRe(r.pattern) ? "" : "is-bad"}">
              <label class="check"><input type="checkbox" data-rule-on="${i}" ${r.on ? "checked" : ""}><span class="check__box"></span></label>
              <input class="mono-input" data-rule-pat="${i}" value="${esc(r.pattern)}" placeholder="*.blend1" spellcheck="false">
              <input data-rule-note="${i}" value="${esc(r.note)}" placeholder="Description">
              <span class="rule__n">${r.on ? counts.get(r) || 0 : "off"}</span>
              <button class="rule__x" data-rule-del="${i}" title="Remove rule" aria-label="Remove rule">\u00d7</button>
            </div>`,
            )
            .join("")}
          <div class="rules__foot">
            <button class="btn btn--ghost btn--sm" id="cl-add">+ Add rule</button>
            <button class="btn btn--ghost btn--sm" id="cl-reset">Reset to defaults</button>
            <span class="rules__help">* matches inside a folder, ** across folders. No / means any folder.</span>
          </div>
        </div>`
          : ""
      }
      <div class="clean__list">${
        groups.length
          ? groups
              .map(
                (g) => `<div class="cg">
              <div class="cg__head"><b class="mono">${esc(g.r.pattern)}</b><span>${esc(g.r.note)}</span>
                <span class="cg__n">${g.items.length} file${g.items.length > 1 ? "s" : ""}, ${fmtSize(g.items.reduce((s, x) => s + x.f.size, 0))}</span></div>
              ${g.items
                .map(
                  (x) => `<label class="cf">
                  <span class="check"><input type="checkbox" data-cf="${esc(key(x))}" ${clean.skip.has(key(x)) ? "" : "checked"}><span class="check__box"></span></span>
                  <span class="cf__name" title="${esc(x.f.path)}">${esc(x.f.path)}${clean.scope === "all" ? `<small>${esc(x.p.name)}</small>` : ""}</span>
                  <span class="cf__cloud">${x.f.remote ? `${x.f.versions} in cloud` : "not backed up"}</span>
                  <span class="cf__size">${fmtSize(x.f.size)}</span>
                </label>`,
                )
                .join("")}
            </div>`,
              )
              .join("")
          : `<div class="clean__empty">Nothing matches your rules here. Nice and tidy.</div>`
      }</div>
      <div class="field field--row"><label class="check"><input type="checkbox" id="cl-cloud" ${clean.cloud ? "checked" : ""}><span class="check__box"></span><span>Also delete their cloud copies${inCloud ? `, freeing ${fmtSize(cloudBytes)} (${inCloud} files)` : ""}</span></label></div>
      <div class="field field--row"><label class="check"><input type="checkbox" id="cl-stop" ${clean.stop ? "checked" : ""}><span class="check__box"></span><span>Stop backing up files that match these rules</span></label></div>
    </div>
    <div class="modal__foot">
      <span class="pv-hint clean__sum">${picked.length ? `${picked.length} files, ${fmtSize(localBytes)} on this PC` : ""}</span>
      <button class="btn btn--ghost" id="cl-cancel">Close</button>
      <button class="btn btn--accent" id="cl-go" ${picked.length ? "" : "disabled"}>Clean up ${picked.length || ""} file${picked.length === 1 ? "" : "s"}</button>
    </div>`;
  const list = dlg.querySelector(".clean__list");
  if (list) list.scrollTop = scroll;
}

async function runCleanLive() {
  const key = (x: { p: Project; f: FileEntry }) => x.p.id + ":" + x.f.path;
  const picked = cleanMatches().filter((x) => !clean.skip.has(key(x)));
  const byProject = new Map<Project, FileEntry[]>();
  for (const { p, f } of picked) byProject.set(p, [...(byProject.get(p) || []), f]);
  const local = picked.filter((x) => x.f.local).reduce((s, x) => s + x.f.size, 0);
  const cloud = clean.cloud ? picked.filter((x) => x.f.remote).reduce((s, x) => s + bytesOf(x.f, "cloud"), 0) : 0;
  $<HTMLDialogElement>("clean").close();
  try {
    for (const [p, files] of byProject) {
      const here = files.filter((f) => f.local).map((f) => f.path);
      if (here.length) await live.trash(p.id, here);
      const there = files.filter((f) => f.remote).map((f) => f.path);
      if (clean.cloud && there.length) await live.deleteCloud(conn(), p.id, there, me());
      else if (there.length) await live.forgetBase(p.id, there);
      if (clean.stop) {
        p.skipJunk = true;
        savePrefs(p);
      }
      await loadProject(p.id);
    }
  } catch (e) {
    toast(String(e));
  }
  state.selected.clear();
  render();
  toast(`Moved ${picked.length} files to the Recycle Bin, ${fmtSize(local)} freed on this PC${cloud ? ` and ${fmtSize(cloud)} in the cloud` : ""}.`);
}

function runClean() {
  if (isLive) return void runCleanLive();
  const key = (x: { p: Project; f: FileEntry }) => x.p.id + ":" + x.f.path;
  const picked = cleanMatches().filter((x) => !clean.skip.has(key(x)));
  const local = picked.reduce((s, x) => s + x.f.size, 0);
  let cloud = 0;
  for (const { p, f } of picked) {
    if (f.remote && !clean.cloud) {
      f.local = null;
      f.status = "remote";
    } else {
      if (f.remote) cloud += f.size * Math.max(1, f.versions);
      p.files.splice(p.files.indexOf(f), 1);
    }
    state.selected.delete(f.path);
    if (clean.stop) p.skipJunk = true;
  }
  $<HTMLDialogElement>("clean").close();
  render();
  toast(`Moved ${picked.length} files to the Recycle Bin, ${fmtSize(local)} freed on this PC${cloud ? ` and ${fmtSize(cloud)} in the cloud` : ""}.`);
}

function wireClean() {
  const dlg = $<HTMLDialogElement>("clean");
  dlg.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const sc = t.closest<HTMLElement>("[data-scope]");
    if (sc) {
      clean.scope = sc.dataset.scope as "project" | "all";
      return drawClean();
    }
    if (t.closest("#cl-rules")) {
      clean.rulesOpen = !clean.rulesOpen;
      return drawClean();
    }
    if (t.closest("#cl-add")) {
      rules.push({ pattern: "", on: true, note: "" });
      saveRules();
      drawClean();
      dlg.querySelector<HTMLInputElement>(`[data-rule-pat="${rules.length - 1}"]`)?.focus();
      return;
    }
    if (t.closest("#cl-reset")) {
      rules = structuredClone(DEFAULT_RULES);
      saveRules();
      return drawClean();
    }
    const del = t.closest<HTMLElement>("[data-rule-del]");
    if (del) {
      rules.splice(Number(del.dataset.ruleDel), 1);
      saveRules();
      return drawClean();
    }
    if (t.closest("#cl-cancel")) {
      dlg.close();
      render();
      return;
    }
    if (t.closest("#cl-go")) runClean();
  });
  dlg.addEventListener("change", (e) => {
    const t = e.target as HTMLInputElement;
    const d = t.dataset;
    if (d.cf) clean.skip[t.checked ? "delete" : "add"](d.cf);
    else if (d.ruleOn) rules[Number(d.ruleOn)].on = t.checked;
    else if (d.rulePat) rules[Number(d.rulePat)].pattern = t.value.trim();
    else if (d.ruleNote) rules[Number(d.ruleNote)].note = t.value.trim();
    else if (t.id === "cl-cloud") clean.cloud = t.checked;
    else if (t.id === "cl-stop") clean.stop = t.checked;
    if (d.ruleOn || d.rulePat || d.ruleNote) saveRules();
    drawClean();
  });
  dlg.addEventListener("close", () => render());
}

function stopBackingUpJunk() {
  const pool = dashFiles().filter(({ f }) => catOf(f) === "junk");
  const cloud = pool.reduce((s, { f }) => s + bytesOf(f, "cloud"), 0);
  const dlg = $<HTMLDialogElement>("confirm");
  dlg.innerHTML = `<div class="modal__body">
      <h2>Stop backing up ${pool.length} autosave and backup files?</h2>
      <p>Duskvault will ignore these from now on, and any new ones that match the same patterns. The files stay on your PC. Their cloud copies are deleted, freeing ${fmtSize(cloud)}.</p>
      <div class="modal__list">${pool.map(({ p, f }) => `${esc(p.name)} / ${esc(f.path)}`).join("<br>")}</div>
    </div>
    <div class="modal__foot">
      <button class="btn btn--ghost" id="j-cancel">Cancel</button>
      <button class="btn btn--accent" id="j-go">Stop backing up</button>
    </div>`;
  dlg.showModal();
  $("j-cancel").onclick = () => dlg.close();
  $("j-go").onclick = async () => {
    dlg.close();
    if (isLive) {
      const byP = new Map<Project, string[]>();
      for (const { p, f } of pool) byP.set(p, [...(byP.get(p) || []), f.path]);
      try {
        for (const [p, paths] of byP) {
          await live.deleteCloud(conn(), p.id, paths, me());
          p.skipJunk = true;
          savePrefs(p);
          await loadProject(p.id);
        }
      } catch (e) {
        return toast(String(e));
      }
      render();
      return toast(`Ignoring autosaves and backups. Freed ${fmtSize(cloud)} in the cloud.`);
    }
    for (const { p, f } of pool) p.files.splice(p.files.indexOf(f), 1);
    render();
    toast(`Ignoring autosaves and backups. Freed ${fmtSize(cloud)} in the cloud.`);
  };
}

function renderHead() {
  const p = project();
  $("p-name").textContent = p.name;
  const mcats = breakdown(p.files, "cloud");
  const mtotal = mcats.reduce((s, c) => s + c.bytes, 0);
  // This project's share of the bill: storage past the free 10 GB is shared out by size.
  const all = cloudTotal();
  const share = all ? (monthly(all) * mtotal) / all : 0;
  const nChanges = changesOf(p);
  $("p-meta").innerHTML = `
    <span title="${esc(p.folder)}">${nChanges ? `<b>${nChanges}</b> changes` : "In sync"}</span>
    <span>Pushed <b>${esc(p.lastPush)}</b> by ${esc(p.lastPushBy)}</span>
    ${
      mtotal
        ? `<button class="meta-store" id="p-dash" title="${esc(mcats.map((c) => `${c.label}: ${fmtSize(c.bytes)}`).join("\n"))}\n\nClick for storage details">
<span class="ico ico--map" aria-hidden="true"></span><b>${fmtSize(mtotal)}</b><span class="meta-cost">about $${share.toFixed(2)} a month</span></button>`
        : ""
    }`;
  const junkLocal = p.files.filter((f) => f.local && isJunk(f.path));
  const jb = junkLocal.reduce((s, f) => s + f.size, 0);
  $("clean-btn").innerHTML = `<span class="ico ico--broom" aria-hidden="true"></span> Clean up${jb ? `<span class="clean-n">${fmtSize(jb)}</span>` : ""}`;
  $("clean-btn").classList.toggle("has-junk", jb > 0);

  const pending = p.files.filter((f) => f.status === "local" || f.status === "new");
  const r = $("reminder");
  const remindAfter = p.remind === "off" ? Infinity : p.remind ?? (state.settings.remind ? state.settings.remindDays : Infinity);
  r.hidden = true;
  if (pending.length && p.daysSincePush >= remindAfter)
    $("p-meta").insertAdjacentHTML(
      "beforeend",
      `<button class="remind-pill" id="remind-pick" title="${pending.length} files changed on this PC have not been backed up for ${p.daysSincePush} days. Click to select them.">${pending.length} not backed up for ${p.daysSincePush} days</button>`,
    );
}

const MAX_KEEP = 20;

function keepHtml(p: Project) {
  return `<div class="keep">
    <button class="keep__btn" data-keep="-1" ${p.keep <= 1 ? "disabled" : ""} aria-label="Keep fewer versions">\u2212</button>
    <span class="keep__n">${p.keep}</span>
    <button class="keep__btn" data-keep="1" ${p.keep >= MAX_KEEP ? "disabled" : ""} aria-label="Keep more versions">+</button>
  </div>`;
}

function renderProjectSettings() {
  const dlg = $<HTMLDialogElement>("psettings");
  if (!dlg.open) return;
  const p = project();
  const latest = p.files.reduce((s, f) => s + (f.remote ? f.size : 0), 0);
  const perVersion = fmtSize(latest);
  const cost = priceOf(latest).toFixed(2);
  const junkFiles = p.files.filter((f) => isJunk(f.path));
  $("ps-keep").innerHTML = `${keepHtml(p)}
    <small>Each extra version can add up to ${perVersion} (about $${cost} a month) if every file changes. Usually it is much less, because only changed files get new versions.</small>`;
  $("ps-junk-n").textContent = junkFiles.length
    ? `${junkFiles.length} autosave and backup files are tracked right now (${fmtSize(junkFiles.reduce((s, f) => s + f.size, 0))} each version).`
    : "No autosave or backup files are tracked in this project.";
}

function openProjectSettings() {
  const p = project();
  const dlg = $<HTMLDialogElement>("psettings");
  dlg.innerHTML = `<div class="modal__body">
      <h2>Project settings</h2>
      <p>${esc(p.name)}</p>
      <div class="field"><label for="ps-name">Project name</label><input id="ps-name" value="${esc(p.name)}"></div>
      <div class="field"><label>Folder on this PC</label>
        <div class="field__row"><input value="${esc(p.folder)}" readonly class="mono-input"><button class="btn btn--ghost btn--sm" id="ps-folder">Change</button></div></div>
      <div class="section-title">Backups</div>
      <div class="field"><label>Versions kept of each file</label><div id="ps-keep" class="ps-keep"></div></div>
      <div class="field field--row"><label class="check"><input type="checkbox" id="ps-junk" ${p.skipJunk ? "checked" : ""}><span class="check__box"></span><span>Don't back up autosaves and backups</span></label></div>
      <div class="field field--row"><label class="check"><input type="checkbox" id="ps-zip" ${pprefs[p.id]?.compress !== false ? "checked" : ""}><span class="check__box"></span><span>Compress files that shrink well before uploading</span></label></div>
      <div class="field"><small>Blender, OBJ, FBX and similar often get 30 to 60% smaller, which lowers the bill. Pushing takes a little longer. Copies of a file already in the cloud are never uploaded twice.</small></div>
      <div class="field"><label for="ps-auto">Push automatically</label>
        <select id="ps-auto">${[
          ["off", "Off, I push by hand"], ["hourly", "Every hour"], ["daily-13", "Every day at 13:00"], ["daily-19", "Every day at 19:00"], ["daily-23", "Every day at 23:00"],
        ].map(([v, l]) => `<option value="${v}" ${(pprefs[p.id]?.auto || "off") === v ? "selected" : ""}>${l}</option>`).join("")}</select>
        <small>Pushes files changed or new on this PC, never autosaves, files changed on both sides, or files open in another program. Duskvault has to be running, in the tray is enough.</small></div>
      <div class="field"><button class="btn btn--ghost btn--sm" id="ps-archive" type="button">${pprefs[p.id]?.archived ? "Bring back to this PC" : "Archive this project"}</button>
        <small>${pprefs[p.id]?.archived ? "Pulls every file back into the project folder." : "For finished work: checks the backups, then moves the files on this PC to the Recycle Bin. Everything stays in the cloud and comes back with one click."}</small></div>
      <div class="field"><button class="btn btn--ghost btn--sm" id="ps-verify" type="button">Check backups</button>
        <small>Makes sure every kept version is really in the cloud, at the right size. Free: nothing is downloaded.</small></div>
      <div class="section-title">Encryption</div>
      <div class="field" id="ps-enc"></div>
      <div class="field"><small id="ps-junk-n"></small><small>Uses your clean-up rules: .blend1 files, autosave folders, ZBrush QuickSave, .tmp and .bak, and anything you add.</small></div>
      <div class="section-title">Reminders</div>
      <div class="field"><label for="ps-remind">Remind me about unbacked files</label>
        <select id="ps-remind">${[
          ["default", `Use the app setting (${state.settings.remind ? `after ${state.settings.remindDays} days` : "off"})`],
          ["1", "After 1 day"], ["2", "After 2 days"], ["3", "After 3 days"], ["7", "After 7 days"], ["off", "Never for this project"],
        ].map(([v, l]) => `<option value="${v}" ${String(p.remind ?? "default") === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
    </div>
    <div class="modal__foot">
      <button class="btn btn--ghost" id="ps-cancel">Cancel</button>
      <button class="btn btn--accent" id="ps-save">Save</button>
    </div>`;
  dlg.showModal();
  renderProjectSettings();
  encryptionBox(p);
  $("ps-keep").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-keep]");
    if (b && !state.busy) setKeep(project().keep + Number(b.dataset.keep));
  });
  $("ps-folder").onclick = () => toast("Folder picker comes with the real engine");
  $("ps-cancel").onclick = () => dlg.close();
  $("ps-archive").onclick = () => {
    dlg.close();
    pprefs[p.id]?.archived ? unarchive(p) : archive(p);
  };
  $("ps-verify").onclick = () => {
    dlg.close();
    checkBackups(p);
  };
  $("ps-save").onclick = () => {
    p.name = $<HTMLInputElement>("ps-name").value.trim() || p.name;
    const skipBefore = !!p.skipJunk;
    p.skipJunk = $<HTMLInputElement>("ps-junk").checked;
    const r = $<HTMLSelectElement>("ps-remind").value;
    p.remind = r === "default" ? undefined : r === "off" ? "off" : Number(r);
    savePrefs(p);
    pprefs[p.id].auto = $<HTMLSelectElement>("ps-auto").value as Auto;
    pprefs[p.id].compress = $<HTMLInputElement>("ps-zip").checked;
    localStorage.setItem("duskvault.pprefs", JSON.stringify(pprefs));
    dlg.close();
    if (isLive && skipBefore !== !!p.skipJunk) loadProject(p.id).then(render).catch((e) => toast(String(e)));
    render();
    toast(`Saved settings for ${p.name}`);
  };
}

// Sample history: the newest version is the last push, older ones are spaced a day or two apart.
function historyOf(f: FileEntry): Version[] {
  if (!f.history || f.history.length !== f.versions) {
    const start = f.remote ? Date.parse(f.remote) : Date.now();
    f.history = Array.from({ length: f.versions }, (_, i) => ({
      at: new Date(start - i * (30 + ((i * 17) % 25)) * 3600000).toISOString(),
      by: i === 0 ? f.remoteBy || me() : i % 2 ? "Robin" : me(),
      size: Math.round(f.size * (1 - i * 0.04)),
    }));
  }
  return f.history;
}

type Rule = "newest" | "newest-oldest" | "spread";
function preset(n: number, keep: number, rule: Rule): number[] {
  const all = Array.from({ length: n }, (_, i) => i);
  if (keep >= n) return all;
  if (rule === "newest" || keep === 1) return all.slice(0, keep);
  if (rule === "newest-oldest") return [...all.slice(0, keep - 1), n - 1];
  // spread: always the newest, the rest evenly across the history
  return [...new Set(Array.from({ length: keep }, (_, i) => Math.round((i * (n - 1)) / (keep - 1))))];
}

function pickVersions(p: Project, next: number, files: FileEntry[]) {
  // chosen[path] = indexes into the file's history to keep
  const chosen = new Map<string, Set<number>>();
  let rule: Rule = "newest";
  const applyRule = () => files.forEach((f) => chosen.set(f.path, new Set(preset(historyOf(f).length, next, rule))));
  applyRule();

  const dlg = $<HTMLDialogElement>("confirm");
  const draw = () => {
    let drop = 0;
    let dropBytes = 0;
    const blocks = files
      .map((f) => {
        const h = historyOf(f);
        const keep = chosen.get(f.path)!;
        h.forEach((v, i) => {
          if (!keep.has(i)) {
            drop++;
            dropBytes += v.size;
          }
        });
        return `<div class="pv-file">
          <div class="pv-file__head"><b>${esc(f.path.slice(f.path.lastIndexOf("/") + 1))}</b>
            <span class="${keep.size === next ? "" : "pv-bad"}">${keep.size} of ${next} kept</span></div>
          ${h
            .map(
              (v, i) => `<label class="pv-row ${keep.has(i) ? "is-keep" : "is-drop"}">
                <span class="check"><input type="checkbox" data-pv="${esc(f.path)}" data-i="${i}" ${keep.has(i) ? "checked" : ""}><span class="check__box"></span></span>
                <span class="pv-when">${fmtDate(v.at)}${i === 0 ? ` <span class="tag tag--ok">latest</span>` : ""}${i === h.length - 1 && h.length > 1 ? ` <span class="tag tag--dim">oldest</span>` : ""}${v.note ? `<small class="pv-note">${esc(v.note)}</small>` : ""}</span>
                <span class="pv-by">${esc(v.by === me() ? "You" : v.by)}</span>
                <span class="pv-size">${fmtSize(v.size)}</span>
                <span class="pv-act">${keep.has(i) ? "Keep" : "Delete"}</span>
              </label>`,
            )
            .join("")}
        </div>`;
      })
      .join("");
    const ok = files.every((f) => chosen.get(f.path)!.size === Math.min(next, historyOf(f).length));
    dlg.innerHTML = `<div class="modal__body">
        <h2>Keep ${next} version${next > 1 ? "s" : ""} of each file</h2>
        <p>${files.length} file${files.length > 1 ? "s have" : " has"} more versions than that. Choose which to keep, or use a quick rule.</p>
        <div class="chips pv-rules">
          <button class="chip ${rule === "newest" ? "is-on" : ""}" data-rule="newest">Newest ${next}</button>
          ${next > 1 ? `<button class="chip ${rule === "newest-oldest" ? "is-on" : ""}" data-rule="newest-oldest">Newest ${next - 1} and the oldest</button>
          <button class="chip ${rule === "spread" ? "is-on" : ""}" data-rule="spread">Spread across history</button>` : ""}
        </div>
        <div class="pv-list">${blocks}</div>
        <div class="modal__warn">${drop} version${drop === 1 ? "" : "s"} will be deleted from ${esc(prov().short)}, freeing ${fmtSize(dropBytes)} (about $${priceOf(dropBytes).toFixed(2)} a month). Deleted versions can't be brought back.</div>
      </div>
      <div class="modal__foot">
        <span class="pv-hint">${ok ? "" : `Tick exactly ${next} per file`}</span>
        <button class="btn btn--ghost" id="k-cancel">Cancel</button>
        <button class="btn btn--accent" id="k-go" ${ok ? "" : "disabled"}>Delete ${drop} version${drop === 1 ? "" : "s"}</button>
      </div>`;
    $("k-cancel").onclick = () => dlg.close();
    $("k-go").onclick = () => {
      dlg.close();
      if (isLive) {
        const drop: Record<string, number[]> = {};
        for (const f of files) {
          const keep = chosen.get(f.path)!;
          drop[f.path] = historyOf(f).map((_, i) => i).filter((i) => !keep.has(i));
        }
        live
          .setKeep(conn(), p.id, next, drop)
          .then((n) => loadProject(p.id).then(() => n))
          .then((n) => {
            render();
            renderProjectSettings();
            toast(`${p.name} now keeps ${next} version${next > 1 ? "s" : ""} per file. Deleted ${n} old version${n === 1 ? "" : "s"}.`);
          })
          .catch((e) => toast(String(e)));
        return;
      }
      for (const f of files) {
        const keep = chosen.get(f.path)!;
        f.history = historyOf(f).filter((_, i) => keep.has(i));
        f.versions = f.history.length;
      }
      p.keep = next;
      render();
      renderProjectSettings();
      toast(`${p.name} now keeps ${next} version${next > 1 ? "s" : ""} per file. Freed ${fmtSize(dropBytes)}.`);
    };
  };
  dlg.onclick = (e) => {
    const t = e.target as HTMLElement;
    const r = t.closest<HTMLElement>("[data-rule]");
    if (r) {
      rule = r.dataset.rule as Rule;
      applyRule();
      draw();
    }
  };
  dlg.onchange = (e) => {
    const t = e.target as HTMLInputElement;
    if (!t.dataset.pv) return;
    const set = chosen.get(t.dataset.pv)!;
    const i = Number(t.dataset.i);
    t.checked ? set.add(i) : set.delete(i);
    draw();
  };
  draw();
  dlg.showModal();
}

function setKeep(next: number) {
  const p = project();
  next = Math.max(1, Math.min(MAX_KEEP, next));
  if (next === p.keep) return;
  const trimmed = p.files.filter((f) => f.versions > next);
  if (next < p.keep && trimmed.length) {
    pickVersions(p, next, trimmed);
    return;
  }
  p.keep = next;
  if (isLive) live.setKeep(conn(), p.id, next).catch((e) => toast(String(e)));
  render();
  renderProjectSettings();
  if (next > 1) toast(`${p.name} now keeps ${next} versions of each file`);
}

function renderTabs() {
  const files = project().files;
  $("tabs").innerHTML = TABS.map((t) => {
    const n = files.filter(t.test).length;
    if (t.id === "conflict" && !n) return "";
    return `<button class="tab ${t.id === state.tab ? "is-active" : ""}" data-tab="${t.id}" role="tab">${t.label}<span class="tab__n">${n}</span></button>`;
  }).join("");
}

function backupsHtml(f: FileEntry, keep = project().keep): string {
  const n = Math.min(f.versions, keep);
  const title = n
    ? `${n} of ${keep} versions saved. Latest backup ${fmtDate(f.remote)}.` +
      (n < keep ? ` Room for ${keep - n} more before the oldest is replaced.` : " The next push replaces the oldest.")
    : "Not backed up yet.";
  const body =
    keep <= 5
      ? Array.from({ length: keep }, (_, i) => `<span class="vdot ${i < n ? "is-on" : ""}"></span>`).join("")
      : `<span class="vdot ${n ? "is-on" : ""}"></span><span class="vcount">${n}/${keep}</span>`;
  return `<span class="versions ${n ? "" : "is-none"}" title="${esc(title)}">${body}</span>`;
}

// Hover preview: a floating card with a thumbnail or a spinning mesh and the key stats.
let hoverTimer = 0;
let hoverPath = "";
function showHover(f: FileEntry, row: HTMLElement) {
  const anim = /_anim|anim_/i.test(f.path);
  const kind = compareKind(f.path, anim);
  if (!kind) return;
  const card = $("hover");
  const seed = f.path.length * 31 + 7;
  const name = f.path.slice(f.path.lastIndexOf("/") + 1);
  const ext = extOf(f.path).toUpperCase();
  if (isLive) return showRealHover(f, row, kind, name);
  const facts =
    kind === "texture"
      ? [["Resolution", "4096 \u00d7 4096"], ["Format", `${ext}, 16 bit RGBA`], ["Colour space", /normal|orm|rough|metal/i.test(name) ? "Linear" : "sRGB"], ["Size", fmtSize(f.size)]]
      : kind === "mesh"
        ? [["Triangles", "96,402"], ["Vertices", "48,210"], ["UV sets", "2"], ["Materials", "4"], ["Size", fmtSize(f.size)]]
        : [["Clip", "idle_breathe"], ["Length", "135 frames, 4.5 s"], ["Bones", "64"], ["Size", fmtSize(f.size)]];
  card.innerHTML = `<div class="hp__head"><b>${esc(name)}</b><span>${kind === "texture" ? "Texture" : kind === "mesh" ? "Mesh" : "Animation"}</span></div>
    <dl class="hp__facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
    ${canCompare(f) ? `<div class="hp__foot">Click Compare to see what changed</div>` : ""}`;
  card.prepend(previewHtml(kind, seed));
  const r = row.getBoundingClientRect();
  const list = $("list").getBoundingClientRect();
  card.hidden = false;
  const h = card.offsetHeight;
  card.style.left = Math.min(list.left + 320, window.innerWidth - card.offsetWidth - 16) + "px";
  card.style.top = Math.max(44, Math.min(r.top + r.height / 2 - h / 2, window.innerHeight - h - 12)) + "px";
}
function placeHover(card: HTMLElement, row: HTMLElement) {
  const r = row.getBoundingClientRect();
  const list = $("list").getBoundingClientRect();
  card.hidden = false;
  const h = card.offsetHeight;
  card.style.left = Math.min(list.left + 320, window.innerWidth - card.offsetWidth - 16) + "px";
  card.style.top = Math.max(44, Math.min(r.top + r.height / 2 - h / 2, window.innerHeight - h - 12)) + "px";
}

// Real files: read the mesh or texture from the project folder.
async function showRealHover(f: FileEntry, row: HTMLElement, kind: "texture" | "mesh" | "anim", name: string) {
  const card = $("hover");
  const p = project();
  const label = kind === "texture" ? "Texture" : "Mesh";
  const head = `<div class="hp__head"><b>${esc(name)}</b><span>${label}</span></div>`;
  if (!f.local) {
    card.innerHTML = `<div class="hp__media"><div class="hp__note">Only in the cloud. Pull it to preview.</div></div>${head}
      <dl class="hp__facts"><dt>Size</dt><dd>${fmtSize(f.size)}</dd></dl>`;
    return placeHover(card, row);
  }
  const wait = loadingText(kind, f.size);
  card.innerHTML = `<div class="hp__media"><div class="hp__wait"><div class="spinner"></div>${wait ? `<span>${wait}</span>` : ""}</div></div>${head}<dl class="hp__facts"><dt>Size</dt><dd>${fmtSize(f.size)}</dd></dl>`;
  placeHover(card, row);
  const full = p.folder.replace(/[\\/]+$/, "") + "\\" + f.path.replace(/\//g, "\\");
  const pv = await realPreview(full, `${p.id}:${f.path}:${f.local}:${f.size}`, kind, f.size, () => hoverPath === f.path);
  if (hoverPath !== f.path) return;
  const media = document.createElement("div");
  media.className = "hp__media";
  media.append(pv.media);
  card.innerHTML = `${head}<dl class="hp__facts">${[...pv.facts, ["Size", fmtSize(f.size)]].map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`;
  card.prepend(media);
  placeHover(card, row);
}

function hideHover() {
  clearTimeout(hoverTimer);
  hoverPath = "";
  $("hover").hidden = true;
  stopPreview();
  stopRealPreview();
}
function wireHover() {
  const list = $("list");
  list.addEventListener("mouseover", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".row[data-path]");
    const name = (e.target as HTMLElement).closest(".file");
    if (!row || !name) return hideHover();
    if (row.dataset.path === hoverPath) return;
    hideHover();
    hoverPath = row.dataset.path!;
    const f = project().files.find((x) => x.path === hoverPath);
    if (!f || !compareKind(f.path)) return;
    hoverTimer = window.setTimeout(() => showHover(f, row), 300);
  });
  list.addEventListener("mouseleave", hideHover);
  list.addEventListener("scroll", hideHover);
}

// Smart pick: one click presets that select the files most people want to push or pull.
const smart = { skipJunk: true };
interface Pick { id: string; label: string; hint: string; files: FileEntry[]; recommended?: boolean }

function smartPicks(): { picks: Pick[]; folders: Pick[]; conflicts: number } {
  const p = project();
  const files = p.files.filter((f) => !(smart.skipJunk && isJunk(f.path)));
  const toPush = files.filter((f) => f.status === "local" || f.status === "new");
  const today = new Date().toDateString();
  const workCats = ["zbrush", "substance", "blender"];
  const sinceMs = Date.now() - p.daysSincePush * 86400000;
  const picks: Pick[] = [
    { id: "push", label: "Everything to push", hint: "Changed and new files", files: toPush, recommended: true },
    { id: "today", label: "Changed today", hint: "What you touched today", files: toPush.filter((f) => f.local && new Date(f.local).toDateString() === today) },
    { id: "since", label: "Since the last push", hint: `Changed in the last ${p.daysSincePush} day${p.daysSincePush === 1 ? "" : "s"}`, files: toPush.filter((f) => f.local && Date.parse(f.local) >= sinceMs) },
    { id: "work", label: "Work files only", hint: "ZBrush, Substance and Blender", files: toPush.filter((f) => workCats.includes(catOf(f))) },
    { id: "exports", label: "Exports and textures", hint: "Meshes, textures and renders", files: toPush.filter((f) => catOf(f) === "mesh" || catOf(f) === "tex") },
    { id: "small", label: "Quick push", hint: "Files under 500 MB, fast to upload", files: toPush.filter((f) => f.size < 500 * MB) },
    { id: "new", label: "New files only", hint: "Never backed up before", files: toPush.filter((f) => f.status === "new") },
    { id: "pull", label: "Everything to pull", hint: "Newer in the cloud", files: files.filter((f) => f.status === "remote" || f.status === "cloud") },
  ];
  const byDir = new Map<string, FileEntry[]>();
  for (const f of toPush) {
    const d = f.path.includes("/") ? f.path.slice(0, f.path.indexOf("/")) : "(project root)";
    byDir.set(d, [...(byDir.get(d) || []), f]);
  }
  const folders = [...byDir.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([d, fs]) => ({ id: "dir:" + d, label: d + "/", hint: "", files: fs }));
  return { picks, folders, conflicts: p.files.filter((f) => f.status === "conflict").length };
}

function renderSmart() {
  const pop = $("smart-pop");
  const { picks, folders, conflicts } = smartPicks();
  const row = (k: Pick) => {
    const size = k.files.reduce((s, f) => s + f.size, 0);
    return `<button class="sp ${k.files.length ? "" : "is-empty"}" data-pick="${esc(k.id)}" ${k.files.length ? "" : "disabled"}>
      <span class="sp__label">${esc(k.label)}${k.recommended ? ` <span class="tag tag--ok">usual</span>` : ""}${k.hint ? `<small>${esc(k.hint)}</small>` : ""}</span>
      <span class="sp__n">${k.files.length ? `${k.files.length} file${k.files.length > 1 ? "s" : ""}<small>${fmtSize(size)}</small>` : "none"}</span>
    </button>`;
  };
  pop.innerHTML = `
    <div class="sp__head"><b>Smart pick</b><span>Replaces your current selection</span></div>
    ${picks.map(row).join("")}
    ${folders.length ? `<div class="sp__sec">By folder</div><div class="sp__folders">${folders.map((f) => `<button class="chip" data-pick="${esc(f.id)}">${esc(f.label)} <b>${f.files.length}</b></button>`).join("")}</div>` : ""}
    <div class="sp__foot">
      <label class="check"><input type="checkbox" id="sp-junk" ${smart.skipJunk ? "checked" : ""}><span class="check__box"></span><span>Leave out autosaves and backups</span></label>
      ${conflicts ? `<span class="sp__warn">${conflicts} changed on both left out, check those by hand</span>` : ""}
    </div>`;
}

function wireSmart() {
  const pop = $("smart-pop");
  $("smart-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    pop.hidden = !pop.hidden;
    if (!pop.hidden) renderSmart();
  });
  pop.addEventListener("click", (e) => {
    e.stopPropagation();
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-pick]");
    if (!b) return;
    const { picks, folders } = smartPicks();
    const k = [...picks, ...folders].find((x) => x.id === b.dataset.pick);
    if (!k) return;
    state.selected = new Set(k.files.map((f) => f.path));
    // Show the picked files: switch to the tab that contains them all.
    state.tab = k.id === "pull" ? "pull" : "push";
    pop.hidden = true;
    render();
    toast(`Picked ${k.files.length} file${k.files.length > 1 ? "s" : ""}, ${fmtSize(k.files.reduce((s, f) => s + f.size, 0))}`);
  });
  pop.addEventListener("change", (e) => {
    if ((e.target as HTMLElement).id === "sp-junk") {
      smart.skipJunk = (e.target as HTMLInputElement).checked;
      renderSmart();
    }
  });
  document.addEventListener("click", () => (pop.hidden = true));
  document.addEventListener("keydown", (e) => e.key === "Escape" && (pop.hidden = true));
}

function canCompare(f: FileEntry) {
  return !!compareKind(f.path) && (f.versions > 1 || (!!f.local && !!f.remote));
}

let comparing: FileEntry | null = null;
let compareA: Version | null = null; // a version picked in History; otherwise the newest one
let realKey = "";
/** Textures elsewhere in the project that changed, for the list under a mesh comparison. */
function changedTextures(f: FileEntry) {
  const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
  const stem = base(f.path).split(/[_.\-\s]/)[0].toLowerCase();
  const note: Record<string, string> = { local: "Changed on this PC", remote: "Newer in the cloud", conflict: "Changed in both places" };
  return project()
    .files.filter((x) => x.path !== f.path && compareKind(x.path, false) === "texture" && note[x.status])
    .sort((a, b) => Number(base(b.path).toLowerCase().startsWith(stem)) - Number(base(a.path).toLowerCase().startsWith(stem)))
    .slice(0, 8)
    .map((x) => ({ path: x.path, name: base(x.path), note: note[x.status] }));
}
const openTexture = (path: string) => {
  const t = project().files.find((x) => x.path === path);
  if (t) openCompare(t);
};

let viewOnly = false;
function openCompare(f: FileEntry, a: Version | null = null, view = false) {
  viewOnly = view;
  comparing = f;
  compareA = a;
  realKey = "";
  state.view = "compare";
  render();
}

/** View one file on its own (matcaps, UVs, channels), from this PC when it is here, else the newest cloud version. */
async function drawRealView(f: FileEntry) {
  const p = project();
  const root = $("view-compare");
  const kind = compareKind(f.path, false)!;
  const v = (f.history || [])[0];
  const here = !!f.local;
  const key = `${f.path}|view|${here ? "here" : v?.v}`;
  if (key === realKey) return;
  realKey = key;
  const back = () => {
    realKey = "";
    state.view = "project";
    render();
  };
  const name = f.path.slice(f.path.lastIndexOf("/") + 1);
  const shell = (msg: string, spin = false) => {
    root.innerHTML = `<header class="head cmp-head"><div class="head__info"><button class="cmp-back" id="cmp-back">← ${esc(p.name)}</button>
      <h1 class="head__title">${esc(name)}</h1></div></header>
      <div class="empty"><div>${spin ? `<div class="spinner"></div>` : ""}<p>${msg}</p></div></div>`;
    $("cmp-back").onclick = back;
  };
  if (!here && !v) return shell("This file isn't on this PC or in the cloud yet.");
  const size = here ? f.size : v!.size;
  if (kind !== "texture" && size > MAX_COMPARE_MESH) return shell("This model is too big to view here (over 1.5 GB).");
  shell(here ? "Reading the file..." : `Downloading the cloud version, ${fmtSize(size)}. It's kept, so next time this is instant.`, true);
  try {
    const path = here ? p.folder.replace(/[\\/]+$/, "") + "\\" + f.path.replace(/\//g, "\\") : await live.fetchVersion(conn(), p.id, f.path, v!.v!);
    if (realKey !== key) return;
    const r = await (kind === "texture" ? loadTexture : loadMesh)(path);
    if (realKey !== key || state.view !== "compare") return;
    // Both sides share one load, so give the second a copy: the viewer moves and scales its geometry.
    const copy = kind === "texture" ? r : { ...(r as any), pos: (r as any).pos.slice(), nor: (r as any).nor.slice() };
    const label = here ? `On this PC, ${fmtDate(f.local!)}` : `Cloud, ${fmtDate(v!.at)}`;
    renderCompare(
      root,
      { name, path: `${p.name} / ${f.path}`, kind: kind === "anim" ? "mesh" : kind, a: { label, size }, b: { label, size }, seed: 0, real: { a: r, b: copy } as never, single: true },
      back,
      p.name,
    );
  } catch (e) {
    if (realKey === key) shell(esc(String(e instanceof Error ? e.message : e)));
  }
}

/** Compare on a real project: downloads the cloud version(s) into the cache and loads both files. */
async function drawRealCompare(f: FileEntry) {
  const p = project();
  const root = $("view-compare");
  const kind = compareKind(f.path, false)!;
  const h = f.history || [];
  const changedHere = !!f.local && f.status !== "same" && f.status !== "remote";
  // Before: the version picked in History, else the newest cloud one (or the one before it).
  // After: the file on this PC when it differs, else the newest cloud version.
  const a = compareA || (changedHere ? h[0] : h[1]);
  const bHere = compareA ? !!f.local : changedHere;
  const b = bHere ? null : h[0];
  const key = `${f.path}|${a?.v}|${bHere ? "here" : b?.v}`;
  if (key === realKey) return;
  realKey = key;
  const back = () => {
    realKey = "";
    state.view = "project";
    render();
  };
  const name = f.path.slice(f.path.lastIndexOf("/") + 1);
  const shell = (msg: string, spin = false) => {
    root.innerHTML = `<header class="head cmp-head"><div class="head__info"><button class="cmp-back" id="cmp-back">← ${esc(p.name)}</button>
      <h1 class="head__title">${esc(name)}</h1></div></header>
      <div class="empty"><div>${spin ? `<div class="spinner"></div>` : ""}<p>${msg}</p></div></div>`;
    $("cmp-back").onclick = back;
  };
  if (!a || (!bHere && (!b || b.v === a.v))) return shell("There is only one version of this file so far. Push a change and compare again.");
  const sizeB = bHere ? f.size : b!.size;
  if (kind !== "texture" && Math.max(a.size, sizeB) > MAX_COMPARE_MESH) return shell("This model is too big to compare here (over 1.5 GB).");
  shell(`Downloading the cloud version${bHere ? "" : "s"}, ${fmtSize(a.size + (bHere ? 0 : sizeB))}. It's kept, so next time this is instant.`, true);
  try {
    const pathA = await live.fetchVersion(conn(), p.id, f.path, a.v!);
    const pathB = bHere ? p.folder.replace(/[\\/]+$/, "") + "\\" + f.path.replace(/\//g, "\\") : await live.fetchVersion(conn(), p.id, f.path, b!.v!);
    if (realKey !== key) return;
    shell(kind === "texture" ? "Reading both images..." : "Reading both models in the background...", true);
    const load = kind === "texture" ? loadTexture : loadMesh;
    const ra = await load(pathA);
    const rb = await load(pathB);
    if (realKey !== key || state.view !== "compare") return;
    const who = (x: string) => (x === me() ? "You" : x);
    renderCompare(
      root,
      {
        name,
        path: `${p.name} / ${f.path}`,
        kind: kind === "anim" ? "mesh" : kind,
        a: { label: `Cloud, ${fmtDate(a.at)}, ${who(a.by)}${a.pin ? ` (${a.pin})` : ""}`, size: a.size },
        b: { label: bHere ? `On this PC, ${fmtDate(f.local!)}` : `Cloud, ${fmtDate(b!.at)}, ${who(b!.by)}`, size: sizeB },
        seed: 0,
        real: { a: ra, b: rb } as never,
        textures: kind === "texture" ? undefined : changedTextures(f),
        openFile: openTexture,
      },
      back,
      p.name,
    );
  } catch (e) {
    if (realKey === key) shell(esc(String(e instanceof Error ? e.message : e)));
  }
}

function drawCompare() {
  const f = comparing!;
  if (isLive) return void (viewOnly ? drawRealView(f) : drawRealCompare(f));
  const anim = /_anim|anim_|\banim\b/i.test(f.path);
  const kind = compareKind(f.path, anim)!;
  const h = historyOf(f);
  const local = f.local && f.status !== "same" && f.status !== "remote";
  const who = (b: string) => (b === me() ? "You" : b);
  // Before: the newest cloud version. After: your local file if it changed, else the cloud version before.
  const a = local ? h[0] : h[1] || h[0];
  const b = local ? { at: f.local!, by: me(), size: f.size } : h[0];
  renderCompare(
    $("view-compare"),
    {
      name: f.path.slice(f.path.lastIndexOf("/") + 1),
      path: `${project().name} / ${f.path}`,
      kind,
      a: { label: `Cloud, ${fmtDate(a.at)}, ${who(a.by)}`, size: Math.round(a.size * 0.97) },
      b: { label: local ? `On this PC, ${fmtDate(b.at)}` : `Cloud, ${fmtDate(b.at)}, ${who(b.by)}`, size: b.size },
      seed: f.path.length * 31 + 7,
      single: viewOnly,
      textures: viewOnly ? undefined : kind === "texture" ? undefined : changedTextures(f),
      openFile: openTexture,
    },
    () => {
      state.view = "project";
      render();
    },
    project().name,
  );
}

// Collapsed folders, remembered per project.
const folded: Record<string, string[]> = JSON.parse(localStorage.getItem("duskvault.folded") || "{}");
const foldSet = () => new Set(folded[state.projectId] || []);
function setFolded(dirs: Iterable<string>) {
  folded[state.projectId] = [...dirs];
  localStorage.setItem("duskvault.folded", JSON.stringify(folded));
}

// Short status counts for a folder header, most important first.
const SUMMARY: [Status, string][] = [
  ["conflict", "on both"],
  ["local", "changed"],
  ["new", "new"],
  ["remote", "newer in cloud"],
  ["cloud", "only in cloud"],
];
function folderSummary(items: FileEntry[]) {
  const n = new Map<Status, number>();
  for (const f of items) n.set(f.status, (n.get(f.status) || 0) + 1);
  const parts = SUMMARY.filter(([st]) => n.get(st)).map(([st, label]) => `<span class="gsum ${STATUS[st].cls}">${n.get(st)} ${label}</span>`);
  return parts.length ? parts.join("") : `<span class="gsum gsum--ok">up to date</span>`;
}

// Deep folders show only their last two levels; the full path is in the tooltip.
function shortDir(dir: string) {
  if (!dir) return "(project root)";
  const parts = dir.split("/");
  return parts.length > 2 ? "…/" + parts.slice(-2).join("/") : dir;
}

function renderList() {
  const list = $("list");
  if (isLive && loading.has(state.projectId) && !project().files.length) {
    list.innerHTML = `<div class="empty"><div><div class="spinner"></div><h2>Reading ${esc(project().folder)}</h2>
      <p id="scan-n">${(loading.get(state.projectId) || 0).toLocaleString("en-GB")} files found so far</p></div></div>`;
    renderActions();
    return;
  }
  const files = visibleFiles();
  list.style.setProperty("--cols", gridTemplate());
  renderFilterButton();
  if (!files.length) {
    const clean = state.tab === "changes" && !state.query && !activeFilters();
    list.innerHTML = `<div class="empty"><div>
      ${clean ? `<div class="empty__icon"></div><h2>Everything is in sync</h2><p>Your tracked files match the cloud.</p>` : `<h2>No files here</h2><p>Nothing matches this view${activeFilters() ? " and your filters" : ""}.</p>`}
    </div></div>`;
    renderActions();
    return;
  }

  const groups = new Map<string, FileEntry[]>();
  for (const f of files) {
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir)!.push(f);
  }
  const order = [...groups.keys()].sort((x, y) => x.localeCompare(y));

  const allShut = order.every((d) => foldSet().has(d));
  let html = `<div class="foldbar"><button class="btn btn--ghost btn--sm" id="fold-all" data-all="${allShut ? "open" : "shut"}">${allShut ? "Expand all folders" : "Collapse all folders"}</button>
    <span>${order.length} folder${order.length === 1 ? "" : "s"}, click a folder to open or close it</span></div>
    <div class="cols"><span></span>${COLS.map((c) => {
    const on = state.sort.col === c.id;
    return `<span class="col ${c.right ? "r" : ""} ${on ? "is-sorted" : ""}" data-sort="${c.id}">
      <span class="col__label">${c.label}${on ? `<span class="col__arrow">${state.sort.dir > 0 ? "\u25B2" : "\u25BC"}</span>` : ""}</span>
      ${c.id === "file" ? "" : `<i class="resizer" data-col="${c.id}" title="Drag to resize"></i>`}
    </span>`;
  }).join("")}</div>`;

  let drawn = 0;
  const shut = foldSet();
  for (const dir of order) {
    if (drawn >= rowLimit) break;
    const items = groups.get(dir)!;
    const isShut = shut.has(dir);
    const bytes = items.reduce((a, f) => a + f.size, 0);
    const allSel = items.every((f) => state.selected.has(f.path));
    const someSel = items.some((f) => state.selected.has(f.path));
    html += `<div class="group ${isShut ? "is-shut" : ""}" data-fold="${esc(dir)}">
      <label class="check"><input type="checkbox" data-group="${esc(dir)}" ${allSel ? "checked" : ""} ${!allSel && someSel ? 'data-indet="1"' : ""}><span class="check__box"></span></label>
      <span class="group__chev" aria-hidden="true"></span>
      <span class="group__path" title="${esc(dir || "(project root)")}/">${esc(shortDir(dir))}/</span><span class="group__n">${items.length}</span>
      <span class="group__sum">${folderSummary(items)}</span><span class="group__size">${fmtSize(bytes)}</span></div>`;
    if (isShut) continue;
    for (const f of items) {
      if (drawn++ >= rowLimit) break;
      const st = STATUS[f.status];
      const name = f.path.slice(f.path.lastIndexOf("/") + 1);
      const sel = state.selected.has(f.path);
      const by = pushedBy(f);
      html += `<div class="row ${sel ? "is-sel" : ""}" data-path="${esc(f.path)}">
        <label class="check"><input type="checkbox" ${sel ? "checked" : ""} tabindex="-1"><span class="check__box"></span></label>
        <span class="file"><span class="file__ext">${esc(extOf(f.path).slice(0, 5))}</span><span class="file__name" title="${esc(f.path)}">${esc(name)}</span>${
          f.lockedBy ? `<span class="lockmark ${f.lockedBy === me() ? "is-mine" : ""}" title="${f.lockedBy === me() ? "You are" : esc(f.lockedBy) + " is"} working on this file">${f.lockedBy === me() ? "Locked" : `Locked by ${esc(f.lockedBy)}`}</span>` : ""
        }${canCompare(f) ? `<button class="cmp-btn" data-compare="${esc(f.path)}" title="Compare the cloud version with yours">Compare</button>` : ""}</span>
        <span class="cell"><span class="status ${st.cls}">${st.label}</span></span>
        <span class="cell mono r">${fmtSize(f.size)}</span>
        <span class="cell">${fmtDate(f.local)}</span>
        <span class="cell">${fmtDate(f.remote)}</span>
        <span class="cell ${by && by !== me() ? "is-other" : ""}">${by ? esc(by === me() ? "You" : by) : "\u2013"}</span>
        <span class="cell">${backupsHtml(f)}</span>
      </div>`;
    }
  }
  if (files.length > rowLimit)
    html += `<div class="more-rows"><span>Showing ${rowLimit.toLocaleString("en-GB")} of ${files.length.toLocaleString("en-GB")} files. Search or filter to narrow it down.</span>
      <button class="btn btn--ghost btn--sm" id="more-rows">Show ${Math.min(1000, files.length - rowLimit).toLocaleString("en-GB")} more</button></div>`;
  list.innerHTML = html;
  list.querySelectorAll<HTMLInputElement>("input[data-indet]").forEach((i) => (i.indeterminate = true));
  renderActions();
}

function renderFilterButton() {
  const n = activeFilters();
  const b = $("filters-btn");
  b.classList.toggle("is-on", n > 0 || state.filtersOpen);
  b.querySelector(".fbadge")!.textContent = n ? String(n) : "";
}

function renderFilterPanel() {
  const panel = $("filters");
  panel.hidden = !state.filtersOpen;
  if (!state.filtersOpen) return;
  const files = project().files;
  const types = [...new Set(files.map((f) => extOf(f.path)).filter(Boolean))].sort();
  const people = [...new Set(files.map((f) => pushedBy(f) || "Not pushed"))].sort();
  const chip = (group: string, value: string, label: string, on: boolean) =>
    `<button class="chip ${on ? "is-on" : ""}" data-fgroup="${group}" data-fval="${esc(value)}">${esc(label)}</button>`;
  panel.innerHTML = `
    <div class="fgroup"><div class="fgroup__label">File type</div><div class="chips">${types.map((t) => chip("types", t, "." + t, filters.types.has(t))).join("")}</div></div>
    <div class="fgroup"><div class="fgroup__label">Pushed by</div><div class="chips">${people.map((p) => chip("by", p, p === me() ? "You" : p, filters.by.has(p))).join("")}</div></div>
    <div class="fgroup"><div class="fgroup__label">Size</div><div class="chips">
      ${chip("size", "0", "Any", filters.size === 0)}${chip("size", String(100 * MB), "Over 100 MB", filters.size === 100 * MB)}${chip("size", String(GB), "Over 1 GB", filters.size === GB)}</div></div>
    <div class="fgroup"><div class="fgroup__label">Changed</div><div class="chips">
      ${chip("changed", "0", "Any time", filters.changed === 0)}${chip("changed", "1", "Last 24 hours", filters.changed === 1)}${chip("changed", "7", "Last 7 days", filters.changed === 7)}</div></div>
    <button class="btn btn--ghost btn--sm fclear" id="filters-clear" ${activeFilters() ? "" : "disabled"}>Clear filters</button>`;
}

function clearFilters() {
  filters.types.clear();
  filters.by.clear();
  filters.size = 0;
  filters.changed = 0;
}

function selection(): FileEntry[] {
  return project().files.filter((f) => state.selected.has(f.path));
}

function renderActions() {
  const sel = selection();
  const size = sel.reduce((s, f) => s + f.size, 0);
  $("sel-count").textContent = sel.length ? `${sel.length} selected, ${fmtSize(size)}` : "Nothing selected";
  const canPush = sel.filter((f) => STATUS[f.status].push);
  const canPull = sel.filter((f) => STATUS[f.status].pull);
  const push = $<HTMLButtonElement>("push");
  const pull = $<HTMLButtonElement>("pull");
  push.disabled = state.busy || !canPush.length || state.settings.readOnly;
  push.title = state.settings.readOnly ? "This key can only read. Ask for a key that can write to push." : "";
  pull.disabled = state.busy || !canPull.length;
  push.lastChild!.textContent = canPush.length ? ` Push ${canPush.length}` : " Push";
  pull.lastChild!.textContent = canPull.length ? ` Pull ${canPull.length}` : " Pull";

  const vis = visibleFiles();
  const all = $<HTMLInputElement>("select-all");
  const nSel = vis.filter((f) => state.selected.has(f.path)).length;
  all.checked = vis.length > 0 && nSel === vis.length;
  all.indeterminate = nSel > 0 && nSel < vis.length;
}

function render() {
  hideHover();
  renderProjects();
  $("view-project").hidden = state.view !== "project";
  $("view-storage").hidden = state.view !== "storage";
  $("view-compare").hidden = state.view !== "compare";
  if (state.view !== "compare") closeCompare();
  if (state.view === "compare") {
    drawCompare();
    return;
  }
  if (state.view === "storage") {
    renderDash();
    return;
  }
  renderHead();
  renderTabs();
  renderList();
}

function toast(msg: string) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout((toast as any).t);
  (toast as any).t = setTimeout(() => (t.hidden = true), 3200);
}

let pushOpts = { note: "", dropGone: false };

async function confirmTransfer(kind: "push" | "pull") {
  const files = selection().filter((f) => STATUS[f.status][kind]);
  // Before pushing: empty files, files still being saved, files open in another program.
  let issues: { path: string; issue: string }[] = [];
  if (kind === "push") {
    const toCheck = files.filter((f) => f.local).map((f) => f.path);
    for (const f of files)
      if (f.lockedBy && f.lockedBy !== me())
        issues.push({ path: f.path, issue: `Locked by ${f.lockedBy}, who is working on it. Pushing now may clash with their changes.` });
    if (isLive) {
      try {
        issues.push(...(await live.checkFiles(state.projectId, toCheck)));
      } catch {
        /* the checks are a help, not a gate */
      }
    } else {
      const zpr = toCheck.find((x) => x.endsWith(".zpr"));
      if (zpr) issues.push({ path: zpr, issue: "Open in another program right now. Save and close it first, or the copy may be incomplete." });
    }
  }
  const gone = files.filter((f) => f.status === "deleted");
  const size = files.reduce((s, f) => s + f.size, 0);
  const conflicts = files.filter((f) => f.status === "conflict");
  const dlg = $<HTMLDialogElement>("confirm");
  const verb = kind === "push" ? "Push" : "Pull";
  const explain =
    kind === "push"
      ? `This project keeps the last ${project().keep} versions of each file. Once a file has ${project().keep}, pushing replaces its oldest one.`
      : "These files will be replaced on this PC with the newest cloud version.";
  dlg.innerHTML = `<div class="modal__body">
      <h2>${verb} ${files.length - (kind === "push" ? gone.length : 0) || files.length} file${files.length > 1 ? "s" : ""} (${fmtSize(size)})</h2>
      <p>${explain}</p>
      ${conflicts.length ? `<div class="modal__warn">${conflicts.length} of these also changed in the cloud since your last sync (${conflicts.map((f) => esc(f.remoteBy || "someone")).filter((v, i, a) => a.indexOf(v) === i).join(", ")}). ${kind === "push" ? "Their version is still kept as an older version." : "Your local changes to them will be lost."}</div>` : ""}
      <div class="modal__list">${files.filter((f) => !(kind === "push" && f.status === "deleted")).map((f) => esc(f.path)).join("<br>")}</div>
      ${
        kind === "push" && gone.length
          ? `<div class="field"><label class="check"><input type="checkbox" id="c-gone"><span class="check__box"></span><span>Also delete ${gone.length} file${gone.length === 1 ? "" : "s"} you deleted on this PC from the cloud</span></label>
            <small>Left unticked, they stay in the cloud and show as "Only in cloud". Deleting removes every kept version and can't be undone.</small>
            <div class="modal__list">${gone.map((f) => esc(f.path)).join("<br>")}</div></div>`
          : ""
      }
      ${
        issues.length
          ? `<div class="modal__warn"><b>Check ${issues.length === 1 ? "this file" : `these ${issues.length} files`} first</b>
              ${issues.map((x) => `<div class="chk"><span class="mono">${esc(x.path.slice(x.path.lastIndexOf("/") + 1))}</span> ${esc(x.issue)}</div>`).join("")}
              <label class="check"><input type="checkbox" id="c-skip" checked><span class="check__box"></span><span>Leave ${issues.length === 1 ? "it" : "them"} out of this push</span></label></div>`
          : ""
      }
      ${kind === "push" ? `<div class="field"><label for="c-note">Push note (optional)</label><input id="c-note" placeholder="Blocked out the armour, new belt UVs" maxlength="200"></div>` : ""}
    </div>
    <div class="modal__foot">
      <button class="btn btn--ghost" value="cancel" id="c-cancel">Cancel</button>
      <button class="btn btn--accent" id="c-go">${verb}</button>
    </div>`;
  dlg.showModal();
  $("c-cancel").onclick = () => dlg.close();
  $("c-go").onclick = () => {
    const note = kind === "push" ? $<HTMLInputElement>("c-note").value.trim() : "";
    const dropGone = !!document.querySelector<HTMLInputElement>("#c-gone")?.checked;
    const skipBad = !!document.querySelector<HTMLInputElement>("#c-skip")?.checked;
    dlg.close();
    pushOpts = { note, dropGone };
    const bad = new Set(skipBad ? issues.map((x) => x.path) : []);
    const go = files.filter((f) => !bad.has(f.path));
    if (!go.length) return toast("Nothing left to push");
    runTransfer(kind, go);
  };
}

function runTransfer(kind: "push" | "pull", files: FileEntry[]) {
  if (isLive) return void runLive(kind, files);
  state.busy = true;
  renderActions();
  const total = files.reduce((s, f) => s + f.size, 0);
  const bar = $("transfer");
  const fill = $("transfer-fill");
  const text = $("transfer-text");
  bar.hidden = false;
  let done = 0;
  const speed = total / 40; // sample: finishes in about 4 seconds
  const iv = setInterval(() => {
    done = Math.min(total, done + speed);
    let acc = 0;
    const cur = files.find((f) => (acc += f.size) >= done) || files[files.length - 1];
    fill.style.width = (done / total) * 100 + "%";
    // The sample shows what a typical 40 MB/s line would look like.
    const shownRate = 40 * 1024 ** 2;
    text.innerHTML = `<span>${kind === "push" ? "Uploading" : "Downloading"} <b>${esc(cur.path)}</b></span><span>${fmtSize(done)} of ${fmtSize(total)}, ${fmtSize(shownRate)}/s, ${fmtEta((total - done) / shownRate)}</span>`;
    if (done >= total) {
      clearInterval(iv);
      for (const f of files) {
        if (kind === "push") {
          const h = historyOf(f);
          h.unshift({ at: new Date().toISOString(), by: me(), size: f.size, note: pushOpts.note || null });
          f.history = h.slice(0, project().keep);
          f.versions = f.history.length;
          f.remote = new Date().toISOString();
          f.remoteBy = undefined;
        } else {
          f.local = new Date().toISOString();
        }
        f.status = f.local ? "same" : "cloud";
      }
      if (kind === "push") {
        const p = project();
        p.lastPush = "Just now";
        p.lastPushBy = me();
        p.daysSincePush = 0;
      }
      state.selected.clear();
      state.busy = false;
      setTimeout(() => (bar.hidden = true), 400);
      render();
      toast(`${kind === "push" ? "Pushed" : "Pulled"} ${files.length} file${files.length > 1 ? "s" : ""}, ${fmtSize(total)}`);
    }
  }, 100);
}

function openSettings() {
  const s = state.settings;
  const dlg = $<HTMLDialogElement>("settings");
  dlg.innerHTML = `<div class="modal__body">
      <h2>Settings</h2>
      <p>Your keys are saved in Windows Credential Manager, never in a file.</p>
      <div class="section-title">Theme</div>
      <div class="themes">${THEMES.map(
        (t) => `<button class="theme ${t.id === s.theme ? "is-active" : ""}" data-theme-id="${t.id}">
          <span class="theme__swatch" style="background:${t.bg}"><i style="width:60%;background:${t.panel}"></i><i style="width:28%;background:${t.accent}"></i></span>${t.name}</button>`,
      ).join("")}</div>
      <div class="section-title">Where backups go</div>
      <div class="field"><label for="s-prov">Storage</label>
        <select id="s-prov">${(Object.keys(PROVIDERS) as ProviderId[]).map((k) => `<option value="${k}" ${k === s.provider ? "selected" : ""}>${PROVIDERS[k].name}${PROVIDERS[k].perTB ? `, $${PROVIDERS[k].perTB} per TB a month` : ""}</option>`).join("")}</select>
        <small id="s-provhelp"></small></div>
      <div id="s-google">
        <div class="field"><label for="s-gid">Client ID</label><input id="s-gid" value="${esc(s.gclient)}" placeholder="1234567890-abc.apps.googleusercontent.com" autocomplete="off" spellcheck="false"></div>
        <div class="field"><label for="s-gsecret">Client secret</label><input id="s-gsecret" type="password" placeholder="Paste it from your Google Cloud project" autocomplete="off" spellcheck="false">
          <small>From your own Google Cloud project (Desktop app). Saved only in Windows Credential Manager.</small></div>
        <div class="field conn"><button class="btn btn--ghost btn--sm" id="s-gsign" type="button">Sign in with Google</button><button class="btn btn--ghost btn--sm" id="s-gout" type="button" hidden>Sign out</button><span class="conn__msg" id="s-gmsg"></span></div>
      </div>
      <div id="s-cloud">
      <div class="field"><label for="s-key">Key ID</label><input id="s-key" value="${esc(s.keyId)}" placeholder="0031a2b3c4d5e6f0000000001" autocomplete="off" spellcheck="false"></div>
      <div class="field"><label for="s-secret">Secret key</label><input id="s-secret" type="password" placeholder="Checking Credential Manager..." autocomplete="off" spellcheck="false">
        <small id="s-keynote">Saved only in Windows Credential Manager. Use a key limited to this one bucket.</small></div>
      <div class="field"><label for="s-bucket">Bucket</label><input id="s-bucket" value="${esc(s.bucket)}" placeholder="my-backups" spellcheck="false"></div>
      <div class="field field--two"><div><label for="s-end">Endpoint</label><input id="s-end" value="${esc(s.endpoint)}" spellcheck="false"></div>
        <div id="s-regwrap"><label for="s-region">Region</label><input id="s-region" value="${esc(s.region)}" placeholder="From the endpoint" spellcheck="false"></div></div>
      </div>
      <div id="s-fold" class="field"><label for="s-folder">Backup folder</label>
        <div class="pick"><input id="s-folder" value="${esc(s.folder)}" placeholder="A NAS share or another drive" spellcheck="false"><button class="btn btn--ghost btn--sm" id="s-browse" type="button">Browse</button></div></div>
      <div class="field conn"><button class="btn btn--ghost btn--sm" id="s-test" type="button">Test connection</button><span class="conn__msg" id="s-testmsg"></span></div>
      <div class="field"><label for="s-user">Your name (shown to the other person)</label><input id="s-user" value="${esc(s.user)}" placeholder="Alex"></div>
      <div class="field"><label for="s-keep">Versions to keep for new projects</label>
        <select id="s-keep">${[1, 2, 3, 4, 5, 7, 10, 15, 20].map((n) => `<option value="${n}" ${n === s.defaultKeep ? "selected" : ""}>${n} version${n > 1 ? "s" : ""}</option>`).join("")}</select>
        <small>Each project can change this in its Project settings.</small></div>
      <div class="section-title">Budget</div>
      <div class="field"><label for="s-budget">Warn me when the monthly bill goes over</label>
        <select id="s-budget">${[0, 1, 2, 5, 10, 20, 50].map((n) => `<option value="${n}" ${n === s.budget ? "selected" : ""}>${n ? `$${n} a month` : "No budget"}</option>`).join("")}</select>
        <small>Right now about $${monthly(cloudTotal()).toFixed(2)} a month.</small></div>
      <div class="section-title">Transfers</div>
      <div class="field field--two">
        <div><label for="s-up">Upload speed limit</label><select id="s-up">${[0, 50, 20, 10, 5, 2, 1].map((n) => `<option value="${n}" ${n === s.upMB ? "selected" : ""}>${n ? `${n} MB/s` : "No limit"}</option>`).join("")}</select></div>
        <div><label for="s-down">Download speed limit</label><select id="s-down">${[0, 50, 20, 10, 5, 2, 1].map((n) => `<option value="${n}" ${n === s.downMB ? "selected" : ""}>${n ? `${n} MB/s` : "No limit"}</option>`).join("")}</select></div>
      </div>
      <small class="field-note">Keeps the connection usable for calls and games while a big push runs. Files over 64 MB go up in parts: if a push stops, the next one carries on where it left off.</small>
      <div class="section-title">Never track</div>
      <div class="field"><label for="s-ignore">Folders and files Duskvault never looks at, one per line</label>
        <textarea id="s-ignore" class="mono-input" rows="5" spellcheck="false">${esc(ignoreRules.join("\n"))}</textarea>
        <small>"*" matches inside one folder name, "**" across folders. Unreal's Saved, Intermediate and DerivedDataCache are in by default.</small></div>
      <div class="section-title">Clean-up</div>
      <div class="field"><button class="btn btn--ghost btn--sm" id="s-rules" type="button">Edit clean-up rules</button>
        <small>${rules.filter((r) => r.on).length} rules on: ${esc(rules.filter((r) => r.on).map((r) => r.pattern).join(", "))}</small></div>
      <div class="section-title">Reminders</div>
      <div class="field field--row"><label class="check"><input type="checkbox" id="s-remind" ${s.remind ? "checked" : ""}><span class="check__box"></span><span>Remind me about files not backed up</span></label></div>
      <div class="field"><label for="s-days">Remind after</label>
        <select id="s-days">${[1, 2, 3, 5, 7].map((d) => `<option value="${d}" ${d === s.remindDays ? "selected" : ""}>${d} day${d > 1 ? "s" : ""}</option>`).join("")}</select></div>
      <div class="field field--row"><label class="check"><input type="checkbox" id="s-tray" ${s.tray ? "checked" : ""}><span class="check__box"></span><span>Keep running in the tray and start with Windows</span></label></div>
      <div class="field field--row"><label class="check"><input type="checkbox" id="s-explorer"><span class="check__box"></span><span>Add "Back up with Duskvault" to folders in Explorer</span></label></div>
      <div class="section-title">About</div>
      <div class="notice"><strong>Read this first</strong><p>Duskvault is free, open-source software, and it was written entirely with AI. It comes with no warranty of any kind. We are not liable for security problems, or for lost, corrupted or deleted files, or for any financial loss or lost revenue that follows. Always keep your own separate backup of anything important, and test with a small folder before trusting it with real projects.</p><p>The source code is open (GPL-3.0). You can read it, have someone you trust review it, or adapt it to your own workflow. We welcome reviews, bug reports and suggestions through GitHub issues, so the tool gets better for everybody.</p></div>
      <div class="field"><div class="field__row"><span>Duskvault${appVersion ? " " + esc(appVersion) : ""} by Penumbra Works, free software under the GPL 3.0.</span><button class="btn btn--ghost btn--sm" id="s-upd" type="button">Check for updates</button></div></div>
      <div class="field"><div class="field__row"><span>New here? The tutorial and the setup steps for each storage option.</span><button class="btn btn--ghost btn--sm" id="s-help" type="button">Open help</button></div></div>
    </div>
    <div class="modal__foot">
      <button class="btn btn--ghost" id="s-cancel">Cancel</button>
      <button class="btn btn--accent" id="s-save">Save</button>
    </div>`;
  dlg.showModal();
  const startTheme = s.theme;
  $("s-upd").onclick = () => checkUpdate(true);
  $("s-help").onclick = () => openDocs();
  if (inTauri()) live.explorerMenuOn().then((on) => ($<HTMLInputElement>("s-explorer").checked = on)).catch(() => {});
  else $<HTMLInputElement>("s-explorer").disabled = true;
  const keyNote = async () => {
    const id = $<HTMLInputElement>("s-key").value.trim();
    const has = id ? await invoke<boolean>("has_key", { keyId: id }).catch(() => false) : false;
    $<HTMLInputElement>("s-secret").placeholder = has ? "Saved. Paste a new key to replace it" : "Paste your key";
    $("s-keynote").textContent = has
      ? "A key for this ID is saved in Windows Credential Manager."
      : "Saved only in Windows Credential Manager. Use a key limited to this one bucket.";
  };
  keyNote();
  $("s-key").addEventListener("change", keyNote);
  const provSel = $<HTMLSelectElement>("s-prov");
  const showProv = () => {
    const id = provSel.value as ProviderId, p = PROVIDERS[id];
    $("s-provhelp").innerHTML = `${esc(p.help)} <a href="#" class="help-link" id="s-prov-doc">Setup help</a>`;
    $("s-prov-doc").onclick = (e) => {
      e.preventDefault();
      openDocs("setup/", p.doc);
    };
    $("s-cloud").hidden = id === "folder" || id === "gdrive";
    $("s-fold").hidden = id !== "folder";
    $("s-google").hidden = id !== "gdrive";
    $("s-regwrap").hidden = !p.region;
    $("s-regwrap").parentElement!.classList.toggle("is-one", !p.region);
    $<HTMLInputElement>("s-end").placeholder = p.endpoint || "Endpoint";
  };
  showProv();
  provSel.onchange = showProv;
  $("s-browse").onclick = async () => {
    const f = await pickFolder("Folder to keep backups in");
    if (f) $<HTMLInputElement>("s-folder").value = f;
  };
  // Google Drive: sign in through the browser; the secret and token stay in Credential Manager.
  const gmsg = $("s-gmsg");
  const showG = (signedIn: boolean) => {
    $("s-gout").hidden = !signedIn;
    $("s-gsign").textContent = signedIn ? "Sign in again" : "Sign in with Google";
    gmsg.className = "conn__msg" + (signedIn ? " is-ok" : "");
    gmsg.textContent = signedIn ? `Signed in${s.gaccount ? " as " + s.gaccount : ""}.` : "Not signed in yet.";
  };
  const gid = () => $<HTMLInputElement>("s-gid").value.trim();
  const checkG = () => (inTauri() && gid() ? invoke<boolean>("google_signed_in", { clientId: gid() }).catch(() => false) : Promise.resolve(false)).then(showG);
  checkG();
  $("s-gid").addEventListener("change", checkG);
  $("s-gsign").onclick = async () => {
    if (!inTauri()) return toast("Sign-in works in the Duskvault app");
    gmsg.className = "conn__msg";
    gmsg.textContent = "Waiting for you to sign in in the browser...";
    try {
      s.gaccount = await invoke<string>("google_sign_in", { clientId: gid(), clientSecret: $<HTMLInputElement>("s-gsecret").value.trim() });
      s.gclient = gid();
      $<HTMLInputElement>("s-gsecret").value = "";
      showG(true);
    } catch (e) {
      gmsg.className = "conn__msg is-bad";
      gmsg.textContent = String(e);
    }
  };
  $("s-gout").onclick = async () => {
    await invoke("google_sign_out", { clientId: gid() }).catch((e) => toast(String(e)));
    s.gaccount = "";
    showG(false);
  };
  $("s-test").onclick = async () => {
    const msg = $("s-testmsg");
    const folder = provSel.value === "folder";
    const google = provSel.value === "gdrive";
    const conn: Conn = {
      kind: folder ? "folder" : google ? "gdrive" : "s3",
      keyId: google ? gid() : $<HTMLInputElement>("s-key").value.trim(),
      bucket: $<HTMLInputElement>("s-bucket").value.trim(),
      endpoint: $<HTMLInputElement>("s-end").value.trim(),
      region: $<HTMLInputElement>("s-region").value.trim() || null,
      folder: $<HTMLInputElement>("s-folder").value.trim(),
    };
    msg.className = "conn__msg";
    msg.textContent = "Connecting...";
    try {
      const secret = $<HTMLInputElement>("s-secret").value.trim();
      if (secret && !folder && !google) {
        await invoke("save_key", { keyId: conn.keyId, secret });
        $<HTMLInputElement>("s-secret").value = "";
        keyNote();
      }
      const r = await invoke<{ canList: boolean; canWrite: boolean; projects: string[] }>("test_connection", { conn });
      msg.className = "conn__msg is-ok";
      s.readOnly = !r.canWrite;
      msg.textContent = `Connected. ${r.canWrite ? "Read and write both work." : "This key can only read: you can pull, but not push or delete."} ${r.projects.length ? `${r.projects.length} projects in the ${folder ? "folder" : google ? "Drive folder" : "bucket"}.` : `The ${folder ? "folder" : google ? "Drive folder" : "bucket"} has no projects yet.`}`;
    } catch (e) {
      msg.className = "conn__msg is-bad";
      msg.textContent = String(e);
    }
  };
  $("s-rules").onclick = () => openClean(true);
  dlg.querySelectorAll<HTMLElement>(".theme").forEach((b) =>
    b.addEventListener("click", () => {
      s.theme = b.dataset.themeId!;
      applyTheme(s.theme);
      dlg.querySelectorAll(".theme").forEach((x) => x.classList.toggle("is-active", x === b));
    }),
  );
  $("s-cancel").onclick = () => {
    s.theme = startTheme;
    applyTheme(startTheme);
    dlg.close();
  };
  $("s-save").onclick = () => {
    s.provider = provSel.value as ProviderId;
    s.region = $<HTMLInputElement>("s-region").value.trim();
    s.folder = $<HTMLInputElement>("s-folder").value.trim();
    s.keyId = $<HTMLInputElement>("s-key").value.trim();
    s.gclient = gid();
    s.bucket = $<HTMLInputElement>("s-bucket").value.trim();
    s.endpoint = $<HTMLInputElement>("s-end").value.trim();
    s.user = $<HTMLInputElement>("s-user").value.trim() || s.user;
    s.defaultKeep = Number($<HTMLSelectElement>("s-keep").value);
    s.remind = $<HTMLInputElement>("s-remind").checked;
    s.remindDays = Number($<HTMLSelectElement>("s-days").value);
    s.tray = $<HTMLInputElement>("s-tray").checked;
    if (inTauri()) live.setExplorerMenu($<HTMLInputElement>("s-explorer").checked).catch((e) => toast(String(e)));
    s.upMB = Number($<HTMLSelectElement>("s-up").value);
    s.budget = Number($<HTMLSelectElement>("s-budget").value);
    s.downMB = Number($<HTMLSelectElement>("s-down").value);
    applyTray();
    const ign = $<HTMLTextAreaElement>("s-ignore").value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    if (ign.join("\n") !== ignoreRules.join("\n")) {
      ignoreRules = ign;
      saveIgnore();
      if (isLive) loadProject(state.projectId).then(render).catch((e) => toast(String(e)));
    }
    const secret = $<HTMLInputElement>("s-secret").value.trim();
    if (secret && s.keyId) invoke("save_key", { keyId: s.keyId, secret }).catch((e) => toast(String(e)));
    const { theme: _t, ...keep } = s;
    localStorage.setItem("duskvault.settings", JSON.stringify(keep));
    dlg.close();
    render();
    toast("Settings saved");
  };
}

let resizedAt = 0;

function wireWindow() {
  // Outside the Tauri window (a plain browser preview) these calls are simply ignored.
  let win: ReturnType<typeof getCurrentWindow> | null = null;
  try {
    win = getCurrentWindow();
  } catch {
    return;
  }
  $("w-min").onclick = () => win!.minimize();
  $("w-max").onclick = () => win!.toggleMaximize();
  $("w-close").onclick = () => win!.close();
  // Dragging and double-click to maximize come from data-tauri-drag-region.
}

function wire() {
  wireWindow();
  $("projects").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>(".proj");
    if (!b || state.busy) return;
    state.view = "project";
    state.projectId = b.dataset.id!;
    localStorage.setItem("duskvault.current", state.projectId);
    if (isLive) loadProject(state.projectId).then(render).catch((e) => toast(String(e)));
    state.selected.clear();
    state.tab = "changes";
    rowLimit = 400;
    clearFilters();
    renderFilterPanel();
    render();
  });

  $("filters-btn").addEventListener("click", () => {
    state.filtersOpen = !state.filtersOpen;
    renderFilterPanel();
    renderFilterButton();
  });
  $("filters").addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.id === "filters-clear") {
      clearFilters();
    } else {
      const c = t.closest<HTMLElement>(".chip");
      if (!c) return;
      const g = c.dataset.fgroup!, v = c.dataset.fval!;
      if (g === "types" || g === "by") {
        const set = filters[g];
        set.has(v) ? set.delete(v) : set.add(v);
      } else if (g === "size") filters.size = Number(v);
      else if (g === "changed") filters.changed = Number(v);
    }
    state.selected.clear();
    renderFilterPanel();
    renderList();
  });

  $("tabs").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>(".tab");
    if (!b) return;
    state.tab = b.dataset.tab as Tab;
    renderTabs();
    renderList();
  });

  $("search").addEventListener("input", (e) => {
    state.query = (e.target as HTMLInputElement).value;
    renderList();
  });

  // Column resizing: drag the handle on the right edge of a header.
  $("list").addEventListener("pointerdown", (e) => {
    const h = (e.target as HTMLElement).closest<HTMLElement>(".resizer");
    if (!h) return;
    e.preventDefault();
    const id = h.dataset.col!;
    const col = COLS.find((c) => c.id === id)!;
    const startX = e.clientX, startW = colW[id];
    const list = $("list");
    document.body.classList.add("is-resizing");
    const move = (ev: PointerEvent) => {
      // Columns right of "file" are anchored to the right edge, so the divider on a
      // column's left side follows the mouse when its width grows as you drag left.
      colW[id] = Math.max(col.min, Math.round(startW - (ev.clientX - startX)));
      list.style.setProperty("--cols", gridTemplate());
    };
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.body.classList.remove("is-resizing");
      localStorage.setItem("duskvault.cols.v2", JSON.stringify(colW));
      setTimeout(() => (resizedAt = Date.now()), 0);
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
  });
  // Double click a handle to reset that column.
  $("list").addEventListener("contextmenu", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".row[data-path]");
    const f = row && project().files.find((x) => x.path === row.dataset.path);
    if (!f) return;
    e.preventDefault();
    openRowMenu(e, f);
  });
  $("list").addEventListener("dblclick", (e) => {
    const h = (e.target as HTMLElement).closest<HTMLElement>(".resizer");
    if (!h) return;
    colW[h.dataset.col!] = COLS.find((c) => c.id === h.dataset.col)!.w;
    localStorage.setItem("duskvault.cols.v2", JSON.stringify(colW));
    $("list").style.setProperty("--cols", gridTemplate());
  });

  $("list").addEventListener("click", (e) => {
    const fa = (e.target as HTMLElement).closest<HTMLElement>("#fold-all");
    if (fa) {
      const dirs = new Set(visibleFiles().map((f) => (f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "")));
      setFolded(fa.dataset.all === "shut" ? dirs : []);
      renderList();
      return;
    }
    const gh = (e.target as HTMLElement).closest<HTMLElement>(".group[data-fold]");
    if (gh && !(e.target as HTMLElement).closest(".check")) {
      const set = foldSet();
      const d = gh.dataset.fold!;
      set.has(d) ? set.delete(d) : set.add(d);
      setFolded(set);
      renderList();
      return;
    }
    if ((e.target as HTMLElement).closest("#more-rows")) {
      rowLimit += 1000;
      renderList();
      return;
    }
    const t = e.target as HTMLElement;
    const cmp = t.closest<HTMLElement>("[data-compare]");
    if (cmp) {
      e.stopPropagation();
      const f = project().files.find((x) => x.path === cmp.dataset.compare);
      if (f) openCompare(f);
      return;
    }
    const sortBy = t.closest<HTMLElement>(".col[data-sort]");
    if (sortBy && !t.closest(".resizer") && Date.now() - resizedAt > 150) {
      const id = sortBy.dataset.sort as ColId;
      state.sort = state.sort.col === id ? { col: id, dir: -state.sort.dir } : { col: id, dir: 1 };
      renderList();
      return;
    }
    if (sortBy) return;
    const g = t.closest<HTMLInputElement>("input[data-group]");
    if (g) {
      const dir = g.dataset.group!;
      const items = visibleFiles().filter((f) => (f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "") === dir);
      const on = !items.every((f) => state.selected.has(f.path));
      items.forEach((f) => (on ? state.selected.add(f.path) : state.selected.delete(f.path)));
      renderList();
      return;
    }
    const row = t.closest<HTMLElement>(".row");
    if (!row) return;
    e.preventDefault();
    const p = row.dataset.path!;
    state.selected.has(p) ? state.selected.delete(p) : state.selected.add(p);
    renderList();
  });

  $("select-all").addEventListener("change", (e) => {
    const on = (e.target as HTMLInputElement).checked;
    visibleFiles().forEach((f) => (on ? state.selected.add(f.path) : state.selected.delete(f.path)));
    renderList();
  });

  $("push").addEventListener("click", () => confirmTransfer("push"));
  $("pull").addEventListener("click", () => confirmTransfer("pull"));

  $("activity").addEventListener("click", openActivity);
  $("refresh").addEventListener("click", () => {
    const ico = $("refresh").querySelector(".ico")!;
    ico.classList.add("is-spinning");
    if (isLive) {
      loadProject(state.projectId)
        .then((p) => {
          render();
          toast(`Compared ${p.files.length} files with the cloud`);
        })
        .catch((e) => toast(String(e)))
        .finally(() => ico.classList.remove("is-spinning"));
      return;
    }
    setTimeout(() => {
      ico.classList.remove("is-spinning");
      toast(`Compared ${project().files.length} tracked files with the cloud`);
    }, 700);
  });

  $("open-settings").addEventListener("click", openSettings);
  $("proj-settings").addEventListener("click", openProjectSettings);
  $("clean-btn").addEventListener("click", () => openClean());
  wireClean();
  wireHover();
  wireSmart();
  $("storage").addEventListener("click", () => openDash());
  $("p-meta").addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("#remind-pick")) {
      state.selected = new Set(project().files.filter((f) => (f.status === "local" || f.status === "new") && !isJunk(f.path)).map((f) => f.path));
      state.tab = "push";
      render();
      return;
    }
    if ((e.target as HTMLElement).closest("#p-dash")) openDash(state.projectId);
  });
  const setRail = (on: boolean) => {
    document.documentElement.classList.toggle("is-rail", on);
    localStorage.setItem("duskvault.rail", on ? "1" : "0");
    $("side-toggle").title = on ? "Expand the sidebar" : "Collapse the sidebar";
  };
  setRail(localStorage.getItem("duskvault.rail") === "1");
  $("side-toggle").addEventListener("click", () => setRail(!document.documentElement.classList.contains("is-rail")));
  $("view-storage").addEventListener("contextmenu", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-path]");
    if (!b || !b.closest("#tm")) return;
    e.preventDefault();
    openMapMenu(e, b.dataset.path!, !!b.dataset.dir);
  });
  $("view-storage").addEventListener("click", (e) => {
    const fu = (e.target as HTMLElement).closest<HTMLElement>("[data-freeup]");
    if (fu) {
      const p = projects.find((x) => x.id === fu.dataset.freeup);
      if (p) openFreeUp(p);
      return;
    }
    const t = e.target as HTMLElement;
    const el = t.closest<HTMLElement>("[data-where],[data-proj],[data-cat],[data-type],[data-zoom],[data-crumb],#dash-junk,#dash-files-toggle");
    if (!el) return;
    if (el.id === "dash-junk") return stopBackingUpJunk();
    if (el.id === "dash-files-toggle") {
      filesOpen = !filesOpen;
      localStorage.setItem("duskvault.dashFiles", filesOpen ? "1" : "0");
      return renderDash();
    }
    if (el.dataset.zoom || el.dataset.crumb) {
      dash.zoom = (el.dataset.zoom || el.dataset.crumb)!;
      return drawDashMap();
    }
    if (el.dataset.where) {
      dash.where = el.dataset.where as Where;
      dash.zoom = "";
    } else if (el.dataset.proj) {
      dash.project = el.dataset.proj;
      dash.zoom = "";
      dash.types.clear();
    } else if (el.dataset.cat !== undefined) {
      dash.cat = dash.cat === el.dataset.cat ? "" : el.dataset.cat;
      dash.types.clear();
    } else if (el.dataset.type) {
      const v = el.dataset.type;
      dash.types.has(v) ? dash.types.delete(v) : dash.types.add(v);
    }
    renderDash();
  });
  document.querySelector<HTMLAnchorElement>(".maker")!.addEventListener("click", (e) => {
    e.preventDefault();
    openUrl("https://penumbraworks.com").catch(() => window.open("https://penumbraworks.com", "_blank"));
  });
  $("add-project").addEventListener("click", () => openAddProject());

  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.key.toLowerCase() === "a" && document.activeElement?.tagName !== "INPUT") {
      e.preventDefault();
      visibleFiles().forEach((f) => state.selected.add(f.path));
      renderList();
    }
    if (e.key === "F5") {
      e.preventDefault();
      $("refresh").click();
    }
  });
}

// ---------- running in the background: tray, Windows notifications, scheduled push ----------

function applyTray() {
  if (inTauri()) invoke("set_tray_mode", { on: !!state.settings.tray }).catch(() => {});
}

async function notify(title: string, body: string) {
  if (!inTauri()) return;
  try {
    let ok = await isPermissionGranted();
    if (!ok) ok = (await requestPermission()) === "granted";
    if (ok) sendNotification({ title, body });
  } catch {
    /* notifications are a nice extra */
  }
}

const pendingOf = (p: Project) => p.files.filter((f) => f.status === "local" || f.status === "new");
const remindAfterOf = (p: Project) => (p.remind === "off" ? Infinity : p.remind ?? (state.settings.remind ? state.settings.remindDays : Infinity));

/** Tray tooltip, and at most one Windows reminder a day for each project with old unpushed changes. */
function backgroundTick() {
  if (!isLive) return;
  const waiting = projects.map((p) => ({ p, n: pendingOf(p).length })).filter((x) => x.n);
  const total = waiting.reduce((s, x) => s + x.n, 0);
  invoke("set_tray_status", { text: total ? `Duskvault: ${total} change${total === 1 ? "" : "s"} not backed up` : "Duskvault: everything backed up" }).catch(() => {});
  const told: Record<string, string> = JSON.parse(localStorage.getItem("duskvault.told") || "{}");
  const today = new Date().toDateString();
  for (const { p, n } of waiting) {
    if (p.daysSincePush < remindAfterOf(p) || told[p.id] === today) continue;
    told[p.id] = today;
    notify(`${p.name}: ${n} file${n === 1 ? "" : "s"} not backed up`, `Nothing pushed for ${p.daysSincePush} days. Open Duskvault to push them.`);
  }
  localStorage.setItem("duskvault.told", JSON.stringify(told));
}

/** When the last scheduled push of a project should have happened, in ms. */
function lastDue(auto: Auto, now = new Date()) {
  if (auto === "hourly") return now.getTime() - (now.getTime() % 3600000);
  const h = Number(auto.slice(6));
  const d = new Date(now);
  d.setHours(h, 0, 0, 0);
  if (d > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}

let autoRunning = false;
async function scheduledPushes() {
  if (!isLive || autoRunning || state.busy) return;
  const ran: Record<string, number> = JSON.parse(localStorage.getItem("duskvault.autoRan") || "{}");
  for (const p of [...projects]) {
    const auto = pprefs[p.id]?.auto;
    if (!auto || auto === "off") continue;
    const last = ran[p.id];
    ran[p.id] = Date.now();
    localStorage.setItem("duskvault.autoRan", JSON.stringify(ran));
    // Just switched on: start counting from now rather than pushing at once.
    if (last === undefined || last >= lastDue(auto)) {
      if (last !== undefined) ran[p.id] = last;
      localStorage.setItem("duskvault.autoRan", JSON.stringify(ran));
      continue;
    }
    autoRunning = true;
    try {
      const fresh = await loadProject(p.id);
      const cand = fresh.files.filter((f) => (f.status === "local" || f.status === "new") && !isJunk(f.path)).map((f) => f.path);
      if (!cand.length) continue;
      const bad = new Set((await live.checkFiles(p.id, cand).catch(() => [])).map((x) => x.path));
      const go = cand.filter((x) => !bad.has(x));
      if (!go.length) continue;
      const r = await live.push(conn(), p.id, go, me(), "Scheduled push", state.settings.upMB * 1024 ** 2, pprefs[p.id]?.compress !== false);
      await loadProject(p.id);
      render();
      notify(
        `${p.name}: pushed ${r.done.length} file${r.done.length === 1 ? "" : "s"}`,
        r.failed.length ? `${r.failed.length} could not be pushed. Open Duskvault to see why.` : bad.size ? `${bad.size} skipped because they were open or still being saved.` : "Scheduled push finished.",
      );
    } catch (e) {
      notify(`${p.name}: scheduled push failed`, String(e));
    } finally {
      autoRunning = false;
    }
  }
}

applyTheme(state.settings.theme);

window.addEventListener("DOMContentLoaded", () => {
  wire();
  render();
  goLiveDone = goLive();
  goLiveDone.then(() => {
    applyTray();
    checkUpdate();
    backgroundTick();
    budgetTick();
    setInterval(() => (backgroundTick(), budgetTick()), 30 * 60000);
    setInterval(scheduledPushes, 60000);
    scheduledPushes();
  });
  if (inTauri()) {
    import("@tauri-apps/api/app").then((a) => a.getVersion()).then((v) => (appVersion = v)).catch(() => {});
    listen<string>("dv-open", (e) => openFolder(e.payload));
    live.launchFolder().then((f) => { if (f) goLiveDone.then(() => openFolder(f)); }).catch(() => {});
  }
  if (inTauri())
    listen("dv-tray", () => {
      if (isLive) loadProject(state.projectId).then(() => (render(), backgroundTick())).catch((e) => toast(String(e)));
    });
});
