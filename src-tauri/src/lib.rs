//! Native vault boundary: profile storage, encryption, session lifecycle and restricted IPC.
//! UI state is not authoritative for writes; each write must match the active native session.
mod clipboard;
mod password_policy;
mod private_files;
mod throttle;
mod updater;
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use chacha20poly1305::{
    aead::{Aead, KeyInit},
    XChaCha20Poly1305, XNonce,
};
use rand::{rngs::SysRng, TryRng};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

// Identifies one unlock of one profile. Saves carry it back, so a write queued
// before Lock or a profile switch cannot land in a different session.
static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);

fn next_session_id() -> u64 {
    NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed)
}

// Set once WebView2 has confirmed that password autosave and general autofill are off.
// Vault commands refuse to run until then, so the master password is never typed into a
// webview where the browser might remember it.
#[cfg(windows)]
static WEBVIEW_AUTOFILL_DISABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
fn disable_webview_autofill(
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
) -> windows::core::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings4;
    use windows::core::Interface;
    unsafe {
        let settings = controller.CoreWebView2()?.Settings()?;
        let settings4: ICoreWebView2Settings4 = settings.cast()?;
        settings4.SetIsPasswordAutosaveEnabled(false)?;
        settings4.SetIsGeneralAutofillEnabled(false)?;
    }
    Ok(())
}

#[cfg(windows)]
fn require_webview_autofill_disabled() -> Result<(), String> {
    if WEBVIEW_AUTOFILL_DISABLED.load(Ordering::Acquire) {
        Ok(())
    } else {
        Err("This WebView2 runtime could not turn off password autofill, so the vault will not open here. Update the Microsoft Edge WebView2 Runtime and restart LockSix.".into())
    }
}

#[cfg(not(windows))]
fn require_webview_autofill_disabled() -> Result<(), String> {
    Ok(())
}
use tauri::{Manager, State};
use zeroize::{Zeroize, Zeroizing};

#[derive(Default)]
struct VaultSession {
    key: Arc<Mutex<Option<UnlockedVault>>>,
}

