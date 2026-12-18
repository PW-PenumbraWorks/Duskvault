// Bridge to the real engine in Rust. In a plain browser (no Tauri) every call fails,
// and the app stays on its sample projects.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface Conn {
  kind?: "s3" | "folder" | "gdrive";
  keyId: string;
  bucket: string;
  endpoint: string;
  region?: string | null;
  folder?: string | null;
}

export interface ProjectInfo {
  id: string;
  name: string;
  folder: string;
  keep: number;
}

export interface LiveFile {
  path: string;
  size: number;
  local: string | null;
  remote: string | null;
  remoteBy: string | null;
  status: "local" | "remote" | "new" | "cloud" | "conflict" | "same" | "deleted";
  versions: number;
  cloudBytes: number;
  lockedBy: string | null;
  history: { v: string; at: string; by: string; size: number; note?: string | null; pin?: string | null }[];
}

export interface LogLine {
  at: string;
  by: string;
  kind: "push" | "pull" | "delete";
  note: string | null;
  files: number;
  bytes: number;
}

export interface ProjectView extends ProjectInfo {
  lastPushAt: string | null;
  lastPushBy: string | null;
  files: LiveFile[];
  log: LogLine[];
  encrypted: boolean;
  unlocked: boolean;
}

export interface CloudProject {
  id: string;
  name: string;
  files: number;
  size: number;
  lastPushAt: string | null;
  lastPushBy: string | null;
}

export interface RunResult {
  done: string[];
  failed: [string, string][];
  removedVersions: number;
}

export interface Progress {
  kind: "push" | "pull" | "pack";
  path: string;
  index: number;
  count: number;
  done: number;
  total: number;
}

export interface ScanTick {
  id: string;
  files: number;
  hashed?: number;
  toHash?: number;
}

export const inTauri = () => "__TAURI_INTERNALS__" in window;

export const live = {
  listProjects: () => invoke<ProjectInfo[]>("list_projects"),
  addProject: (conn: Conn, folder: string, name: string, keep: number) => invoke<ProjectInfo>("add_project", { conn, folder, name, keep }),
  forgetProject: (id: string) => invoke<void>("forget_project", { id }),
  cloudProjects: (conn: Conn) => invoke<CloudProject[]>("list_cloud_projects", { conn }),
  status: (conn: Conn, id: string, ignore: string[]) => invoke<ProjectView>("project_status", { conn, id, ignore }),
  push: (conn: Conn, id: string, paths: string[], user: string, note: string, limit = 0, compress = true) =>
    invoke<RunResult>("push_files", { conn, id, paths, user, note, limit: limit || null, compress }),
  checkFiles: (id: string, paths: string[]) => invoke<{ path: string; issue: string }[]>("check_files", { id, paths }),
  pin: (conn: Conn, id: string, path: string, v: string, name: string | null) => invoke<number>("pin_version", { conn, id, path, v, name }),
  restore: (conn: Conn, id: string, path: string, v: string) => invoke<void>("restore_version", { conn, id, path, v }),
  verify: (conn: Conn, id: string) => invoke<{ checked: number; issues: { path: string; issue: string }[] }>("verify_backups", { conn, id }),
  fetchVersion: (conn: Conn, id: string, path: string, v: string) => invoke<string>("fetch_version", { conn, id, path, v }),
  forgetBase: (id: string, paths: string[]) => invoke<void>("forget_base", { id, paths }),
  pull: (conn: Conn, id: string, paths: string[], limit = 0, user = "") => invoke<RunResult>("pull_files", { conn, id, paths, limit: limit || null, user }),
  lock: (conn: Conn, id: string, paths: string[], user: string, on: boolean, force = false) => invoke<string[]>("lock_files", { conn, id, paths, user, on, force }),
  setPassphrase: (conn: Conn, id: string, passphrase: string) => invoke<boolean>("set_passphrase", { conn, id, passphrase }),
  makeFolders: (folder: string, dirs: string[]) => invoke<number>("make_folders", { folder, dirs }),
  exportPackage: (folder: string, paths: string[], dest: string) => invoke<number>("export_package", { folder, paths, dest }),
  setExplorerMenu: (on: boolean) => invoke<void>("set_explorer_menu", { on }),
  explorerMenuOn: () => invoke<boolean>("explorer_menu_on"),
  launchFolder: () => invoke<string | null>("launch_folder"),
  checkUpdate: () => invoke<{ version: string; notes: string } | null>("check_update"),
  share: (conn: Conn, id: string, path: string, v: string | null, hours: number) => invoke<string>("share_link", { conn, id, path, v, hours }),
  setKeep: (conn: Conn, id: string, keep: number, drop?: Record<string, number[]>) => invoke<number>("set_keep", { conn, id, keep, drop }),
  trash: (id: string, paths: string[]) => invoke<number>("trash_files", { id, paths }),
  deleteCloud: (conn: Conn, id: string, paths: string[], user: string) => invoke<number>("delete_cloud", { conn, id, paths, user }),
  onScan: (fn: (p: ScanTick) => void): Promise<UnlistenFn> => listen<ScanTick>("dv-scan", (e) => fn(e.payload)),
  onProgress: (fn: (p: Progress) => void): Promise<UnlistenFn> => listen<Progress>("dv-progress", (e) => fn(e.payload)),
};

export async function pickFolder(title: string): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const r = await open({ directory: true, multiple: false, title });
  return typeof r === "string" ? r : null;
}

/** "3 days ago", "Yesterday", "Just now". */
export function ago(iso: string | null): string {
  if (!iso) return "never";
  const ms = Date.now() - Date.parse(iso);
  const min = Math.round(ms / 60000);
  if (min < 2) return "just now";
  if (min < 60) return `${min} minutes ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} hour${h > 1 ? "s" : ""} ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

export async function pickSave(title: string, defaultPath: string): Promise<string | null> {
  const { save } = await import("@tauri-apps/plugin-dialog");
  const r = await save({ title, defaultPath, filters: [{ name: "Zip package", extensions: ["zip"] }] });
  return typeof r === "string" ? r : null;
}
