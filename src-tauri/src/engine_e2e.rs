//! End-to-end test of the engine against a backup folder: push, compression, shared copies,
//! versions kept, resuming an upload in parts, checking backups, pulling back and deleting.
//! It runs the real commands on a mock app, so nothing touches a cloud bucket.

use super::*;
use crate::storage::Conn;
use futures::FutureExt;
use std::panic::AssertUnwindSafe;

fn folder_conn(dir: &Path) -> Conn {
    Conn {
        kind: Some("folder".into()),
        endpoint: String::new(),
        bucket: String::new(),
        key_id: String::new(),
        region: None,
        folder: Some(dir.to_string_lossy().into_owned()),
    }
}

/// Bytes that don't compress (xorshift noise).
fn noise(n: usize, mut x: u64) -> Vec<u8> {
    let mut v = Vec::with_capacity(n);
    while v.len() < n {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        v.extend_from_slice(&x.to_le_bytes());
    }
    v.truncate(n);
    v
}

/// Text that compresses well, like an OBJ file.
fn obj_text(seed: u32, lines: u32) -> Vec<u8> {
    let mut s = String::new();
    for i in 0..lines {
        s.push_str(&format!("v {}.{:03} {}.{:03} {}.{:03}\n", i % 97, (i * seed) % 1000, i % 13, i % 777, seed, i % 101));
    }
    s.into_bytes()
}

async fn status_of<R: Runtime>(h: &AppHandle<R>, c: &Conn, id: &str) -> BTreeMap<String, &'static str> {
    let v = project_status(h.clone(), c.clone(), id.to_string(), None).await.unwrap();
    v.files.into_iter().map(|f| (f.path, f.status)).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn push_pull_round_trip() {
    let root = std::env::temp_dir().join(format!("dv-e2e-{}", now_ms()));
    let store = root.join("store");
    std::fs::create_dir_all(&store).unwrap();
    round_trip(folder_conn(&store), &root).await;
    let _ = std::fs::remove_dir_all(&root);
}

/// The same run against real S3 storage. Off by default; it writes a test project to the
/// bucket and deletes every object of it at the end.
/// DV_E2E_S3="endpoint|bucket|keyId" cargo test --lib real_bucket -- --ignored --nocapture
/// DV_E2E_GDRIVE="<Google Client ID>" runs it on Google Drive (signed in through the app first).
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn real_bucket() {
    let c = if let Ok(client) = std::env::var("DV_E2E_GDRIVE") {
        // Google Drive: sign in once in the app first; the Client ID is the only thing given here.
        Conn { kind: Some("gdrive".into()), endpoint: String::new(), bucket: String::new(), key_id: client, region: None, folder: None }
    } else {
        let spec = std::env::var("DV_E2E_S3").expect("set DV_E2E_S3=endpoint|bucket|keyId or DV_E2E_GDRIVE=clientId");
        let mut it = spec.split('|');
        Conn {
            kind: Some("s3".into()),
            endpoint: it.next().unwrap().into(),
            bucket: it.next().unwrap().into(),
            key_id: it.next().unwrap().into(),
            region: None,
            folder: None,
        }
    };
    // Leftovers of an earlier run that stopped half way (only test projects, by name).
    let b = bucket(&c).unwrap();
    for id in b.dirs("projects/").await.unwrap().into_iter().filter(|d| d.starts_with("duskvault-test-")) {
        println!("removing leftovers of {id}: {} objects", wipe(&b, &id).await);
    }
    for (k, uid) in b.unfinished("projects/duskvault-test-").await {
        println!("aborting unfinished upload {k}");
        b.mp_abort(&k, &uid).await;
    }
    let root = std::env::temp_dir().join(format!("dv-e2e-s3-{}", now_ms()));
    let t = std::time::Instant::now();
    round_trip(c, &root).await;
    println!("real bucket run took {:?}", t.elapsed());
    let _ = std::fs::remove_dir_all(&root);
}

