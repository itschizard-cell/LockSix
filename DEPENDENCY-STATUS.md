# Dependency status

## Update 2026-12-28 (updater branch, app-updater)

Adding the in-app updater changed the Rust graph. The changes and their checks:

- `tauri-plugin-updater` 2.14.1 is the release that uses the patched `zip` 9.x line. Releases 2.12.0 to 2.13.x use `zip` 4.x, and `cargo-audit` matched six RustSec advisories against that line (RUSTSEC-2026-0367, -0368, -0369, -0429, -0545, -0548). Those advisories describe archive extraction problems (symlinks, permissions, authentication tags).
- The plugin's build-dependency `tauri-plugin` resolves to 2.8.1 by default, which needs `tauri-utils` 2.11, and that conflicts with Tauri 2.12.2. Pinning `tauri-plugin` to 2.7.1 in the lock resolves it. Tauri stays at 2.12.2, glib, gtk and the Linux exceptions are unchanged. Version 2.14.1 is the first with the patched `zip`, so the pin is the only way to take it without a Tauri upgrade. No npm package is added.
- Locked packages go from 466 to 500. Added: tauri-plugin-updater, tauri-plugin, minisign-verify 0.3.2, zip 9.10.1, tar, rustls-platform-verifier, the Windows and macOS platform TLS helpers, and semver. `libc` moves to 0.2.192. `securevault` is at 0.1.2.
- After the change: `cargo-audit --deny warnings` exits 0 with the three reasoned exceptions in `src-tauri/.cargo/audit.toml`. The offline matcher reports 3 Rust matches, which are those exceptions, and 0 npm matches.

Advisory IDs, checked against OSV (`api.osv.dev`) and the CVE records (`raw.githubusercontent.com`, CVEProject cvelistV5). Some historical advisory identifiers did not match these sources, so the mapping below follows OSV:

| Identifier | Where it appears | Alias or source link | Review status | Affected and fixed (as recorded) | Status here |
|---|---|---|---|---|---|
| CVE-2026-95624 | OSV record `CVE-2026-95624`, fetched 2026-12-28 | Alias GHSA-rjc6-5hfg-grp9 | Not stated in the OSV record. GitHub's reviewed flag could not be read (403). | Git commit ranges. Introduced at commit b4abb6c, fixed at 447fa9f. Introduced at 0, fixed at 1308bfa and at 5baf71a. | Plugin 2.14.1 is used. The app does not expose plugin commands to any window. Analysis, not a live test. |
| GHSA-rjc6-5hfg-grp9 | Alias of CVE-2026-95624 | Same record as above | As above | As above | Same as above |
| GHSA-wqjv-7vqv-x3mj | Named in the review request | Not found: OSV returns 404 for the ID, and no OSV record lists it as an alias | Unknown. The GitHub record could not be read. | Unknown | Treated as unverified. Missing from OSV is not proof that it is safe. |
| CVE-2026-95625 | OSV record `CVE-2026-95625`, fetched 2026-12-28 | Alias GHSA-j38x-g3m3-95fr | Not stated in the OSV record. GitHub's reviewed flag could not be read (403). | Git commit ranges. Introduced at e8069af, fixed at 5baf71a. Introduced at 0, fixed at 690dcfd694 and at 5baf71a. | `requireSignedVersion` is on. Our independent verifier test rejects a package signed for the wrong version. The plugin's own version check is not tested here. Analysis, not a live test. |
| GHSA-j38x-g3m3-95fr | Alias of CVE-2026-95625 | Same record as above | As above | As above | Same as above |
| GHSA-p8c6-29q6-cqw7 | Named in the review request | Not found: OSV returns 404 for the ID, and no OSV record lists it as an alias | Unknown. The GitHub record could not be read. | Unknown | Treated as unverified. Missing from OSV is not proof that it is safe. |
| CVE-2026-95626 / GHSA-6vxm-x265-58qf | CSP advisory | CVE: OSV returns 404. GHSA: not in OSV, and the GitHub page returned 403. | Unknown | Per the CNA record, affected from 2.0.0 with no fixed version listed | Not affected by its stated precondition, because `script-src` is `'self'` only. Not verified from a live source. |