struct UnlockedVault {
    path: PathBuf,
    _lease: fs::File,
    key: Zeroizing<[u8; 32]>,
    salt: [u8; 16],
    disk_hash: [u8; 32],
    last_activity: Instant,
    session_id: u64,
    // Number of successful saves in this session. A save must name the revision
    // its edit started from, so an out-of-date payload is rejected, not written.
    revision: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenedVault {
    session_id: u64,
    revision: u64,
    payload: VaultPayload,
}

const AUTO_LOCK: Duration = Duration::from_secs(15 * 60);
fn expired(vault: &UnlockedVault) -> bool {
    vault.last_activity.elapsed() >= AUTO_LOCK
}
fn fingerprint(bytes: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).into()
}
// Keep the previous encrypted bytes as a rolling backup. Recheck the primary
// before replacement to avoid overwriting a file changed by another process.
fn preserve_and_replace(
    path: &std::path::Path,
    previous: &[u8],
    next: &[u8],
) -> Result<(), String> {
    if fingerprint(&private_files::read(path)?) != fingerprint(previous) {
        return Err("Vault changed on disk; save cancelled.".into());
    }
    let backup = path.with_extension("svlt.bak");
    if backup.exists() {
        private_files::replace(&backup, previous)?;
    } else {
        private_files::write_new(&backup, previous)?;
    }
    if fingerprint(&private_files::read(path)?) != fingerprint(previous) {
        return Err("Vault changed while saving; primary was not overwritten.".into());
    }
    private_files::replace(path, next)
}
impl VaultSession {
    fn start_expiry_worker(&self, clipboard: clipboard::Clipboard) {
        let weak = Arc::downgrade(&self.key);
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            let Some(key) = weak.upgrade() else {
                break;
            };
            // A poisoned lock must not stop idle expiry, so recover the guard.
            let mut guard = key.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.as_ref().is_some_and(expired) {
                guard.take();
                let _ = clipboard.clear(false);
            }
        });
    }
}
#[tauri::command]
fn session_status(session: State<VaultSession>) -> Result<bool, String> {
    Ok(session
        .key
        .lock()
        .map_err(|_| "Session lock poisoned")?
        .as_ref()
        .is_some_and(|v| !expired(v)))
}
#[tauri::command]
fn session_activity(session: State<VaultSession>) -> Result<bool, String> {
    let mut guard = session.key.lock().map_err(|_| "Session lock poisoned")?;
    if let Some(active) = guard.as_mut().filter(|v| !expired(v)) {
        active.last_activity = Instant::now();
        Ok(true)
    } else {
        Ok(false)
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct VaultEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<EntryIcon>,
    id: String,
    name: String,
    username: String,
    password: String,
    website: String,
    notes: String,
    tags: Vec<String>,
    created_at: String,
    updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EntryIcon {
    mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    builtin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    data: Option<String>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct VaultPayload {
    entries: Vec<VaultEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
struct VaultFile {
    magic: String,
    version: u32,
    kdf: String,
    cipher: String,
    salt_b64: String,
    nonce_b64: String,
    ciphertext_b64: String,
}

fn normalize_username(username: &str) -> Result<String, String> {
    let name = username.trim().to_ascii_lowercase();
    if !(3..=32).contains(&name.len())
        || !name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
    {
        return Err("Use a username of 3–32 letters, numbers, underscores or hyphens.".into());
    }
    Ok(name)
}

fn profile_path(base: &std::path::Path, username: &str) -> Result<PathBuf, String> {
    let name = normalize_username(username)?;
    // Preserve the original vault byte-for-byte and give it the login name owner.
    if name == "owner" {
        Ok(base.join("vault.svlt"))
    } else {
        Ok(base
            .join("profiles")
            .join(format!("user-{}", name))
            .join("vault.svlt"))
    }
}

fn vault_path(username: &str) -> Result<PathBuf, String> {
    let base = dirs::data_local_dir()
        .ok_or("Could not resolve local data directory")?
        .join("SecureVault");
    normalize_username(username)?;
    private_files::directory(&base)?;
    if normalize_username(username)? != "owner" {
        private_files::directory(&base.join("profiles"))?;
    }
    profile_path(&base, username)
}

fn lease_profile(path: &std::path::Path) -> Result<fs::File, String> {
    let dir = path.parent().ok_or("Invalid vault path")?;
    private_files::directory(dir)?;
    let lock_path = dir.join("session.lock");
    let file = match private_files::open(&lock_path, true) {
        Ok(file) => file,
        Err(_) => private_files::open(&lock_path, false)?,
    };
    file.try_lock().map_err(|_| "This profile is already unlocked in another LockSix window. Lock or close that window first.")?;
    Ok(file)
}

// The v1 format fixes the salt size, algorithm and cost parameters. Changing
// these requires a versioned compatibility and migration design.
fn derive_key(master_password: &str, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, String> {
    if salt.len() != 16 {
        return Err("Invalid vault salt length".into());
    }
    // 64 MiB, 3 iterations, single lane. Tune after benchmarking target hardware.
    let params = Params::new(65_536, 3, 1, Some(32)).map_err(|e| e.to_string())?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = Zeroizing::new([0u8; 32]);
    argon2
        .hash_password_into(master_password.as_bytes(), salt, &mut *out)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn encrypt_payload(
    payload: &VaultPayload,
    key: &[u8; 32],
    salt: &[u8],
) -> Result<VaultFile, String> {
    let cipher = XChaCha20Poly1305::new(key.into());
    let mut nonce = [0u8; 24];
    SysRng
        .try_fill_bytes(&mut nonce)
        .map_err(|_| "Operating-system randomness unavailable; vault was not saved")?;
    let plaintext =
        Zeroizing::new(serde_json::to_vec(payload).map_err(|_| "Could not encode vault")?);
    let ciphertext = cipher
        .encrypt(XNonce::from_slice(&nonce), plaintext.as_ref())
        .map_err(|_| "Encryption failed".to_string())?;

    Ok(VaultFile {
        magic: "SVLT".into(),
        version: 1,
        kdf: "Argon2id-m65536-t3-p1".into(),
        cipher: "XChaCha20-Poly1305".into(),
        salt_b64: STANDARD.encode(salt),
        nonce_b64: STANDARD.encode(nonce),
        ciphertext_b64: STANDARD.encode(ciphertext),
    })
}

fn decrypt_payload(file: &VaultFile, key: &[u8; 32]) -> Result<VaultPayload, String> {
    validate_header(file)?;
    let nonce = STANDARD
        .decode(&file.nonce_b64)
        .map_err(|_| "Invalid nonce encoding")?;
    let ciphertext = STANDARD
        .decode(&file.ciphertext_b64)
        .map_err(|_| "Invalid ciphertext encoding")?;
    if nonce.len() != 24 {
        return Err("Invalid nonce length".into());
    }
    let cipher = XChaCha20Poly1305::new(key.into());
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(XNonce::from_slice(&nonce), ciphertext.as_ref())
            .map_err(|_| "Wrong master password or corrupted vault".to_string())?,
    );
    serde_json::from_slice(&plaintext).map_err(|_| "Vault payload invalid".to_string())
}

#[tauri::command]
fn create_vault(
    username: String,
    master_password: String,
    session: State<VaultSession>,
) -> Result<OpenedVault, String> {
    require_webview_autofill_disabled()?;
    let master_password = Zeroizing::new(master_password);
    let mut session_guard = session.key.lock().map_err(|_| "Session lock poisoned")?;
    if session_guard.is_some() {
        return Err("Lock the current vault first".into());
    }
    let path = vault_path(&username)?;
    let mut lease = lease_profile(&path)?;
    if path.exists() {
        return Err("A vault already exists. Unlock it instead.".into());
    }
    password_policy::validate(&master_password, &username)?;

    let mut salt = [0u8; 16];
    SysRng
        .try_fill_bytes(&mut salt)
        .map_err(|_| "Operating-system randomness unavailable; vault was not created")?;
    let key = derive_key(&master_password, &salt)?;
    let payload = VaultPayload::default();
    let file = encrypt_payload(&payload, &key, &salt)?;
    let bytes = serde_json::to_vec_pretty(&file).map_err(|e| e.to_string())?;
    private_files::write_new(&path, &bytes)?;
    throttle::success(&mut lease)?;
    let session_id = next_session_id();
    *session_guard = Some(UnlockedVault {
        key,
        salt,
        path,
        _lease: lease,
        disk_hash: fingerprint(&bytes),
        last_activity: Instant::now(),
        session_id,
        revision: 0,
    });
    Ok(OpenedVault {
        session_id,
        revision: 0,
        payload,
    })
}

#[tauri::command]
fn unlock_vault(
    username: String,
    master_password: String,
    session: State<VaultSession>,
) -> Result<OpenedVault, String> {
    require_webview_autofill_disabled()?;
    let master_password = Zeroizing::new(master_password);
    let mut session_guard = session.key.lock().map_err(|_| "Session lock poisoned")?;
    if session_guard.is_some() {
        return Err("Lock the current vault first".into());
    }
    let path = vault_path(&username)?;
    if !path.exists() {
        return Err("No vault exists yet. Create one first.".into());
    }
    let mut lease = lease_profile(&path)?;
    throttle::begin(&mut lease, throttle::now_ms())?;
    let bytes = private_files::read(&path)?;
    let file: VaultFile = serde_json::from_slice(&bytes).map_err(|_| "Vault header is invalid")?;
    let salt = validate_header(&file)?;
    let key = derive_key(&master_password, &salt)?;
    let payload = decrypt_payload(&file, &key)?;
    throttle::success(&mut lease)?;
    let session_id = next_session_id();
    *session_guard = Some(UnlockedVault {
        key,
        salt,
        path,
        _lease: lease,
        disk_hash: fingerprint(&bytes),
        last_activity: Instant::now(),
        session_id,
        revision: 0,
    });
    Ok(OpenedVault {
        session_id,
        revision: 0,
        payload,
    })
}

fn validate_payload(payload: &VaultPayload) -> Result<(), String> {
    for entry in &payload.entries {
        if let Some(icon) = &entry.icon {
            if !["suggested", "builtin", "custom", "website", "fallback"]
                .contains(&icon.mode.as_str())
            {
                return Err("Unknown icon mode".into());
            }
            if let Some(builtin) = &icon.builtin {
                let valid = !builtin.is_empty()
                    && builtin.len() <= 64
                    && builtin
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-');
                if !valid {
                    return Err("Invalid built-in icon name".into());
                }
            }
            if let Some(data) = &icon.data {
                let encoded = data
                    .strip_prefix("data:image/png;base64,")
                    .ok_or("Icon must be a PNG")?;
                if encoded.len() > 100_000 {
                    return Err("Icon is too large".into());
                }
                let decoded = STANDARD.decode(encoded).map_err(|_| "Invalid icon data")?;
                if !decoded.starts_with(b"\x89PNG\r\n\x1a\n") {
                    return Err("Invalid PNG icon".into());
                }
            }
        }
    }
    Ok(())
}

// Writes one save into an unlocked session. The caller must name the session and
// the revision its edit started from. Any mismatch fails before the disk is touched.
// Called while the session mutex is held. Session/revision and on-disk checks
// must all succeed before replacing the primary and updating the revision.
fn commit_save(
    active: &mut UnlockedVault,
    payload: &VaultPayload,
    session_id: u64,
    base_revision: u64,
) -> Result<u64, String> {
    if active.session_id != session_id {
        return Err(
            "This vault was locked or reopened. Nothing was saved; unlock it again.".into(),
        );
    }
    if active.revision != base_revision {
        return Err("The vault changed after this edit started. Nothing was saved; lock and unlock to review it.".into());
    }
    let path = active.path.clone();
    let existing = private_files::read(&path)?;
    if fingerprint(&existing) != active.disk_hash {
        return Err("Vault changed on disk since unlock/save. Original file is untouched; lock and unlock to review it.".into());
    }
    let old_file: VaultFile =
        serde_json::from_slice(&existing).map_err(|_| "Vault header is invalid")?;
    let salt = validate_header(&old_file)?;

    if salt != active.salt {
        return Err("Vault changed on disk. Lock and unlock it before saving.".into());
    }
    // Do not overwrite a corrupted or externally replaced vault with a stale session.
    decrypt_payload(&old_file, &active.key)?;
    let file = encrypt_payload(payload, &active.key, &active.salt)?;
    let bytes = serde_json::to_vec_pretty(&file).map_err(|e| e.to_string())?;
    preserve_and_replace(&path, &existing, &bytes)?;
    active.disk_hash = fingerprint(&bytes);
    active.revision = active
        .revision
        .checked_add(1)
        .ok_or("Vault revision limit reached; lock and unlock to continue")?;
    Ok(active.revision)
}

#[tauri::command]
fn save_vault(
    payload: VaultPayload,
    session_id: u64,
    base_revision: u64,
    session: State<VaultSession>,
) -> Result<u64, String> {
    validate_payload(&payload)?;
    let mut guard = session.key.lock().map_err(|_| "Session lock poisoned")?;
    let active = guard
        .as_mut()
        .filter(|v| !expired(v))
        .ok_or("Vault is locked")?;
    commit_save(active, &payload, session_id, base_revision)
}

#[tauri::command]
fn lock_vault(
    session: State<VaultSession>,
    clipboard: State<clipboard::Clipboard>,
) -> Result<(), String> {
    // Lock must always drop the key, even after an earlier panic poisoned the mutex.
    let mut guard = session.key.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    // Dropping the zeroizing session also wipes the key on normal app shutdown.
    guard.take();
    drop(guard);
    clipboard.clear(false)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let clipboard = clipboard::Clipboard::default();
    clipboard.start_expiry_worker();
    let session = VaultSession::default();
    session.start_expiry_worker(clipboard.clone());
    tauri::Builder::default()
        .manage(clipboard)
        .manage(session)
        .manage(updater::UpdateState::default())
        // The plugin's own IPC commands are not granted to any window, so the frontend cannot call them.
        // The app commands in updater.rs are the only update path the UI uses.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let _ = &app;
            #[cfg(windows)]
            {
                let window = app
                    .get_webview_window("main")
                    .ok_or("SecureVault main window was not created")?;
                // Runs on the UI thread. The flag is read later, when the user first unlocks.
                window.with_webview(|webview| {
                    let applied = disable_webview_autofill(&webview.controller()).is_ok();
                    WEBVIEW_AUTOFILL_DISABLED.store(applied, Ordering::Release);
                })?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            create_vault,
            unlock_vault,
            save_vault,
            lock_vault,
            copy_credential,
            session_status,
            session_activity,
            fetch_website_icon,
            updater::updater_check,
            updater::updater_download,
            updater::updater_install,
            updater::updater_discard
        ])
        .build(tauri::generate_context!())
        .expect("error while building SecureVault")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                let _ = app.state::<clipboard::Clipboard>().clear(false);
            }
        });
}

#[tauri::command]
fn copy_credential(
    window: tauri::WebviewWindow,
    session: State<VaultSession>,
    clipboard: State<clipboard::Clipboard>,
    text: String,
) -> Result<(), String> {
    let text = Zeroizing::new(text);
    let guard = session.key.lock().map_err(|_| "Session lock poisoned")?;
    if !guard.as_ref().is_some_and(|v| !expired(v)) {
        return Err("Vault is locked".into());
    }
    #[cfg(windows)]
    let handle = window.hwnd().map_err(|_| "Cannot access app window")?.0 as isize;
    #[cfg(not(windows))]
    let handle = {
        let _ = window;
        0
    };
    clipboard.copy(handle, &text)
}

// Never visit entry URLs at startup. Only this explicit command performs a request.
fn favicon_url(website: &str) -> Result<reqwest::Url, String> {
    let input = website.trim();
    let input = if input.contains("://") {
        input.to_string()
    } else {
        format!("https://{input}")
    };
    let mut url = reqwest::Url::parse(&input).map_err(|_| "Enter a valid website domain")?;
    if !["https", "http"].contains(&url.scheme())
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Enter an HTTP or HTTPS website without embedded credentials".into());
    }
    url.set_scheme("https").map_err(|_| "Invalid website")?;
    if url.port().is_some() {
        return Err("Use a website on the standard HTTPS port".into());
    }
    url.set_path("/favicon.ico");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

// Icon fetches may only reach globally routable addresses. Every resolved address
// must pass, so one private record in a mixed answer rejects the whole request.
fn is_public_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(ip) => is_public_ipv4(ip),
        std::net::IpAddr::V6(ip) => is_public_ipv6(ip),
    }
}