/// One big file on Google Drive: push, delete it here, pull it back, compare byte for byte,
/// then remove the test project from Drive. DV_E2E_BIG_MB sets the size (default 1024).
/// DV_E2E_GDRIVE="<Google Client ID>" cargo test --lib drive_big_file -- --ignored --nocapture
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn drive_big_file() {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    let client = std::env::var("DV_E2E_GDRIVE").expect("set DV_E2E_GDRIVE=clientId");
    let mb: usize = std::env::var("DV_E2E_BIG_MB").ok().and_then(|v| v.parse().ok()).unwrap_or(1024);
    let c = Conn { kind: Some("gdrive".into()), endpoint: String::new(), bucket: String::new(), key_id: client, region: None, folder: None };
    let b = bucket(&c).unwrap();
    for id in b.dirs("projects/").await.unwrap().into_iter().filter(|d| d.starts_with("duskvault-test-")) {
        println!("removing leftovers of {id}: {} objects", wipe(&b, &id).await);
    }
    let root = std::env::temp_dir().join(format!("dv-e2e-big-{}", now_ms()));
    let work = root.join("work");
    std::fs::create_dir_all(&work).unwrap();
    let file = work.join("model_big.bin");
    let hash_of = |p: &Path| {
        let mut f = std::fs::File::open(p).unwrap();
        let mut h = Sha256::new();
        let mut buf = vec![0u8; 4 << 20];
        loop {
            let n = f.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            h.update(&buf[..n]);
        }
        hex::encode(h.finalize())
    };
    {
        let mut f = std::fs::File::create(&file).unwrap();
        for i in 0..mb {
            f.write_all(&noise(1 << 20, 1000 + i as u64)).unwrap();
        }
    }
    let before = hash_of(&file);
    println!("made {mb} MB, sha {before}");
    let app = tauri::test::mock_app();
    let h = app.handle().clone();
    let info = add_project(h.clone(), c.clone(), work.to_string_lossy().into_owned(), format!("Duskvault test {}", now_ms()), 2).await.unwrap();
    let id = info.id.clone();
    let t = std::time::Instant::now();
    let body = AssertUnwindSafe(async {
        let r = push_files(h.clone(), c.clone(), id.clone(), vec!["model_big.bin".into()], "Tester".into(), None, None, Some(true)).await.unwrap();
        assert!(r.failed.is_empty(), "{:?}", r.failed);
        println!("push took {:?}", t.elapsed());
        let v = verify_backups(c.clone(), id.clone()).await.unwrap();
        assert!(v.issues.is_empty(), "{:?}", v.issues.iter().map(|i| &i.issue).collect::<Vec<_>>());
        std::fs::remove_file(&file).unwrap();
        let t = std::time::Instant::now();
        let r = pull_files(h.clone(), c.clone(), id.clone(), vec!["model_big.bin".into()], None, None).await.unwrap();
        assert!(r.failed.is_empty(), "{:?}", r.failed);
        println!("pull took {:?}", t.elapsed());
        assert_eq!(hash_of(&file), before, "the pulled file differs");
        println!("pulled file matches byte for byte");
    })
    .catch_unwind()
    .await;
    let left = wipe(&b, &id).await;
    println!("clean-up removed {left} objects");
    assert!(b.list(&format!("projects/{id}/")).await.unwrap().is_empty(), "test objects left behind");
    let _ = forget_project(h.clone(), id).await;
    let _ = std::fs::remove_dir_all(&root);
    if let Err(e) = body {
        std::panic::resume_unwind(e);
    }
}

/// Deletes everything under the project's prefix, the manifest included.
async fn wipe(b: &Store, id: &str) -> usize {
    let all = b.list(&format!("projects/{id}/")).await.unwrap_or_default();
    for (k, _) in &all {
        let _ = b.delete(k).await;
    }
    for (k, uid) in b.unfinished(&format!("projects/{id}/")).await {
        b.mp_abort(&k, &uid).await;
    }
    all.len()
}

