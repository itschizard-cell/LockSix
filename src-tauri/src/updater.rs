// In-app updates. The frontend never supplies a URL, proxy, header, file path or package bytes.
// Each command works only on the update that the Rust side fetched from the endpoint configured
// in tauri.conf.json. The plugin checks the minisign signature inside download, before it returns
// any bytes, and requireSignedVersion binds the signature to the version the feed announced.
// Install refuses while the vault is unlocked, and it installs only the bytes that download
// verified.
use std::{
    pin::pin,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
};

use futures_util::future::{select, Either};
use std::future::Future;
use serde::Serialize;
use tokio::sync::oneshot;
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};

use super::{clipboard::Clipboard, VaultSession};

// Notes longer than this are cut off before they reach the UI.
const MAX_NOTES_CHARS: usize = 4000;
// The plugin keeps the whole package in memory before it verifies it. A release installer is a few
// megabytes, so this limit leaves plenty of room and still stops a feed from streaming an unbounded
// body. The download is cut off as soon as the limit is passed.
const MAX_PACKAGE_BYTES: u64 = 200 * 1024 * 1024;
const CANCELLED: &str = "The update was cancelled. Nothing was installed.";
const TOO_LARGE: &str = "The update package is larger than the allowed size. Nothing was installed.";

// Holds the sender that cancels the download in progress. Discard and the size limit both use it.
// It is set only while a download runs, so a cancel cannot reach a later download.
type CancelSlot = Arc<Mutex<Option<oneshot::Sender<()>>>>;

/// Runs `work` until it finishes or `cancel` fires. When the cancel fires first, `work` is dropped
/// at this point, and its transfer stops. Returns None for a cancelled run.
pub async fn race_cancel<F: Future>(work: F, cancel: oneshot::Receiver<()>) -> Option<F::Output> {
    match select(pin!(work), cancel).await {
        Either::Left((output, _)) => Some(output),
        Either::Right(_) => None,
    }
}

/// Counts the bytes of a streamed package against a limit. It refuses a package whose declared
/// length is over the limit before the body arrives, and one whose running total goes over it.
pub struct SizeGate {
    limit: u64,
    received: u64,
}

impl SizeGate {
    pub fn new(limit: u64) -> Self {
        Self { limit, received: 0 }
    }

    /// Returns false when the chunk must not be accepted. A total exactly at the limit is allowed.
    pub fn accept(&mut self, length: usize, declared_total: Option<u64>) -> bool {
        if declared_total.is_some_and(|total| total > self.limit) {
            return false;
        }
        self.received = self.received.saturating_add(length as u64);
        self.received <= self.limit
    }
}

fn request_cancel(cancel: &CancelSlot) {
    if let Some(sender) = cancel.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take() {
        let _ = sender.send(());
    }
}

#[derive(Default)]
pub struct UpdateState {
    // Only one check, download or install runs at a time. A second click gets an error.
    busy: AtomicBool,
    // Bumped by discard. A download that finishes under an older number throws its bytes away.
    generation: AtomicU64,
    slot: Mutex<Option<Staged>>,
    cancel: CancelSlot,
}

struct Staged {
    update: Update,
    // Filled only after the plugin verified the signature during download.
    verified: Option<Vec<u8>>,
}

struct BusyGuard<'a>(&'a AtomicBool);

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn claim(busy: &AtomicBool) -> Result<BusyGuard<'_>, String> {
    busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .map_err(|_| "Another update step is already running.".to_string())?;
    Ok(BusyGuard(busy))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Available {
    pub version: String,
    pub notes: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub current_version: String,
    pub available: Option<Available>,
}

#[derive(Serialize)]
#[serde(tag = "event", content = "data", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Progress {
    Started { content_length: Option<u64> },
    Chunk { length: usize, downloaded: u64 },
    Finished,
}

