//! Storage connection: B2 (or any S3-compatible service) with the secret key kept in
//! Windows Credential Manager. Nothing secret is ever written to a file or sent to the UI.

use keyring::Entry;
use crate::store::Store;
use s3::{creds::Credentials, Bucket, Region};
use serde::{Deserialize, Serialize};

const SERVICE: &str = "Duskvault";

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Conn {
    /// "s3" (default: B2, R2, AWS, Wasabi, MinIO...), "gdrive" (Google Drive) or "folder" (a network share or drive).
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub bucket: String,
    #[serde(default)]
    pub key_id: String,
    /// Region override for services that need one (AWS, MinIO). Read from the endpoint otherwise.
    #[serde(default)]
    pub region: Option<String>,
    /// The backup folder, for kind "folder".
    #[serde(default)]
    pub folder: Option<String>,
}

fn entry(key_id: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, &format!("s3:{}", key_id.trim())).map_err(|e| e.to_string())
}

/// Saves the secret key for a key ID in Windows Credential Manager.
#[tauri::command]
pub fn save_key(key_id: String, secret: String) -> Result<(), String> {
    if key_id.trim().is_empty() || secret.trim().is_empty() {
        return Err("Both the key ID and the key are needed.".into());
    }
    entry(&key_id)?.set_password(secret.trim()).map_err(|e| e.to_string())
}

/// Whether a secret is saved for this key ID. Never returns the secret itself.
#[tauri::command]
pub fn has_key(key_id: String) -> bool {
    !key_id.trim().is_empty() && entry(&key_id).and_then(|e| e.get_password().map_err(|e| e.to_string())).is_ok()
}

#[tauri::command]
pub fn forget_key(key_id: String) -> Result<(), String> {
    match entry(&key_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// The region from the endpoint: "s3.us-west-004.backblazeb2.com" -> "us-west-004",
/// "s3.eu-west-1.amazonaws.com" -> "eu-west-1", "s3.us-east-1.wasabisys.com" -> "us-east-1".
/// Cloudflare R2 uses "auto"; a local server (MinIO on a NAS) usually "us-east-1".
fn region_of(host: &str) -> String {
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() > 2 && parts[0] == "s3" {
        parts[1].to_string()
    } else if host.ends_with(".r2.cloudflarestorage.com") {
        "auto".to_string()
    } else if host.starts_with("localhost") || host.split(':').next().is_some_and(|h| h.parse::<std::net::IpAddr>().is_ok()) || !host.contains('.') {
        "us-east-1".to_string()
    } else {
        "auto".to_string()
    }
}

pub fn bucket(c: &Conn) -> Result<Store, String> {
    if c.kind.as_deref() == Some("folder") {
        let f = c.folder.as_deref().map(str::trim).filter(|f| !f.is_empty()).ok_or("Choose the backup folder in Settings.")?;
        let p = std::path::PathBuf::from(f);
        if !p.is_dir() {
            return Err(format!("The backup folder {f} can't be reached. Is the drive or network share connected?"));
        }
        return Ok(Store::Folder(p));
    }
    if c.kind.as_deref() == Some("gdrive") {
        // key_id holds the Google Client ID; the secret and the sign-in are in Credential Manager.
        return Ok(Store::Drive(Box::new(crate::gdrive::Drive::new(&c.key_id)?)));
    }
    let secret = entry(&c.key_id)?
        .get_password()
        .map_err(|_| "No key is saved for this key ID yet. Paste it in Settings.".to_string())?;
    let creds = Credentials::new(Some(c.key_id.trim()), Some(&secret), None, None, None).map_err(|e| e.to_string())?;
    let raw = c.endpoint.trim().trim_end_matches('/');
    // Keep http:// when given (a NAS on the local network); https everywhere else.
    let scheme = if raw.starts_with("http://") { "http" } else { "https" };
    let host = raw.trim_start_matches("https://").trim_start_matches("http://");
    let region_name = c.region.clone().filter(|r| !r.trim().is_empty()).unwrap_or_else(|| region_of(host));
    let region = Region::Custom { region: region_name, endpoint: format!("{scheme}://{host}") };
    let mut b = Bucket::new(c.bucket.trim(), region, creds).map_err(|e| e.to_string())?.with_path_style();
    // The library stops any request after 60 s by default, which cuts off a 32 MB part or a
    // big download on a slow line. Store puts its own limits on each kind of request instead.
    b.set_request_timeout(None);
    Ok(Store::S3(b))
}

fn friendly(e: impl std::fmt::Display) -> String {
    let m = e.to_string();
    if m.contains("Google") {
        m
    } else if m.contains("403") || m.contains("InvalidAccessKeyId") || m.contains("SignatureDoesNotMatch") {
        "B2 refused the key. Check the key ID and key, and that the key can access this bucket.".into()
    } else if m.contains("404") || m.contains("NoSuchBucket") {
        "That bucket was not found. Check its name and the endpoint.".into()
    } else if m.contains("dns") || m.contains("connect") || m.contains("timed out") {
        format!("Could not reach the endpoint. Check your connection and the endpoint address. ({m})")
    } else {
        m
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    can_list: bool,
    can_write: bool,
    projects: Vec<String>,
}

/// Lists the bucket and writes then removes a tiny test file, to prove read and write access.
#[tauri::command]
pub async fn test_connection(conn: Conn) -> Result<TestResult, String> {
    let b = bucket(&conn)?;
    let projects = b.dirs("projects/").await.map_err(friendly)?;
    // A read-only key (for someone who should only pull) can list but not write.
    let key = ".duskvault/connection-test";
    let can_write = match b.put(key, b"ok").await {
        Ok(_) => {
            let _ = b.delete(key).await;
            true
        }
        Err(e) if e.to_string().contains("403") || e.to_string().contains("AccessDenied") || e.to_string().contains("401") => false,
        Err(e) => return Err(friendly(e)),
    };
    Ok(TestResult { can_list: true, can_write, projects })
}
