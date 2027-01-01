//! Local online-attempt backoff, persisted in the locked per-profile lease file.
//! This cannot prevent offline guesses or tampering by the owning OS account.
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
};
#[derive(Default, Serialize, Deserialize)]
struct Attempts {
    failures: u32,
    next_ms: u64,
}
fn save(file: &mut File, attempts: &Attempts) -> Result<(), String> {
    let bytes = serde_json::to_vec(attempts).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    file.write_all(&bytes).map_err(|e| e.to_string())?;
    file.set_len(bytes.len() as u64)
        .map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())
}
pub fn begin(file: &mut File, now: u64) -> Result<(), String> {
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(4097)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    let mut attempts: Attempts = if bytes.is_empty() {
        Attempts::default()
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Attempts {
            failures: 6,
            next_ms: 0,
        })
    };
    // Clock rollback/corrupt records must not create a permanent lockout.
    if attempts.next_ms > now.saturating_add(60_000) {
        attempts.next_ms = now + 60_000;
        save(file, &attempts)?;
    }
    if now < attempts.next_ms {
        return Err(format!(
            "Too many recent attempts. Try again in {} seconds.",
            (attempts.next_ms - now).div_ceil(1000)
        ));
    }
    attempts.failures = attempts.failures.saturating_add(1).min(7);
    let delay = (1u64 << (attempts.failures - 1)).min(60);
    attempts.next_ms = now.saturating_add(delay * 1000);
    // Charge before deriving, so killing/restarting the app doesn't skip the delay.
    save(file, &attempts)
}
pub fn success(file: &mut File) -> Result<(), String> {
    save(file, &Attempts::default())
}
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn corrupt_record_and_clock_rollback_do_not_permanently_lock_out() {
        let root = std::env::temp_dir().join(format!("sv-clock-{}", rand::random::<u64>()));
        crate::private_files::directory(&root).unwrap();
        let path = root.join("session.lock");
        let mut file = crate::private_files::open(&path, true).unwrap();
        file.write_all(b"broken record").unwrap();
        begin(&mut file, 1000).unwrap();
        assert!(begin(&mut file, 2000).is_err());
        begin(&mut file, 61_000).unwrap();
        save(
            &mut file,
            &Attempts {
                failures: 7,
                next_ms: 1_000_000,
            },
        )
        .unwrap();
        assert!(begin(&mut file, 0).is_err());
        begin(&mut file, 60_000).unwrap();
        success(&mut file).unwrap();
        begin(&mut file, 60_001).unwrap();
        drop(file);
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
    #[test]
    fn backoff_survives_reopen_and_success_resets() {
        let root = std::env::temp_dir().join(format!("sv-throttle-{}", rand::random::<u64>()));
        crate::private_files::directory(&root).unwrap();
        let path = root.join("session.lock");
        let mut file = crate::private_files::open(&path, true).unwrap();
        begin(&mut file, 1000).unwrap();
        drop(file);
        let mut file = crate::private_files::open(&path, false).unwrap();
        assert!(begin(&mut file, 1500).is_err());
        begin(&mut file, 2000).unwrap();
        assert!(begin(&mut file, 3999).is_err());
        success(&mut file).unwrap();
        begin(&mut file, 4000).unwrap();
        drop(file);
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
}
