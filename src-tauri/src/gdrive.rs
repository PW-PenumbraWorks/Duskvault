//! Google Drive as a place to keep backups.
//!
//! Sign-in is the usual desktop flow: the browser opens Google's page, Google sends the answer
//! to a small server on this PC (127.0.0.1), and Duskvault trades it for a token (with PKCE).
//! The app only asks for the "drive.file" scope, so it can see just the files it made itself,
//! never the rest of your Drive.
//!
//! The Client ID and secret come from your own Google Cloud project. They and the sign-in token
//! live in Windows Credential Manager. Nothing secret is written to a file or kept in the code.
//!
//! Drive has no real paths, so every object is one file inside a single "Duskvault" folder,
//! named with its whole key ("projects/<id>/files/<path>@<version>"). Big files go up as
//! resumable uploads in 32 MB chunks, one after the other, as Drive requires.

use keyring::Entry;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Runtime};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const SERVICE: &str = "Duskvault";
const AUTH: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN: &str = "https://oauth2.googleapis.com/token";
const REVOKE: &str = "https://oauth2.googleapis.com/revoke";
const API: &str = "https://www.googleapis.com/drive/v3";
const UPLOAD: &str = "https://www.googleapis.com/upload/drive/v3";
const SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
/// The folder in My Drive that holds everything.
pub const FOLDER: &str = "Duskvault";
/// The part size the engine uploads in. Drive wants a multiple of 256 KiB.
pub const CHUNK: u64 = 32 * 1024 * 1024;
/// Chunk size when the length isn't known in advance (small files).
const STREAM_CHUNK: usize = 8 * 1024 * 1024;
const SHORT: Duration = Duration::from_secs(90);
const PART_LIMIT: Duration = Duration::from_secs(600);

// ---------- shared state, so every command reuses the token and the file ids ----------

fn http() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(30))
            .read_timeout(Duration::from_secs(120))
            // Drive answers "308 Resume Incomplete" while an upload is going; that isn't a redirect.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("http client")
    })
}
fn ids() -> &'static Mutex<HashMap<String, String>> {
    static M: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    M.get_or_init(Default::default)
}
fn tokens() -> &'static Mutex<HashMap<String, (String, Instant)>> {
    static M: OnceLock<Mutex<HashMap<String, (String, Instant)>>> = OnceLock::new();
    M.get_or_init(Default::default)
}
fn roots() -> &'static Mutex<HashMap<String, String>> {
    static M: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    M.get_or_init(Default::default)
}

// ---------- credentials ----------

fn entry(kind: &str, client_id: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, &format!("{kind}:{}", client_id.trim())).map_err(|e| e.to_string())
}
fn read(kind: &str, client_id: &str) -> Option<String> {
    entry(kind, client_id).ok()?.get_password().ok()
}
fn write(kind: &str, client_id: &str, v: &str) -> Result<(), String> {
    entry(kind, client_id)?.set_password(v).map_err(|e| e.to_string())
}
fn erase(kind: &str, client_id: &str) {
    if let Ok(e) = entry(kind, client_id) {
        let _ = e.delete_credential();
    }
}

/// Whether this Client ID is signed in. Never returns a secret.
#[tauri::command]
pub fn google_signed_in(client_id: String) -> bool {
    !client_id.trim().is_empty() && read("gdrive-refresh", &client_id).is_some() && read("gdrive-secret", &client_id).is_some()
}

/// Signs out and asks Google to cancel the token. Safe to call when not signed in.
#[tauri::command]
pub async fn google_sign_out(client_id: String) -> Result<(), String> {
    if let Some(r) = read("gdrive-refresh", &client_id) {
        let _ = http().post(REVOKE).form(&[("token", r.as_str())]).timeout(SHORT).send().await;
    }
    erase("gdrive-refresh", &client_id);
    erase("gdrive-secret", &client_id);
    tokens().lock().unwrap().remove(client_id.trim());
    roots().lock().unwrap().remove(client_id.trim());
    Ok(())
}

