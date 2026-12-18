//! Real projects: scan a folder, compare it with the cloud manifest, push and pull whole files.
//!
//! Cloud layout, per project:
//!   projects/<id>/manifest.json         every file and its versions, newest first
//!   projects/<id>/files/<path>@<ver>    one object per version of a file
//! Each version is its own object, so the bucket's lifecycle rule ("keep only the last
//! version") never touches older versions: Duskvault trims them itself to "Versions kept".
//!
//! On this PC, app data/projects.json remembers each project's folder and, per file, which
//! cloud version and which local size and modified time it last matched (the "base").

use crate::storage::{bucket, Conn};
use crate::crypt;
use crate::store::Store;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::task::{Context, Poll};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::io::{AsyncRead, ReadBuf};

// ---------- records ----------

#[derive(Serialize, Deserialize, Clone)]
pub struct Ver {
    pub v: String,
    pub size: u64,
    pub mtime: i64,
    pub at: i64,
    pub by: String,
    /// SHA-256 of the content, hex. Empty for versions pushed before hashing existed.
    #[serde(default)]
    pub sha: String,
    /// The push note this version was pushed with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// A milestone name. Pinned versions are never trimmed and don't count towards "Versions kept".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin: Option<String>,
    /// Same content as another version: this is that version's object, not an upload of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub obj: Option<String>,
    /// Stored compressed with zstd: the size in the bucket.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub z: Option<u64>,
    /// Encrypted on the PC before upload (after compressing): the size in the bucket.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub e: Option<u64>,
}

/// Bytes the version takes in the bucket, before shared copies are counted.
fn stored_len(v: &Ver) -> u64 {
    v.e.or(v.z).unwrap_or(v.size)
}

fn key_of(id: &str, path: &str, v: &Ver) -> String {
    v.obj.clone().unwrap_or_else(|| object_key(id, path, &v.v))
}
/// Bytes this version adds to the bill: nothing when it shares another version's object.
fn stored_of(v: &Ver) -> u64 {
    if v.obj.is_some() { 0 } else { stored_len(v) }
}
/// Deletes the objects of versions that left the manifest, unless another version still uses them.
async fn drop_objects(b: &Store, m: &Manifest, id: &str, gone: Vec<(String, Ver)>) -> usize {
    let used: BTreeSet<String> = m.files.iter().flat_map(|(p, vs)| vs.iter().map(move |v| key_of(id, p, v))).collect();
    let mut n = 0;
    for (path, v) in gone {
        let k = key_of(id, &path, &v);
        if !used.contains(&k) && b.delete(&k).await.is_ok() {
            n += 1;
        }
    }
    n
}

/// One line of the project's activity: a push, a pull is not logged, a delete is.
#[derive(Serialize, Deserialize, Clone)]
pub struct LogEntry {
    pub at: i64,
    pub by: String,
    pub kind: String,
    #[serde(default)]
    pub note: Option<String>,
    pub files: usize,
    pub bytes: u64,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub name: String,
    pub keep: u32,
    pub last_push_at: Option<i64>,
    pub last_push_by: Option<String>,
    pub files: BTreeMap<String, Vec<Ver>>,
    #[serde(default)]
    pub log: Vec<LogEntry>,
    /// Files someone is working on: path -> who and since when.
    #[serde(default)]
    pub locks: BTreeMap<String, Lock>,
    /// Set when new versions are encrypted on the PC. Never holds the key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enc: Option<Enc>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Enc {
    pub salt: String,
    pub check: String,
}

const LOCKED: &str = "This project is encrypted. Enter its passphrase in Project settings on this PC first.";

