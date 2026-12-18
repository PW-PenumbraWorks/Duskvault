//! Folder templates for new projects, export packages for clients, and the Explorer
//! right-click entry.

use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Runtime};

/// Creates a template's sub-folders inside a project folder. Existing folders are left alone.
#[tauri::command]
pub fn make_folders(folder: String, dirs: Vec<String>) -> Result<usize, String> {
    let root = PathBuf::from(&folder);
    let mut made = 0;
    for d in dirs {
        let rel = d.trim().trim_matches(['/', '\\']);
        if rel.is_empty() || rel.split(['/', '\\']).any(|p| p == ".." || p.contains(':')) {
            continue;
        }
        let p = root.join(rel.replace('/', "\\"));
        if !p.exists() {
            std::fs::create_dir_all(&p).map_err(|e| e.to_string())?;
            made += 1;
        }
    }
    Ok(made)
}

#[derive(serde::Serialize, Clone)]
struct ExportProgress {
    done: u64,
    total: u64,
    path: String,
}

/// Already-compressed formats go into the zip as they are.
fn stored(path: &str) -> bool {
    let ext = path.rsplit('.').next().unwrap_or("").to_lowercase();
    matches!(
        ext.as_str(),
        "zip" | "7z" | "rar" | "png" | "jpg" | "jpeg" | "webp" | "mp4" | "mov" | "mkv" | "mp3" | "ogg" | "zst" | "gz" | "exr" | "ktx2" | "dds" | "uasset" | "umap" | "spp" | "zpr" | "ztl"
    )
}