fn b64url(b: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut s = String::new();
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        s.push(A[(n >> 18) as usize & 63] as char);
        s.push(A[(n >> 12) as usize & 63] as char);
        if c.len() > 1 {
            s.push(A[(n >> 6) as usize & 63] as char);
        }
        if c.len() > 2 {
            s.push(A[n as usize & 63] as char);
        }
    }
    s
}

fn random_url(n: usize) -> String {
    use aes_gcm::aead::{rand_core::RngCore, OsRng};
    let mut b = vec![0u8; n];
    OsRng.fill_bytes(&mut b);
    b64url(&b)
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                    out.push(v);
                    i += 3;
                    continue;
                }
                out.push(b'%');
            }
            b'+' => out.push(b' '),
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn pct_encode(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            o.push(b as char);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}

/// The part of a "GET /?code=...&state=... HTTP/1.1" request that holds the answer.
fn query_of(request: &str) -> HashMap<String, String> {
    let line = request.lines().next().unwrap_or("");
    let target = line.split_whitespace().nth(1).unwrap_or("");
    let q = target.split_once('?').map(|x| x.1).unwrap_or("");
    q.split('&').filter_map(|kv| kv.split_once('=')).map(|(k, v)| (pct_decode(k), pct_decode(v))).collect()
}

fn page(title: &str, body: &str) -> String {
    let html = format!(
        "<!doctype html><meta charset=utf-8><title>Duskvault</title><body style=\"font-family:system-ui;background:#141414;color:#eee;display:grid;place-items:center;height:100vh;margin:0\"><div style=\"text-align:center\"><h1 style=\"font-weight:500\">{title}</h1><p style=\"color:#aaa\">{body}</p></div>"
    );
    format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}", html.len())
}

