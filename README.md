# LockSix

[![CI](https://github.com/itschizard-cell/LockSix/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/itschizard-cell/LockSix/actions/workflows/ci.yml)
[![Windows updater test (test only)](https://github.com/itschizard-cell/LockSix/actions/workflows/e2e-windows-update.yml/badge.svg?branch=main)](https://github.com/itschizard-cell/LockSix/actions/workflows/e2e-windows-update.yml)

A local-first Windows desktop password-vault prototype built with Rust, Tauri 2 and TypeScript. Credentials are encrypted locally; there is no cloud account or synchronization service.

**Source-only development preview, version 0.1.2 (development)** · [MIT license](LICENSE). The default source build does not include a configured production update feed.

## Highlights

- **Local encryption:** Argon2id key derivation and XChaCha20-Poly1305 authenticated encryption.
- **Credential management:** Independent local vault profiles, search, password generation, editing and Chrome CSV import.
- **Desktop security controls:** Revision-bound writes, encrypted rolling backups, idle auto-lock, Windows permission checks and expiring clipboard copies.
- **Signed updater:** Manual update checks, signature and version verification, and a tested application restart after installation.

## Verified Windows test results

On January 1, 2027, the public source snapshot at [`904a17c`](https://github.com/itschizard-cell/LockSix/commit/904a17c29c1412b90886be133891dd75609c9d2a) passed:

| Check | Result |
| --- | --- |
| [Continuous integration](https://github.com/itschizard-cell/LockSix/actions/runs/53203204807) | **5/5 jobs passed**, including frontend and Rust tests, dependency gates and NSIS installer lifecycle. |
| [Windows Rust tests](https://github.com/itschizard-cell/LockSix/actions/runs/53203204807/job/164754851222) | **43 passed**, 0 failed. |
| [Windows in-app update acceptance test](https://github.com/itschizard-cell/LockSix/actions/runs/53203204798/job/164754851498) | **28 passed**, 0 failed. A signed test upgrade from 0.1.2 to 0.1.3 reopened a synthetic vault and preserved both the encrypted vault and its backup byte-for-byte. |

The update test used a disposable signing key and a local test feed, not production signing or real credentials. These are scoped regression and acceptance tests, not an independent security audit. See [validation evidence and remaining checks](SECURITY-VALIDATION.md).

> **Compatibility:** Formerly developed under the internal name SecureVault. LockSix is the visible application name; the Windows installation identity, executable filename, vault data paths, local preference keys and format remain unchanged for compatibility. Windows installer and build output may still use the SecureVault name.

## Documentation

| Start here | Purpose |
| --- | --- |
| [Installation](INSTALLATION.md) | Windows setup, upgrade, uninstall and data locations |
| [Developer guide](DEVELOPMENT.md) | Build, project map, vault lifecycle, IPC and testing |
| [Security model](SECURITY.md) | Cryptography, trust boundaries, privacy and known limitations |
| [Validation evidence](SECURITY-VALIDATION.md) | Historical test results with exact scope and outstanding checks |
| [Windows runbook](tests/windows/README.md) | Reproducible synthetic-data acceptance checks |
| [Release process](RELEASE.md) | Test and production signing, distribution requirements |
| [Asset licensing](LICENSE-ASSETS.md) | Source license and artwork removal |

## Current security model

- Master password is never stored.

- Argon2id derives a 256-bit key from the master password.

- Vault payloads are encrypted with XChaCha20-Poly1305 authenticated encryption.

- A fresh 192-bit nonce is generated on every save.

- The `owner` vault is stored under the current user's local application data directory as `SecureVault/vault.svlt`. Other profiles are stored under `SecureVault/profiles/user-<name>/vault.svlt`.

- The in-memory key is zeroized on manual/automatic lock.

- The vault locks automatically after 15 minutes without activity. The native side enforces this independently of the webview.

- Vault writes use a temporary file followed by rename.

## Important status

This is an early development build, not an audited commercial password manager and not a certified compliance product. Do not treat the prototype as production-ready for critical credentials until the crypto/storage implementation and platform behavior have been reviewed and tested.

## Development requirements on Windows

Install:

1. Node.js LTS

2. Rust using rustup

3. Microsoft C++ Build Tools / Visual Studio Build Tools with the Desktop development with C++ workload

4. WebView2 Runtime (normally already present on Windows 10/11)

Then from the project folder:

```powershell

npm ci

npm run tauri:dev

```

To build an installer / executable:

```powershell

npm run tauri:build

```

Tauri will place built bundles under `src-tauri/target/release/bundle/`.

## Future work and release gates

- Cross-platform protected clipboard support (Windows implemented)

- Vault backup/import/export

- Further Windows crash/recovery and power-loss testing of the existing temporary-file and rolling-backup approach

- Memory handling review for plaintext secrets in the webview

- Password history

- Audit log with privacy-safe event metadata

- Password-health analysis

- Optional Windows Hello / DPAPI assisted unlock

- Signed Windows installer

- Independent review of the documented threat model and security boundaries

- Server sync only after the local vault is stable

## Entry icons

Use Change Icon on an entry, or the icon section in Add/Edit. The plain build shows initials by default; legacy built-in logo entries also show initials without changing the vault record. You may still upload PNG/JPEG/WebP or explicitly fetch a website icon for your own encrypted vault. Uploads and fetched images are resized to 96×96 PNG and saved inside the encrypted vault, not a plaintext cache. Cancel discards unsaved icon changes. No website requests occur on startup or unlock.

Fetch uses the public site's HTTPS /favicon.ico endpoint without credentials, URL paths, query strings, cookies, proxies, or redirects. Sites that only expose icons elsewhere require a custom upload. Inputs are limited to 2 MB; custom image dimensions are limited to 4096×4096.

No service logo artwork is bundled in this build. Previously stored custom and website images are not removed.

The application icon source is app-icon.svg. Windows builds include that icon.

## Copy and Chrome import

Copy buttons send the selected username or password to the Windows clipboard; the app expires its clipboard item after 30 seconds and clears it on manual or inactivity lock. Newer clipboard content is preserved. Reveal remains separate. For Chrome import, export passwords from Google Password Manager → Settings → Export passwords, then choose Import Chrome CSV in LockSix. Review the preview and confirm. Exact URL/username/password duplicates are skipped. The import preserves passwords and notes and never writes another plaintext copy of the CSV. Chrome passkeys, payment details, and addresses are not part of password CSV exports. Remove the plaintext export after successful import.

## Appearance

The first portfolio build offers only plain light and dark color palettes. Decorative themes and bundled service artwork have been removed. Legacy appearance data is left untouched on the device, and unsupported old selections fall back to light. New appearance choices are stored separately in plaintext localStorage; do not store credentials in preferences.

## Local profiles

The existing vault is now accessed with username `owner` and its existing master password. No vault migration or password change is performed. Other usernames create separate encrypted vaults under `SecureVault/profiles/user-<username>/vault.svlt`. Usernames are case-insensitive ASCII letters, numbers, underscores and hyphens (3–32 characters). Each profile needs its own master password. The unlocked native session binds save operations to its profile path. A held OS file lock prevents another process unlocking the same profile simultaneously; different profiles may be open separately.

These are local vault profiles, not hosted accounts or Windows user accounts. Another user with access to the same OS account can still access local files, and encryption does not protect a compromised unlocked device. Vault storage now receives ownership and permission checks; this does not isolate profiles from other people using the same Windows account.

Validation includes Rust profile-path isolation and session-lock tests, encryption compatibility tests, and frontend CSV/icon/theme preference tests. A hosted MFA service, browser encryption client, and independent security review are not yet implemented.

## Rendering hardening

Rendering no longer assigns dynamic strings to innerHTML, outerHTML or document.write. The local dom.ts helper parses only developer-authored template literals and inserts substitutions afterward as DOM nodes/text or restricted non-executable attributes. Labels and icon nodes are constructed through DOM APIs. Regression tests cover hostile credential text, forbidden dynamic URL/event attributes, legacy appearance data preservation, profile preference isolation, and login/edit/reveal/hide/lock flows.

Deletion now changes frontend state only after encrypted persistence succeeds. A simulated disk-failure test confirms that a failed deletion keeps the visible entry and re-enables the button.

Run `npm test` for frontend regression tests. Dependency audits and code scanning are complementary checks, not an independent audit. Remaining work includes frontend secret isolation, ongoing dependency maintenance, and a separate design for any future hosted authentication/MFA/encrypted-sync features.

## Desktop security update - 2026-10-08

- Existing master passwords, username `owner`, paths and v1 encrypted format remain compatible. Encryption is **XChaCha20-Poly1305**, not AES-256-GCM; derivation remains Argon2id (64 MiB, three passes, one lane, 32 bytes). No automatic re-encryption or password change occurs.
- New profiles require 15+ characters, at most 256 UTF-8 bytes, and local zxcvbn screening (score 4 and at least 10^14 estimated guesses), enforced in Rust before derivation. This is an estimate, not a guarantee. Existing weak passwords are not automatically strengthened.
- New Windows vault directories/files receive protected current-user-only NTFS permissions. Existing directories are checked for current-user ownership and suitable permissions without changing their ACLs. SYSTEM/Administrators access is allowed on existing directories; grants to other identities are refused. Existing vault/lease files are hardened individually after ownership/link checks. WebView2 directories are never repaired, reset, or recursively modified.
- Unsuitable ownership/permissions cause an error without taking ownership or deleting the vault. Run as the original Windows user without elevation. See SECURITY.md before attempting recovery.
- Saves reject ciphertext changed since unlock/last save, authenticate the old file, and retain its previous encrypted version as `vault.svlt.bak`. Temporary replacements are private before writing. Files exceeding 64 MiB are refused. The rolling backup does not replace independent backups.
- Native idle locking releases the key and profile lease after 15 minutes independently of WebView timers. The UI removes visible secrets, checks native status and guards against delayed responses from previous sessions.
- Attempt delays increase from 1 to 60 seconds and persist across app restarts. Successful unlock resets them. This controls local app attempts, not offline cracking or same-user malware.
- Windows Copy expires its owned clipboard item after 30 seconds, clears it on lock, requests exclusion from Windows history/cloud upload, and preserves newer copies. Busy cleanup retries while running; normal exit also attempts cleanup. Forced termination, third-party collectors, and manual copies outside Copy buttons remain limitations. Protected Copy is Windows-only.
- Windows tests evaluate real NTFS descriptors using Windows Authz for the current SID and a synthetic distinct SID. They do not replace a real second-account sign-in test. Unix permission code is not runtime-tested here.

See SECURITY-VALIDATION.md for test evidence and limitations. This remains a local desktop vault. Hosted browser access, separate server sign-in/MFA, and encrypted synchronization are not implemented.

## Security hardening (December 2026)

The changes below address findings from a source review of commit `fdc4f58` and are included in the updater-era source. See [SECURITY.md](SECURITY.md) for the boundaries and [SECURITY-VALIDATION.md](SECURITY-VALIDATION.md) for scoped results. Source review and automated tests are not an independent audit.

- Saves are bound to the native session and to a revision number. A save from an old edit, a locked session, or another profile is refused before anything is written. Vault edits go through one queue, and Save, Cancel, Delete and Import are disabled while a change is pending.
- The Tauri IPC commands are granted to the main window only, through `src-tauri/capabilities/main.json`.
- The WebView2 bootstrapper is checked for a valid Microsoft Authenticode signature before the installer runs it. Any other result stops the install.
- On Windows, WebView2 password autosave and general autofill are turned off. Vault commands refuse to run until that is confirmed.
- Website icon fetches check every resolved address against a list of non-public ranges.
- Vite binds to 127.0.0.1. The npm and Rust packages listed in the audit were moved to patched releases.

## Dependency updates

The reviewed dependency update moves rand to 0.10.3 and Tauri to 2.12.2. See [DEPENDENCY-STATUS.md](DEPENDENCY-STATUS.md) for dated advisory triage and [.cargo/audit.toml](.cargo/audit.toml) for scoped exceptions. Reassess the exact locked dependency graph when upgrading.

## Windows setup installer

Version 0.1.1 added a per-user Windows setup wizard and an uninstaller that preserves vaults and preferences. See [installation instructions](INSTALLATION.md) and [verified results and limitations](INSTALLER-VALIDATION.md). Share the setup executable, not your data folder.

## In-app updates (0.1.2)

Version 0.1.2 is the first build with an in-app updater. Open **Settings** in the vault, or **About and updates** on the sign-in screen, and press **Check for updates**. A check happens only when you press the button. The app never downloads or installs anything without a second confirmation.

- Updates are signed with a Tauri updater key. The app checks the signature before it installs anything, and it refuses a package that is unsigned, altered, signed for a different version, or older than the installed version.
- Install locks the vault, waits for pending saves, downloads the package, and closes SecureVault to run the installer. Your vaults, backups, profiles and preferences are not deleted, reset or re-encrypted.
- Updates use a configured HTTPS feed without a GitHub login or token. Checking sends app version and platform information; the feed host also observes ordinary connection metadata. The default unconfigured development build cannot fetch real updates. SecureVault otherwise works offline.
- Existing 0.1.1 installations have no updater. Install 0.1.2 once by hand. See [INSTALLATION.md](INSTALLATION.md).

Automated Windows validation passed: 43 native tests and all 28 disposable-key end-to-end updater checks. The signed 0.1.2 to 0.1.3 test update preserved both the synthetic encrypted vault and its rolling backup byte-for-byte. The native lock guard was separately tested. See [validation evidence](SECURITY-VALIDATION.md). No production release is implied.

The release process and the signing keys are described in [RELEASE.md](RELEASE.md). The security boundaries are in [SECURITY.md](SECURITY.md#in-app-updates). The Windows test runbook is [tests/windows/README.md](tests/windows/README.md).
