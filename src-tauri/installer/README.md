# Windows installer template

Derived from the official Tauri CLI 2.12.1 template (MIT, LICENSE-MIT.txt):
https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.12.1/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi

Changes: default program location is LocalAppData/Programs/SecureVault, separate from the legacy vault folder; remove the app-data deletion checkbox and deletion block; explain preservation in the wizard; leave Launch unchecked. No vault files are installation resources. Keep the application identifier stable for upgrades and preferences. Re-review upstream template differences before upgrading the bundling CLI.