/// Opens Google's sign-in page in the browser and waits for the answer. Saves the Client secret
/// and the refresh token in Windows Credential Manager. Returns the Google account's email.
#[tauri::command]
pub async fn google_sign_in<R: Runtime>(app: AppHandle<R>, client_id: String, client_secret: String) -> Result<String, String> {
    use tauri_plugin_opener::OpenerExt;
    use tokio::net::TcpListener;
    let (client_id, client_secret) = (client_id.trim().to_string(), client_secret.trim().to_string());
    if client_id.is_empty() || client_secret.is_empty() {
        return Err("Paste the Client ID and the Client secret from your Google Cloud project first.".into());
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|e| format!("Could not listen for Google's answer: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let redirect = format!("http://127.0.0.1:{port}");
    let verifier = random_url(48);
    let challenge = b64url(&Sha256::digest(verifier.as_bytes()));
    let state = random_url(16);
    let url = format!(
        "{AUTH}?client_id={}&redirect_uri={}&response_type=code&scope={}&code_challenge={challenge}&code_challenge_method=S256&state={state}&access_type=offline&prompt=consent",
        pct_encode(&client_id),
        pct_encode(&redirect),
        pct_encode(SCOPE)
    );
    app.opener().open_url(&url, None::<&str>).map_err(|e| format!("Could not open the browser: {e}"))?;

    // Wait for Google's redirect. Browsers sometimes also ask for /favicon.ico; skip those.
    let code = tokio::time::timeout(Duration::from_secs(300), async {
        loop {
            let (mut sock, _) = listener.accept().await.map_err(|e| e.to_string())?;
            let mut buf = vec![0u8; 8192];
            let n = tokio::time::timeout(Duration::from_secs(10), sock.read(&mut buf)).await.unwrap_or(Ok(0)).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let q = query_of(&req);
            if let Some(err) = q.get("error") {
                let _ = sock.write_all(page("Sign-in cancelled", "You can close this tab and go back to Duskvault.").as_bytes()).await;
                return Err(if err == "access_denied" { "Google sign-in was cancelled.".to_string() } else { format!("Google said: {err}") });
            }
            if let Some(code) = q.get("code") {
                if q.get("state").map(String::as_str) != Some(state.as_str()) {
                    let _ = sock.write_all(page("Something went wrong", "The answer did not match. Try again from Duskvault.").as_bytes()).await;
                    return Err("The sign-in answer did not match the request. Try again.".to_string());
                }
                let _ = sock.write_all(page("You are signed in", "You can close this tab and go back to Duskvault.").as_bytes()).await;
                return Ok::<String, String>(code.clone());
            }
            let _ = sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
        }
    })
    .await
    .map_err(|_| "No answer from Google after 5 minutes. Try again.".to_string())??;

    let r = http()
        .post(TOKEN)
        .form(&[
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("code", code.as_str()),
            ("code_verifier", verifier.as_str()),
            ("redirect_uri", redirect.as_str()),
            ("grant_type", "authorization_code"),
        ])
        .timeout(SHORT)
        .send()
        .await
        .map_err(|e| format!("Could not reach Google: {e}"))?;
    let ok = r.status().is_success();
    let j: Value = r.json().await.unwrap_or_default();
    if !ok {
        return Err(match j["error"].as_str() {
            Some("invalid_client") => "Google doesn't know this Client ID and secret. Check both.".to_string(),
            _ => format!("Google refused the sign-in: {}", j["error_description"].as_str().or(j["error"].as_str()).unwrap_or("unknown error")),
        });
    }
    let refresh = j["refresh_token"].as_str().ok_or("Google did not give a long-lived sign-in. Remove Duskvault at myaccount.google.com/permissions and try again.")?;
    write("gdrive-secret", &client_id, &client_secret)?;
    write("gdrive-refresh", &client_id, refresh)?;
    if let (Some(at), ttl) = (j["access_token"].as_str(), j["expires_in"].as_u64().unwrap_or(3600)) {
        tokens().lock().unwrap().insert(client_id.clone(), (at.to_string(), Instant::now() + Duration::from_secs(ttl)));
    }
    let d = Drive::new(&client_id)?;
    d.account().await
}

// ---------- the store ----------

pub struct Drive {
    client: String,
    secret: String,
    refresh: String,
}

enum Up {
    Done(Option<String>),
    Have(u64),
}

/// Drive's search language wants ' and \ escaped.
fn esc(s: &str) -> String {
    s.replace('\\', "\\\\").replace('\'', "\\'")
}

fn received(h: &reqwest::header::HeaderMap) -> u64 {
    // "bytes=0-12345" means the first 12346 bytes are in.
    h.get("range")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit('-').next())
        .and_then(|n| n.trim().parse::<u64>().ok())
        .map(|n| n + 1)
        .unwrap_or(0)
}

fn api_error(status: u16, body: &str) -> String {
    let j: Value = serde_json::from_str(body).unwrap_or_default();
    let msg = j["error"]["message"].as_str().unwrap_or(body).to_string();
    let reason = j["error"]["errors"][0]["reason"].as_str().unwrap_or("");
    match reason {
        "storageQuotaExceeded" => "Your Google Drive is full. Free some space or buy more in Google One.".into(),
        "accessNotConfigured" | "SERVICE_DISABLED" => "The Google Drive API is not switched on for your Google Cloud project. Enable it in APIs & Services, Library.".into(),
        _ if status == 403 && msg.contains("has not been used") => "The Google Drive API is not switched on for your Google Cloud project. Enable it in APIs & Services, Library.".into(),
        _ => format!("Google Drive said {status}: {msg}"),
    }
}

impl Drive {
    pub fn new(client_id: &str) -> Result<Drive, String> {
        let client = client_id.trim().to_string();
        if client.is_empty() {
            return Err("Paste the Google Client ID in Settings.".into());
        }
        let secret = read("gdrive-secret", &client).ok_or("Sign in with Google in Settings first.")?;
        let refresh = read("gdrive-refresh", &client).ok_or("Sign in with Google in Settings first.")?;
        Ok(Drive { client, secret, refresh })
    }

    async fn token(&self) -> Result<String, String> {
        if let Some((t, exp)) = tokens().lock().unwrap().get(&self.client) {
            if *exp > Instant::now() + Duration::from_secs(60) {
                return Ok(t.clone());
            }
        }
        let r = http()
            .post(TOKEN)
            .form(&[("client_id", self.client.as_str()), ("client_secret", self.secret.as_str()), ("refresh_token", self.refresh.as_str()), ("grant_type", "refresh_token")])
            .timeout(SHORT)
            .send()
            .await
            .map_err(|e| format!("Could not reach Google: {e}"))?;
        let ok = r.status().is_success();
        let j: Value = r.json().await.unwrap_or_default();
        if !ok {
            return Err(if j["error"] == "invalid_grant" {
                "Your Google sign-in ended. Sign in again in Settings.".to_string()
            } else {
                format!("Google refused the sign-in: {}", j["error_description"].as_str().or(j["error"].as_str()).unwrap_or("unknown error"))
            });
        }
        let at = j["access_token"].as_str().ok_or("Google sent no access token.")?.to_string();
        let ttl = j["expires_in"].as_u64().unwrap_or(3600);
        tokens().lock().unwrap().insert(self.client.clone(), (at.clone(), Instant::now() + Duration::from_secs(ttl)));
        Ok(at)
    }

    /// Sends a request with the token, trying again on rate limits, server errors and dropped
    /// connections. Answers below 400, and 404, come back for the caller; other errors are text.
    async fn send(&self, mk: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder) -> Result<reqwest::Response, String> {
        let mut last = String::new();
        for attempt in 0..6u32 {
            let tok = self.token().await?;
            match mk(http(), &tok).send().await {
                Ok(r) => {
                    let s = r.status().as_u16();
                    if s < 400 || s == 404 {
                        return Ok(r);
                    }
                    if s == 401 {
                        tokens().lock().unwrap().remove(&self.client);
                        last = "Google rejected the sign-in.".into();
                    } else {
                        let body = r.text().await.unwrap_or_default();
                        let limited = s == 429 || s >= 500 || (s == 403 && (body.contains("ateLimit") || body.contains("quotaExceeded") && !body.contains("storageQuota")));
                        if !limited {
                            return Err(api_error(s, &body));
                        }
                        last = api_error(s, &body);
                    }
                }
                Err(e) => last = format!("Could not reach Google Drive: {e}"),
            }
            tokio::time::sleep(Duration::from_secs(1 << attempt.min(4))).await;
        }
        Err(last)
    }

    /// The email of the signed-in account.
    pub async fn account(&self) -> Result<String, String> {
        let r = self.send(|c, t| c.get(format!("{API}/about")).query(&[("fields", "user(emailAddress)")]).bearer_auth(t).timeout(SHORT)).await?;
        let j: Value = r.json().await.map_err(|e| e.to_string())?;
        Ok(j["user"]["emailAddress"].as_str().unwrap_or("your Google account").to_string())
    }

    async fn root(&self) -> Result<String, String> {
        if let Some(r) = roots().lock().unwrap().get(&self.client).cloned() {
            return Ok(r);
        }
        let q = format!("name='{FOLDER}' and mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false");
        let r = self.send(|c, t| c.get(format!("{API}/files")).query(&[("q", q.as_str()), ("fields", "files(id)"), ("pageSize", "5")]).bearer_auth(t).timeout(SHORT)).await?;
        let j: Value = r.json().await.map_err(|e| e.to_string())?;
        let id = match j["files"][0]["id"].as_str() {
            Some(id) => id.to_string(),
            None => {
                let r = self
                    .send(|c, t| c.post(format!("{API}/files")).query(&[("fields", "id")]).bearer_auth(t).json(&json!({"name": FOLDER, "mimeType": "application/vnd.google-apps.folder"})).timeout(SHORT))
                    .await?;
                let j: Value = r.json().await.map_err(|e| e.to_string())?;
                j["id"].as_str().ok_or("Google Drive did not create the Duskvault folder.")?.to_string()
            }
        };
        roots().lock().unwrap().insert(self.client.clone(), id.clone());
        Ok(id)
    }

    fn ck(&self, key: &str) -> String {
        format!("{}|{key}", self.client)
    }
    fn remember(&self, key: &str, id: &str) {
        ids().lock().unwrap().insert(self.ck(key), id.to_string());
    }
    fn forget(&self, key: &str) {
        ids().lock().unwrap().remove(&self.ck(key));
    }

    async fn lookup(&self, key: &str) -> Result<Option<String>, String> {
        let root = self.root().await?;
        let q = format!("name='{}' and '{root}' in parents and trashed=false", esc(key));
        let r = self.send(|c, t| c.get(format!("{API}/files")).query(&[("q", q.as_str()), ("fields", "files(id)"), ("pageSize", "5")]).bearer_auth(t).timeout(SHORT)).await?;
        let j: Value = r.json().await.map_err(|e| e.to_string())?;
        let id = j["files"][0]["id"].as_str().map(str::to_string);
        if let Some(id) = &id {
            self.remember(key, id);
        }
        Ok(id)
    }

    async fn find(&self, key: &str) -> Result<Option<String>, String> {
        if let Some(id) = ids().lock().unwrap().get(&self.ck(key)).cloned() {
            return Ok(Some(id));
        }
        self.lookup(key).await
    }

    pub async fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        for retry in 0..2 {
            let found = if retry == 0 { self.find(key).await? } else { self.lookup(key).await? };
            let Some(id) = found else { return Ok(None) };
            let r = self.send(|c, t| c.get(format!("{API}/files/{id}")).query(&[("alt", "media")]).bearer_auth(t).timeout(SHORT * 4)).await?;
            if r.status().as_u16() == 404 {
                self.forget(key);
                continue;
            }
            return Ok(Some(r.bytes().await.map_err(|e| e.to_string())?.to_vec()));
        }
        Ok(None)
    }

    pub async fn get_to<W: AsyncWrite + Send + Unpin>(&self, key: &str, start: u64, w: &mut W) -> Result<(), String> {
        for retry in 0..2 {
            let found = if retry == 0 { self.find(key).await? } else { self.lookup(key).await? };
            let id = found.ok_or("That file is not in Google Drive.")?;
            let mut r = self
                .send(|c, t| {
                    let mut b = c.get(format!("{API}/files/{id}")).query(&[("alt", "media")]).bearer_auth(t);
                    if start > 0 {
                        b = b.header("Range", format!("bytes={start}-"));
                    }
                    b
                })
                .await?;
            if r.status().as_u16() == 404 {
                self.forget(key);
                continue;
            }
            while let Some(chunk) = r.chunk().await.map_err(|e| format!("The download from Google Drive broke off: {e}"))? {
                w.write_all(&chunk).await.map_err(|e| e.to_string())?;
            }
            return Ok(());
        }
        Err("That file is not in Google Drive.".into())
    }

    pub async fn put(&self, key: &str, data: &[u8]) -> Result<(), String> {
        if let Some(id) = self.find(key).await? {
            let r = self
                .send(|c, t| c.patch(format!("{UPLOAD}/files/{id}")).query(&[("uploadType", "media"), ("fields", "id")]).bearer_auth(t).header("Content-Type", "application/octet-stream").body(data.to_vec()).timeout(SHORT * 4))
                .await?;
            if r.status().as_u16() != 404 {
                return Ok(());
            }
            self.forget(key);
        }
        let root = self.root().await?;
        let b = "dv_7f3a9c1e";
        let mut body = format!("--{b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{}\r\n--{b}\r\nContent-Type: application/octet-stream\r\n\r\n", json!({"name": key, "parents": [root]})).into_bytes();
        body.extend_from_slice(data);
        body.extend_from_slice(format!("\r\n--{b}--").as_bytes());
        let r = self
            .send(|c, t| c.post(format!("{UPLOAD}/files")).query(&[("uploadType", "multipart"), ("fields", "id")]).bearer_auth(t).header("Content-Type", format!("multipart/related; boundary={b}")).body(body.clone()).timeout(SHORT * 4))
            .await?;
        let j: Value = r.json().await.map_err(|e| e.to_string())?;
        if let Some(id) = j["id"].as_str() {
            self.remember(key, id);
        }
        Ok(())
    }

    pub async fn delete(&self, key: &str) -> Result<(), String> {
        let Some(id) = self.find(key).await? else { return Ok(()) };
        // Deleted for good (not moved to the Drive bin), so it stops counting against the space.
        self.send(|c, t| c.delete(format!("{API}/files/{id}")).bearer_auth(t).timeout(SHORT)).await?;
        self.forget(key);
        Ok(())
    }

    /// Every file in the Duskvault folder whose name starts with `prefix`.
    pub async fn list(&self, prefix: &str) -> Result<Vec<(String, u64)>, String> {
        let root = self.root().await?;
        let q = format!("'{root}' in parents and trashed=false");
        let mut seen: HashMap<String, u64> = HashMap::new();
        let mut page: Option<String> = None;
        loop {
            let r = self
                .send(|c, t| {
                    let mut b = c.get(format!("{API}/files")).query(&[("q", q.as_str()), ("fields", "nextPageToken,files(id,name,size)"), ("pageSize", "1000")]).bearer_auth(t).timeout(SHORT * 2);
                    if let Some(p) = &page {
                        b = b.query(&[("pageToken", p.as_str())]);
                    }
                    b
                })
                .await?;
            let j: Value = r.json().await.map_err(|e| e.to_string())?;
            for f in j["files"].as_array().into_iter().flatten() {
                let (Some(name), Some(id)) = (f["name"].as_str(), f["id"].as_str()) else { continue };
                if !name.starts_with(prefix) {
                    continue;
                }
                let size = f["size"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0);
                if seen.insert(name.to_string(), size).is_none() {
                    self.remember(name, id);
                }
            }
            page = j["nextPageToken"].as_str().map(str::to_string);
            if page.is_none() {
                break;
            }
        }
        let mut out: Vec<(String, u64)> = seen.into_iter().collect();
        out.sort();
        Ok(out)
    }

    pub async fn dirs(&self, prefix: &str) -> Result<Vec<String>, String> {
        let mut out: Vec<String> = vec![];
        for (name, _) in self.list(prefix).await? {
            if let Some((d, _)) = name[prefix.len()..].split_once('/') {
                if !out.iter().any(|o| o == d) {
                    out.push(d.to_string());
                }
            }
        }
        Ok(out)
    }

    // ---------- resumable uploads ----------

    /// Starts an upload and returns its session address.
    async fn session(&self, key: &str) -> Result<String, String> {
        for _ in 0..2 {
            let existing = self.find(key).await?;
            let root = self.root().await?;
            let meta = if existing.is_some() { json!({}) } else { json!({"name": key, "parents": [root]}) };
            let r = self
                .send(|c, t| {
                    let b = match &existing {
                        Some(id) => c.patch(format!("{UPLOAD}/files/{id}")),
                        None => c.post(format!("{UPLOAD}/files")),
                    };
                    b.query(&[("uploadType", "resumable"), ("fields", "id")]).bearer_auth(t).header("X-Upload-Content-Type", "application/octet-stream").json(&meta).timeout(SHORT)
                })
                .await?;
            if r.status().as_u16() == 404 {
                self.forget(key);
                continue;
            }
            return r.headers().get("location").and_then(|v| v.to_str().ok()).map(str::to_string).ok_or_else(|| "Google Drive did not start the upload.".to_string());
        }
        Err("Google Drive did not start the upload.".into())
    }

    async fn finish_of(&self, r: reqwest::Response) -> Up {
        let j: Value = r.json().await.unwrap_or_default();
        Up::Done(j["id"].as_str().map(str::to_string))
    }

    /// How much of an upload Drive already has.
    async fn up_status(&self, session: &str) -> Result<Up, String> {
        let mut last = String::new();
        for attempt in 0..5u32 {
            match http().put(session).header("Content-Range", "bytes */*").header("Content-Length", "0").body(Vec::new()).timeout(SHORT).send().await {
                Ok(r) => match r.status().as_u16() {
                    200 | 201 => return Ok(self.finish_of(r).await),
                    308 => return Ok(Up::Have(received(r.headers()))),
                    404 | 410 => return Err("The upload to Google Drive expired. Push again.".into()),
                    s if s == 429 || s >= 500 => last = format!("Google Drive said {s}"),
                    s => return Err(api_error(s, &r.text().await.unwrap_or_default())),
                },
                Err(e) => last = e.to_string(),
            }
            tokio::time::sleep(Duration::from_secs(1 << attempt)).await;
        }
        Err(format!("Could not reach Google Drive: {last}"))
    }

    /// Sends `data`, which starts at `base` in the file, and carries on from wherever Drive says
    /// it got to after a hiccup. `total` is given only for the last chunk. An empty `data` with
    /// a total closes the upload.
    async fn push(&self, session: &str, base: u64, data: &[u8], total: Option<u64>) -> Result<Up, String> {
        let end = base + data.len() as u64;
        let mut pos = base;
        let mut tries = 0;
        loop {
            let slice = &data[(pos - base) as usize..];
            let tot = total.map(|t| t.to_string()).unwrap_or_else(|| "*".into());
            let range = if slice.is_empty() { format!("bytes */{tot}") } else { format!("bytes {pos}-{}/{tot}", pos + slice.len() as u64 - 1) };
            let res = http().put(session).header("Content-Range", range).header("Content-Length", slice.len().to_string()).body(slice.to_vec()).timeout(PART_LIMIT).send().await;
            let retry = match res {
                Ok(r) => match r.status().as_u16() {
                    200 | 201 => return Ok(self.finish_of(r).await),
                    308 => {
                        let have = received(r.headers());
                        if have >= end {
                            return Ok(Up::Have(have));
                        }
                        if have < base {
                            return Err("Google Drive lost part of the upload. Push again.".into());
                        }
                        pos = have;
                        false
                    }
                    404 | 410 => return Err("The upload to Google Drive expired. Push again.".into()),
                    s if s == 429 || s >= 500 => true,
                    s => return Err(api_error(s, &r.text().await.unwrap_or_default())),
                },
                Err(_) => true,
            };
            if retry {
                tries += 1;
                if tries > 6 {
                    return Err("Google Drive stopped answering. Push again to carry on.".into());
                }
                tokio::time::sleep(Duration::from_secs(1 << tries.min(4))).await;
                match self.up_status(session).await? {
                    Up::Done(id) => return Ok(Up::Done(id)),
                    Up::Have(h) if h >= base => pos = h.min(end),
                    Up::Have(_) => return Err("Google Drive lost part of the upload. Push again.".into()),
                }
                if pos >= end && total.is_none() {
                    return Ok(Up::Have(pos));
                }
            }
        }
    }

    pub async fn put_stream<R: AsyncRead + Unpin + Send>(&self, reader: &mut R, key: &str) -> Result<(), String> {
        // Read the first chunk before opening a session: an empty file is just a small put.
        let mut buf = vec![0u8; STREAM_CHUNK];
        let n = fill(reader, &mut buf).await?;
        if n < STREAM_CHUNK {
            buf.truncate(n);
            return self.put(key, &buf).await;
        }
        let session = self.session(key).await?;
        let mut offset = 0u64;
        loop {
            let n = fill(reader, &mut buf).await?;
            let chunk: &[u8] = &buf[..n];
            if n == STREAM_CHUNK {
                self.push(&session, offset, chunk, None).await?;
                offset += n as u64;
                continue;
            }
            let total = offset + n as u64;
            if let Up::Done(Some(id)) = self.push(&session, offset, chunk, Some(total)).await? {
                self.remember(key, &id);
            }
            return Ok(());
        }
    }

    pub async fn mp_start(&self, key: &str) -> Result<String, String> {
        self.session(key).await
    }

    /// Part `n` (counting from 1) of a file uploaded in `CHUNK` parts. Parts must come in order.
    pub async fn mp_part(&self, key: &str, session: &str, n: u32, data: Vec<u8>) -> Result<String, String> {
        let offset = (n as u64 - 1) * CHUNK;
        let end = offset + data.len() as u64;
        let total = if (data.len() as u64) < CHUNK { Some(end) } else { None };
        let have = match self.up_status(session).await? {
            Up::Done(id) => {
                if let Some(id) = id {
                    self.remember(key, &id);
                }
                return Ok("done".into());
            }
            Up::Have(h) => h,
        };
        if have >= end {
            if total.is_some() {
                if let Up::Done(Some(id)) = self.push(session, end, &[], total).await? {
                    self.remember(key, &id);
                }
            }
            return Ok(format!("{n}"));
        }
        if have < offset {
            return Err("Google Drive needs the parts in order. Push again.".into());
        }
        if let Up::Done(Some(id)) = self.push(session, have, &data[(have - offset) as usize..], total).await? {
            self.remember(key, &id);
        }
        Ok(format!("{n}"))
    }

    pub async fn mp_finish(&self, key: &str, session: &str) -> Result<(), String> {
        match self.up_status(session).await? {
            Up::Done(id) => {
                if let Some(id) = id {
                    self.remember(key, &id);
                }
                Ok(())
            }
            Up::Have(h) => match self.push(session, h, &[], Some(h)).await? {
                Up::Done(id) => {
                    if let Some(id) = id {
                        self.remember(key, &id);
                    }
                    Ok(())
                }
                Up::Have(_) => Err("Google Drive did not finish the upload. Push again.".into()),
            },
        }
    }

    pub async fn mp_abort(&self, session: &str) {
        let _ = http().delete(session).header("Content-Length", "0").timeout(SHORT).send().await;
    }
}