// Accepts only plain MAJOR.MINOR.PATCH. Pre-release and build metadata are refused so that the
// version a user sees is exactly the one the signature was made for.
pub fn plain_version(text: &str) -> Result<semver::Version, String> {
    let parsed = semver::Version::parse(text).map_err(|_| "The update feed sent an invalid version.".to_string())?;
    if !parsed.pre.is_empty() || !parsed.build.is_empty() {
        return Err("The update feed sent a pre-release version, which this build does not install.".into());
    }
    Ok(parsed)
}

// Strictly newer only. Equal and older versions are downgrades, and they are refused.
pub fn is_upgrade(installed: &semver::Version, offered: &semver::Version) -> bool {
    offered > installed
}

pub fn limit_notes(text: &str) -> String {
    text.chars().take(MAX_NOTES_CHARS).collect()
}

// Turns a plugin error into a message that says what happened and what was left alone. The
// variants are matched directly, not the message text, so a wording change in the plugin
// cannot change the classification silently.
pub fn user_message(err: &UpdaterError) -> String {
    match err {
        UpdaterError::Minisign(_) | UpdaterError::Base64(_) => {
            "The update was rejected because its signature did not verify. Nothing was installed.".into()
        }
        UpdaterError::SignedVersionMismatch { .. } | UpdaterError::MissingSignedVersion => {
            "The update was rejected because its signature does not match the version the feed announced. Nothing was installed.".into()
        }
        UpdaterError::Network(_) | UpdaterError::Reqwest(_) => {
            "Could not reach the update feed. LockSix works offline, so try again when you are connected.".into()
        }
        UpdaterError::ReleaseNotFound | UpdaterError::Serialization(_) | UpdaterError::UrlParse(_) => {
            "The update feed returned an invalid manifest. Nothing was installed.".into()
        }
        UpdaterError::TargetNotFound(_) | UpdaterError::TargetsNotFound(_) => {
            "The update feed has no Windows x64 build for this version.".into()
        }
        UpdaterError::EmptyEndpoints | UpdaterError::InsecureTransportProtocol => {
            "This build's update feed address is not a valid HTTPS address. Updates are disabled.".into()
        }
        other => format!("Update failed: {other}. Nothing was installed."),
    }
}

const UPDATE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);

fn build_updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    // The hook runs on the plugin's install path just before the installer starts. It drops the
    // vault key and clears the clipboard, so the vault is locked even if the UI did not do it.
    let handle = app.clone();
    app.updater_builder()
        // Bounds a stalled connection, so a hung check or download cannot hold the busy flag
        // forever. Without it, the vault could stay locked until the app restarts.
        .timeout(UPDATE_TIMEOUT)
        .on_before_exit(move || {
            if let Some(session) = handle.try_state::<VaultSession>() {
                let mut guard = session.key.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.take();
            }
            if let Some(clipboard) = handle.try_state::<Clipboard>() {
                let _ = clipboard.clear(false);
            }
        })
        .build()
        .map_err(|err| user_message(&err))
}

#[tauri::command]
pub async fn updater_check(app: AppHandle, state: State<'_, UpdateState>) -> Result<CheckResult, String> {
    let _busy = claim(&state.busy)?;
    let installed = app.package_info().version.clone();
    let updater = build_updater(&app)?;
    let found = updater.check().await.map_err(|err| user_message(&err))?;

    let mut slot = state.slot.lock().map_err(|_| "Update state is unavailable.")?;
    *slot = None;
    let available = match found {
        None => None,
        Some(update) => {
            // The signature protects integrity, but the feature requires HTTPS. The plugin only
            // logs a warning for other schemes, so the app refuses the offer here.
            if update.download_url.scheme() != "https" {
                return Err("The update feed offered a package over a non-HTTPS address. Nothing was downloaded.".into());
            }
            let offered = plain_version(&update.version)?;
            if !is_upgrade(&installed, &offered) {
                return Err(format!(
                    "The update feed offered version {offered}, which is not newer than the installed {installed}. Nothing was downloaded."
                ));
            }
            let info = Available {
                version: offered.to_string(),
                notes: limit_notes(update.body.as_deref().unwrap_or("")),
            };
            *slot = Some(Staged { update, verified: None });
            Some(info)
        }
    };
    Ok(CheckResult { current_version: installed.to_string(), available })
}

