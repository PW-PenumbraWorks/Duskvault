//! Optional encryption on this PC, before a file leaves it. AES-256-GCM in 1 MB chunks; the key
//! comes from a passphrase (Argon2id) and is kept in Windows Credential Manager, per project.
//!
//! File layout: "DVE1", an 8 byte random prefix, then each chunk sealed with the nonce
//! prefix + chunk number (big endian u32) and the additional data [1] on the last chunk, [0]
//! otherwise, so a file cut short or reordered fails to open.

use aes_gcm::aead::{rand_core::RngCore, Aead, KeyInit, OsRng, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use keyring::Entry;
use sha2::Digest;
use std::io::{Read, Write};
use std::path::Path;

pub type Key = [u8; 32];
const MAGIC: &[u8; 4] = b"DVE1";
const CHUNK: usize = 1 << 20;
const TAG: usize = 16;

pub fn new_salt() -> String {
    let mut s = [0u8; 16];
    OsRng.fill_bytes(&mut s);
    hex::encode(s)
}

pub fn derive(pass: &str, salt_hex: &str) -> Result<Key, String> {
    let salt = hex::decode(salt_hex).map_err(|e| e.to_string())?;
    let mut k = [0u8; 32];
    argon2::Argon2::default().hash_password_into(pass.as_bytes(), &salt, &mut k).map_err(|e| e.to_string())?;
    Ok(k)
}

/// A value that tells whether a passphrase is right, without revealing the key.
pub fn check_of(k: &Key) -> String {
    let mut h = sha2::Sha256::new();
    h.update(b"duskvault key check");
    h.update(k);
    hex::encode(&h.finalize()[..16])
}

fn entry(id: &str) -> Result<Entry, String> {
    Entry::new("Duskvault", &format!("enc:{id}")).map_err(|e| e.to_string())
}

pub fn save_key(id: &str, k: &Key) -> Result<(), String> {
    entry(id)?.set_password(&hex::encode(k)).map_err(|e| e.to_string())
}

pub fn load_key(id: &str) -> Option<Key> {
    let h = entry(id).ok()?.get_password().ok()?;
    hex::decode(h).ok()?.try_into().ok()
}

pub fn forget_key(id: &str) {
    if let Ok(e) = entry(id) {
        let _ = e.delete_credential();
    }
}

/// Reads until `buf` is full or the file ends; returns how much was read.
fn fill(r: &mut impl Read, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match r.read(&mut buf[n..])? {
            0 => break,
            k => n += k,
        }
    }
    Ok(n)
}

fn nonce(prefix: &[u8; 8], i: u32) -> [u8; 12] {
    let mut n = [0u8; 12];
    n[..8].copy_from_slice(prefix);
    n[8..].copy_from_slice(&i.to_be_bytes());
    n
}

pub fn encrypt_file(src: &Path, dst: &Path, k: &Key) -> Result<u64, String> {
    let c = Aes256Gcm::new_from_slice(k).map_err(|e| e.to_string())?;
    let mut r = std::io::BufReader::new(std::fs::File::open(src).map_err(|e| e.to_string())?);
    let mut w = std::io::BufWriter::new(std::fs::File::create(dst).map_err(|e| e.to_string())?);
    let mut prefix = [0u8; 8];
    OsRng.fill_bytes(&mut prefix);
    w.write_all(MAGIC).and_then(|_| w.write_all(&prefix)).map_err(|e| e.to_string())?;
    let (mut cur, mut next) = (vec![0u8; CHUNK], vec![0u8; CHUNK]);
    let mut n = fill(&mut r, &mut cur).map_err(|e| e.to_string())?;
    let mut i = 0u32;
    loop {
        let m = if n == CHUNK { fill(&mut r, &mut next).map_err(|e| e.to_string())? } else { 0 };
        let last = m == 0;
        let sealed = c
            .encrypt(Nonce::from_slice(&nonce(&prefix, i)), Payload { msg: &cur[..n], aad: &[last as u8] })
            .map_err(|_| "Encryption failed".to_string())?;
        w.write_all(&sealed).map_err(|e| e.to_string())?;
        if last {
            break;
        }
        std::mem::swap(&mut cur, &mut next);
        n = m;
        i = i.checked_add(1).ok_or("File too big to encrypt")?;
    }
    w.flush().map_err(|e| e.to_string())?;
    drop(w);
    Ok(std::fs::metadata(dst).map_err(|e| e.to_string())?.len())
}

pub fn decrypt_file(src: &Path, dst: &Path, k: &Key) -> Result<(), String> {
    let bad = || "This file can't be opened with the project's passphrase, or it was damaged.".to_string();
    let c = Aes256Gcm::new_from_slice(k).map_err(|e| e.to_string())?;
    let mut r = std::io::BufReader::new(std::fs::File::open(src).map_err(|e| e.to_string())?);
    let mut head = [0u8; 12];
    if fill(&mut r, &mut head).map_err(|e| e.to_string())? != 12 || &head[..4] != MAGIC {
        return Err(bad());
    }
    let prefix: [u8; 8] = head[4..].try_into().unwrap();
    let mut w = std::io::BufWriter::new(std::fs::File::create(dst).map_err(|e| e.to_string())?);
    let (mut cur, mut next) = (vec![0u8; CHUNK + TAG], vec![0u8; CHUNK + TAG]);
    let mut n = fill(&mut r, &mut cur).map_err(|e| e.to_string())?;
    let mut i = 0u32;
    loop {
        let m = if n == CHUNK + TAG { fill(&mut r, &mut next).map_err(|e| e.to_string())? } else { 0 };
        let last = m == 0;
        let plain = c.decrypt(Nonce::from_slice(&nonce(&prefix, i)), Payload { msg: &cur[..n], aad: &[last as u8] }).map_err(|_| bad())?;
        w.write_all(&plain).map_err(|e| e.to_string())?;
        if last {
            break;
        }
        std::mem::swap(&mut cur, &mut next);
        n = m;
        i += 1;
    }
    w.flush().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_tamper() {
        let d = std::env::temp_dir().join(format!("dv-crypt-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let k = derive("correct horse", &new_salt()).unwrap();
        for size in [0usize, 5, CHUNK, CHUNK + 1, 3 * CHUNK + 77] {
            let plain: Vec<u8> = (0..size).map(|i| (i * 31 % 251) as u8).collect();
            let (a, b, c) = (d.join("a"), d.join("b"), d.join("c"));
            std::fs::write(&a, &plain).unwrap();
            encrypt_file(&a, &b, &k).unwrap();
            decrypt_file(&b, &c, &k).unwrap();
            assert_eq!(std::fs::read(&c).unwrap(), plain, "size {size}");
            // Wrong key, and a file cut short, both refuse to open.
            let other = derive("wrong", &new_salt()).unwrap();
            assert!(decrypt_file(&b, &c, &other).is_err());
            if size > CHUNK {
                let enc = std::fs::read(&b).unwrap();
                std::fs::write(&b, &enc[..12 + CHUNK + TAG]).unwrap();
                assert!(decrypt_file(&b, &c, &k).is_err(), "truncated file opened");
            }
        }
        let _ = std::fs::remove_dir_all(&d);
    }
}
