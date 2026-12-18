//! Where backups live. One small set of operations, so the engine works the same on any
//! S3-compatible service (Backblaze B2, Cloudflare R2, AWS, Wasabi, a MinIO NAS) and on a plain
//! folder (a network share, a NAS, an external drive), and on Google Drive.
//!
//! Keys look like "projects/<id>/files/<path>@<version>"; in a folder they become sub-folders.

use s3::Bucket;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt};

pub enum Store {
    S3(Box<Bucket>),
    Folder(PathBuf),
    Drive(Box<crate::gdrive::Drive>),
}

fn s3err(e: s3::error::S3Error) -> String {
    e.to_string()
}

/// Small requests (manifest, listings, deletes) give up after this.
const SHORT: Duration = Duration::from_secs(90);
/// One upload part of up to 32 MB: enough for about 60 KB/s.
const PART_LIMIT: Duration = Duration::from_secs(600);

async fn within<T>(d: Duration, f: impl std::future::Future<Output = Result<T, String>>) -> Result<T, String> {
    tokio::time::timeout(d, f).await.unwrap_or_else(|_| Err("The storage didn't answer in time. Check the connection and try again.".into()))
}

/// Errors that are worth one more try: server hiccups and dropped connections.
fn transient(e: &str) -> bool {
    ["HTTP 500", "HTTP 502", "HTTP 503", "HTTP 504", "InternalError", "ServiceUnavailable", "SlowDown", "didn't answer in time", "connection", "timed out"]
        .iter()
        .any(|m| e.contains(m))
}

fn missing(e: &s3::error::S3Error) -> bool {
    matches!(e, s3::error::S3Error::HttpFailWithBody(404, _)) || e.to_string().contains("NoSuchKey")
}

impl Store {
    fn file(root: &Path, key: &str) -> PathBuf {
        let mut p = root.to_path_buf();
        for part in key.split('/') {
            p.push(part);
        }
        p
    }

    async fn ensure_parent(p: &Path) -> Result<(), String> {
        if let Some(d) = p.parent() {
            tokio::fs::create_dir_all(d).await.map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// The whole object, or None when it doesn't exist.
    pub async fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        match self {
            Store::S3(b) => within(SHORT, async {
                match b.get_object(key).await {
                    Ok(r) => Ok(Some(r.to_vec())),
                    Err(e) if missing(&e) => Ok(None),
                    Err(e) => Err(s3err(e)),
                }
            })
            .await,
            Store::Drive(d) => d.get(key).await,
            Store::Folder(root) => match tokio::fs::read(Self::file(root, key)).await {
                Ok(b) => Ok(Some(b)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e.to_string()),
            },
        }
    }

    pub async fn put(&self, key: &str, data: &[u8]) -> Result<(), String> {
        match self {
            Store::S3(b) => within(SHORT, async { b.put_object_with_content_type(key, data, "application/json").await.map(|_| ()).map_err(s3err) }).await,
            Store::Drive(d) => d.put(key, data).await,
            Store::Folder(root) => {
                // Write next to it and swap, so a reader never sees half a file.
                let p = Self::file(root, key);
                Self::ensure_parent(&p).await?;
                let tmp = p.with_extension("dvtmp");
                tokio::fs::write(&tmp, data).await.map_err(|e| e.to_string())?;
                tokio::fs::rename(&tmp, &p).await.map_err(|e| e.to_string())
            }
        }
    }

    pub async fn put_stream<R: AsyncRead + Unpin + Send>(&self, reader: &mut R, key: &str) -> Result<(), String> {
        match self {
            Store::S3(b) => b.put_object_stream(reader, key).await.map(|_| ()).map_err(s3err),
            Store::Drive(d) => d.put_stream(reader, key).await,
            Store::Folder(root) => {
                let p = Self::file(root, key);
                Self::ensure_parent(&p).await?;
                let tmp = p.with_extension("dvtmp");
                let mut f = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
                tokio::io::copy(reader, &mut f).await.map_err(|e| e.to_string())?;
                f.flush().await.map_err(|e| e.to_string())?;
                drop(f);
                tokio::fs::rename(&tmp, &p).await.map_err(|e| e.to_string())
            }
        }
    }

    /// Copies the object, from byte `start` on, into `w`.
    pub async fn get_to<W: AsyncWrite + Send + Unpin>(&self, key: &str, start: u64, w: &mut W) -> Result<(), String> {
        match self {
            Store::S3(b) => {
                let r = if start > 0 { b.get_object_range_to_writer(key, start, None, w).await } else { b.get_object_to_writer(key, w).await };
                r.map(|_| ()).map_err(s3err)
            }
            Store::Drive(d) => d.get_to(key, start, w).await,
            Store::Folder(root) => {
                let mut f = tokio::fs::File::open(Self::file(root, key)).await.map_err(|e| e.to_string())?;
                if start > 0 {
                    f.seek(std::io::SeekFrom::Start(start)).await.map_err(|e| e.to_string())?;
                }
                tokio::io::copy(&mut f, w).await.map(|_| ()).map_err(|e| e.to_string())
            }
        }
    }

    pub async fn delete(&self, key: &str) -> Result<(), String> {
        match self {
            Store::S3(b) => within(SHORT, async { b.delete_object(key).await.map(|_| ()).map_err(s3err) }).await,
            Store::Drive(d) => d.delete(key).await,
            Store::Folder(root) => match tokio::fs::remove_file(Self::file(root, key)).await {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.to_string()),
            },
        }
    }

