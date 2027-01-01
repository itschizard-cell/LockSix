# Release process

This document covers how LockSix builds and signs a Windows release, and what has to be in place before anything is published. Nothing in this repository publishes a release, and nothing in CI signs a production release.

## Two kinds of signature

Tauri update signatures and Windows Authenticode signatures answer different questions, and a public release needs both.

- A Tauri update signature (minisign, Ed25519) is made with the updater private key. LockSix checks it with the public key in `tauri.conf.json` before it installs an update. It proves that the package came from the holder of that key and that the package is for the version named in the signed trusted comment. The updater checks it on every update.
- An Authenticode signature is a code-signing certificate that Windows checks. It tells Windows and the user who published the installer, and it affects SmartScreen. The updater does not check it.

Order matters for production. Authenticode-sign the installer first, then make the updater signature. The updater signature covers the file bytes, so an Authenticode signature added afterwards would break it.

The release workflow refuses `production` kind. This repository does not yet have an Authenticode signing step, and Authenticode stays a production requirement.

## Test releases in CI (private development repository only)

`.github/workflows/release-windows.yml` is manual (`workflow_dispatch`). It runs tests, builds the unsigned installer, signs it with a disposable test key, checks the signature with an independent verifier, and creates a draft GitHub release. It uses only these CI secrets, which hold a disposable key for test feeds:

- `TAURI_TEST_SIGNING_PRIVATE_KEY`
- `TAURI_TEST_SIGNING_PRIVATE_KEY_PASSWORD`

It also reads these repository variables, which are public values: `SECUREVAULT_UPDATE_ENDPOINT`, `SECUREVAULT_UPDATE_BASE_URL` and `SECUREVAULT_UPDATER_PUBKEY`.

The draft workflow is disabled in public repositories. The public preview runs ordinary CI and the isolated updater test without uploading installers or creating releases. Test secrets must stay disposable.

## Production releases: offline signing

Production keys never go into CI, into the repository, into a `VITE_` variable, or into an artifact. Sign on a machine you control, with the key stored outside the repository.

1. Generate the production updater key once, on that machine: `npx tauri signer generate -w <folder outside the repo>\securevault-updater.key`. Use a strong password. Store the key file and the password in two separate password-manager entries, and keep one encrypted offline backup of the key. Losing the key means users can only be moved to a new key by a manual reinstall. Losing the password has the same effect.
2. Keep the production public key and the production feed URL out of the repository. The release overlay is written by `scripts/release/make-release-config.mjs` from the `SECUREVAULT_UPDATER_PUBKEY` and `SECUREVAULT_UPDATE_ENDPOINT` environment variables, into a file outside the repository. Set those variables on your machine for the production build only.
3. Build the installer locally from a tagged commit, with the same versions in every manifest: `node scripts/check-versions.mjs`, then `npx tauri build --bundles nsis --config <overlay file>`. Do not add `createUpdaterArtifacts`, because the signing happens in step 5. CI's test workflow builds the same unsigned installer, and its artifact hash can be compared with yours.
4. Authenticode-sign the installer with `signtool` and your certificate. The next step checks the result itself, so do not sign the installer again after the updater signature.
5. Set the password for this session only, without writing it to a file or to shell history. Then run:

   `node scripts/release/offline-sign.mjs --exe <installer.exe> --version <x.y.z> --key-file <folder outside the repo>\securevault-updater.key --pubkey-file <...>.pub --base-url <https feed folder> --notes-file <notes.txt> --out <release folder> --kind production --publisher "<name on the signing certificate>"`

   The script copies the installer, signs the copy, checks the result against the public key and the version, and writes `latest.json`, `SHA256SUMS.txt` and `SIGNING-LOG.txt`. The log records hashes and the kind, and it never records the key or the password. For production the script runs `Get-AuthenticodeSignature` itself, on Windows, and requires status `Valid` and an `O=` value equal to `--publisher`. It refuses otherwise, and it refuses on any other platform. It also refuses a key file inside the repository. The log records the Authenticode status and the publisher.
6. Check `SHA256SUMS.txt` against the files, and install the signed installer on a clean Windows test account. Run the checks in `tests/windows/README.md`, sections 9 to 13, against a test feed first.
7. Copy `latest.json`, the installer `.exe` and its `.exe.sig` to the production feed over HTTPS. Publishing a GitHub release is a separate manual step.

Do not commit the output folder. Do not paste the password into chat or into a CI log.

## Test feed checks

Use disposable keys and a test feed for all testing. The offline signer's tests in `tests/test-release-scripts.mjs` generate a throwaway key, sign a synthetic file, verify it, and check that production refuses an installer that was not Authenticode-checked, and that a key inside the repository is refused.

## Keys and secrets

- The repository holds no key material. Tests generate disposable keys in a temporary folder and delete them afterwards.
- The frontend build defines only the app version. Signing material is never in a `VITE_` variable, a Rust `env!` macro, a fixture or a log.
- If a key is lost or exposed, plan a manual reinstall for users. A new key needs a release that trusts it, and users on the old key cannot receive it through the updater.

## Where the update feed lives

The public source preview has no configured release feed. A future production feed must be public HTTPS without login. Options:

- A separate public distribution repository that holds only `latest.json`, the installer and its `.exe.sig`. This separates reviewed source from any future binary distribution.
- A static HTTPS host or CDN that you control, with the same four files.

Either way the app sends no token, no account and no vault data. The request carries the app version and the platform. The feed host sees the requester's IP address, as with any HTTPS download.

## First upgrade for existing users

Installations of 0.1.1 and earlier have no updater. They need one manual upgrade to the first updater build, 0.1.2. Their vaults, backups, profiles and preferences stay where they are.

## Production binary checklist

The source-only portfolio preview excludes historical artwork and private history, and automated Windows checks passed on the development candidate. Distribution of an installer remains separate.

- [ ] Complete manual Windows acceptance using synthetic data, including ACLs, clipboard, idle timeout, autofill and recovery.
- [ ] Complete independent review of crypto, IPC and the installer/updater design.
- [ ] Review actual Windows dependency licenses and include required notices with the distribution.
- [ ] Authenticode-sign the installer before generating the updater signature; confirm both signatures and exact hashes.
- [ ] Configure a production public HTTPS update feed and validate the complete release process.
- [ ] Publish accurate release notes without claims of audits or production readiness.
