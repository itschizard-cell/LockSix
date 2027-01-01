//! Native protected-copy lifecycle. Track only the clipboard sequence written
//! by this app, so expiry or lock never clears a newer item copied elsewhere.
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LIFETIME: Duration = Duration::from_secs(30);
#[derive(Clone, Default)]
pub struct Clipboard(pub Arc<Mutex<Option<OwnedItem>>>);
pub struct OwnedItem {
    sequence: u32,
    expires: Instant,
}

impl Clipboard {
    pub fn copy(&self, window: isize, text: &str) -> Result<(), String> {
        if text.len() > 65_536 || text.contains('\0') {
            return Err(
                "Credential is too large or contains an unsupported null character.".into(),
            );
        }
        let mut guard = self.0.lock().map_err(|_| "Clipboard state unavailable")?;
        let sequence = native::write(window, text)?;
        *guard = Some(OwnedItem {
            sequence,
            expires: Instant::now() + LIFETIME,
        });
        Ok(())
    }
    pub fn clear(&self, expired_only: bool) -> Result<(), String> {
        let mut guard = self.0.lock().map_err(|_| "Clipboard state unavailable")?;
        cleanup(
            &mut guard,
            expired_only,
            Instant::now(),
            native::clear_if_owned,
        )
    }
    pub fn start_expiry_worker(&self) {
        let state = Arc::downgrade(&self.0);
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(250));
            let Some(state) = state.upgrade() else {
                break;
            };
            // Retry transient OS clipboard contention; never discard ownership on failure.
            let _ = Clipboard(state).clear(true);
        });
    }
}
fn cleanup(
    state: &mut Option<OwnedItem>,
    expired_only: bool,
    now: Instant,
    clear: impl FnOnce(u32) -> Result<(), String>,
) -> Result<(), String> {
    if let Some(item) = state.as_ref() {
        if expired_only && now < item.expires {
            return Ok(());
        }
        // Lock cleanup is immediately eligible for worker retries if the clipboard is busy.
        let sequence = item.sequence;
        state.as_mut().unwrap().expires = now;
        clear(sequence)?;
        *state = None;
    }
    Ok(())
}

#[cfg(windows)]
mod native {
    use windows_sys::Win32::{
        Foundation::*,
        System::{DataExchange::*, Memory::*},
    };
    struct Open;
    impl Drop for Open {
        fn drop(&mut self) {
            unsafe {
                CloseClipboard();
            }
        }
    }
    fn open(window: isize) -> Result<Open, String> {
        unsafe {
            if OpenClipboard(window as HWND) == 0 {
                return Err("Clipboard is busy. Try copying again.".into());
            }
            Ok(Open)
        }
    }
    unsafe fn put(format: u32, bytes: &[u8]) -> Result<(), String> {
        let handle = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.len());
        if handle.is_null() {
            return Err("Cannot allocate clipboard item".into());
        }
        let target = GlobalLock(handle);
        if target.is_null() {
            GlobalFree(handle);
            return Err("Cannot access clipboard item".into());
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), target.cast(), bytes.len());
        GlobalUnlock(handle);
        if SetClipboardData(format, handle).is_null() {
            let target = GlobalLock(handle);
            if !target.is_null() {
                for i in 0..bytes.len() {
                    std::ptr::write_volatile(target.cast::<u8>().add(i), 0);
                }
                GlobalUnlock(handle);
            }
            GlobalFree(handle);
            return Err("Cannot write clipboard item".into());
        }
        Ok(()) // Windows owns this allocation now.
    }
    pub fn write(window: isize, text: &str) -> Result<u32, String> {
        let _open = open(window)?;
        unsafe {
            if EmptyClipboard() == 0 {
                return Err("Cannot replace clipboard contents".into());
            }
            // Opt out of Windows clipboard history and cloud clipboard before adding secrets.
            for name in ["CanIncludeInClipboardHistory", "CanUploadToCloudClipboard"] {
                let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
                let format = RegisterClipboardFormatW(name.as_ptr());
                if format == 0 {
                    return Err("Cannot disable clipboard history for this item".into());
                }
                put(format, &0u32.to_ne_bytes())?;
            }
            let wide =
                zeroize::Zeroizing::new(text.encode_utf16().chain(Some(0)).collect::<Vec<u16>>());
            put(
                13,
                std::slice::from_raw_parts(wide.as_ptr().cast(), wide.len() * 2),
            )?; // CF_UNICODETEXT
            let sequence = GetClipboardSequenceNumber();
            if sequence == 0 {
                EmptyClipboard();
                return Err("Cannot track clipboard ownership".into());
            }
            Ok(sequence)
        }
    }
    pub fn clear_if_owned(sequence: u32) -> Result<(), String> {
        let _open = open(0)?;
        unsafe {
            // Comparison and empty occur under the same OS clipboard lock, avoiding a race.
            if GetClipboardSequenceNumber() == sequence && EmptyClipboard() == 0 {
                return Err("Could not clear copied credential; cleanup will retry.".into());
            }
        }
        Ok(())
    }
}
#[cfg(not(windows))]
mod native {
    pub fn write(_: isize, _: &str) -> Result<u32, String> {
        Err("Protected clipboard is currently available on Windows only.".into())
    }
    pub fn clear_if_owned(_: u32) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn expiry_and_lock_clear_only_owned_items_and_retry_failure() {
        let now = Instant::now();
        let mut state = Some(OwnedItem {
            sequence: 7,
            expires: now + LIFETIME,
        });
        cleanup(&mut state, true, now, |_| panic!("not due")).unwrap();
        assert!(state.is_some());
        assert!(cleanup(&mut state, false, now, |_| Err("busy".into())).is_err());
        assert!(state.is_some());
        cleanup(&mut state, true, now, |sequence| {
            assert_eq!(sequence, 7);
            Ok(())
        })
        .unwrap();
        assert!(state.is_none());
        let mut state = Some(OwnedItem {
            sequence: 9,
            expires: now,
        });
        let mut current = 10;
        cleanup(&mut state, true, now, |sequence| {
            if sequence == current {
                current = 0;
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(current, 10);
    }
}