The ranges are git commits, not version numbers. This repository does not yet map those commits to tags, and that mapping needs a clone of the upstream repository to confirm. The review did not verify that plugin 2.14.1 contains commit 5baf71a. That is a gap, and it needs the upstream history to close.

Signing checks run here (Linux, disposable keys generated in a scratch directory, outside the repository):

- `npx tauri signer sign --app-version 0.1.2` writes the version into the trusted comment. Without `--app-version` the comment has no version, and `requireSignedVersion` rejects that package.
- The independent check (`scripts/release/verify-artifact.mjs`, Node Ed25519 with BLAKE2b-512) and the Rust `minisign-verify` 0.3.2 from the lock agree on: a good package (accepted), a tampered package (rejected), a wrong expected version (rejected), and a wrong key (rejected).

Plugin source notes, read from the crate source: `download` verifies the signature before it returns bytes, and `install(bytes)` does not verify again. The app keeps the verified bytes in Rust memory and installs only those.

## Update 2026-12-28 (private remediation branch)

Counts come from an offline match against a RustSec snapshot and the OSV npm and crates dumps, all fetched the same day. `cargo-audit` 0.23.0 was also run on the lockfile. npm counts come from `npm audit` against the registry.

| Scope | Before (`main`, fdc4f58) | After (this branch) |
|---|---|---|
| Rust advisory matches, offline (466 locked packages) | 16 | 3 |
| Rust, `cargo-audit` vulnerabilities | not run | 0 |
| Rust, `cargo-audit` yanked locked releases | 5 | 0 |
| npm advisory matches, offline (113 instances) | 11 | 0 |
| npm, `npm audit` (high and critical) | 3 (1 critical, 2 high) | 0 |

Changes, in order:

- Rust patched releases: rustls 0.23.46, rustls-webpki 0.103.16, webpki-roots 1.0.10, serde_json 1.0.157, url 2.5.9, tokio 1.53.3, tao 0.37.2, cookie 0.18.3. Yanked releases replaced: serde 1.0.230, pin-project-lite 0.2.19, field-offset 0.3.8.
- npm: vite 6.4.6, undici 8.14.1 and parse5 8.1.1, all through jsdom or direct devDependencies, with no change to `package.json`.

The three Rust advisories that remain are listed in `.cargo/audit.toml` with reasons. None is in the Windows runtime graph, which was checked with `cargo tree --locked --target x86_64-pc-windows-gnu -e normal`:

- `glib` 0.18.5, RUSTSEC-2024-0429 (unsound). Reached only through gtk 0.18 on Linux. The fix is in glib 0.20, which needs Tauri's GTK3 stack replaced.
- `proc-macro-error` 1.0.4, RUSTSEC-2024-0370 (unmaintained). Build-time, Linux GTK graph only.
- `chrono` 0.4.45, RUSTSEC-2026-0543 (unmaintained). Reached through zxcvbn's default features on Linux. No patched release is named.

Tauri advisories, checked against the OSV record (api.osv.dev) and local OSV dump:

- GHSA-7gmj-67g7-phm9 (CVE-2026-42184, origin confusion, IPC from remote pages): affected range 2.0.0 to before 2.11.1. The lock pins Tauri 2.12.2, outside that range. In addition, the capability file (F-04) grants the vault commands to the main window only.
- GHSA-rjc6-5hfg-grp9 (CVE-2026-95624, updater `allowDowngrades`): applies to the updater plugin. Neither `tauri-plugin-updater` nor the updater is in the lock or the config, so it does not apply.
- GHSA-vw89-89jm-wmqc (CVE-2026-95627, dialog plugin XSS): applies to the dialog plugin. `tauri-plugin-dialog` is not in the lock, so it does not apply.
- GHSA-6vxm-x265-58qf (CVE-2026-95626, XSS): not in OSV, and the GitHub advisory page returned 403. Its CVE record lists 2.0.0 as affected, and no patched Tauri version could be read here. Status: unverified. The app's `script-src` is `'self'` only, which is the CSP mitigation the public summary recommends. Confirm the patched version on the GitHub advisory page before publishing.
OSV lookups by GHSA ID returned "not found" for GHSA-6vxm-x265-58qf and GHSA-vw89-89jm-wmqc. GHSA-rjc6-5hfg-grp9 was found only through its alias CVE-2026-95624.