async fn round_trip(c: Conn, root: &Path) {
    let app = tauri::test::mock_app();
    let h = app.handle().clone();
    let work = root.join("work");
    std::fs::create_dir_all(work.join("Blender")).unwrap();

    let a1 = obj_text(7, 120_000); // a few MB of text
    std::fs::write(work.join("Blender/a.obj"), &a1).unwrap();
    std::fs::write(work.join("Blender/copy.obj"), &a1).unwrap();
    let big = noise(70 * 1024 * 1024, 42);
    std::fs::write(work.join("big.bin"), &big).unwrap();
    std::fs::write(work.join("tex.png"), noise(200_000, 7)).unwrap();
    // Files get older timestamps, so the "saved less than a minute ago" check doesn't matter here.

    let name = format!("Duskvault test {}", now_ms());
    let info = add_project(h.clone(), c.clone(), work.to_string_lossy().into_owned(), name, 2).await.unwrap();
    let id = info.id.clone();
    let body = AssertUnwindSafe(steps(h.clone(), c.clone(), id.clone(), work.clone(), a1, big)).catch_unwind().await;
    let b = bucket(&c).unwrap();
    let left = wipe(&b, &id).await;
    println!("clean-up removed {left} objects");
    assert!(b.list(&format!("projects/{id}/")).await.unwrap().is_empty(), "test objects left behind");
    assert!(b.unfinished(&format!("projects/{id}/")).await.is_empty(), "unfinished uploads left behind");
    let _ = forget_project(h.clone(), id).await;
    if let Err(e) = body {
        std::panic::resume_unwind(e);
    }
}