#[tauri::command]
pub async fn updater_download(on_event: Channel<Progress>, state: State<'_, UpdateState>) -> Result<(), String> {
    let _busy = claim(&state.busy)?;
    let started_at = state.generation.load(Ordering::Acquire);
    // The staged update is taken and the cancel sender is installed under the same lock. A discard
    // either runs before this block, and the download never starts, or it runs after, and it
    // finds the sender and cancels the transfer.
    let (staged, cancel_rx) = {
        let mut slot = state.slot.lock().map_err(|_| "Update state is unavailable.")?;
        let staged = slot.take().ok_or("Check for an update before downloading it.")?;
        let (sender, receiver) = oneshot::channel::<()>();
        *state.cancel.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(sender);
        (staged, receiver)
    };

    let oversized = AtomicBool::new(false);
    let mut gate = SizeGate::new(MAX_PACKAGE_BYTES);
    let mut downloaded: u64 = 0;
    let mut first = true;
    let cancel = state.cancel.clone();
    let download = staged.update.download(
        |length, total| {
            if first {
                first = false;
                let _ = on_event.send(Progress::Started { content_length: total });
            }
            if !gate.accept(length, total) {
                oversized.store(true, Ordering::Release);
                request_cancel(&cancel);
                return;
            }
            downloaded += length as u64;
            let _ = on_event.send(Progress::Chunk { length, downloaded });
        },
        || {
            let _ = on_event.send(Progress::Finished);
        },
    );

    // Dropping the download future stops the transfer. The plugin's verification runs inside
    // download, so a cancelled download never reaches the verified-bytes step.
    let outcome = match race_cancel(download, cancel_rx).await {
        Some(result) => result.map_err(|err| user_message(&err)),
        None if oversized.load(Ordering::Acquire) => Err(TOO_LARGE.to_string()),
        None => Err(CANCELLED.to_string()),
    };
    // The download is over, so later discards have nothing to cancel.
    state.cancel.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take();

    let bytes = outcome?;
    let mut slot = state.slot.lock().map_err(|_| "Update state is unavailable.")?;
    if state.generation.load(Ordering::Acquire) != started_at {
        return Err(CANCELLED.into());
    }
    *slot = Some(Staged { update: staged.update, verified: Some(bytes) });
    Ok(())
}

#[tauri::command]
pub fn updater_install(session: State<VaultSession>, state: State<UpdateState>) -> Result<(), String> {
    install_staged(session.inner(), state.inner())
}

// Same native path used by the IPC command and regression test; no test-only IPC exposure.
pub(super) fn install_staged(session: &VaultSession, state: &UpdateState) -> Result<(), String> {
    let _busy = claim(&state.busy)?;
    // The native side decides whether the vault is locked. The frontend's own state is not trusted.
    let unlocked = session
        .key
        .lock()
        .map_err(|_| "Session state is unavailable.")?
        .is_some();
    if unlocked {
        return Err("Lock the vault before installing an update. Nothing was installed.".into());
    }
    let staged = state
        .slot
        .lock()
        .map_err(|_| "Update state is unavailable.")?
        .take()
        .ok_or("Download the update before installing it.")?;
    // These bytes were checked by the plugin's download step. They stay in Rust memory, and the
    // frontend cannot pass its own bytes, a path or a URL to this command.
    let bytes = staged.verified.ok_or("Download the update before installing it.")?;
    staged.update.install(&bytes).map_err(|err| user_message(&err))?;
    // The plugin exits the process after it starts the installer, so this line is not reached.
    Ok(())
}