    /// Every object under `prefix`, with its size.
    pub async fn list(&self, prefix: &str) -> Result<Vec<(String, u64)>, String> {
        match self {
            Store::S3(b) => {
                let mut out = vec![];
                for page in within(SHORT * 4, async { b.list(prefix.to_string(), None).await.map_err(s3err) }).await? {
                    out.extend(page.contents.into_iter().map(|o| (o.key, o.size)));
                }
                Ok(out)
            }
            Store::Drive(d) => d.list(prefix).await,
            Store::Folder(root) => {
                let (root, prefix) = (root.clone(), prefix.to_string());
                tokio::task::spawn_blocking(move || {
                    let base = Self::file(&root, prefix.trim_end_matches('/'));
                    let mut out = vec![];
                    for e in walkdir::WalkDir::new(&base).into_iter().filter_map(|e| e.ok()).filter(|e| e.file_type().is_file()) {
                        let rel = e.path().strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
                        if rel.ends_with(".dvtmp") || rel.contains(".parts/") {
                            continue;
                        }
                        out.push((rel, e.metadata().map(|m| m.len()).unwrap_or(0)));
                    }
                    out
                })
                .await
                .map_err(|e| e.to_string())
            }
        }
    }

    /// The names of the "folders" right under `prefix` (such as the project ids under "projects/").
    pub async fn dirs(&self, prefix: &str) -> Result<Vec<String>, String> {
        match self {
            Store::S3(b) => {
                let pages = within(SHORT, async { b.list(prefix.to_string(), Some("/".into())).await.map_err(s3err) }).await?;
                Ok(pages
                    .into_iter()
                    .flat_map(|p| p.common_prefixes.unwrap_or_default())
                    .filter_map(|p| p.prefix.strip_prefix(prefix).map(|s| s.trim_end_matches('/').to_string()))
                    .collect())
            }
            Store::Drive(d) => d.dirs(prefix).await,
            Store::Folder(root) => {
                let mut out = vec![];
                if let Ok(mut rd) = tokio::fs::read_dir(Self::file(root, prefix.trim_end_matches('/'))).await {
                    while let Ok(Some(e)) = rd.next_entry().await {
                        if e.file_type().await.map(|t| t.is_dir()).unwrap_or(false) {
                            out.push(e.file_name().to_string_lossy().into_owned());
                        }
                    }
                }
                Ok(out)
            }
        }
    }

    // ---------- uploads in parts ----------

    pub async fn mp_start(&self, key: &str) -> Result<String, String> {
        match self {
            Store::S3(b) => within(SHORT, async { b.initiate_multipart_upload(key, "application/octet-stream").await.map(|r| r.upload_id).map_err(s3err) }).await,
            Store::Drive(d) => d.mp_start(key).await,
            Store::Folder(root) => {
                let dir = Self::file(root, &format!("{key}.parts"));
                tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
                Ok("folder".into())
            }
        }
    }