async fn steps<R: Runtime>(h: AppHandle<R>, c: Conn, id: String, work: PathBuf, a1: Vec<u8>, _big: Vec<u8>) {
    let st = status_of(&h, &c, &id).await;
    assert_eq!(st.len(), 4);
    assert!(st.values().all(|s| *s == "new"), "{st:?}");

    // ---- first push: compression, a shared copy, an upload in parts
    let all: Vec<String> = st.keys().cloned().collect();
    let r = push_files(h.clone(), c.clone(), id.clone(), all.clone(), "Tester".into(), Some("first".into()), None, Some(true)).await.unwrap();
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(r.done.len(), 4);
    let b = bucket(&c).unwrap();
    let m = read_manifest(&b, &id).await.unwrap().unwrap();
    let a = &m.files["Blender/a.obj"][0];
    let cp = &m.files["Blender/copy.obj"][0];
    // One of the two identical files is stored, compressed; the other points at it.
    let (stored, twin) = if a.obj.is_some() { (cp, a) } else { (a, cp) };
    assert!(stored.z.is_some_and(|z| z < a1.len() as u64 / 2), "text should shrink a lot: {:?}", stored.z);
    assert_eq!(twin.obj.as_deref(), Some(key_of(&id, if a.obj.is_some() { "Blender/copy.obj" } else { "Blender/a.obj" }, stored).as_str()));
    assert!(m.files["big.bin"][0].z.is_none(), "noise must not be compressed");
    assert!(m.files["tex.png"][0].z.is_none(), "PNG is never recompressed");
    assert_eq!(m.log.last().unwrap().note.as_deref(), Some("first"));
    let st = status_of(&h, &c, &id).await;
    assert!(st.values().all(|s| *s == "same"), "after push: {st:?}");

    // ---- saved again without changes: no new version
    let r = push_files(h.clone(), c.clone(), id.clone(), vec!["Blender/a.obj".into()], "Tester".into(), None, None, Some(true)).await.unwrap();
    assert!(r.failed.is_empty());
    assert_eq!(read_manifest(&b, &id).await.unwrap().unwrap().files["Blender/a.obj"].len(), 1);

    // ---- two more versions of a.obj with "keep 2": the oldest goes, but its object stays
    //      when the copy still points at it
    for seed in [11, 13] {
        std::fs::write(work.join("Blender/a.obj"), obj_text(seed, 120_000)).unwrap();
        let r = push_files(h.clone(), c.clone(), id.clone(), vec!["Blender/a.obj".into()], "Tester".into(), None, None, Some(true)).await.unwrap();
        assert!(r.failed.is_empty(), "{:?}", r.failed);
    }
    let m = read_manifest(&b, &id).await.unwrap().unwrap();
    assert_eq!(m.files["Blender/a.obj"].len(), 2);
    let objects: BTreeMap<String, u64> = b.list(&format!("projects/{id}/files/")).await.unwrap().into_iter().collect();
    let copy_key = key_of(&id, "Blender/copy.obj", &m.files["Blender/copy.obj"][0]);
    assert!(objects.contains_key(&copy_key), "the copy's object was deleted with the old version");
    if c.kind.as_deref() == Some("gdrive") {
        assert!(share_link(c.clone(), id.clone(), "tex.png".into(), None, 1).await.is_err(), "Drive has no share links");
    }
    if c.kind.as_deref() == Some("s3") {
        // A share link downloads the right bytes without any credentials.
        let url = share_link(c.clone(), id.clone(), "tex.png".into(), None, 1).await.unwrap();
        let out = std::env::temp_dir().join(format!("dv-share-{}.png", now_ms()));
        let ok = std::process::Command::new("curl").args(["-sSf", "-o"]).arg(&out).arg(&url).status().unwrap();
        assert!(ok.success(), "share link download failed");
        assert_eq!(std::fs::read(&out).unwrap(), std::fs::read(work.join("tex.png")).unwrap());
        let _ = std::fs::remove_file(&out);
        // Locks round-trip through the manifest.
        assert!(lock_files(c.clone(), id.clone(), vec!["tex.png".into()], "Tester".into(), true, None).await.unwrap().is_empty());
        let refused = lock_files(c.clone(), id.clone(), vec!["tex.png".into()], "Other".into(), false, None).await.unwrap();
        assert_eq!(refused.len(), 1);
        lock_files(c.clone(), id.clone(), vec!["tex.png".into()], "Tester".into(), false, None).await.unwrap();
    }
    let v = verify_backups(c.clone(), id.clone()).await.unwrap();
    assert!(v.issues.is_empty(), "{:?}", v.issues.iter().map(|i| &i.issue).collect::<Vec<_>>());

    // ---- an upload in parts that stopped after part 1 carries on
    let big2 = noise(70 * 1024 * 1024, 99);
    std::fs::write(work.join("big2.bin"), &big2).unwrap();
    let (size, mtime) = local_meta(&work.join("big2.bin")).unwrap();
    let pre_v = "1000000000000".to_string();
    let key = object_key(&id, "big2.bin", &pre_v);
    let uid = b.mp_start(&key).await.unwrap();
    let etag = b.mp_part(&key, &uid, 1, big2[..PART as usize].to_vec()).await.unwrap();
    let mut parts = BTreeMap::new();
    parts.insert(1, etag);
    save_upload(&h, &format!("{id}|big2.bin"), Some(&Unfinished { key, v: pre_v.clone(), upload_id: uid, size, mtime, parts }));
    let r = push_files(h.clone(), c.clone(), id.clone(), vec!["big2.bin".into()], "Tester".into(), None, None, Some(true)).await.unwrap();
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    let m = read_manifest(&b, &id).await.unwrap().unwrap();
    assert_eq!(m.files["big2.bin"][0].v, pre_v, "the push should have carried on the stopped upload");
    assert!(!load_uploads(&h).contains_key(&format!("{id}|big2.bin")));

    // ---- everything gone from this PC, then pulled back, byte for byte
    let keep: BTreeMap<String, Vec<u8>> = ["Blender/a.obj", "Blender/copy.obj", "big.bin", "big2.bin", "tex.png"]
        .iter()
        .map(|p| (p.to_string(), std::fs::read(work.join(p.replace('/', "\\"))).unwrap()))
        .collect();
    for p in keep.keys() {
        std::fs::remove_file(work.join(p.replace('/', "\\"))).unwrap();
    }
    let st = status_of(&h, &c, &id).await;
    assert!(st.values().all(|s| *s == "deleted"), "after deleting here: {st:?}");
    let r = pull_files(h.clone(), c.clone(), id.clone(), keep.keys().cloned().collect(), None, Some("Tester".into())).await.unwrap();
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    for (p, bytes) in &keep {
        assert_eq!(&std::fs::read(work.join(p.replace('/', "\\"))).unwrap(), bytes, "{p} came back different");
    }
    let st = status_of(&h, &c, &id).await;
    assert!(st.values().all(|s| *s == "same"), "after pull: {st:?}");

    // ---- an older version restores (compressed in the bucket, plain on disk)
    let m = read_manifest(&b, &id).await.unwrap().unwrap();
    let older = m.files["Blender/a.obj"][1].v.clone();
    restore_version(h.clone(), c.clone(), id.clone(), "Blender/a.obj".into(), older).await.unwrap();
    assert_eq!(std::fs::read(work.join("Blender\\a.obj")).unwrap(), obj_text(11, 120_000));

    // ---- encryption: new versions are sealed before upload and open again on pull
    assert!(set_passphrase(c.clone(), id.clone(), "short".into()).await.is_err());
    assert!(set_passphrase(c.clone(), id.clone(), "a long test passphrase".into()).await.unwrap());
    assert!(set_passphrase(c.clone(), id.clone(), "the wrong passphrase".into()).await.is_err());
    assert!(!set_passphrase(c.clone(), id.clone(), "a long test passphrase".into()).await.unwrap());
    let secret = obj_text(17, 60_000);
    std::fs::write(work.join("Blender\\a.obj"), &secret).unwrap();
    std::fs::write(work.join("plain.txt"), b"a short text file").unwrap();
    let r = push_files(h.clone(), c.clone(), id.clone(), vec!["Blender/a.obj".into(), "plain.txt".into()], "Tester".into(), None, None, Some(true)).await.unwrap();
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    let m = read_manifest(&b, &id).await.unwrap().unwrap();
    let ev = m.files["Blender/a.obj"][0].clone();
    assert!(ev.e.is_some() && ev.z.is_some(), "compressed and encrypted: {:?} {:?}", ev.z, ev.e);
    let mut raw = Vec::new();
    b.get_to(&key_of(&id, "Blender/a.obj", &ev), 0, &mut raw).await.unwrap();
    assert_eq!(raw.len() as u64, ev.e.unwrap());
    assert_eq!(&raw[..4], b"DVE1");
    assert!(!raw.windows(12).any(|w| w == &secret[..12]), "plain text visible in the bucket");
    if c.kind.as_deref() != Some("folder") {
        assert!(share_link(c.clone(), id.clone(), "Blender/a.obj".into(), None, 1).await.is_err());
    }
    for p in ["Blender\\a.obj", "plain.txt"] {
        std::fs::remove_file(work.join(p)).unwrap();
    }
    let r = pull_files(h.clone(), c.clone(), id.clone(), vec!["Blender/a.obj".into(), "plain.txt".into()], None, None).await.unwrap();
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(std::fs::read(work.join("Blender\\a.obj")).unwrap(), secret);
    assert_eq!(std::fs::read(work.join("plain.txt")).unwrap(), b"a short text file");
    // Without the key on this PC, pulling says so instead of writing scrambled bytes.
    crypt::forget_key(&id);
    let r = pull_files(h.clone(), c.clone(), id.clone(), vec!["plain.txt".into()], None, None).await;
    assert!(r.is_err(), "pulled an encrypted file without the key");
    let v = verify_backups(c.clone(), id.clone()).await.unwrap();
    assert!(v.issues.is_empty(), "{:?}", v.issues.iter().map(|i| &i.issue).collect::<Vec<_>>());

    // ---- deleting the Blender folder from the cloud removes its objects
    delete_cloud(h.clone(), c.clone(), id.clone(), vec!["Blender".into()], Some("Tester".into())).await.unwrap();
    let objects = b.list(&format!("projects/{id}/files/")).await.unwrap();
    assert!(objects.iter().all(|(k, _)| !k.contains("/files/Blender/")), "{objects:?}");
    assert!(objects.iter().any(|(k, _)| k.contains("/files/big.bin@")));

}