fn is_public_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0                                    // 0.0.0.0/8, "this network"
        || a == 10                              // 10.0.0.0/8, private
        || a == 127                             // 127.0.0.0/8, loopback
        || (a == 100 && (64..=127).contains(&b)) // 100.64.0.0/10, shared address space
        || (a == 169 && b == 254)               // 169.254.0.0/16, link-local
        || (a == 172 && (16..=31).contains(&b)) // 172.16.0.0/12, private
        || (a == 192 && b == 0 && c == 0)       // 192.0.0.0/24, IETF protocol assignments
        || (a == 192 && b == 0 && c == 2)       // 192.0.2.0/24, documentation
        || (a == 192 && b == 88 && c == 99)     // 192.88.99.0/24, deprecated 6to4 relay
        || (a == 192 && b == 168)               // 192.168.0.0/16, private
        || (a == 198 && (18..=19).contains(&b)) // 198.18.0.0/15, benchmarking
        || (a == 198 && b == 51 && c == 100)    // 198.51.100.0/24, documentation
        || (a == 203 && b == 0 && c == 113)     // 203.0.113.0/24, documentation
        || a >= 224) // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, and broadcast
}

fn is_public_ipv6(ip: std::net::Ipv6Addr) -> bool {
    let s = ip.segments();
    // Only global unicast 2000::/3 can pass. That excludes ::1, ::, fc00::/7, fe80::/10,
    // ff00::/8, 64:ff9b::/96 NAT64, and mapped ::ffff:0:0/96 addresses, which all fall outside it.
    if s[0] & 0xe000 != 0x2000 {
        return false;
    }
    // 2002::/16 (6to4) embeds an IPv4 address, so it is checked by the IPv4 rules instead.
    if s[0] == 0x2002 {
        return false;
    }
    // 2001:db8::/32 documentation.
    if s[0] == 0x2001 && s[1] == 0x0db8 {
        return false;
    }
    // 2001::/23 IETF protocol assignments, which include Teredo at 2001::/32.
    if s[0] == 0x2001 && s[1] < 0x0200 {
        return false;
    }
    // 3fff::/20 documentation.
    if s[0] == 0x3fff && s[1] < 0x1000 {
        return false;
    }
    true
}