    pub async fn mp_part(&self, key: &str, upload_id: &str, n: u32, data: Vec<u8>) -> Result<String, String> {
        match self {
            Store::S3(b) => {
                // Backblaze (and S3 in general) answer now and then with a passing 500/503; try again before giving up.
                let mut last = String::new();
                for attempt in 0..4u64 {
                    if attempt > 0 {
                        tokio::time::sleep(Duration::from_secs(2 * attempt)).await;
                    }
                    let r = within(PART_LIMIT, async { b.put_multipart_chunk(data.clone(), key, n, upload_id, "application/octet-stream").await.map(|p| p.etag).map_err(s3err) }).await;
                    match r {
                        Ok(v) => return Ok(v),
                        Err(e) if transient(&e) => last = e,
                        Err(e) => return Err(e),
                    }
                }
                Err(last)
            }
            Store::Drive(d) => d.mp_part(key, upload_id, n, data).await,
            Store::Folder(root) => {
                let p = Self::file(root, &format!("{key}.parts/{n:05}"));
                let tmp = p.with_extension("dvtmp");
                tokio::fs::write(&tmp, &data).await.map_err(|e| e.to_string())?;
                tokio::fs::rename(&tmp, &p).await.map_err(|e| e.to_string())?;
                Ok(format!("{n}"))
            }
        }
    }

    pub async fn mp_finish(&self, key: &str, upload_id: &str, parts: Vec<(u32, String)>) -> Result<(), String> {
        match self {
            Store::S3(b) => {
                let parts = parts.into_iter().map(|(n, etag)| s3::serde_types::Part { part_number: n, etag }).collect();
                within(SHORT * 4, async { b.complete_multipart_upload(key, upload_id, parts).await.map(|_| ()).map_err(s3err) }).await
            }
            Store::Drive(d) => {
                let _ = parts;
                d.mp_finish(key, upload_id).await
            }
            Store::Folder(root) => {
                let dest = Self::file(root, key);
                let dir = Self::file(root, &format!("{key}.parts"));
                let tmp = dest.with_extension("dvtmp");
                let mut out = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
                let mut buf = vec![];
                for (n, _) in parts {
                    buf.clear();
                    tokio::fs::File::open(dir.join(format!("{n:05}"))).await.map_err(|e| e.to_string())?.read_to_end(&mut buf).await.map_err(|e| e.to_string())?;
                    out.write_all(&buf).await.map_err(|e| e.to_string())?;
                }
                out.flush().await.map_err(|e| e.to_string())?;
                drop(out);
                tokio::fs::rename(&tmp, &dest).await.map_err(|e| e.to_string())?;
                let _ = tokio::fs::remove_dir_all(&dir).await;
                Ok(())
            }
        }
    }

    pub async fn mp_abort(&self, key: &str, upload_id: &str) {
        match self {
            Store::S3(b) => {
                let _ = b.abort_upload(key, upload_id).await;
            }
            Store::Drive(d) => d.mp_abort(upload_id).await,
            Store::Folder(root) => {
                let _ = tokio::fs::remove_dir_all(Self::file(root, &format!("{key}.parts"))).await;
            }
        }
    }

    /// Uploads in parts that were started under `prefix` and never finished or stopped.
    #[cfg_attr(not(test), allow(dead_code))]
    pub async fn unfinished(&self, prefix: &str) -> Vec<(String, String)> {
        match self {
            Store::S3(b) => within(SHORT, async { b.list_multiparts_uploads(Some(prefix), None).await.map_err(s3err) })
                .await
                .map(|pages| pages.into_iter().flat_map(|p| p.uploads).map(|u| (u.key, u.id)).collect())
                .unwrap_or_default(),
            Store::Folder(_) | Store::Drive(_) => vec![],
        }
    }

    /// Whether big uploads must send their parts one after the other (Google Drive does).
    pub fn sequential(&self) -> bool {
        matches!(self, Store::Drive(_))
    }

    /// A private download link. Only cloud storage can make one.
    pub async fn presign(&self, key: &str, secs: u32, filename: &str) -> Result<String, String> {
        match self {
            Store::S3(b) => {
                let mut q = std::collections::HashMap::new();
                q.insert("response-content-disposition".to_string(), format!("attachment; filename=\"{}\"", filename.replace('"', "")));
                b.presign_get(key, secs, Some(q)).await.map_err(s3err)
            }
            Store::Drive(_) => Err("Share links are not available on Google Drive, which cannot make a private link that expires.".into()),
            Store::Folder(_) => Err("Share links need cloud storage. This project is backed up to a folder.".into()),
        }
    }
}
