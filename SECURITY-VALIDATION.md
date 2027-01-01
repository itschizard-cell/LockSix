# Security validation

## Automated acceptance results — January 1, 2027

The plain 0.1.2 development candidate was tested on disposable GitHub Actions runners. The tested private source revision was `2be0bb42dfc2111d5aec70b72f508887a2cb004d`. The LockSix snapshot adds display branding and recognizes the new name in the password policy while preserving the legacy Windows installation, data paths, crypto format and update identity. This table records the earlier candidate; a fresh CI run is required for the branded snapshot.

| Check | Result |
| --- | --- |
| Ordinary CI (five jobs) | PASS: frontend tests/build, locked Linux Rust tests and Windows target check, Windows Rust tests, dependency advisory gates, and NSIS installer lifecycle. |
| Windows native tests | 43 passed, 0 failed, including the native install guard refusing an unlocked session. This exercises the same native function as the IPC command, not a direct IPC invocation with a staged package. |
| Installer signature gate | Microsoft-signed binary accepted; unsigned and modified binaries rejected. |
| Installer lifecycle | Clean install, update-mode reinstall, uninstall and reinstall passed; synthetic data hashes preserved. |
| Isolated Windows UI Automation updater test | 28 passed, 0 failed. Clean installation, signed update from 0.1.2 to 0.1.3, restart, synthetic entry reopened and vault relocked. Both primary encrypted vault and rolling backup hashes matched exactly. |
| Negative updater paths | Tampered signature, mismatched signed version, downgrade, malformed response, declared and streamed oversize, and download cancellation handled as expected. |

The updater test used a localhost HTTPS test feed and disposable signing key. No production key or real vault was used. The CI advisory gates passed with the documented, narrowly scoped Rust advisory exceptions; they are not a warranty of security.

## Remaining validation

Use [the Windows runbook](tests/windows/README.md) with synthetic credentials on a disposable account or machine. Manual acceptance still includes real second-account NTFS ACL checks, WebView2 autofill marker inspection, live clipboard expiry and newer-copy ownership, idle timeout, profile isolation, recovery from the encrypted backup, and production-signed installer validation. Production feed and signing are not configured in this snapshot.

These are regression and acceptance-test results, not an independent audit or evidence that this prototype is safe for critical credentials. See [the security model](SECURITY.md) and [release requirements](RELEASE.md).
