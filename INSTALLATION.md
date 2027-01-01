# SecureVault 0.1.2 for Windows

## Install and share

For authorized testing, share only `SecureVault_0.1.2_x64-setup.exe` after verifying the intended build and asset distribution rights. Do not distribute an unsigned development build as a production release. It contains the application and its original geometric application icon, not decorative theme art, service logos, the developer's vault, profiles, passwords, CSV exports, or saved appearance preferences. Recipients create their own local profile and master password. This build has no password synchronization or remote account service.

Close SecureVault before installing or upgrading. Run the setup wizard from the Windows account that will use the vault, and retain the default program location:

- Program: `%LOCALAPPDATA%\Programs\SecureVault`
- Encrypted vaults: `%LOCALAPPDATA%\SecureVault`
- WebView and preferences: `%LOCALAPPDATA%\com.thomas.securevault`

Keep any custom installation folder separate from both data folders. Do not choose an existing vault folder. The installer is for Windows x64; other architectures have not been validated. WebView2 is checked during setup. When it is missing, the setup downloads Microsoft's bootstrapper and runs it only if Windows reports a valid Microsoft Corporation signature. Otherwise the install stops. That path needs internet access. Recipients do not need Node.js, Rust, or the source project.

The setup and application are unsigned. Windows may identify an unknown publisher or display a reputation warning. Code signing and a clean-PC acceptance test remain release work; do not disable Windows security protections. This is a limited-testing build of a password-manager prototype, not an independently audited production release.

## Upgrading to 0.1.2

Installations of 0.1.1 have no updater, so they cannot update themselves to 0.1.2. Run `SecureVault_0.1.2_x64-setup.exe` once, the same way as a fresh install. It keeps your encrypted vaults, backups, profiles, preferences and folder locations. Enter nothing new.

From 0.1.2 on, a release build configured with a trusted updater key and HTTPS feed can use **About and updates** and press **Check for updates**. If a newer version is listed, press **Install version X**, then **Confirm and install**. The vault locks, the signed installer downloads and is checked, and LockSix closes to run it. Reopen the app and unlock your vault as before. A check needs an internet connection. If you are offline, SecureVault keeps working and the update check reports that it could not reach the update feed.

## Uninstall and reinstall

Use **Windows Settings > Apps > Installed apps > SecureVault > Uninstall**. The uninstaller removes program files and shortcuts, preserving encrypted vaults and preferences. There is no delete-data checkbox. Reinstallation with the same Windows account and application identifier should reuse those files. Keep the original profile username and master password; there is no password recovery bypass.

Uninstalling is not secure erasure. Deliberately deleting retained vaults is a separate action and requires a verified backup if the data is still needed. Separate Windows accounts have separate storage. A local profile name is not a substitute for Windows account isolation.

## Compatibility and recovery

This installer does not migrate, reset, or re-encrypt existing vaults. The v1 XChaCha20-Poly1305 / Argon2id format and existing master passwords are unchanged. A previous encrypted version is retained by the application's existing save logic as `.svlt.bak`.

If an existing installation reports an ownership error, stop and preserve the data. Do not delete the vault directory or recursively reset permissions. Review the specific owner/ACL with a verified backup and explicit approval before repair. See `SECURITY.md` and `INSTALLER-VALIDATION.md` for boundaries and test evidence.

## Build

From the project directory, run `npm ci`, then `npm run tauri:build -- --bundles nsis` in the configured Windows development environment. The output is `src-tauri/target/release/bundle/nsis/SecureVault_0.1.2_x64-setup.exe`. A build made this way has an unconfigured updater key/feed placeholder and does not produce a signed production updater package. Release builds are described in [RELEASE.md](RELEASE.md). The custom installer template is pinned to Tauri CLI 2.12.1 and must be reviewed when updating the bundler.
