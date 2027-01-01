# LockSix encryption and security boundaries

## Implemented desktop protection

All vault encryption and decryption runs in the Rust component on the user's device. The app has no remote vault server, synchronization service, authentication token service, or recovery service. Passing a master password from the app's web interface to its local Rust component is local IPC, not transmission to a remote backend.

- **Cipher:** XChaCha20-Poly1305 authenticated encryption with a 256-bit key and a new cryptographically random 192-bit nonce on each save.
- **Key derivation:** Argon2id version 1.3, 64 MiB memory, three passes, one lane, 32-byte output. Each newly created vault gets a random 128-bit salt. The salt remains stable for that vault and is public metadata, not a secret key.
- **Encrypted content:** entry names, usernames, passwords, websites, notes, tags, timestamps, and stored icon data are inside the encrypted payload. Appearance choices are stored in plaintext WebView localStorage. Legacy custom theme names/images may remain there from previous versions but are not loaded or overwritten by this plain build; they are not encrypted. No decorative theme art or service logos are bundled. The file exposes its format, algorithms, salt, nonce, ciphertext length, and ciphertext.
- **Key storage:** the master password and raw key are not written into the vault file. The key exists in the unlocked native session and is released on lock. New zeroizing wrappers wipe the native master-password value, derived key, and serialized/decrypted buffers on normal release, including error paths. Native entry strings and image data are also wiped when their owning objects are dropped. JavaScript copies are not wiped (see Current limitations).
- **Save binding:** each unlock returns a session id and a revision. A save must name both, and the native side refuses it unless both match the current state, before the disk is touched. The revision moves only after a successful write. The web interface sends saves through one queue, so a later change is built from the last committed state.
- **Input handling:** the master-password field is cleared immediately after submission. Lock removes the displayed entries before waiting for the native lock response.
- **Validation:** unsupported algorithm identifiers and invalid salt/nonce lengths are rejected. The active session retains its salt; saves reject a changed salt and verify existing ciphertext before overwriting the vault.
- **Web interface restrictions:** production content security policy limits scripts and images to bundled/local resources (plus data/blob images) and connections to the local Tauri IPC channel. The development policy additionally permits the local development server.
- **Outbound exception:** the explicit Fetch Website Icon command contacts the chosen public HTTPS domain using the native HTTP client. It strips paths, query strings, fragments, and embedded credentials; it does not send vault passwords or keys. The requested domain and your network address are visible to the destination. No automatic website icon requests occur on unlock.

## Compatibility and validation

The v1 encryption format and KDF parameters remain unchanged. No live vault was read, unlocked, migrated, or rewritten during this work.

Native regression tests cover permission enforcement, safe replacement, hard-link rejection, local password screening, clipboard cleanup state, and existing encryption/session behavior. Earlier tests covered including legacy-format decryption, icon round trips, wrong-password rejection, altered-ciphertext rejection, malformed headers, fresh nonces, different-salt key derivation, and favicon URL sanitization. Frontend compilation passed. These checks are regression tests, not an independent security audit.

## Requirements for future synchronized E2EE

This section is a design requirement, not implemented remote functionality.

1. Encrypt before upload and decrypt only on authorized user devices. Servers receive ciphertext and necessary nonsecret envelope metadata only.
2. Never send the master password, vault decryption key, plaintext entries, or decrypted images to a remote server, analytics, logs, crash reporting, or password-check service.
3. Keep server authentication separate from vault encryption. Prefer a reviewed passkey-based sign-in design, or a reviewed password-authentication protocol with explicit domain separation. Do not use the raw vault key as an authentication token, and do not invent a homemade challenge protocol.
4. Keep resource-bounded, versioned KDF parameters in the envelope. Calibrate performance on supported devices and provide tested migrations rather than silently changing derivation parameters for existing vaults.
5. Authenticate envelope metadata in a future version; add vault identity, revision/conflict handling, and rollback detection for synchronization. Authenticate transport with HTTPS even though vault data is already encrypted.
6. Define device enrollment, revocation, account recovery, encrypted backups, and key rotation before deployment. A server-side password reset must not silently bypass vault encryption.
7. For a web client, explicitly address the fact that a compromised server can serve malicious JavaScript. E2EE does not by itself solve client integrity, compromised devices, phishing, or supply-chain attacks.