fn download_icon(website: &str) -> Result<Vec<u8>, String> {
    use std::{io::Read, net::ToSocketAddrs, time::Duration};
    let url = favicon_url(website)?;
    let host = url.host_str().ok_or("Invalid host")?;
    let addresses: Vec<_> = (host, 443)
        .to_socket_addrs()
        .map_err(|_| "Could not resolve website")?
        .collect();
    if addresses.is_empty() || addresses.iter().any(|a| !is_public_ip(a.ip())) {
        return Err("Website icons require a public internet domain".into());
    }
    let client = reqwest::blocking::Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(host, &addresses)
        .timeout(Duration::from_secs(12))
        .user_agent("SecureVault icon fetch")
        .build()
        .map_err(|e| e.to_string())?;
    let response = client
        .get(url)
        .send()
        .map_err(|_| "Could not fetch website icon")?;
    if !response.status().is_success() {
        return Err(
            "This site does not provide a direct /favicon.ico. Upload its logo instead.".into(),
        );
    }
    let mut bytes = Vec::new();
    response
        .take(2 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Could not read icon")?;
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("Website icon exceeds 2 MB".into());
    }
    Ok(bytes)
}

#[tauri::command]
async fn fetch_website_icon(
    website: String,
    session: State<'_, VaultSession>,
) -> Result<Vec<u8>, String> {
    if !session
        .key
        .lock()
        .map_err(|_| "Session lock poisoned")?
        .as_ref()
        .is_some_and(|v| !expired(v))
    {
        return Err("Vault is locked".into());
    }
    tauri::async_runtime::spawn_blocking(move || download_icon(&website))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod boundary_tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    // Commands the frontend may call. The manifest, capability and handler list must all match this.
    const IPC_COMMANDS: &[&str] = &[
        "create_vault",
        "unlock_vault",
        "save_vault",
        "lock_vault",
        "copy_credential",
        "session_status",
        "session_activity",
        "fetch_website_icon",
        "updater_check",
        "updater_download",
        "updater_install",
        "updater_discard",
    ];

    #[test]
    fn updater_config_policy() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let updater = &config["plugins"]["updater"];
        assert_eq!(updater["requireSignedVersion"], serde_json::json!(true), "version must be bound to the signature");
        assert_eq!(updater["allowDowngrades"], serde_json::json!(false));
        assert!(updater.get("dangerousInsecureTransportProtocol").is_none()
            || updater["dangerousInsecureTransportProtocol"] == serde_json::json!(false));
        let endpoints = updater["endpoints"].as_array().unwrap();
        assert!(!endpoints.is_empty());
        for endpoint in endpoints {
            assert!(endpoint.as_str().unwrap().starts_with("https://"), "endpoints must be HTTPS");
        }
        // The committed key is a placeholder. The release workflow replaces it, and a build with it fails closed.
        assert!(updater["pubkey"].as_str().is_some());
        // Updater artifacts are created only by the release workflow, not by a default build.
        assert!(config["bundle"].get("createUpdaterArtifacts").is_none()
            || config["bundle"]["createUpdaterArtifacts"] == serde_json::json!(false));
        // The CSP is not touched by the updater: script-src stays 'self' with no data: or blob: sources.
        let csp = config["app"]["security"]["csp"].as_str().unwrap();
        let script_src = csp.split(';').map(str::trim).find(|d| d.starts_with("script-src")).unwrap();
        assert_eq!(script_src, "script-src 'self'");
        // The frontend gets no plugin permissions, so the plugin's own IPC commands stay blocked.
        let capability = include_str!("../capabilities/main.json");
        assert!(!capability.contains("updater:"), "plugin permissions must not be granted");
        assert!(!capability.contains("core:"), "core permissions are not needed for updates");
    }

    #[test]
    fn ipc_surface_matches_manifest_capability_and_handler() {
        let build = include_str!("../build.rs");
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/main.json")).unwrap();
        let handler_block = include_str!("lib.rs")
            .split("generate_handler![")
            .nth(1)
            .unwrap()
            .split(']')
            .next()
            .unwrap();
        let registered: Vec<&str> = handler_block
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.rsplit("::").next().unwrap())
            .collect();
        assert_eq!(registered.len(), IPC_COMMANDS.len());
        for command in IPC_COMMANDS {
            assert!(registered.contains(command), "{command} is not registered");
            assert!(build.contains(&format!("\"{command}\"")), "{command} is not in the manifest");
        }
        assert_eq!(capability["windows"], serde_json::json!(["main"]));
        assert!(capability.get("remote").is_none(), "remote origins must not be granted");
        let mut granted: Vec<String> = capability["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_str().unwrap().to_string())
            .collect();
        let mut expected: Vec<String> = IPC_COMMANDS
            .iter()
            .map(|c| format!("allow-{}", c.replace('_', "-")))
            .collect();
        granted.sort();
        expected.sort();
        assert_eq!(granted, expected);
    }

    #[test]
    fn icon_fetch_accepts_only_globally_routable_ipv4() {
        for ip in [
            [1, 1, 1, 1],
            [8, 8, 8, 8],
            [9, 255, 255, 255],
            [11, 0, 0, 0],
            [100, 63, 255, 255],
            [100, 128, 0, 0],
            [172, 15, 255, 255],
            [172, 32, 0, 0],
            [198, 17, 255, 255],
            [198, 20, 0, 0],
            [223, 255, 255, 255],
            [93, 184, 216, 34],
        ] {
            assert!(is_public_ip(IpAddr::V4(Ipv4Addr::from(ip))), "{ip:?} should be public");
        }
        for ip in [
            [0, 1, 2, 3],
            [10, 1, 1, 1],
            [100, 64, 0, 1],
            [100, 127, 255, 255],
            [127, 0, 0, 1],
            [169, 254, 1, 1],
            [172, 16, 0, 1],
            [172, 31, 255, 255],
            [192, 0, 0, 8],
            [192, 0, 2, 1],
            [192, 88, 99, 1],
            [192, 168, 1, 1],
            [198, 18, 0, 1],
            [198, 19, 255, 255],
            [198, 51, 100, 1],
            [203, 0, 113, 1],
            [224, 0, 0, 1],
            [240, 0, 0, 1],
            [255, 255, 255, 255],
        ] {
            assert!(!is_public_ip(IpAddr::V4(Ipv4Addr::from(ip))), "{ip:?} should be blocked");
        }
    }

    #[test]
    fn icon_fetch_rejects_non_global_ipv6() {
        let public: Ipv6Addr = "2606:4700:4700::1111".parse().unwrap();
        assert!(is_public_ip(IpAddr::V6(public)));
        for ip in [
            "::",
            "::1",
            "::ffff:8.8.8.8",
            "::ffff:10.0.0.1",
            "2002:0a00:0001::1",
            "2002:0808:0808::1",
            "64:ff9b::808:808",
            "100::1",
            "2001::1",
            "2001:10::1",
            "2001:db8::1",
            "3fff::1",
            "fc00::1",
            "fe80::1",
            "ff02::1",
        ] {
            let addr: Ipv6Addr = ip.parse().unwrap();
            assert!(!is_public_ip(IpAddr::V6(addr)), "{ip} should be blocked");
        }
    }
}

