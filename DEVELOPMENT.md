# Developer guide

LockSix is a Windows-first local password-vault prototype. The TypeScript interface renders in Tauri's WebView2 window; Rust owns encryption, storage and native security checks. Start with the [README](README.md) and [security model](SECURITY.md).

## Development on Windows

Install Node.js 22 (the CI version), stable Rust using rustup, Visual Studio C++ Build Tools with the Desktop development with C++ workload, and WebView2 Runtime. Open a PowerShell terminal at the repository root.

```powershell
npm ci
npm run tauri:dev
```

Vite's development server binds to loopback. The desktop window is required for native commands; a standalone browser preview cannot unlock a local vault.

Run the frontend and native tests:

```powershell
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
node scripts/check-versions.mjs
```

Build an unsigned Windows test installer:

```powershell
npm run tauri:build -- --bundles nsis
```

Find the setup executable under `src-tauri/target/release/bundle/nsis/`. A source build has placeholder updater configuration, not a trusted production feed. Do not give an unsigned test build to users as a production release. See [installation](INSTALLATION.md), [release signing](RELEASE.md) and [asset licensing](LICENSE-ASSETS.md).

## Project map

| Location | Responsibility |
| --- | --- |
| `index.html`, `src/main.ts` | Vite entry point; local IPC, locked/unlocked views, entry editor and activity coordination |
| `src/dom.ts` | Literal-template rendering with safe text/node substitutions and restricted attributes |
| `src/vault-store.ts` | Serial save queue, committed payload, session ID and revision |
| `src/import.ts`, `src/icons.ts`, `src/themes.ts` | Bounded Chrome CSV parsing, plain initial/local icon selection and appearance preferences |
| `src/about.ts`, `src/updater-core.ts` | Update panel and testable frontend update state machine |
| `src-tauri/src/lib.rs` | Native commands, profile paths, encrypted format, lease, session checks and persistence |
| `src-tauri/src/private_files.rs` | File ownership/type/link checks and private file operations |
| `src-tauri/src/password_policy.rs`, `src-tauri/src/throttle.rs` | New-password policy and local unlock-attempt delays |
| `src-tauri/src/clipboard.rs` | Windows clipboard ownership and expiry |
| `src-tauri/src/updater.rs` | Configured HTTPS update check, version/signature checks, cancel/size limits and installation |
| `src-tauri/tauri.conf.json`, `src-tauri/capabilities/main.json`, `src-tauri/build.rs` | Tauri configuration, CSP, window capability and command manifest |
| `src-tauri/installer/installer.nsi`, `scripts/release/` | Per-user installer, version checks, signing and manifest verification |
| `tests/`, `.github/workflows/` | Unit/regression tests, Windows acceptance and isolated updater workflows |

## Vault lifecycle

1. **Create or unlock:** the main window invokes `create_vault` or `unlock_vault` with a local profile name and master password. Rust validates the profile path, checks the vault's storage permissions and acquires a per-profile lease. New vaults use a random salt. Existing vaults are authenticated before any decrypted entries are returned to the UI.
2. **Edit and save:** `VaultStore` queues mutations. The native `save_vault` checks the active session ID, base revision, original file hash, header and authentication before encrypting a new payload with a fresh nonce. It retains the previous encrypted file as a rolling backup and advances the revision after replacement. A rejected save is not a successful UI commit.
3. **Lock:** idle expiry and manual lock drop the native session key and profile lease, clear protected clipboard data where possible, and reset the UI. A session-generation check prevents a late IPC result from restoring stale UI state.
4. **Update:** the UI requests a check, displays the version and asks for confirmation. The native updater uses the configured endpoint, verifies a strictly newer signed package, enforces the package limit, and refuses installation while the vault is unlocked. The UI waits for pending saves and locks first. Updating is independent of the encrypted vault format.

```text
WebView2 UI -> VaultStore -> Tauri IPC -> Rust session / crypto
                                            |
                                     private file storage
                                      .svlt + .svlt.bak
```

The UI holds decrypted credential strings while unlocked; JavaScript strings cannot be reliably wiped. Preferences in WebView localStorage are plaintext. Credential import/export files may also be plaintext. See [SECURITY.md](SECURITY.md) for the full threat model and limitations.

## Testing and contribution rules

- Use only synthetic vaults on a disposable Windows account or VM. Do not run lifecycle tests on an account holding a real vault, and never commit real vaults, CSV exports, preferences, keys or diagnostic logs containing credentials.
- Preserve v1 format compatibility. Changes to cryptographic parameters, paths, file permissions or the application identifier require explicit versioning and recovery tests.
- When adding a native command, update the command manifest, capability and tests together; avoid broadening window or network permissions.
- Keep rendering values in text nodes or permitted attributes. Do not add dynamic HTML sinks or executable attributes.
- Preserve security-sensitive error behavior. If a test fails, fix the behavior or the isolated test fixture rather than bypassing signature, lock, ownership or authorization checks.
- Use the locked manifests. Run dependency checks after changes, assess Windows applicability separately, and document any narrowly scoped exceptions. See [dependency status](DEPENDENCY-STATUS.md) and [security scanning](AIKIDO-START-HERE.md).
- The ordinary CI workflow runs on branch pushes and pull requests. The separate Windows updater workflow uses disposable keys and a localhost feed on designated main-branch test changes or manual dispatch. It uploads no executable or release.
- Record commit, version, Windows build, date, and PASS/FAIL/NOT RUN per check. [Windows runbook](tests/windows/README.md) and [validation record](SECURITY-VALIDATION.md) provide the acceptance procedure and actual evidence.
- Keep code changes focused. Explain why a non-obvious security invariant exists, rather than commenting every statement. Include a regression test and update the relevant docs when behavior changes.

## Source integrity and distribution

Git commit IDs identify source revisions. The old source-package manifest was removed from this candidate because it described historical files. Use Git commit IDs and checksums of the exact source archive or release artifact instead. Record hashes for the exact built release artifacts using the release workflow.

Review [release gates](RELEASE.md) and [asset rights](LICENSE-ASSETS.md) before distributing any build or source snapshot. Third-party notices must be retained. Current validation does not establish an independently audited production password manager.
