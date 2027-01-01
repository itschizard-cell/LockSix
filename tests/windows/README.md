# Windows test runbook

Record a PASS only for a completed check on the exact build under test; blank results are not evidence. [Validation evidence](../../SECURITY-VALIDATION.md) records earlier results by commit and run. The Linux container used for development cannot run the NSIS installer, WebView2, NTFS ACLs, the clipboard, auto-lock or a real second account. The Windows CI job `windows-installer` (in `.github/workflows/ci.yml`) builds the installer and runs the signature gate and the silent lifecycle script on a Windows runner. That is evidence for the installer build and silent lifecycle only. The isolated UI Automation run passed all 28 checks, including signed update, synthetic vault reopen, relock and byte-identical primary and backup file hashes. Remaining manual GUI, ACL, clipboard, auto-lock and release acceptance tests still require Windows.

Rules for every run:

- Use only synthetic profiles named `svtest-*`. Never open your real vault, its backups, its exports or its profile.
- Record the commit, the Windows build (`winver`), the SecureVault version and the date with each result.
- Hash files before and after each step with `Get-FileHash -Algorithm SHA256`. Compare the hashes. Do not restore over a live file unless the test says to.
- Keep the file types apart. `vault.svlt` and `vault.svlt.bak` are encrypted ciphertext. Browser CSV exports are plaintext. Hash checks apply to the encrypted files only, and a CSV export is never used as test data.
- Mark each item PASS, FAIL or NOT RUN. Do not mark an item PASS from a partial run.

## 0. Builds to use

- `new-0.1.2-setup.exe`: the first updater-enabled build, built from the branch with `npm ci` and `npx tauri build --bundles nsis`. It has no updater key, so the in-app check installs nothing from it.
- `old-0.1.1-setup.exe`: the published 0.1.1 installer that existing users have.
- Test release 0.1.3 (section 9): a signed package made by the release workflow in `test` mode with a disposable key, served from a test feed. It is not a production release.

## 1. Automated checks

```powershell
cargo test --locked --manifest-path src-tauri\Cargo.toml
.\tests\windows\Test-WebViewSignatureGate.ps1
.\tests\windows\Test-InstallerLifecycle.ps1 -Installer .\new-0.1.2-setup.exe
```

Expect all Rust tests for the checked-out commit to pass, the gate to print "All signature gate checks passed." and the lifecycle script to print "All installer lifecycle checks passed." The lifecycle script uses only synthetic files under the per-user SecureVault folders and removes them afterwards. Run it on a test account, not on the account that holds your real vault.

Result: __

## 2. Clean install

1. On a Windows account that has never run SecureVault, run `new-0.1.2-setup.exe` with the default folder.
2. Start SecureVault. Open "About and updates" from the sign-in screen. Expect "Installed version 0.1.2" and the status "Updates are checked only when you press Check for updates."
3. Create the synthetic profile `svtest-clean` with a master password of 15 characters or more. Add one entry with the password `SYNTH-clean-entry`. Lock.
4. Open `%LOCALAPPDATA%\SecureVault\profiles\user-svtest-clean\vault.svlt` in a text editor. Expect ciphertext, with no `SYNTH-clean-entry` in it.

Result: __

## 3. Upgrade from 0.1.1 to 0.1.2 (one manual step for existing installations)

Existing 0.1.1 installations have no updater, so this upgrade is manual.

