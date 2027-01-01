// Every command the frontend may invoke. Each gets an allow-<name> permission,
// and capabilities/main.json grants those permissions to the main window only.
// A command missing from this list is refused, even if it is registered in lib.rs.
const COMMANDS: &[&str] = &[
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

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