/// Reads until the buffer is full or the input ends. Returns how many bytes it got.
async fn fill<R: AsyncRead + Unpin>(r: &mut R, buf: &mut [u8]) -> Result<usize, String> {
    let mut n = 0;
    while n < buf.len() {
        let k = r.read(&mut buf[n..]).await.map_err(|e| e.to_string())?;
        if k == 0 {
            break;
        }
        n += k;
    }
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers() {
        assert_eq!(b64url(b"hello?>"), "aGVsbG8_Pg");
        assert_eq!(b64url(&[0xfb, 0xff]), "-_8");
        assert_eq!(pct_decode("4%2F0AbC%3D+x"), "4/0AbC= x");
        assert_eq!(pct_decode("100%"), "100%");
        assert_eq!(pct_encode("http://127.0.0.1:5"), "http%3A%2F%2F127.0.0.1%3A5");
        let q = query_of("GET /?code=4%2Fabc&state=xyz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert_eq!(q["code"], "4/abc");
        assert_eq!(q["state"], "xyz");
        assert!(query_of("GET /favicon.ico HTTP/1.1").is_empty());
        assert_eq!(esc("it's a\\b"), "it\\'s a\\\\b");
        let mut h = reqwest::header::HeaderMap::new();
        assert_eq!(received(&h), 0);
        h.insert("range", "bytes=0-262143".parse().unwrap());
        assert_eq!(received(&h), 262144);
        // The PKCE challenge for the example verifier in RFC 7636.
        assert_eq!(b64url(&Sha256::digest(b"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        assert_eq!(random_url(32).len(), 43);
        assert!(CHUNK % (256 * 1024) == 0 && STREAM_CHUNK % (256 * 1024) == 0);
    }
}