#[cfg(test)]
mod icon_tests {
    use super::*;
    #[test]
    fn legacy_entries_and_icons_round_trip_encrypted() {
        let json = r#"{"entries":[{"id":"legacy","name":"Minecraft","username":"test","password":"test","website":"minecraft.net","notes":"keep","tags":["Gaming"],"created_at":"old","updated_at":"old"}]}"#;
        let mut payload: VaultPayload = serde_json::from_str(json).unwrap();
        assert!(payload.entries[0].icon.is_none());
        let key = [7u8; 32];
        let salt = [8u8; 16];
        let old = encrypt_payload(&payload, &key, &salt).unwrap();
        assert!(decrypt_payload(&old, &key).unwrap().entries[0]
            .icon
            .is_none());
        for mode in ["builtin", "custom", "website", "fallback", "suggested"] {
            payload.entries[0].icon = Some(EntryIcon {
                mode: mode.into(),
                builtin: Some("minecraft".into()),
                data: None,
            });
            let encrypted = encrypt_payload(&payload, &key, &salt).unwrap();
            let restored = decrypt_payload(&encrypted, &key).unwrap();
            assert_eq!(restored.entries[0].icon.as_ref().unwrap().mode, mode);
            assert_eq!(restored.entries[0].notes, "keep");
            assert_eq!(restored.entries[0].password, "test");
        }
    }
    #[test]
    fn favicon_requests_strip_private_path_and_reject_credentials() {
        assert_eq!(
            favicon_url("example.com/account?token=secret#x")
                .unwrap()
                .as_str(),
            "https://example.com/favicon.ico"
        );
        assert!(favicon_url("file:///secret").is_err());
        assert!(favicon_url("https://user:pass@example.com").is_err());
        assert!(favicon_url("https://example.com:8443").is_err());
    }
}