A hidden URL or robots.txt is not access control. A cloud-storage breach can still enable offline guesses against an encrypted vault, so a strong unique master passphrase remains necessary.

## Current limitations

JavaScript strings, IPC serialization, WebView memory, clipboard contents, operating-system paging/crash dumps, and forced process termination are not guaranteed to be securely erased. Windows Copy buttons now expire their owned clipboard item after 30 seconds and clear it on lock, preserving later clipboard writes. Busy cleanup is retried while the process runs, and normal exit attempts cleanup. Forced termination and third-party clipboard history remain limitations. Browser CSV exports remain plaintext until the user removes them. Encryption cannot protect an unlocked vault from malware with access to the user's device. This remains a prototype without an independent security audit, account MFA, or remote E2EE.

## References reviewed

- [Argon2 specification, RFC 9106](https://www.rfc-editor.org/rfc/rfc9106.html): primary algorithm reference; the existing application's one-lane profile is not claimed to exactly match the RFC's recommended profiles.
- [Tauri Content Security Policy](https://v2.tauri.app/security/csp/): local webview resource restrictions.
- [Zeroizing Rust wrapper](https://docs.rs/zeroize/latest/zeroize/struct.Zeroizing.html): zeroization on normal drop.
- [Specops password-manager security](https://specopssoft.com/blog/password-manager-security/): overview of encryption, master-password risk, and auditing.
- [Specops Password Policy](https://specopssoft.com/product/specops-password-policy/): an Active Directory policy product, not a vault-encryption library.
- [1Password enterprise password manager](https://1password.com/product/enterprise-password-manager): product reference, not an assertion of equivalent security or certification.
- [Microsoft Security](https://www.microsoft.com/en-us/security): product overview, not a specification implemented by SecureVault.

The linked videos were not used as implementation evidence.


## Windows ownership and lockout prevention

The app distinguishes the current token user SID from the filesystem folder's display name. It validates the owner on an opened handle and rejects foreign ownership, reparse points and multiply-linked files. It does not take ownership. New vault objects have a protected DACL for the current user. Existing vault files/lease files are hardened individually; existing directories are validated without rewriting their ACLs, because directory inheritance changes can affect children. Existing directories may grant SYSTEM and Administrators access, but may not grant other identities access. Unsupported ACL forms fail closed with an error rather than being silently replaced.

Vault storage is under the current user's local data directory in `SecureVault`; Tauri's separate WebView2 application-data directory is not an ACL migration target. Tests confirm that a disposable EBWebView child retains its security descriptor during storage checks. No recursive permission reset is used.

If an old installation reports an ownership/permission error, stop and preserve the encrypted vault, any `.bak` and the exact error. Use the original Windows account without elevation. Do not delete the folder, run a recursive ownership reset, or create a replacement vault to bypass the error. Repair requires reviewing that specific vault directory's owner/ACL; an administrator-owned or overbroad folder is not automatically repaired. The owner's Windows SID and the encrypted data must be preserved. A tested encrypted backup should precede any authorized manual ACL recovery.

## Save integrity and recovery

An unlocked session remembers SHA-256 of the exact encrypted bytes. Save rejects a file changed since unlock or the last save, and authenticates its ciphertext before replacing it. The previous encrypted bytes are synced to a private rolling `vault.svlt.bak` before the primary is replaced with a synced, private temporary file. Create is exclusive; links are rejected, and failed replacement cleans up its temporary file. Oversized vaults are refused without deleting the original. Backup errors prevent saving rather than silently dropping recovery protection.

The v1 format, KDF and master password are unchanged. Recovery is not automatic: preserve both files, close the app and verify a copy with the original master password before an authorized restore. The rolling copy contains the prior version, potentially including entries since deleted; treat it as sensitive ciphertext. Independent offline backups are still necessary. Power loss, disk failure and a malicious same-user process racing filesystem operations are not fully handled. Valid old ciphertext substituted before unlock is not detected: persistent anti-rollback protection is not implemented.

## Locking, passwords and clipboard

Rust expires idle native sessions after 15 minutes and releases the zeroizing key and exclusive profile lease. The frontend checks status and immediately removes displayed secrets on lock; delayed replies from an old session cannot lock a new session. A frozen WebView may retain its last rendered pixels until it resumes, even after native expiry. The whole decrypted payload still lives in frontend memory while unlocked.

Native password-attempt delays (1, 2, 4, 8, 16, 32, then 60 seconds) persist in the lease file and are charged before key derivation. Successful unlock resets them. Clock anomalies are bounded to avoid a permanent lockout. This does not throttle offline guesses; the owning OS user can alter the record. Strong-password screening applies to new profiles only, preserving existing master passwords. A password-change/rotation flow remains outstanding.

Windows clipboard cleanup compares the recorded sequence under the OS clipboard lock, preserving newer writes, and retries contention while running. Tests use synthetic cleanup callbacks rather than overwriting the user's live clipboard. A live Copy/30-second-expiry/newer-copy/Lock test remains outstanding. Unix permissions and non-Windows behavior have not been runtime-tested; protected Copy is Windows-only.

## Separate threat boundaries

- Another ordinary Windows account: protected vault objects plus validated directory ACLs are intended to deny reading, writing, deleting/replacing, and changing permissions. Windows Authz tests on actual NTFS descriptors cover a synthetic distinct SID, not a real account login or complete group-token enumeration.
- Another person using the same Windows account: local profile usernames are not an OS isolation boundary. Separate master passwords protect encrypted contents, but the OS account can alter/delete ciphertext and throttle state.
- Administrator/SYSTEM, same-user malware, or compromised app: these can bypass/take ownership, change the app, collect input or inspect unlocked memory. NTFS permissions and local encryption do not solve those threats.

Dependency status is recorded in DEPENDENCY-STATUS.md. No clean-scan, AES implementation, hosted MFA, or production-readiness claim is made. See SECURITY-VALIDATION.md.

## Reporting a vulnerability

Report security problems privately through GitHub's private vulnerability reporting on this repository (the Security tab). Do not open a public issue for a suspected vulnerability. If the private reporting button is unavailable, do not post sensitive findings publicly; request a private reporting channel without including exploit details or real credentials.

## In-app updates

The updater is the Tauri 2 updater plugin (tauri-plugin-updater 2.14.1, with tauri-plugin 2.7.1 and Tauri 2.12.2). The app does not download or run any code by itself.

Controls:

- **Endpoint:** HTTPS only. The plugin refuses a non-HTTPS endpoint unless a dangerous flag is set, and no such flag is set. The release workflow refuses placeholder, reserved and private hosts (`scripts/release/lib.mjs`).
- **Signature:** the package must carry a minisign signature from the public key in the app. The plugin checks it inside its download step, before it returns any bytes. A package that fails the check is discarded. The installer is never started on unverified bytes.
- **Version binding:** `requireSignedVersion` is on. The version written into the signature's trusted comment must match the version the feed announced. This stops a tampered feed from pairing a new version number with an older, validly signed package. Advisory GHSA-j38x-g3m3-95fr (CVE-2026-95625) describes that attack, and plugin releases from updater-v2.12.0 include the fix.
- **Downgrades:** `allowDowngrades` is off. The app also checks that the offered version is strictly newer, and refuses an equal or older one before any download. Advisory GHSA-rjc6-5hfg-grp9 (CVE-2026-95624) concerns a frontend-controlled `allowDowngrades` argument. Plugin releases from updater-v2.12.0 include the fix, and this app sets the option only in configuration. The frontend cannot set it.
- **No frontend-controlled inputs:** the plugin's own IPC commands are not granted to any window. The four app commands (`updater_check`, `updater_download`, `updater_install`, `updater_discard`) take no URL, proxy, header, path or bytes. The frontend cannot choose an alternate update URL, an arbitrary installer or a downgrade.
- **Install preconditions:** install is refused while the native vault key is present. The frontend first waits for queued saves, refuses to continue after a failed or pending save, and locks the vault. Unlock is disabled while an update step runs.
- **One step at a time:** a check, download or install that is already running blocks a second one.
- **Cancel and size:** Cancel during a download stops the transfer, because the download future is dropped. A package larger than 200 MiB, judged by Content-Length and by the running total, is cut off and refused. Verification happens only after the complete package is received, and a cancelled or oversized package is never staged.
- **Capabilities:** the window has four update permissions and nothing else new. No `core:` permissions and no `updater:` plugin permissions are granted. Content Security Policy is unchanged, with `script-src 'self'`.
- **Privacy:** the check request carries the app version and the platform (the plugin's default headers). It carries no vault data, no username, no credentials and no installation identifier. The app holds no GitHub token. The feed host sees the requester's IP address, as with any HTTPS download.
- **Offline:** the app works without a network. Checking reports a clear message and changes nothing.

Limits:

- A private key that leaks lets an attacker sign a malicious update that every installed copy accepts. Protect the key as described in [RELEASE.md](RELEASE.md), and rotate it if exposure is suspected.
- The updater trusts the key baked into the app. Installations of 0.1.1 have no updater and need a manual upgrade.
- Code running in the main window can still call the four update commands, which is the same boundary as for the vault commands. The commands can start a check or install a package only after the vault is locked, and a package must have passed the signature check first.
- Authenticode is not checked by the updater, and it is not configured in this repository yet.
- The installer's update path (`/P /UPDATE`) has been reviewed in the NSIS template and runs in the Windows CI lifecycle script. All 28 disposable-key Windows UI Automation assertions passed, including successful update, reopen, relock and unchanged primary and backup hashes. The native lock guard also passed separately. This does not establish production signing or manual Windows acceptance. See [tests/windows/README.md](tests/windows/README.md).
- A GHSA advisory for a Tauri core XSS (GHSA-6vxm-x265-58qf, CVE-2026-95626) has no fixed version in OSV, and the GitHub page could not be read here. The app's CSP sets `script-src 'self'` with no `data:` or `blob:` source, so the advisory's stated precondition does not hold. This is an analysis, not a verified fix.

## Security hardening boundaries (2026-12-28)

These controls answer findings from an independent review of the `main` commit. Each one has a stated limit.

- **IPC scope (F-04):** only the main window may invoke the eight vault commands. The check happens in Tauri's permission layer, so a script running in another window or origin cannot call them. The commands still check the native session themselves. This does not stop a script running inside the main window, which is the same boundary as before.
- **WebView2 password autosave and autofill (F-02):** on Windows, both are turned off through WebView2 settings. The vault refuses to create or unlock a vault if that cannot be confirmed. The autocomplete attribute is set to off on vault fields. The WebView2 setting is the control that matters, because browsers can ignore the attribute. Confirm the result with `tests/windows/Test-WebView2AutofillMarker.ps1`.
- **Installer (F-03):** the WebView2 bootstrapper is run only if Windows reports a valid signature with subject Microsoft Corporation. Revocation checking follows the default Windows chain policy.
- **Icon fetch (F-07):** each address resolved for the domain must be globally routable. The check covers IPv4 and IPv6 special-purpose ranges, including 6to4 and NAT64. The DNS answer can still change between the check and the connection, which is limited by pinning the checked addresses into the HTTP client.
- **Dev server (F-06):** Vite listens on 127.0.0.1 only.
- **Not addressed:** the format is still v1 with no associated data (a future format change). Argon2 still runs inside synchronous commands (F-08). Saves still rewrite the whole vault. The stored master password is still typed into a JavaScript field, so JavaScript memory is not cleared.