## Earlier record: 2026-10-08

The section below is the earlier record. Its claims about jsonptr, string_cache and gtk were checked again on 2026-12-28. The current RustSec and OSV data did not reproduce the jsonptr or string_cache findings, and the gtk advisory cited there (RUSTSEC-2024-0415) is not in the current `cargo-audit` output. Treat those rows as unverified.

# Dependency remediation status - 2026-10-08

A password-policy retest was reported as passing; this result was not independently reproduced in that review. This update leaves that policy and the existing vault format/master-password compatibility unchanged.

## Applied

- `rand` 0.8.8 -> **0.10.3**, newer than the scanner's fixed 0.10.2 threshold. The old rand package is removed from Cargo.lock. Cryptographic salts, nonces and replacement filenames use the operating-system `SysRng` API; entropy failure returns an error without falling back to predictable bytes. This API change is necessary for the version upgrade.
- `tauri` 2.12.1 -> **2.12.2**, the available compatible stable patch. The manifest now requires at least that patch. This does not resolve every transitive dependency advisory below.

## Remaining upstream constraints

| Finding | Installed | Scanner recommendation | Evidence / next step |
|---|---|---|---|
| jsonptr | 0.7.1 | 0.8.0 | Tauri build/codegen/utils use json-patch 4.2.0, which requires jsonptr ^0.7.1. Cargo rejects precise 0.8.0. Updating the available stable parent packages does not release this constraint. Needs a compatible upstream json-patch/Tauri update. |
| string_cache | 0.9.0 | 0.11.0 | Tauri-utils/wry -> dom_query 0.28 -> html5ever/markup5ever 0.39 -> web_atoms 0.2.6 requires string_cache ^0.9.0. New web_atoms 0.3 exists, but the parent chain requires 0.2. Cargo rejects precise 0.11.0. Needs compatible updates through the parent chain. |
| gtk Rust bindings | 0.18.2 | GTK4 migration; no patched GTK3 release shown | Tauri 2's Linux UI stack uses the unmaintained GTK3 Rust bindings. This is an upstream maintenance advisory, not evidence of a vault leak. No GTK package is present in the x86_64-pc-windows-msvc build graph. |
| glib Rust bindings | 0.18.5 | 0.22.7 for both reported findings | The GTK3 ecosystem depends on the 0.18 API family. Adding a newer direct glib dependency would leave the old transitive copy. No glib package is present in the Windows build graph. Needs an upstream Linux UI-stack migration. |

Cargo.lock records dependencies for other supported targets too, so Aikido can report Linux packages while scanning this Windows application's source. Absence from the Windows build is an applicability observation, not removal from the repository or proof about a future Linux build. Do not delete lockfile entries or automatically dismiss the findings.

Tauri's official v3 migration page says its v3 release is alpha and advises keeping production apps on 2.x. This patch does not move a password vault onto an alpha framework or substitute unreviewed forks just to remove scanner findings. GTK4 is an API migration, not a rename of the gtk package.

References: [GTK3 Rust bindings](https://github.com/gtk-rs/gtk3-rs), [Tauri v3 alpha guidance](https://v3.tauri.app/start/migrate/from-tauri-2/), [upstream web_atoms/string_cache dependency family](https://github.com/servo/html5ever/blob/main/Cargo.toml).

## Validation

- Cargo resolver dry-runs recorded the incompatible jsonptr/string_cache requirements before edits.
- After updates, `cargo tree --locked --target x86_64-pc-windows-msvc -i rand` shows only rand 0.10.3. Corresponding gtk/glib queries have no entries.
- `cargo test --locked --manifest-path src-tauri/Cargo.toml`: 25 native tests pass, including independent crypto fixtures, legacy v1 compatibility, Windows ACL simulation, recovery-copy preservation, idle lock and attempt throttling.
- `npm test`: all frontend tests pass, including the static/animated Orion choices and profile reset.
- `npm run tauri:build -- --no-bundle`: production frontend and optimized Windows release build pass.

Run a full Aikido scan against the new main commit after publication. Expect rand's old-version finding to clear if the scan uses that commit; the four remaining dependency families above may remain reported. No new Aikido scan was performed for this historical review, and no finding was suppressed.