1. Install `old-0.1.1-setup.exe`. Create `svtest-old` with a master password and two entries. Lock.
2. Make one edit to an entry, save, and lock, so that `vault.svlt.bak` holds the previous ciphertext. Copy `vault.svlt` and `vault.svlt.bak` to `C:\svtest\before\`. Record their SHA-256 hashes.
3. Run `new-0.1.2-setup.exe` and accept the upgrade.
4. Unlock `svtest-old`. Expect both entries and the edit from step 2.
5. Hash `vault.svlt` and `vault.svlt.bak` again. Expect the hashes from step 2. The upgrade does not re-encrypt or migrate, so any change is a FAIL.
6. Expect plain light or dark appearance. An unsupported legacy decorative theme must fall back to light without deleting the existing preference record. Check that `%LOCALAPPDATA%\com.thomas.securevault` still exists with its preference files.

Result: __

Also verify that legacy built-in icons render initials, existing user-supplied encrypted icons still display, and there are no missing asset requests. The plain build must not change vault or backup hashes solely because of appearance changes.

## 4. Uninstall and reinstall

1. Uninstall from Settings > Apps > Installed apps > SecureVault. Hash the vault, backup and preference files. Expect the hashes from section 3, step 5.
2. Reinstall `new-0.1.2-setup.exe`. Hash again and compare. Unlock `svtest-old` and expect both entries.

Result: __

## 5. Recovery from the rolling backup

1. With `svtest-old` unlocked, change one entry's password to `SYNTH-recovery-new`. Save and lock.
2. Copy the whole vault folder to `C:\svtest\recovery\` before doing anything else. Record the hashes of the live files.
3. Unlock `svtest-old` and expect `SYNTH-recovery-new`.
4. In `C:\svtest\recovery\` only, copy `vault.svlt.bak` over `vault.svlt`. Expect the older password when that copy is opened. If the app cannot open a copied folder, record NOT RUN and the reason.
5. Expect the live files to match the hashes from step 2. Never restore over the live files.

Result: __

## 6. ACLs and a second account

1. Create a second standard Windows account `svtest-other`.
2. Signed in as `svtest-other`, open `C:\Users\<you>\AppData\Local\SecureVault\profiles\user-svtest-old\vault.svlt` in Notepad. Expect access denied. Change nothing from that account.
3. Signed in as the original account, unlock `svtest-old`. Expect success.

Result: __

## 7. Auto-lock

1. Unlock `svtest-old`. Leave keyboard and mouse idle for 15 minutes and 10 seconds.
2. Expect the lock screen with no error text.

Result: __

## 8. Clipboard

1. Copy the password of a synthetic entry and paste into Notepad. Expect the value.
2. Wait 35 seconds and paste again. Expect no password.
3. Copy the password, then copy `newer text` in Notepad. Wait 35 seconds. Expect `newer text` to remain.
4. Copy the password, lock, and paste. Expect nothing.

Result: __

## 9. Signed update through the app (test feed only)

The check uses the endpoint built into the app. For this test, build a test release with the release workflow in `test` mode, a disposable updater key, and a test HTTPS feed on a domain you control. Never publish this feed as the production feed. Do not add `dangerousInsecureTransportProtocol` or any other insecure setting.

Preparation:

1. Generate a disposable key on a scratch machine with `npx tauri signer generate -w C:\svtest\keys\test.key`. Keep the password in a password manager used only for tests. Never commit the key.
2. Set the repository variables `SECUREVAULT_UPDATER_PUBKEY` (the `.pub` content), `SECUREVAULT_UPDATE_ENDPOINT` and `SECUREVAULT_UPDATE_BASE_URL` for the test feed. Store the disposable test key and its password in the repository secrets `TAURI_TEST_SIGNING_PRIVATE_KEY` and `TAURI_TEST_SIGNING_PRIVATE_KEY_PASSWORD`. Never store a production key in CI.
3. Run the release workflow with version `0.1.3`, kind `test`, and a short note. The workflow creates a draft release only. Download the draft artifacts (`latest.json`, the installer `.exe` and its `.exe.sig`, `SHA256SUMS.txt`) and copy them to the test feed.

Checks:

- 9a. With 0.1.2 installed and the feed up, press "Check for updates". Expect "Version 0.1.3 is available." and the note shown as plain text.
- 9b. Press "Install version 0.1.3...", then "Confirm and install". Expect the vault to lock, progress to move, the installer to start and SecureVault to close.
- 9c. Start SecureVault. Expect "Installed version 0.1.3". Unlock `svtest-old` and expect both entries. Hash `vault.svlt` and `vault.svlt.bak`. Compare with section 3, step 5. A change is expected only if a save happened in between.
- 9d. Press "Check for updates" again. Expect "SecureVault 0.1.3 is the newest version."

Result: __

## 10. Rejected and tampered updates

Between cases, put the correct files back on the feed.

- 10a. Tampered package: change one byte in the installer `.exe` and keep the original `latest.json`. Expect "The update was rejected because its signature did not verify. Nothing was installed." No installer starts. The vault stays locked. Hash the vault and backup files and expect no change.
- 10b. Wrong signature: put the signature of another test release in `latest.json`. Expect the same rejection.
- 10c. Wrong version: set `version` to `0.1.4` and keep the 0.1.3 signature. Expect the version-binding message and no install.
- 10d. Downgrade: set `version` to `0.1.1`. Expect "not newer than the installed 0.1.2" and no download.
- 10e. Same version: set `version` to `0.1.2`. Expect the same refusal as 10d.
- 10f. Malformed manifest: remove a comma from `latest.json`. Expect "The update feed returned an invalid manifest."
- 10g. Insecure URL: set `url` to an `http://` address. Expect the download to be refused. Record the exact message.

Result: __ (per case)

## 11. Interrupted download and restart

1. Start a confirmed install. While progress moves, disconnect the network or block the feed.
2. Expect an error ("Could not reach the update feed" or a download error). Expect nothing installed and the vault still locked.
3. Reconnect, check again and install. Expect success.
4. Close SecureVault in the middle of a download. Expect no installer to start, and no `SecureVault*` file left under `%TEMP%`.

Result: __

## 12. Cancel and duplicate clicks

1. Confirm an install, then press "Cancel download" while progress moves. Expect "Update cancelled. Nothing was installed." The vault stays locked and no installer runs.
2. Click "Check for updates" several times quickly. Expect one check.
3. Click "Confirm and install" several times quickly. Expect one lock, one download and one installer launch.

Result: __

## 13. Save and lock before install

1. Unlocked, open the add-entry form, fill it in, press Save, then open "About and updates" and confirm the install. Expect the save to finish first. Unlock and expect the entry.
2. Open an entry's edit form, change its password, and do not press Save. Confirm the install. Expect the approval text to warn about unsaved text. Expect the unsaved change to be lost. Record the result.
3. Make a save fail (for example, on a test folder made read-only, if the app allows it on the synthetic profile). Expect the install to refuse with "The last change was not saved."

Result: __

## 14. Installer while the app runs

1. With SecureVault open and unlocked, run `new-0.1.2-setup.exe` from Explorer. Expect the installer to ask you to close the app, and not to overwrite a running executable.

Result: __

## Recording results

Copy each item into the audit notes with the commit, Windows build, SecureVault version, date, and PASS, FAIL or NOT RUN. For each FAIL, attach the hashes before and after and the exact message from the app.