/// Zips files of a project folder (as they are on this PC) into `dest`, keeping their folders.
#[tauri::command]
pub async fn export_package<R: Runtime>(app: AppHandle<R>, folder: String, paths: Vec<String>, dest: String) -> Result<u64, String> {
    tokio::task::spawn_blocking(move || -> Result<u64, String> {
        let root = PathBuf::from(&folder);
        let total: u64 = paths.iter().filter_map(|p| std::fs::metadata(root.join(p.replace('/', "\\"))).ok()).map(|m| m.len()).sum();
        let part = PathBuf::from(format!("{dest}.dvpart"));
        let file = std::fs::File::create(&part).map_err(|e| e.to_string())?;
        let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(file));
        let mut done = 0u64;
        let mut last = 0u64;
        let mut buf = vec![0u8; 1 << 20];
        let r = (|| -> Result<(), String> {
            for p in &paths {
                let full = root.join(p.replace('/', "\\"));
                let mut f = std::fs::File::open(&full).map_err(|e| format!("{p}: {e}"))?;
                let len = f.metadata().map(|m| m.len()).unwrap_or(0);
                let method = if stored(p) { zip::CompressionMethod::Stored } else { zip::CompressionMethod::Deflated };
                let opts = zip::write::SimpleFileOptions::default().compression_method(method).large_file(len >= u32::MAX as u64);
                zip.start_file(p.as_str(), opts).map_err(|e| e.to_string())?;
                loop {
                    let n = std::io::Read::read(&mut f, &mut buf).map_err(|e| e.to_string())?;
                    if n == 0 {
                        break;
                    }
                    zip.write_all(&buf[..n]).map_err(|e| e.to_string())?;
                    done += n as u64;
                    if done - last >= 32 << 20 {
                        last = done;
                        let _ = app.emit("dv-export", ExportProgress { done, total, path: p.clone() });
                    }
                }
            }
            zip.finish().map_err(|e| e.to_string())?.flush().map_err(|e| e.to_string())
        })();
        if let Err(e) = r {
            let _ = std::fs::remove_file(&part);
            return Err(e);
        }
        let _ = std::fs::remove_file(&dest);
        std::fs::rename(&part, &dest).map_err(|e| e.to_string())?;
        let _ = app.emit("dv-export", ExportProgress { done: total, total, path: String::new() });
        Ok(std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- Explorer right-click ----------

const KEYS: [(&str, &str); 2] = [
    (r"Software\Classes\Directory\shell\Duskvault", "%1"),
    (r"Software\Classes\Directory\Background\shell\Duskvault", "%V"),
];

/// Adds or removes "Back up with Duskvault" on folders in Explorer, for this Windows user only.
#[tauri::command]
pub fn set_explorer_menu(on: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use winreg::{enums::HKEY_CURRENT_USER, RegKey};
        let hk = RegKey::predef(HKEY_CURRENT_USER);
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let exe = exe.to_string_lossy();
        for (key, arg) in KEYS {
            if on {
                let (k, _) = hk.create_subkey(key).map_err(|e| e.to_string())?;
                k.set_value("", &"Back up with Duskvault").map_err(|e| e.to_string())?;
                k.set_value("Icon", &format!("\"{exe}\",0")).map_err(|e| e.to_string())?;
                let (c, _) = hk.create_subkey(format!(r"{key}\command")).map_err(|e| e.to_string())?;
                c.set_value("", &format!("\"{exe}\" --open \"{arg}\"")).map_err(|e| e.to_string())?;
            } else {
                let _ = hk.delete_subkey_all(key);
            }
        }
    }
    let _ = on;
    Ok(())
}

#[tauri::command]
pub fn explorer_menu_on() -> bool {
    #[cfg(windows)]
    {
        use winreg::{enums::HKEY_CURRENT_USER, RegKey};
        return RegKey::predef(HKEY_CURRENT_USER).open_subkey(KEYS[0].0).is_ok();
    }
    #[allow(unreachable_code)]
    false
}

/// The folder in "--open <folder>", from Explorer.
pub fn open_arg(args: &[String]) -> Option<String> {
    let i = args.iter().position(|a| a == "--open")?;
    args.get(i + 1).map(|s| s.trim_end_matches(['\\', '"']).to_string()).filter(|s| Path::new(s).is_dir())
}

/// The folder this run was started for, if Explorer started it.
#[tauri::command]
pub fn launch_folder() -> Option<String> {
    open_arg(&std::env::args().collect::<Vec<_>>())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn folders_and_zip() {
        let app = tauri::test::mock_app();
        let d = std::env::temp_dir().join(format!("dv-wf-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let f = d.to_string_lossy().into_owned();
        assert_eq!(make_folders(f.clone(), vec!["Blender".into(), "Textures/Source".into(), "../escape".into(), "C:/x".into()]).unwrap(), 2);
        assert!(d.join("Textures\\Source").is_dir() && !d.parent().unwrap().join("escape").exists());
        std::fs::write(d.join("Blender\\a.obj"), "v 1 2 3\n".repeat(1000)).unwrap();
        std::fs::write(d.join("Textures\\b.png"), [7u8; 5000]).unwrap();
        let dest = d.join("out.zip").to_string_lossy().into_owned();
        export_package(app.handle().clone(), f, vec!["Blender/a.obj".into(), "Textures/b.png".into()], dest.clone()).await.unwrap();
        let mut z = zip::ZipArchive::new(std::fs::File::open(&dest).unwrap()).unwrap();
        assert_eq!(z.len(), 2);
        let mut s = String::new();
        std::io::Read::read_to_string(&mut z.by_name("Blender/a.obj").unwrap(), &mut s).unwrap();
        assert_eq!(s, "v 1 2 3\n".repeat(1000));
        assert_eq!(z.by_name("Textures/b.png").unwrap().compression(), zip::CompressionMethod::Stored);
        let _ = std::fs::remove_dir_all(&d);
    }
}

// ---------- updates ----------

#[derive(serde::Serialize)]
pub struct Update {
    version: String,
    notes: String,
}

fn newer(a: &str, b: &str) -> bool {
    let p = |s: &str| s.trim_start_matches('v').split(['.', '-']).take(3).map(|x| x.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    p(a) > p(b)
}

/// Asks GitHub for the newest release tag. The app only tells you; you download the free
/// installer from the release page yourself.
#[tauri::command]
pub async fn check_update<R: Runtime>(app: AppHandle<R>) -> Result<Option<Update>, String> {
    let current = app.package_info().version.to_string();
    let r = reqwest::Client::builder()
        .user_agent("Duskvault-update-check")
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?
        .get("https://api.github.com/repos/PW-PenumbraWorks/Duskvault/releases/latest")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Ok(None);
    }
    let v: serde_json::Value = r.json().await.map_err(|e| e.to_string())?;
    let tag = v["tag_name"].as_str().unwrap_or("").to_string();
    if tag.is_empty() || !newer(&tag, &current) {
        return Ok(None);
    }
    let notes = v["body"].as_str().unwrap_or("").chars().take(600).collect();
    Ok(Some(Update { version: tag.trim_start_matches('v').to_string(), notes }))
}

#[cfg(test)]
#[test]
fn version_order() {
    assert!(newer("v1.0.1", "1.0.0") && newer("1.10.0", "1.9.9") && !newer("1.0.0", "1.0.0") && !newer("0.9", "1.0.0"));
}