/// The project's key, when any version of these needs one.
fn key_for(id: &str, need: bool) -> Result<Option<crypt::Key>, String> {
    if !need {
        return Ok(None);
    }
    crypt::load_key(id).map(Some).ok_or_else(|| LOCKED.to_string())
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Lock {
    pub by: String,
    pub at: i64,
}

impl Manifest {
    fn add_log(&mut self, e: LogEntry) {
        self.log.push(e);
        let n = self.log.len();
        if n > 500 {
            self.log.drain(0..n - 500);
        }
    }
}

/// Drops the oldest unpinned versions until `keep` unpinned ones are left. Returns what was dropped.
fn trim(vers: &mut Vec<Ver>, keep: usize) -> Vec<Ver> {
    let mut out = vec![];
    while vers.iter().filter(|v| v.pin.is_none()).count() > keep {
        let i = vers.iter().rposition(|v| v.pin.is_none()).unwrap();
        out.push(vers.remove(i));
    }
    out
}

/// Glob patterns that are never tracked ("*.tmp", "**/Saved/**"), matched without case.
fn ignore_set(patterns: &[String]) -> globset::GlobSet {
    let mut b = globset::GlobSetBuilder::new();
    for p in patterns {
        let p = p.trim().replace('\\', "/");
        if p.is_empty() {
            continue;
        }
        if let Ok(g) = globset::GlobBuilder::new(&p).case_insensitive(true).literal_separator(false).build() {
            b.add(g);
        }
    }
    b.build().unwrap_or_else(|_| globset::GlobSet::empty())
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Base {
    pub v: String,
    pub size: u64,
    pub mtime: i64,
    #[serde(default)]
    pub sha: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LocalProject {
    pub id: String,
    pub name: String,
    pub folder: String,
    pub keep: u32,
    #[serde(default)]
    pub base: BTreeMap<String, Base>,
}

fn records_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("projects.json"))
}

fn load_records<R: Runtime>(app: &AppHandle<R>) -> Result<Vec<LocalProject>, String> {
    let p = records_path(app)?;
    if !p.exists() {
        return Ok(vec![]);
    }
    let s = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    serde_json::from_str(&s).map_err(|e| format!("projects.json is damaged: {e}"))
}

fn save_records<R: Runtime>(app: &AppHandle<R>, recs: &[LocalProject]) -> Result<(), String> {
    let p = records_path(app)?;
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(recs).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

fn with_record<T, R: Runtime>(app: &AppHandle<R>, id: &str, f: impl FnOnce(&mut LocalProject) -> T) -> Result<T, String> {
    let mut recs = load_records(app)?;
    let r = recs.iter_mut().find(|r| r.id == id).ok_or("That project is not set up on this PC.")?;
    let out = f(r);
    save_records(app, &recs)?;
    Ok(out)
}

fn record<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<LocalProject, String> {
    load_records(app)?.into_iter().find(|r| r.id == id).ok_or_else(|| "That project is not set up on this PC.".into())
}

// ---------- helpers ----------

fn slug(name: &str) -> String {
    let s: String = name
        .trim()
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let s = s.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-");
    if s.is_empty() { "project".into() } else { s }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn iso(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms).map(|d| d.to_rfc3339()).unwrap_or_default()
}

fn manifest_key(id: &str) -> String {
    format!("projects/{id}/manifest.json")
}

fn object_key(id: &str, path: &str, v: &str) -> String {
    format!("projects/{id}/files/{path}@{v}")
}

async fn read_manifest(b: &Store, id: &str) -> Result<Option<Manifest>, String> {
    match b.get(&manifest_key(id)).await? {
        Some(r) => serde_json::from_slice(&r).map(Some).map_err(|e| format!("The cloud manifest is damaged: {e}")),
        None => Ok(None),
    }
}

async fn write_manifest(b: &Store, id: &str, m: &Manifest) -> Result<(), String> {
    let body = serde_json::to_vec(m).map_err(|e| e.to_string())?;
    b.put(&manifest_key(id), &body).await
}

/// Files Duskvault never tracks: its own temp files and Windows clutter.
fn skip(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel).to_lowercase();
    name == "desktop.ini" || name == "thumbs.db" || name.ends_with(".dvpart") || name.starts_with("~$") || rel.starts_with(".duskvault/")
}

struct LocalFile {
    size: u64,
    mtime: i64,
}

fn scan(folder: &str, ignore: &globset::GlobSet, tick: impl Fn(usize)) -> Result<BTreeMap<String, LocalFile>, String> {
    let root = Path::new(folder);
    if !root.is_dir() {
        return Err(format!("The folder {folder} was not found."));
    }
    let rel_of = |p: &Path| p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/");
    let mut out = BTreeMap::new();
    // Ignored folders (Unreal's Saved, Intermediate...) are skipped whole, without walking them.
    let walk = walkdir::WalkDir::new(root).into_iter().filter_entry(|e| {
        e.depth() == 0 || !e.file_type().is_dir() || !ignore.is_match(format!("{}/x", rel_of(e.path())))
    });
    for e in walk.filter_map(|e| e.ok()) {
        if !e.file_type().is_file() {
            continue;
        }
        let rel = rel_of(e.path());
        if skip(&rel) || ignore.is_match(&rel) {
            continue;
        }
        let Ok(md) = e.metadata() else { continue };
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        out.insert(rel, LocalFile { size: md.len(), mtime });
        if out.len() % 250 == 0 {
            tick(out.len());
        }
    }
    tick(out.len());
    Ok(out)
}

/// SHA-256 of a file, read in 1 MB pieces.
fn hash_file(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut f = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

fn local_meta(path: &Path) -> Result<(u64, i64), String> {
    let md = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let mtime = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok((md.len(), mtime))
}

// ---------- views sent to the app ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionView {
    v: String,
    at: String,
    by: String,
    size: u64,
    note: Option<String>,
    pin: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileView {
    path: String,
    size: u64,
    local: Option<String>,
    remote: Option<String>,
    remote_by: Option<String>,
    status: &'static str,
    versions: usize,
    history: Vec<VersionView>,
    cloud_bytes: u64,
    locked_by: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectView {
    id: String,
    name: String,
    folder: String,
    keep: u32,
    last_push_at: Option<String>,
    last_push_by: Option<String>,
    files: Vec<FileView>,
    log: Vec<LogView>,
    encrypted: bool,
    unlocked: bool,
}

#[derive(Serialize)]
pub struct LogView {
    at: String,
    by: String,
    kind: String,
    note: Option<String>,
    files: usize,
    bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    id: String,
    name: String,
    folder: String,
    keep: u32,
}

/// Lets the window read files inside the project folders (for previews), and nothing else.
fn allow_folder<R: Runtime>(app: &AppHandle<R>, folder: &str) {
    let _ = app.asset_protocol_scope().allow_directory(folder, true);
}

#[tauri::command]
pub async fn list_projects<R: Runtime>(app: AppHandle<R>) -> Result<Vec<ProjectInfo>, String> {
    let recs = load_records(&app)?;
    for r in &recs {
        allow_folder(&app, &r.folder);
    }
    Ok(recs
        .into_iter()
        .map(|r| ProjectInfo { id: r.id, name: r.name, folder: r.folder, keep: r.keep })
        .collect())
}

/// Starts tracking a folder. If a cloud project with the same name exists it is linked
/// (this is also how "Open from cloud" works: link to an empty folder, then pull).
#[tauri::command]
pub async fn add_project<R: Runtime>(app: AppHandle<R>, conn: Conn, folder: String, name: String, keep: u32) -> Result<ProjectInfo, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("The project needs a name.".into());
    }
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let id = slug(&name);
    let mut recs = load_records(&app)?;
    if recs.iter().any(|r| r.id == id) {
        return Err(format!("A project called {name} is already set up on this PC."));
    }
    if recs.iter().any(|r| Path::new(&r.folder) == Path::new(&folder)) {
        return Err("That folder is already tracked by another project.".into());
    }
    let b = bucket(&conn)?;
    let keep = match read_manifest(&b, &id).await? {
        Some(m) => m.keep.max(1),
        None => {
            let m = Manifest { name: name.clone(), keep: keep.clamp(1, 20), ..Default::default() };
            write_manifest(&b, &id, &m).await?;
            m.keep
        }
    };
    let r = LocalProject { id: id.clone(), name: name.clone(), folder: folder.clone(), keep, base: BTreeMap::new() };
    recs.push(r);
    save_records(&app, &recs)?;
    allow_folder(&app, &folder);
    Ok(ProjectInfo { id, name, folder, keep })
}

/// Stops tracking on this PC only. Nothing is deleted locally or in the cloud.
#[tauri::command]
pub async fn forget_project<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    let mut recs = load_records(&app)?;
    recs.retain(|r| r.id != id);
    crypt::forget_key(&id);
    save_records(&app, &recs)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudProject {
    id: String,
    name: String,
    files: usize,
    size: u64,
    last_push_at: Option<String>,
    last_push_by: Option<String>,
}

#[tauri::command]
pub async fn list_cloud_projects(conn: Conn) -> Result<Vec<CloudProject>, String> {
    let b = bucket(&conn)?;
    let ids = b.dirs("projects/").await?;
    let mut out = vec![];
    for id in ids {
        if let Some(m) = read_manifest(&b, &id).await? {
            out.push(CloudProject {
                files: m.files.len(),
                size: m.files.values().flat_map(|v| v.iter()).map(|v| v.size).sum(),
                name: m.name,
                last_push_at: m.last_push_at.map(iso),
                last_push_by: m.last_push_by,
                id,
            });
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn project_status<R: Runtime>(app: AppHandle<R>, conn: Conn, id: String, ignore: Option<Vec<String>>) -> Result<ProjectView, String> {
    let rec = record(&app, &id)?;
    let ignore = ignore_set(&ignore.unwrap_or_default());
    let ignore2 = ignore.clone();
    // Walking a big folder takes a while: do it on a worker thread and report the count,
    // while the cloud manifest downloads at the same time.
    let (folder, app2, id2) = (rec.folder.clone(), app.clone(), id.clone());
    let walk = tokio::task::spawn_blocking(move || {
        scan(&folder, &ignore2, |n| {
            let _ = app2.emit("dv-scan", serde_json::json!({ "id": id2, "files": n }));
        })
    });
    let b = bucket(&conn)?;
    let m = read_manifest(&b, &id).await?.unwrap_or_default();
    let local = walk.await.map_err(|e| e.to_string())??;

    let mut paths: BTreeSet<&String> = local.keys().collect();
    paths.extend(m.files.keys().filter(|p| !ignore.is_match(p.as_str())));

    // First pass on size and modified time. Where that is not enough, note a fingerprint check:
    //  - local and cloud differ but are the same size: maybe the same content (import, copies)
    //  - changed on this PC but still the size it was: maybe only the time changed
    let mut prelim: Vec<(&String, &'static str)> = vec![];
    let mut to_hash: Vec<String> = vec![];
    for path in &paths {
        let l = local.get(*path);
        let c = m.files.get(*path).and_then(|v| v.first());
        let base = rec.base.get(*path);
        let status = match (l, c) {
            (Some(l), Some(c)) => match base {
                None if l.size == c.size && l.mtime == c.mtime => "same",
                None => "conflict",
                Some(b) => {
                    let lc = l.size != b.size || l.mtime != b.mtime;
                    let cc = c.v != b.v;
                    match (lc, cc) {
                        (false, false) => "same",
                        (true, false) => "local",
                        (false, true) => "remote",
                        (true, true) => "conflict",
                    }
                }
            },
            (Some(_), None) => "new",
            // Gone from this PC since the last sync, and nobody pushed a newer version.
            (None, Some(c)) if base.is_some_and(|b| b.v == c.v) => "deleted",
            (None, Some(_)) if base.is_some() => "remote",
            (None, Some(_)) => "cloud",
            (None, None) => continue,
        };
        if let (Some(l), Some(c)) = (l, c) {
            let vs_cloud = status != "same" && l.size == c.size && !c.sha.is_empty();
            let vs_base = status == "local" && base.is_some_and(|b| l.size == b.size && !b.sha.is_empty());
            if vs_cloud || vs_base {
                to_hash.push((*path).clone());
            }
        }
        prelim.push((*path, status));
    }

    // Fingerprint those files on a worker thread, reporting progress.
    let hashes: BTreeMap<String, String> = if to_hash.is_empty() {
        BTreeMap::new()
    } else {
        let (root, app2, id2) = (PathBuf::from(&rec.folder), app.clone(), id.clone());
        tokio::task::spawn_blocking(move || {
            let n = to_hash.len();
            let mut out = BTreeMap::new();
            for (i, p) in to_hash.into_iter().enumerate() {
                let _ = app2.emit("dv-scan", serde_json::json!({ "id": id2, "files": 0, "hashed": i, "toHash": n }));
                if let Ok(h) = hash_file(&root.join(p.replace('/', "\\"))) {
                    out.insert(p, h);
                }
            }
            out
        })
        .await
        .map_err(|e| e.to_string())?
    };

    let mut adopt: Vec<(String, Base)> = vec![];
    let mut files = vec![];
    for (path, mut status) in prelim {
        let l = local.get(path);
        let vers = m.files.get(path).map(|v| v.as_slice()).unwrap_or(&[]);
        let c = vers.first();
        let base = rec.base.get(path);
        if let (Some(l), Some(c), Some(h)) = (l, c, hashes.get(path)) {
            if !c.sha.is_empty() && *h == c.sha {
                // Same content as the newest cloud version: up to date.
                status = "same";
                adopt.push((path.clone(), Base { v: c.v.clone(), size: l.size, mtime: l.mtime, sha: h.clone() }));
            } else if let Some(b) = base.filter(|b| !b.sha.is_empty() && *h == b.sha) {
                // Only the modified time changed since the last sync.
                status = if c.v != b.v { "remote" } else { "same" };
                adopt.push((path.clone(), Base { v: b.v.clone(), size: l.size, mtime: l.mtime, sha: h.clone() }));
            }
        } else if status == "same" && base.is_none() {
            if let (Some(l), Some(c)) = (l, c) {
                adopt.push((path.clone(), Base { v: c.v.clone(), size: l.size, mtime: l.mtime, sha: c.sha.clone() }));
            }
        }
        files.push(FileView {
            path: path.clone(),
            size: l.map(|l| l.size).or(c.map(|c| c.size)).unwrap_or(0),
            local: l.map(|l| iso(l.mtime)),
            remote: c.map(|c| iso(c.at)),
            remote_by: c.map(|c| c.by.clone()),
            status,
            versions: vers.len(),
            cloud_bytes: vers.iter().map(stored_of).sum(),
            locked_by: m.locks.get(path.as_str()).map(|l| l.by.clone()),
            history: vers.iter().map(|v| VersionView { v: v.v.clone(), at: iso(v.at), by: v.by.clone(), size: v.size, note: v.note.clone(), pin: v.pin.clone() }).collect(),
        });
    }
    if !adopt.is_empty() {
        with_record(&app, &id, |r| r.base.extend(adopt))?;
    }
    Ok(ProjectView {
        encrypted: m.enc.is_some(),
        unlocked: m.enc.is_some() && crypt::load_key(&rec.id).is_some(),
        id: rec.id,
        name: rec.name,
        folder: rec.folder,
        keep: m.keep.max(1),
        last_push_at: m.last_push_at.map(iso),
        last_push_by: m.last_push_by.clone(),
        log: m.log.iter().rev().take(100).map(|e| LogView { at: iso(e.at), by: e.by.clone(), kind: e.kind.clone(), note: e.note.clone(), files: e.files, bytes: e.bytes }).collect(),
        files,
    })
}

// ---------- push and pull ----------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    kind: &'static str,
    path: String,
    index: usize,
    count: usize,
    done: u64,
    total: u64,
}

/// Wraps a file reader and reports how many bytes have gone out, about every 4 MB.
/// Keeps a transfer at or under `limit` bytes a second on average (0 = no limit).
struct Throttle {
    limit: u64,
    start: std::time::Instant,
    moved: u64,
    sleep: Option<Pin<Box<tokio::time::Sleep>>>,
}

impl Throttle {
    fn new(limit: Option<u64>) -> Self {
        Throttle { limit: limit.unwrap_or(0), start: std::time::Instant::now(), moved: 0, sleep: None }
    }
    fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<()> {
        if self.limit == 0 {
            return Poll::Ready(());
        }
        if let Some(s) = self.sleep.as_mut() {
            if s.as_mut().poll(cx).is_pending() {
                return Poll::Pending;
            }
            self.sleep = None;
        }
        let due = std::time::Duration::from_secs_f64(self.moved as f64 / self.limit as f64);
        let spent = self.start.elapsed();
        if due > spent {
            let mut s = Box::pin(tokio::time::sleep(due - spent));
            if s.as_mut().poll(cx).is_pending() {
                self.sleep = Some(s);
                return Poll::Pending;
            }
        }
        Poll::Ready(())
    }
    async fn wait(&mut self) {
        std::future::poll_fn(|cx| self.poll_wait(cx)).await
    }
}

/// Sends transfer progress to the window.
type Tell = std::sync::Arc<dyn Fn(Progress) + Send + Sync>;
fn tell<RT: Runtime>(app: &AppHandle<RT>) -> Tell {
    let a = app.clone();
    std::sync::Arc::new(move |p| {
        let _ = a.emit("dv-progress", p);
    })
}

struct Counting<R> {
    inner: R,
    tell: Tell,
    p: Progress,
    last: u64,
    sha: sha2::Sha256,
    throttle: Throttle,
}

impl<R: AsyncRead + Unpin> AsyncRead for Counting<R> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        if this.throttle.poll_wait(cx).is_pending() {
            return Poll::Pending;
        }
        let before = buf.filled().len();
        let r = Pin::new(&mut this.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = &r {
            sha2::Digest::update(&mut this.sha, &buf.filled()[before..]);
            this.throttle.moved += (buf.filled().len() - before) as u64;
            this.p.done += (buf.filled().len() - before) as u64;
            if this.p.done - this.last >= 4 * 1024 * 1024 || this.p.done == this.p.total {
                this.last = this.p.done;
                (this.tell)(this.p.clone());
            }
        }
        r
    }
}

/// A download target that reports progress and keeps to the speed limit.
struct Receiving {
    inner: tokio::fs::File,
    tell: Tell,
    p: Progress,
    last: u64,
    throttle: Throttle,
}

impl tokio::io::AsyncWrite for Receiving {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        let this = self.get_mut();
        if this.throttle.poll_wait(cx).is_pending() {
            return Poll::Pending;
        }
        let r = Pin::new(&mut this.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = &r {
            this.throttle.moved += *n as u64;
            this.p.done += *n as u64;
            if this.p.done - this.last >= 4 * 1024 * 1024 || this.p.done >= this.p.total {
                this.last = this.p.done;
                (this.tell)(this.p.clone());
            }
        }
        r
    }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

// ---------- big uploads: in parts, resumable ----------

const BIG: u64 = 64 * 1024 * 1024; // files from this size upload in parts
const PART: u64 = 32 * 1024 * 1024;

/// An upload in parts that has not finished yet. Kept on disk so the next push carries on.
#[derive(Serialize, Deserialize, Clone)]
struct Unfinished {
    key: String,
    v: String,
    upload_id: String,
    size: u64,
    mtime: i64,
    parts: BTreeMap<u32, String>,
}

fn uploads_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(records_path(app)?.with_file_name("uploads.json"))
}
fn load_uploads<R: Runtime>(app: &AppHandle<R>) -> BTreeMap<String, Unfinished> {
    uploads_path(app).ok().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}
fn save_upload<R: Runtime>(app: &AppHandle<R>, k: &str, u: Option<&Unfinished>) {
    let mut all = load_uploads(app);
    match u {
        Some(u) => all.insert(k.to_string(), u.clone()),
        None => all.remove(k),
    };
    if let Ok(p) = uploads_path(app) {
        let _ = std::fs::write(p, serde_json::to_vec(&all).unwrap_or_default());
    }
}

/// Uploads a big file in 32 MB parts, four at a time (one at a time under a speed limit).
/// Every finished part is noted, so a push that stops (network, sleep, quitting) carries on
/// from there next time, as long as the file has not changed. Returns the version id and SHA-256.
async fn upload_big<R: Runtime>(app: &AppHandle<R>, b: &Store, id: &str, path: &str, full: &Path, size: u64, ident: (u64, i64), mut p: Progress, limit: Option<u64>) -> Result<(String, String), String> {
    use futures::stream::{FuturesUnordered, StreamExt};
    use tokio::io::AsyncReadExt;
    let k = format!("{id}|{path}");
    let mut u = match load_uploads(app).remove(&k) {
        Some(u) if (u.size, u.mtime) == ident => u,
        old => {
            if let Some(o) = old {
                b.mp_abort(&o.key, &o.upload_id).await;
            }
            let v = format!("{}", now_ms());
            let key = object_key(id, path, &v);
            let upload_id = b.mp_start(&key).await?;
            Unfinished { key, v, upload_id, size: ident.0, mtime: ident.1, parts: BTreeMap::new() }
        }
    };
    save_upload(app, &k, Some(&u));
    let n_parts = size.div_ceil(PART) as u32;
    let mut file = tokio::fs::File::open(full).await.map_err(|e| e.to_string())?;
    let mut sha = <sha2::Sha256 as sha2::Digest>::new();
    p.done = u.parts.keys().map(|n| if *n == n_parts { size - (n_parts as u64 - 1) * PART } else { PART }).sum();
    let _ = app.emit("dv-progress", p.clone());
    let par = if limit.unwrap_or(0) > 0 || b.sequential() { 1 } else { 4 };
    let mut throttle = Throttle::new(limit);
    let mut flying = FuturesUnordered::new();
    let mut failed: Option<String> = None;
    for n in 1..=n_parts {
        let len = if n == n_parts { size - (n_parts as u64 - 1) * PART } else { PART } as usize;
        let mut buf = vec![0u8; len];
        file.read_exact(&mut buf).await.map_err(|e| e.to_string())?;
        sha2::Digest::update(&mut sha, &buf);
        if u.parts.contains_key(&n) {
            continue;
        }
        while flying.len() >= par {
            let (pn, ln, r): (u32, usize, Result<String, String>) = flying.next().await.unwrap();
            match r {
                Ok(etag) => {
                    u.parts.insert(pn, etag);
                    save_upload(app, &k, Some(&u));
                    p.done += ln as u64;
                    let _ = app.emit("dv-progress", p.clone());
                }
                Err(e) => failed = Some(e),
            }
        }
        if failed.is_some() {
            break;
        }
        throttle.wait().await;
        throttle.moved += len as u64;
        let (key, uid) = (u.key.clone(), u.upload_id.clone());
        flying.push(async move {
            let r = b.mp_part(&key, &uid, n, buf).await;
            (n, len, r)
        });
    }
    while let Some((pn, ln, r)) = flying.next().await {
        match r {
            Ok(etag) => {
                u.parts.insert(pn, etag);
                save_upload(app, &k, Some(&u));
                p.done += ln as u64;
                let _ = app.emit("dv-progress", p.clone());
            }
            Err(e) => failed = Some(e),
        }
    }
    if let Some(e) = failed {
        let pct = p.done * 100 / size.max(1);
        return Err(format!("Stopped at {pct}%: {e}. Push again to carry on from there."));
    }
    let parts = u.parts.iter().map(|(n, e)| (*n, e.clone())).collect();
    b.mp_finish(&u.key, &u.upload_id, parts).await?;
    save_upload(app, &k, None);
    Ok((u.v, hex::encode(sha2::Digest::finalize(sha))))
}

/// Uploads `src` (the file, or its compressed copy) as a new version. Returns the version id and the SHA-256 of `src`.
async fn upload_file<R: Runtime>(app: &AppHandle<R>, b: &Store, id: &str, path: &str, src: &Path, src_size: u64, ident: (u64, i64), mut p: Progress, limit: Option<u64>) -> Result<(String, String), String> {
    p.total = src_size;
    if src_size >= BIG {
        return upload_big(app, b, id, path, src, src_size, ident, p, limit).await;
    }
    let v = format!("{}", now_ms());
    let file = tokio::fs::File::open(src).await.map_err(|e| e.to_string())?;
    let mut reader = Counting { inner: file, tell: tell(app), p, last: 0, sha: <sha2::Sha256 as sha2::Digest>::new(), throttle: Throttle::new(limit) };
    let _ = app.emit("dv-progress", reader.p.clone());
    b.put_stream(&mut reader, &object_key(id, path, &v)).await?;
    Ok((v, hex::encode(sha2::Digest::finalize(reader.sha))))
}

// ---------- compression ----------

/// Already compressed formats: trying zstd on these only wastes time.
const PACKED_EXT: &[&str] = &["png", "jpg", "jpeg", "webp", "zip", "7z", "rar", "gz", "mp4", "mov", "mkv", "mp3", "ogg", "zst", "uasset", "umap", "pak", "utoc", "ucas"];

/// Compresses a file with zstd into the cache when it shrinks by at least 15%.
/// Returns the compressed copy, its size and the SHA-256 of the original. The copy is kept until
/// its upload finishes, so a push that stops carries on with the same bytes.
async fn pack<R: Runtime>(app: &AppHandle<R>, id: &str, path: &str, full: &Path, size: u64, mtime: i64, p: Progress) -> Result<Option<(PathBuf, u64, String)>, String> {
    let ext = path.rsplit('.').next().unwrap_or("").to_lowercase();
    // Very big files would need as much free disk again for the compressed copy: send them as they are.
    if size < 1024 * 1024 || size > 20 * 1024 * 1024 * 1024 || PACKED_EXT.contains(&ext.as_str()) {
        return Ok(None);
    }
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("packed");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let tag = hex::encode(<sha2::Sha256 as sha2::Digest>::digest(format!("{id}|{path}|{size}|{mtime}").as_bytes()));
    let tmp = dir.join(format!("{}.zst", &tag[..24]));
    let shaf = tmp.with_extension("sha");
    if let (Ok(md), Ok(sha)) = (std::fs::metadata(&tmp), std::fs::read_to_string(&shaf)) {
        return Ok(Some((tmp, md.len(), sha)));
    }
    let (full, app) = (full.to_path_buf(), app.clone());
    tokio::task::spawn_blocking(move || -> Result<Option<(PathBuf, u64, String)>, String> {
        use std::io::{Read, Write};
        // Try the first 8 MB: if it barely shrinks, upload the file as it is.
        let mut f = std::fs::File::open(&full).map_err(|e| e.to_string())?;
        let mut probe = vec![0u8; (8 * 1024 * 1024).min(size as usize)];
        f.read_exact(&mut probe).map_err(|e| e.to_string())?;
        let small = zstd::bulk::compress(&probe, 1).map_err(|e| e.to_string())?;
        if small.len() as f64 > probe.len() as f64 * 0.85 {
            return Ok(None);
        }
        drop(probe);
        let mut f = std::fs::File::open(&full).map_err(|e| e.to_string())?;
        let part = tmp.with_extension("part");
        let mut enc = zstd::stream::Encoder::new(std::fs::File::create(&part).map_err(|e| e.to_string())?, 3).map_err(|e| e.to_string())?;
        let _ = enc.multithread(4);
        let mut sha = <sha2::Sha256 as sha2::Digest>::new();
        let mut buf = vec![0u8; 1024 * 1024];
        let mut p = Progress { kind: "pack", ..p };
        let mut last = 0;
        loop {
            let n = f.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            sha2::Digest::update(&mut sha, &buf[..n]);
            enc.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            p.done += n as u64;
            if p.done - last >= 64 * 1024 * 1024 {
                last = p.done;
                let _ = app.emit("dv-progress", p.clone());
            }
        }
        enc.finish().map_err(|e| e.to_string())?;
        let sha = hex::encode(sha2::Digest::finalize(sha));
        std::fs::rename(&part, &tmp).map_err(|e| e.to_string())?;
        std::fs::write(&shaf, &sha).map_err(|e| e.to_string())?;
        let n = std::fs::metadata(&tmp).map_err(|e| e.to_string())?.len();
        Ok(Some((tmp, n, sha)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Moves a finished download into place, decompressing it first when it was stored compressed.
async fn place(part: &Path, dest: &Path, ver: &Ver, key: Option<crypt::Key>) -> Result<(), String> {
    let name = dest.file_name().unwrap().to_string_lossy().into_owned();
    let mut cur = part.to_path_buf();
    if ver.e.is_some() {
        let k = key.ok_or(LOCKED)?;
        let out = dest.with_file_name(format!("{name}.dec.dvpart"));
        let (a, b) = (cur.clone(), out.clone());
        let r = tokio::task::spawn_blocking(move || crypt::decrypt_file(&a, &b, &k)).await.map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(&cur);
        if let Err(e) = r {
            let _ = std::fs::remove_file(&out);
            return Err(e);
        }
        cur = out;
    }
    if ver.z.is_some() {
        let out = dest.with_file_name(format!("{name}.unz.dvpart"));
        let (src, out2) = (cur.clone(), out.clone());
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let r = std::fs::File::open(&src).map_err(|e| e.to_string())?;
            let w = std::fs::File::create(&out2).map_err(|e| e.to_string())?;
            zstd::stream::copy_decode(r, w).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())??;
        let _ = std::fs::remove_file(&cur);
        cur = out;
    }
    std::fs::rename(&cur, dest).map_err(|e| {
        if cur != part {
            let _ = std::fs::remove_file(&cur);
        }
        e.to_string()
    })
}

/// The encrypted copy of `src` that gets uploaded, kept in the cache until the upload finishes
/// so a stopped upload in parts carries on with the very same bytes.
async fn seal<R: Runtime>(app: &AppHandle<R>, id: &str, path: &str, src: &Path, size: u64, mtime: i64, k: crypt::Key) -> Result<(PathBuf, u64), String> {
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("packed");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let tag = hex::encode(<sha2::Sha256 as sha2::Digest>::digest(format!("{id}|{path}|{size}|{mtime}|{}", crypt::check_of(&k)).as_bytes()));
    let out = dir.join(format!("{}.dve", &tag[..24]));
    if let Ok(md) = std::fs::metadata(&out) {
        return Ok((out, md.len()));
    }
    let part = out.with_extension("dvepart");
    let (a, b) = (src.to_path_buf(), part.clone());
    let n = tokio::task::spawn_blocking(move || crypt::encrypt_file(&a, &b, &k)).await.map_err(|e| e.to_string())??;
    std::fs::rename(&part, &out).map_err(|e| e.to_string())?;
    Ok((out, n))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    done: Vec<String>,
    failed: Vec<(String, String)>,
    removed_versions: usize,
}

#[tauri::command]
pub async fn push_files<R: Runtime>(app: AppHandle<R>, conn: Conn, id: String, paths: Vec<String>, user: String, note: Option<String>, limit: Option<u64>, compress: Option<bool>) -> Result<RunResult, String> {
    let compress = compress.unwrap_or(true);
    let note = note.map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
    let mut pushed_bytes = 0u64;
    let rec = record(&app, &id)?;
    let b = bucket(&conn)?;
    let mut m = read_manifest(&b, &id).await?.unwrap_or_else(|| Manifest { name: rec.name.clone(), keep: rec.keep, ..Default::default() });
    let keep = m.keep.max(1) as usize;
    let key = key_for(&id, m.enc.is_some())?;
    let root = PathBuf::from(&rec.folder);
    let (mut done, mut failed, mut removed) = (vec![], vec![], 0);
    let count = paths.len();

    for (index, path) in paths.into_iter().enumerate() {
        let full = root.join(path.replace('/', "\\"));
        let res: Result<(), String> = async {
            let (size, mtime) = local_meta(&full)?;
            let prog = Progress { kind: "push", path: path.clone(), index, count, done: 0, total: size };
            // When something in the cloud has the same size, fingerprint first: the content may
            // already be there (saved again without changes, or a copy of another file).
            let maybe = m.files.values().flatten().any(|x| x.size == size && !x.sha.is_empty());
            let pre = if maybe {
                let f2 = full.clone();
                Some(tokio::task::spawn_blocking(move || hash_file(&f2)).await.map_err(|e| e.to_string())??)
            } else {
                None
            };
            if let Some(sh) = &pre {
                if let Some(last) = m.files.get(&path).and_then(|v| v.first()).filter(|l| &l.sha == sh && l.size == size).cloned() {
                    // Same content as the newest version: no upload and no new version.
                    with_record(&app, &id, |r| {
                        r.base.insert(path.clone(), Base { v: last.v.clone(), size, mtime, sha: sh.clone() });
                    })?;
                    let _ = app.emit("dv-progress", Progress { done: size, ..prog });
                    return Ok(());
                }
            }
            let twin = pre.as_ref().and_then(|sh| {
                m.files.iter().flat_map(|(p, vs)| vs.iter().map(move |v| (p, v))).find(|(_, v)| &v.sha == sh && v.size == size).map(|(p, v)| (key_of(&id, p, v), v.z, v.e))
            });
            let packed = if twin.is_none() && compress { pack(&app, &id, &path, &full, size, mtime, prog.clone()).await? } else { None };
            let (v, sha, obj, z, e) = if let Some((k, z, e)) = twin {
                // A copy of something already stored: point at it instead of uploading again.
                let _ = app.emit("dv-progress", Progress { done: size, ..prog.clone() });
                (format!("{}", now_ms()), pre.clone().unwrap(), Some(k), z, e)
            } else if let Some(k) = key {
                // Compressed first (when it helps), then encrypted, then sent.
                let (src, z, known) = match &packed {
                    Some((tmp, zsize, sha)) => (tmp.clone(), Some(*zsize), Some(sha.clone())),
                    None => (full.clone(), None, pre.clone()),
                };
                let sha = match known {
                    Some(s) => s,
                    None => {
                        let f2 = full.clone();
                        tokio::task::spawn_blocking(move || hash_file(&f2)).await.map_err(|e| e.to_string())??
                    }
                };
                let (sealed, esize) = seal(&app, &id, &path, &src, size, mtime, k).await?;
                let (v, _) = upload_file(&app, &b, &id, &path, &sealed, esize, (size, mtime), prog, limit).await?;
                let _ = std::fs::remove_file(&sealed);
                if let Some((tmp, _, _)) = &packed {
                    let _ = std::fs::remove_file(tmp);
                    let _ = std::fs::remove_file(tmp.with_extension("sha"));
                }
                (v, sha, None, z, Some(esize))
            } else if let Some((tmp, zsize, sha)) = packed {
                let (v, _) = upload_file(&app, &b, &id, &path, &tmp, zsize, (size, mtime), prog, limit).await?;
                let _ = std::fs::remove_file(&tmp);
                let _ = std::fs::remove_file(tmp.with_extension("sha"));
                (v, sha, None, Some(zsize), None)
            } else {
                let (v, sha) = upload_file(&app, &b, &id, &path, &full, size, (size, mtime), prog, limit).await?;
                (v, sha, None, None, None)
            };
            let vers = m.files.entry(path.clone()).or_default();
            vers.insert(0, Ver { v: v.clone(), size, mtime, at: now_ms(), by: user.clone(), sha: sha.clone(), note: note.clone(), pin: None, obj, z, e });
            let olds: Vec<(String, Ver)> = trim(vers, keep).into_iter().map(|o| (path.clone(), o)).collect();
            removed += drop_objects(&b, &m, &id, olds).await;
            pushed_bytes += size;
            m.last_push_at = Some(now_ms());
            m.last_push_by = Some(user.clone());
            write_manifest(&b, &id, &m).await?;
            // The base keeps the size and time from before the upload, so a file saved again
            // while uploading still shows as changed afterwards.
            with_record(&app, &id, |r| {
                r.base.insert(path.clone(), Base { v, size, mtime, sha });
            })?;
            Ok(())
        }
        .await;
        match res {
            Ok(()) => done.push(path),
            Err(e) => failed.push((path, e)),
        }
    }
    if !done.is_empty() {
        m.add_log(LogEntry { at: now_ms(), by: user.clone(), kind: "push".into(), note, files: done.len(), bytes: pushed_bytes });
        write_manifest(&b, &id, &m).await?;
    }
    Ok(RunResult { done, failed, removed_versions: removed })
}

/// Forgets this PC's sync record for files, so files deleted here count as "only in cloud".
#[tauri::command]
pub async fn forget_base<R: Runtime>(app: AppHandle<R>, id: String, paths: Vec<String>) -> Result<(), String> {
    with_record(&app, &id, |r| {
        for p in &paths {
            r.base.remove(p);
        }
    })
}

#[tauri::command]
pub async fn pull_files<R: Runtime>(app: AppHandle<R>, conn: Conn, id: String, paths: Vec<String>, limit: Option<u64>, user: Option<String>) -> Result<RunResult, String> {
    let rec = record(&app, &id)?;
    let b = bucket(&conn)?;
    let m = read_manifest(&b, &id).await?.ok_or("This project has nothing in the cloud yet.")?;
    let need = paths.iter().filter_map(|p| m.files.get(p).and_then(|v| v.first())).any(|v| v.e.is_some());
    let key = key_for(&id, need)?;
    let root = PathBuf::from(&rec.folder);
    let (mut done, mut failed) = (vec![], vec![]);
    let count = paths.len();

    for (index, path) in paths.into_iter().enumerate() {
        let res: Result<(), String> = async {
            let ver = m.files.get(&path).and_then(|v| v.first()).ok_or("Not in the cloud.")?.clone();
            let full = root.join(path.replace('/', "\\"));
            if let Some(dir) = full.parent() {
                std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            }
            let _ = app.emit(
                "dv-progress",
                Progress { kind: "pull", path: path.clone(), index, count, done: 0, total: ver.size },
            );
            // Download next to the file first, so a failed download never damages the local copy.
            // The part file is named after the version: a download that stopped carries on from there.
            let part = full.with_file_name(format!("{}.{}.dvpart", full.file_name().unwrap().to_string_lossy(), ver.v));
            let stored = stored_len(&ver);
            let have = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
            if have < stored {
                let file = tokio::fs::OpenOptions::new().create(true).append(true).open(&part).await.map_err(|e| e.to_string())?;
                let mut out = Receiving {
                    inner: file,
                    tell: tell(&app),
                    p: Progress { kind: "pull", path: path.clone(), index, count, done: have, total: stored },
                    last: have,
                    throttle: Throttle::new(limit),
                };
                let key = key_of(&id, &path, &ver);
                let r = b.get_to(&key, have, &mut out).await;
                let _ = tokio::io::AsyncWriteExt::flush(&mut out).await;
                drop(out);
                if let Err(e) = r {
                    let got = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
                    return Err(format!("Stopped at {}%: {e}. Pull again to carry on from there.", got * 100 / stored.max(1)));
                }
            }
            if std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0) != stored {
                let _ = std::fs::remove_file(&part);
                return Err("The download came out the wrong size. Pull again.".into());
            }
            place(&part, &full, &ver, key).await.map_err(|e| format!("Could not replace the file. Is it open in another program? ({e})"))?;
            let _ = app.emit(
                "dv-progress",
                Progress { kind: "pull", path: path.clone(), index, count, done: ver.size, total: ver.size },
            );
            // Give the file the modified time it had when it was pushed.
            if ver.mtime > 0 {
                if let Ok(f) = std::fs::File::options().write(true).open(&full) {
                    let t = std::time::UNIX_EPOCH + std::time::Duration::from_millis(ver.mtime as u64);
                    let _ = f.set_modified(t);
                }
            }
            let (size, mtime) = local_meta(&full)?;
            with_record(&app, &id, |r| {
                r.base.insert(path.clone(), Base { v: ver.v.clone(), size, mtime, sha: ver.sha.clone() });
            })?;
            Ok(())
        }
        .await;
        match res {
            Ok(()) => done.push(path),
            Err(e) => failed.push((path, e)),
        }
    }
    if !done.is_empty() {
        // Note the pull in the project's activity, so the other person sees it.
        if let Ok(Some(mut m2)) = read_manifest(&b, &id).await {
            let bytes = done.iter().filter_map(|p| m2.files.get(p).and_then(|v| v.first())).map(|v| v.size).sum();
            m2.add_log(LogEntry { at: now_ms(), by: user.unwrap_or_default(), kind: "pull".into(), note: None, files: done.len(), bytes });
            let _ = write_manifest(&b, &id, &m2).await;
        }
    }
    Ok(RunResult { done, failed, removed_versions: 0 })
}

/// Changes "Versions kept". `drop` names, per file, which versions (0 = newest) the person
/// chose to delete; anything still past the new limit goes oldest first.
#[tauri::command]
pub async fn set_keep<R: Runtime>(
    app: AppHandle<R>,
    conn: Conn,
    id: String,
    keep: u32,
    drop: Option<BTreeMap<String, Vec<usize>>>,
) -> Result<usize, String> {
    let keep = keep.clamp(1, 20);
    let b = bucket(&conn)?;
    let mut m = read_manifest(&b, &id).await?.unwrap_or_default();
    m.keep = keep;
    let mut gone: Vec<(String, Ver)> = vec![];
    for (path, mut idx) in drop.unwrap_or_default() {
        let Some(vers) = m.files.get_mut(&path) else { continue };
        idx.sort_unstable();
        idx.dedup();
        for i in idx.into_iter().rev() {
            if i < vers.len() && vers.len() > 1 && vers[i].pin.is_none() {
                gone.push((path.clone(), vers.remove(i)));
            }
        }
    }
    for (path, vers) in m.files.iter_mut() {
        gone.extend(trim(vers, keep as usize).into_iter().map(|o| (path.clone(), o)));
    }
    // The manifest first: if deleting stops halfway, a leftover object costs a little, while a
    // version pointing at a deleted object would be a lost backup.
    write_manifest(&b, &id, &m).await?;
    let removed = drop_objects(&b, &m, &id, gone).await;
    with_record(&app, &id, |r| r.keep = keep)?;
    Ok(removed)
}

// ---------- removing files ----------

/// Files of `paths` (each a file or a folder, relative to the project) that exist in `set`.
fn expand<'a>(set: impl Iterator<Item = &'a String>, paths: &[String]) -> Vec<String> {
    set.filter(|p| paths.iter().any(|x| x.is_empty() || *p == x || p.starts_with(&format!("{x}/"))))
        .cloned()
        .collect()
}

/// Moves files or folders of a project to the Windows Recycle Bin.
#[tauri::command]
pub async fn trash_files<R: Runtime>(app: AppHandle<R>, id: String, paths: Vec<String>) -> Result<usize, String> {
    let rec = record(&app, &id)?;
    let root = PathBuf::from(&rec.folder);
    let full: Vec<PathBuf> = paths
        .iter()
        .filter(|p| !p.is_empty() && !p.contains(".."))
        .map(|p| root.join(p.replace('/', "\\")))
        .filter(|p| p.exists())
        .collect();
    let n = full.len();
    tokio::task::spawn_blocking(move || trash::delete_all(&full).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())??;
    Ok(n)
}

/// Deletes every cloud version of the given files or folders. This cannot be undone.
#[tauri::command]
pub async fn delete_cloud<R: Runtime>(app: AppHandle<R>, conn: Conn, id: String, paths: Vec<String>, user: Option<String>) -> Result<usize, String> {
    let b = bucket(&conn)?;
    let mut m = read_manifest(&b, &id).await?.ok_or("This project has nothing in the cloud.")?;
    let targets = expand(m.files.keys(), &paths);
    let bytes: u64 = targets.iter().filter_map(|p| m.files.get(p)).flat_map(|v| v.iter()).map(stored_of).sum();
    let mut gone: Vec<(String, Ver)> = vec![];
    for path in &targets {
        if let Some(vers) = m.files.remove(path) {
            gone.extend(vers.into_iter().map(|v| (path.clone(), v)));
        }
    }
    if !targets.is_empty() {
        m.add_log(LogEntry { at: now_ms(), by: user.unwrap_or_default(), kind: "delete".into(), note: None, files: targets.len(), bytes });
    }
    // The manifest first, so an interruption never leaves it pointing at deleted objects.
    write_manifest(&b, &id, &m).await?;
    drop_objects(&b, &m, &id, gone).await;
    with_record(&app, &id, |r| {
        for p in &targets {
            r.base.remove(p);
        }
    })?;
    Ok(targets.len())
}
#[cfg(test)]
mod tests {
    #[test]
    fn hash_matches_known_value() {
        let p = std::env::temp_dir().join("dv-hash-test.txt");
        std::fs::write(&p, b"abc").unwrap();
        assert_eq!(super::hash_file(&p).unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let _ = std::fs::remove_file(p);
    }
}


// ---------- safety: checks before pushing, milestones, restore, verify ----------

#[derive(Serialize)]
pub struct Issue {
    path: String,
    issue: String,
}

/// Looks for files that should not be pushed as they are: empty, still being saved, or open in another program.
#[tauri::command]
pub async fn check_files<R: Runtime>(app: AppHandle<R>, id: String, paths: Vec<String>) -> Result<Vec<Issue>, String> {
    let rec = record(&app, &id)?;
    tokio::task::spawn_blocking(move || {
        let root = PathBuf::from(&rec.folder);
        let now = now_ms();
        let mut out = vec![];
        for path in paths {
            let full = root.join(path.replace('/', "\\"));
            let Ok((size, mtime)) = local_meta(&full) else { continue };
            let issue = if size == 0 {
                Some("The file is empty (0 bytes). A crash while saving can do this.".to_string())
            } else if now - mtime < 60_000 {
                Some("Saved less than a minute ago. The program may still be writing it.".to_string())
            } else if in_use(&full) {
                Some("Open in another program right now. Save and close it first, or the copy may be incomplete.".to_string())
            } else {
                None
            };
            if let Some(issue) = issue {
                out.push(Issue { path, issue });
            }
        }
        out
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(windows)]
fn in_use(p: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    // No sharing allowed: fails with a sharing violation (32) if another program has the file open.
    matches!(std::fs::OpenOptions::new().read(true).share_mode(0).open(p), Err(e) if e.raw_os_error() == Some(32))
}
#[cfg(not(windows))]
fn in_use(_: &Path) -> bool {
    false
}

/// Pins a version as a milestone (kept forever, outside "Versions kept"), or unpins it with `name: None`.
#[tauri::command]
pub async fn pin_version<R: Runtime>(app: AppHandle<R>, conn: Conn, id: String, path: String, v: String, name: Option<String>) -> Result<usize, String> {
    let b = bucket(&conn)?;
    let mut m = read_manifest(&b, &id).await?.ok_or("This project has nothing in the cloud yet.")?;
    let keep = m.keep.max(1) as usize;
    let vers = m.files.get_mut(&path).ok_or("Not in the cloud.")?;
    let ver = vers.iter_mut().find(|x| x.v == v).ok_or("That version is gone.")?;
    ver.pin = name.map(|n| n.trim().to_string()).map(|n| if n.is_empty() { "Milestone".into() } else { n });
    let olds: Vec<(String, Ver)> = trim(vers, keep).into_iter().map(|o| (path.clone(), o)).collect();
    write_manifest(&b, &id, &m).await?;
    let _ = app;
    Ok(drop_objects(&b, &m, &id, olds).await)
}

/// Brings back an older version on this PC. The current file goes to the Recycle Bin first.
/// The base is left alone, so the restored file shows as changed and can be pushed as the newest.
#[tauri::command]
pub async fn restore_version<R: Runtime>(app: AppHandle<R>, conn: Conn, id: String, path: String, v: String) -> Result<(), String> {
    let rec = record(&app, &id)?;
    let b = bucket(&conn)?;
    let m = read_manifest(&b, &id).await?.ok_or("This project has nothing in the cloud yet.")?;
    let ver = m.files.get(&path).and_then(|vs| vs.iter().find(|x| x.v == v)).ok_or("That version is gone.")?.clone();
    let full = PathBuf::from(&rec.folder).join(path.replace('/', "\\"));
    if let Some(dir) = full.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let _ = app.emit("dv-progress", Progress { kind: "pull", path: path.clone(), index: 0, count: 1, done: 0, total: ver.size });
    let part = full.with_file_name(format!("{}.dvpart", full.file_name().unwrap().to_string_lossy()));
    let mut out = tokio::fs::File::create(&part).await.map_err(|e| e.to_string())?;
    let r = b.get_to(&key_of(&id, &path, &ver), 0, &mut out).await;
    drop(out);
    if let Err(e) = r {
        let _ = std::fs::remove_file(&part);
        return Err(e.to_string());
    }
    if full.exists() {
        if let Err(e) = trash::delete(&full) {
            let _ = std::fs::remove_file(&part);
            return Err(format!("Could not move the current file to the Recycle Bin. Is it open in another program? ({e})"));
        }
    }
    place(&part, &full, &ver, key_for(&id, ver.e.is_some())?).await?;
    let _ = app.emit("dv-progress", Progress { kind: "pull", path, index: 0, count: 1, done: ver.size, total: ver.size });
    Ok(())
}

#[derive(Serialize)]
pub struct Verify {
    checked: usize,
    issues: Vec<Issue>,
}

/// Checks that every version the manifest lists is really in the bucket, at the right size.
/// Lists the bucket instead of downloading, so it costs nothing in traffic.
#[tauri::command]
pub async fn verify_backups(conn: Conn, id: String) -> Result<Verify, String> {
    let b = bucket(&conn)?;
    let m = read_manifest(&b, &id).await?.ok_or("This project has nothing in the cloud yet.")?;
    let prefix = format!("projects/{id}/files/");
    let mut there: BTreeMap<String, u64> = BTreeMap::new();
    there.extend(b.list(&prefix).await?);
    let (mut checked, mut issues) = (0, vec![]);
    for (path, vers) in &m.files {
        for v in vers {
            checked += 1;
            let when = chrono::DateTime::from_timestamp_millis(v.at).map(|d| d.format("%d %b %Y %H:%M").to_string()).unwrap_or_default();
            let want = stored_len(v);
            match there.get(&key_of(&id, path, v)) {
                None => issues.push(Issue { path: path.clone(), issue: format!("The version from {when} is missing in the cloud.") }),
                Some(&n) if n != want => issues.push(Issue {
                    path: path.clone(),
                    issue: format!("The version from {when} is {n} bytes in the cloud, {want} expected."),
                }),
                _ => {}
            }
        }
    }
    Ok(Verify { checked, issues })
}


// ---------- compare: cloud versions in a local cache ----------

const CACHE_LIMIT: u64 = 5 * 1024 * 1024 * 1024;

/// Downloads one cloud version into Duskvault's cache (once) and returns its path on disk.
/// The cache keeps the most recently used files, up to 5 GB.
#[tauri::command]
pub async fn fetch_version<R: Runtime>(app: AppHandle<R>, conn: Conn, id: String, path: String, v: String) -> Result<String, String> {
    let root = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("versions");
    let dir = root.join(&id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let _ = app.asset_protocol_scope().allow_directory(&root, true);
    let ext = path.rsplit('.').next().unwrap_or("bin");
    let tag = &hex::encode(<sha2::Sha256 as sha2::Digest>::digest(path.as_bytes()))[..16];
    let file = dir.join(format!("{v}-{tag}.{ext}"));
    let b = bucket(&conn)?;
    let m = read_manifest(&b, &id).await?.ok_or("This project has nothing in the cloud yet.")?;
    let ver = m.files.get(&path).and_then(|vs| vs.iter().find(|x| x.v == v)).ok_or("That version is gone.")?.clone();
    if std::fs::metadata(&file).map(|x| x.len() == ver.size).unwrap_or(false) {
        let _ = std::fs::File::options().write(true).open(&file).and_then(|f| f.set_modified(std::time::SystemTime::now()));
        return Ok(file.to_string_lossy().into_owned());
    }
    let _ = app.emit("dv-progress", Progress { kind: "pull", path: path.clone(), index: 0, count: 1, done: 0, total: ver.size });
    let part = file.with_extension("dvpart");
    let mut out = tokio::fs::File::create(&part).await.map_err(|e| e.to_string())?;
    let r = b.get_to(&key_of(&id, &path, &ver), 0, &mut out).await;
    drop(out);
    if let Err(e) = r {
        let _ = std::fs::remove_file(&part);
        return Err(e.to_string());
    }
    place(&part, &file, &ver, key_for(&id, ver.e.is_some())?).await?;
    let _ = app.emit("dv-progress", Progress { kind: "pull", path, index: 0, count: 1, done: ver.size, total: ver.size });
    trim_cache(&root);
    Ok(file.to_string_lossy().into_owned())
}

fn trim_cache(root: &Path) {
    let mut files: Vec<(std::time::SystemTime, u64, PathBuf)> = walkdir::WalkDir::new(root)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file())
        .filter_map(|e| {
            let md = e.metadata().ok()?;
            Some((md.modified().ok()?, md.len(), e.into_path()))
        })
        .collect();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    files.sort_by_key(|f| f.0);
    for (_, n, p) in files {
        if total <= CACHE_LIMIT {
            break;
        }
        if std::fs::remove_file(&p).is_ok() {
            total -= n;
        }
    }
}


// ---------- team: locks and share links ----------

/// Locks files for editing (`on`), or unlocks them. Only the person who locked a file can unlock it,
/// unless `force` is set.
#[tauri::command]
pub async fn lock_files(conn: Conn, id: String, paths: Vec<String>, user: String, on: bool, force: Option<bool>) -> Result<Vec<String>, String> {
    let b = bucket(&conn)?;
    let mut m = read_manifest(&b, &id).await?.unwrap_or_default();
    let mut refused = vec![];
    for p in paths {
        match m.locks.get(&p) {
            Some(l) if l.by != user && !force.unwrap_or(false) => refused.push(format!("{p} (locked by {})", l.by)),
            _ => {
                if on {
                    m.locks.insert(p, Lock { by: user.clone(), at: now_ms() });
                } else {
                    m.locks.remove(&p);
                }
            }
        }
    }
    write_manifest(&b, &id, &m).await?;
    Ok(refused)
}

/// A private download link for one version, valid for `hours` (B2 allows up to 7 days).
#[tauri::command]
pub async fn share_link(conn: Conn, id: String, path: String, v: Option<String>, hours: u32) -> Result<String, String> {
    let b = bucket(&conn)?;
    let m = read_manifest(&b, &id).await?.ok_or("This project has nothing in the cloud yet.")?;
    let vers = m.files.get(&path).ok_or("Not in the cloud.")?;
    let ver = match v {
        Some(v) => vers.iter().find(|x| x.v == v),
        None => vers.first(),
    }
    .ok_or("That version is gone.")?;
    if ver.e.is_some() {
        return Err("This file is encrypted on your PC before upload, so a share link would only give out scrambled bytes. Export it instead.".into());
    }
    let name = path.rsplit('/').next().unwrap_or("file");
    let name = if ver.z.is_some() { format!("{name}.zst") } else { name.to_string() };
    b.presign(&key_of(&id, &path, ver), hours.clamp(1, 168) * 3600, &name).await
}

#[cfg(test)]
#[path = "engine_e2e.rs"]
mod e2e;


// ---------- encryption ----------

/// Turns on encryption for new versions with this passphrase, or, when it is already on,
/// unlocks the project on this PC. The key goes to Windows Credential Manager only.
#[tauri::command]
pub async fn set_passphrase(conn: Conn, id: String, passphrase: String) -> Result<bool, String> {
    if passphrase.chars().count() < 8 {
        return Err("Use at least 8 characters.".into());
    }
    let b = bucket(&conn)?;
    let mut m = read_manifest(&b, &id).await?.unwrap_or_default();
    match &m.enc {
        Some(enc) => {
            let (salt, pass) = (enc.salt.clone(), passphrase.clone());
            let k = tokio::task::spawn_blocking(move || crypt::derive(&pass, &salt)).await.map_err(|e| e.to_string())??;
            if crypt::check_of(&k) != enc.check {
                return Err("That passphrase doesn't match the one this project was encrypted with.".into());
            }
            crypt::save_key(&id, &k)?;
            Ok(false)
        }
        None => {
            let salt = crypt::new_salt();
            let (s2, pass) = (salt.clone(), passphrase.clone());
            let k = tokio::task::spawn_blocking(move || crypt::derive(&pass, &s2)).await.map_err(|e| e.to_string())??;
            crypt::save_key(&id, &k)?;
            m.enc = Some(Enc { salt, check: crypt::check_of(&k) });
            write_manifest(&b, &id, &m).await?;
            Ok(true)
        }
    }
}