#[tauri::command]
pub fn updater_discard(state: State<UpdateState>) -> Result<(), String> {
    state.generation.fetch_add(1, Ordering::AcqRel);
    *state.slot.lock().map_err(|_| "Update state is unavailable.")? = None;
    // Stops a download that is running. It has no effect when nothing is downloading.
    request_cancel(&state.cancel);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(text: &str) -> semver::Version {
        semver::Version::parse(text).unwrap()
    }

    #[test]
    fn only_strictly_newer_versions_are_upgrades() {
        assert!(is_upgrade(&v("0.1.2"), &v("0.1.3")));
        assert!(!is_upgrade(&v("0.1.2"), &v("0.1.2")), "same version is not an upgrade");
        assert!(!is_upgrade(&v("0.1.2"), &v("0.1.1")), "older version is a downgrade");
        assert!(!is_upgrade(&v("0.1.2"), &v("0.0.9")));
    }

    #[test]
    fn plain_versions_only() {
        assert!(plain_version("0.1.3").is_ok());
        assert!(plain_version("1.2").is_err(), "incomplete version");
        assert!(plain_version("0.1.3-beta.1").is_err(), "pre-release");
        assert!(plain_version("0.1.3+build7").is_err(), "build metadata");
        assert!(plain_version("v0.1.3").is_err(), "prefixed version");
        assert!(plain_version("").is_err());
    }

    #[test]
    fn notes_are_capped() {
        let long = "a".repeat(MAX_NOTES_CHARS + 50);
        assert_eq!(limit_notes(&long).chars().count(), MAX_NOTES_CHARS);
        assert_eq!(limit_notes("short"), "short");
    }

    #[test]
    fn failure_messages_do_not_claim_installation() {
        let offline = user_message(&UpdaterError::Network("dns failed".into()));
        assert!(offline.contains("works offline"));
        let sig = user_message(&UpdaterError::MissingSignedVersion);
        assert!(sig.contains("signature") && sig.contains("Nothing was installed"));
        let mismatch = user_message(&UpdaterError::SignedVersionMismatch {
            signed: "0.1.3".into(),
            announced: "0.1.4".into(),
        });
        assert!(mismatch.contains("does not match"));
        assert!(user_message(&UpdaterError::EmptyEndpoints).contains("not a valid HTTPS"));
        for message in [offline, sig, mismatch] {
            assert!(!message.to_lowercase().contains("installed successfully"));
        }
    }

    struct DropFlag(Arc<std::sync::atomic::AtomicBool>);
    impl Drop for DropFlag {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    #[test]
    fn cancel_drops_a_pending_download_without_completing_it() {
        use futures_util::FutureExt;
        let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let guard = DropFlag(dropped.clone());
        let work = async move {
            let _keep = &guard;
            std::future::pending::<Result<Vec<u8>, String>>().await
        };
        let (sender, receiver) = oneshot::channel::<()>();
        sender.send(()).unwrap();
        let outcome = race_cancel(work, receiver).now_or_never();
        assert!(matches!(outcome, Some(None)), "a cancelled download returns None");
        assert!(dropped.load(Ordering::SeqCst), "the pending transfer must be dropped on cancel");
    }

    #[test]
    fn a_finished_download_is_returned_and_not_cancelled() {
        use futures_util::FutureExt;
        let (_keep_sender, receiver) = oneshot::channel::<()>();
        let outcome = race_cancel(std::future::ready(Ok::<Vec<u8>, String>(vec![1, 2])), receiver).now_or_never();
        assert!(matches!(outcome, Some(Some(Ok(ref bytes))) if bytes == &vec![1, 2]));
    }

    #[test]
    fn size_gate_counts_the_running_total() {
        let mut gate = SizeGate::new(10);
        assert!(gate.accept(4, Some(10)));
        assert!(gate.accept(6, Some(10)), "a total exactly at the limit is allowed");
        assert!(!gate.accept(1, Some(10)), "the running total is now over the limit");
    }

    #[test]
    fn size_gate_refuses_a_declared_length_over_the_limit_before_any_body() {
        let mut gate = SizeGate::new(10);
        assert!(!gate.accept(1, Some(11)));
        let mut unknown = SizeGate::new(10);
        assert!(unknown.accept(10, None), "an unknown length is judged by the running total only");
        assert!(!unknown.accept(1, None));
    }

    #[test]
    fn production_limit_is_200_mib() {
        assert_eq!(MAX_PACKAGE_BYTES, 200 * 1024 * 1024);
    }
}