fn validate_header(file: &VaultFile) -> Result<[u8; 16], String> {
    if file.magic != "SVLT"
        || file.version != 1
        || file.kdf != "Argon2id-m65536-t3-p1"
        || file.cipher != "XChaCha20-Poly1305"
    {
        return Err("Unsupported or invalid vault encryption format".into());
    }
    let salt = STANDARD
        .decode(&file.salt_b64)
        .map_err(|_| "Invalid salt encoding")?;
    salt.try_into()
        .map_err(|_| "Invalid vault salt length".into())
}

impl Drop for VaultEntry {
    fn drop(&mut self) {
        self.name.zeroize();
        self.username.zeroize();
        self.password.zeroize();
        self.website.zeroize();
        self.notes.zeroize();
        self.tags.zeroize();
    }
}

impl Drop for EntryIcon {
    fn drop(&mut self) {
        if let Some(data) = &mut self.data {
            data.zeroize();
        }
    }
}

#[cfg(test)]
mod security_tests {
    use super::*;
    #[test]
    fn decrypts_independent_libsodium_fixture() {
        // PyNaCl/libsodium, key 00..1f, nonce 00..17, no AAD; historical v1 envelope.
        let key: [u8; 32] = std::array::from_fn(|i| i as u8);
        let nonce: [u8; 24] = std::array::from_fn(|i| i as u8);
        let file = VaultFile {
            magic: "SVLT".into(),
            version: 1,
            kdf: "Argon2id-m65536-t3-p1".into(),
            cipher: "XChaCha20-Poly1305".into(),
            salt_b64: STANDARD.encode([0u8; 16]),
            nonce_b64: STANDARD.encode(nonce),
            ciphertext_b64: "5eBqEeSg5MtAZhyVli/TRY1rcZLZCrGpfJr80IiY".into(),
        };
        assert!(decrypt_payload(&file, &key).unwrap().entries.is_empty());
    }
    #[test]
    fn argon2id_matches_independent_cryptography_implementation() {
        let salt: Vec<u8> = (0..16).collect();
        let key = derive_key("SecureVault independent test fixture", &salt).unwrap();
        let hex = key.iter().map(|b| format!("{b:02x}")).collect::<String>();
        // Generated independently with Python cryptography's Argon2id implementation.
        assert_eq!(
            hex,
            "04c609f1571bbc6d07cb2fa69efd71bbedd4f00243fd5489ae9132b3e6cc1f2d"
        );
    }
    #[test]
    fn saves_preserve_recovery_copy_and_reject_stale_snapshot() {
        let root = std::env::temp_dir().join(format!("sv-recovery-{}", rand::random::<u64>()));
        private_files::directory(&root).unwrap();
        let path = root.join("vault.svlt");
        let a =
            serde_json::to_vec(&encrypt_payload(&sample(), &[9; 32], &[7; 16]).unwrap()).unwrap();
        let b = serde_json::to_vec(
            &encrypt_payload(&VaultPayload::default(), &[9; 32], &[7; 16]).unwrap(),
        )
        .unwrap();
        private_files::write_new(&path, &a).unwrap();
        preserve_and_replace(&path, &a, &b).unwrap();
        assert_eq!(
            private_files::read(&path.with_extension("svlt.bak")).unwrap(),
            a
        );
        assert!(preserve_and_replace(&path, &a, &a).is_err());
        assert_eq!(private_files::read(&path).unwrap(), b);
        // Both copies remain valid ciphertext under the original key.
        assert_eq!(
            decrypt_payload(&serde_json::from_slice(&a).unwrap(), &[9; 32])
                .unwrap()
                .entries
                .len(),
            1
        );
        assert!(
            decrypt_payload(&serde_json::from_slice(&b).unwrap(), &[9; 32])
                .unwrap()
                .entries
                .is_empty()
        );
        fs::remove_file(&path).unwrap();
        fs::remove_file(path.with_extension("svlt.bak")).unwrap();
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn native_idle_expiry_drops_session_and_releases_lease() {
        let root = std::env::temp_dir().join(format!("sv-idle-{}", rand::random::<u64>()));
        let path = root.join("vault.svlt");
        let lease = lease_profile(&path).unwrap();
        let session = VaultSession::default();
        *session.key.lock().unwrap() = Some(UnlockedVault {
            path: path.clone(),
            _lease: lease,
            key: Zeroizing::new([1; 32]),
            salt: [2; 16],
            disk_hash: [0; 32],
            last_activity: Instant::now() - AUTO_LOCK,
            session_id: 0,
            revision: 0,
        });
        session.start_expiry_worker(clipboard::Clipboard::default());
        let deadline = Instant::now() + Duration::from_secs(4);
        while session.key.lock().unwrap().is_some() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(session.key.lock().unwrap().is_none());
        drop(lease_profile(&path).unwrap());
        drop(session);
        fs::remove_file(root.join("session.lock")).unwrap();
        fs::remove_dir(root).unwrap();
    }
    // Synthetic disposable vault in a unique temp directory.
    fn open_test_session(name: &str) -> (UnlockedVault, PathBuf) {
        let root = std::env::temp_dir().join(format!("sv-{name}-{}", rand::random::<u64>()));
        let path = root.join("vault.svlt");
        let lease = lease_profile(&path).unwrap();
        let bytes = serde_json::to_vec_pretty(
            &encrypt_payload(&sample(), &[9; 32], &[7; 16]).unwrap(),
        )
        .unwrap();
        private_files::write_new(&path, &bytes).unwrap();
        let active = UnlockedVault {
            path,
            _lease: lease,
            key: Zeroizing::new([9; 32]),
            salt: [7; 16],
            disk_hash: fingerprint(&bytes),
            last_activity: Instant::now(),
            session_id: 42,
            revision: 0,
        };
        (active, root)
    }
    #[test]
    fn native_install_refuses_unlocked_session() {
        let (active, root) = open_test_session("updater-lock");
        let path = active.path.clone();
        let before = private_files::read(&path).unwrap();
        let session = VaultSession::default();
        *session.key.lock().unwrap() = Some(active);
        let updates = updater::UpdateState::default();
        // The unlocked guard must reject before looking for a staged package.
        let err = updater::install_staged(&session, &updates).unwrap_err();
        assert!(err.contains("Lock the vault before installing"));
        assert!(session.key.lock().unwrap().is_some());
        assert_eq!(private_files::read(&path).unwrap(), before);
        session.key.lock().unwrap().take();
        let err = updater::install_staged(&session, &updates).unwrap_err();
        assert!(err.contains("Download the update before installing"));
        fs::remove_file(path).unwrap();
        fs::remove_file(root.join("session.lock")).unwrap();
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn saves_must_match_session_and_revision() {
        let (mut active, root) = open_test_session("binding");
        let empty = VaultPayload::default();
        let other_session = commit_save(&mut active, &empty, 41, 0).unwrap_err();
        assert!(other_session.contains("unlock it again"));
        let future = commit_save(&mut active, &empty, 42, 1).unwrap_err();
        assert!(future.contains("changed after this edit started"));
        assert_eq!(active.revision, 0);
        assert_eq!(commit_save(&mut active, &empty, 42, 0).unwrap(), 1);
        // An edit that started from revision 0 is stale now and must not overwrite.
        assert!(commit_save(&mut active, &sample(), 42, 0).is_err());
        assert_eq!(active.revision, 1);
        let on_disk: VaultFile =
            serde_json::from_slice(&private_files::read(&active.path).unwrap()).unwrap();
        assert!(decrypt_payload(&on_disk, &[9; 32]).unwrap().entries.is_empty());
        drop(active);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn failed_save_keeps_revision_and_leaves_tampered_file_alone() {
        let (mut active, root) = open_test_session("failed-save");
        fs::write(&active.path, b"changed outside SecureVault").unwrap();
        assert!(commit_save(&mut active, &sample(), 42, 0).is_err());
        assert_eq!(active.revision, 0);
        assert_eq!(
            fs::read(&active.path).unwrap(),
            b"changed outside SecureVault"
        );
        drop(active);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn idle_expiry_still_clears_key_after_mutex_poisoning() {
        let root = std::env::temp_dir().join(format!("sv-poison-{}", rand::random::<u64>()));
        let path = root.join("vault.svlt");
        let lease = lease_profile(&path).unwrap();
        let session = VaultSession::default();
        *session.key.lock().unwrap() = Some(UnlockedVault {
            path,
            _lease: lease,
            key: Zeroizing::new([1; 32]),
            salt: [2; 16],
            disk_hash: [0; 32],
            last_activity: Instant::now() - AUTO_LOCK,
            session_id: 0,
            revision: 0,
        });
        let shared = session.key.clone();
        let _ = std::thread::spawn(move || {
            let _guard = shared.lock().unwrap();
            panic!("intentional poison for test");
        })
        .join();
        assert!(session.key.is_poisoned());
        session.start_expiry_worker(clipboard::Clipboard::default());
        let deadline = Instant::now() + Duration::from_secs(4);
        while session.key.lock().unwrap_or_else(|p| p.into_inner()).is_some()
            && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(session.key.lock().unwrap_or_else(|p| p.into_inner()).is_none());
        drop(session);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn icon_metadata_is_checked_before_save() {
        let bad: VaultPayload = serde_json::from_str(r#"{"entries":[{"id":"x","name":"n","username":"","password":"","website":"","notes":"","tags":[],"created_at":"","updated_at":"","icon":{"mode":"builtin","builtin":"../evil"}}]}"#).unwrap();
        assert!(validate_payload(&bad).is_err());
        let good: VaultPayload = serde_json::from_str(r#"{"entries":[{"id":"x","name":"n","username":"","password":"","website":"","notes":"","tags":[],"created_at":"","updated_at":"","icon":{"mode":"builtin","builtin":"github"}}]}"#).unwrap();
        assert!(validate_payload(&good).is_ok());
    }
    fn sample() -> VaultPayload {
        serde_json::from_str(r#"{"entries":[{"id":"fixture","name":"Private account","username":"private-user","password":"private-secret","website":"example.test","notes":"private-note","tags":["private-tag"],"created_at":"old","updated_at":"old"}]}"#).unwrap()
    }
    #[test]
    fn wrong_password_and_changed_ciphertext_are_rejected() {
        let salt = [3u8; 16];
        let key = derive_key("correct test passphrase", &salt).unwrap();
        let wrong = derive_key("incorrect test passphrase", &salt).unwrap();
        let mut file = encrypt_payload(&sample(), &key, &salt).unwrap();
        assert!(decrypt_payload(&file, &wrong).is_err());
        let mut bytes = STANDARD.decode(&file.ciphertext_b64).unwrap();
        bytes[0] ^= 1;
        file.ciphertext_b64 = STANDARD.encode(bytes);
        assert!(decrypt_payload(&file, &key).is_err());
    }
    #[test]
    fn each_save_has_a_new_nonce_and_hides_all_entry_fields() {
        let payload = sample();
        let key = [9u8; 32];
        let salt = [4u8; 16];
        let a = encrypt_payload(&payload, &key, &salt).unwrap();
        let b = encrypt_payload(&payload, &key, &salt).unwrap();
        assert_ne!(a.nonce_b64, b.nonce_b64);
        assert_ne!(a.ciphertext_b64, b.ciphertext_b64);
        let disk = serde_json::to_string(&a).unwrap();
        for secret in [
            "private-user",
            "private-secret",
            "private-note",
            "private-tag",
            "example.test",
        ] {
            assert!(!disk.contains(secret));
        }
        assert_eq!(
            decrypt_payload(&a, &key).unwrap().entries[0].password,
            "private-secret"
        );
    }
    #[test]
    fn malformed_header_salt_and_nonce_are_rejected() {
        let key = [9u8; 32];
        let salt = [4u8; 16];
        let mut file = encrypt_payload(&sample(), &key, &salt).unwrap();
        file.kdf = "weak-kdf".into();
        assert!(decrypt_payload(&file, &key).is_err());
        file.kdf = "Argon2id-m65536-t3-p1".into();
        file.salt_b64 = STANDARD.encode([1u8; 8]);
        assert!(decrypt_payload(&file, &key).is_err());
        file.salt_b64 = STANDARD.encode(salt);
        file.nonce_b64 = STANDARD.encode([0u8; 12]);
        assert!(decrypt_payload(&file, &key).is_err());
        assert!(derive_key("test", &[0u8; 8]).is_err());
    }
    #[test]
    fn legacy_v1_ciphertext_remains_readable() {
        // Construct bytes using the original v1 serialization/encryption path.
        let key = [5u8; 32];
        let salt = [6u8; 16];
        let nonce = [7u8; 24];
        let original = serde_json::to_vec(&sample()).unwrap();
        let cipher = XChaCha20Poly1305::new((&key).into());
        let ciphertext = cipher
            .encrypt(XNonce::from_slice(&nonce), original.as_slice())
            .unwrap();
        let file = VaultFile {
            magic: "SVLT".into(),
            version: 1,
            kdf: "Argon2id-m65536-t3-p1".into(),
            cipher: "XChaCha20-Poly1305".into(),
            salt_b64: STANDARD.encode(salt),
            nonce_b64: STANDARD.encode(nonce),
            ciphertext_b64: STANDARD.encode(ciphertext),
        };
        assert_eq!(
            decrypt_payload(&file, &key).unwrap().entries[0].username,
            "private-user"
        );
    }
    #[test]
    fn different_salts_derive_different_keys() {
        let a = derive_key("same test passphrase", &[1u8; 16]).unwrap();
        let b = derive_key("same test passphrase", &[2u8; 16]).unwrap();
        assert_ne!(*a, *b);
    }
}

#[cfg(test)]
mod profile_tests {
    use super::*;
    #[test]
    fn usernames_cannot_escape_profile_directory_or_alias_windows_device_names() {
        let root = PathBuf::from("test-root");
        for bad in [
            "../owner",
            "a/b",
            "a\\b",
            "C:owner",
            "owner.",
            "",
            "aa",
            "wife:stream",
        ] {
            assert!(profile_path(&root, bad).is_err());
        }
        assert_eq!(
            profile_path(&root, " OWNER ").unwrap(),
            root.join("vault.svlt")
        );
        assert_eq!(
            profile_path(&root, "Wife").unwrap(),
            root.join("profiles/user-wife/vault.svlt")
        );
        assert_eq!(
            profile_path(&root, "CON").unwrap(),
            root.join("profiles/user-con/vault.svlt")
        );
        assert_ne!(
            profile_path(&root, "owner").unwrap(),
            profile_path(&root, "wife").unwrap()
        );
    }
    #[test]
    fn profile_lease_excludes_second_session_and_releases_on_drop() {
        let mut random = [0u8; 16];
        SysRng.try_fill_bytes(&mut random).unwrap();
        let id = random
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let root = std::env::temp_dir().join(format!("securevault-test-{id}"));
        let owner = profile_path(&root, "owner").unwrap();
        let wife = profile_path(&root, "wife").unwrap();
        let first = lease_profile(&owner).unwrap();
        assert!(lease_profile(&owner).is_err());
        let second = lease_profile(&wife).unwrap();
        drop(first);
        let reopened = lease_profile(&owner).unwrap();
        drop(reopened);
        drop(second);
        fs::remove_file(root.join("session.lock")).unwrap();
        fs::remove_file(root.join("profiles/user-wife/session.lock")).unwrap();
        fs::remove_dir(root.join("profiles/user-wife")).unwrap();
        fs::remove_dir(root.join("profiles")).unwrap();
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn profile_keys_do_not_unlock_each_others_ciphertext() {
        let a = derive_key("owner test passphrase", &[11u8; 16]).unwrap();
        let b = derive_key("wife test passphrase", &[12u8; 16]).unwrap();
        let encrypted = encrypt_payload(&VaultPayload::default(), &a, &[11u8; 16]).unwrap();
        assert!(decrypt_payload(&encrypted, &b).is_err());
        assert!(decrypt_payload(&encrypted, &a).is_ok());
    }
}
