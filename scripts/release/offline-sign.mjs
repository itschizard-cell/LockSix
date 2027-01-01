// Offline release signing. Run this on a machine you control, never in CI, and never with the
// key file inside the repository. It signs a COPY of the installer for the updater, verifies the
// result against the public key, and writes latest.json, SHA256SUMS.txt and a signing log.
//
// Order for production: Authenticode-sign the installer first (signtool, outside this script),
// then run this script. This script checks the Authenticode signature itself, with
// Get-AuthenticodeSignature on Windows, and requires status Valid and the expected publisher.
// It does not accept a typed attestation. The updater signature covers the file bytes, so
// Authenticode signing after this script would break the updater signature.
//
// Secrets: the key file path is an argument. The key password is read from the environment
// variable TAURI_SIGNING_PRIVATE_KEY_PASSWORD, never from an argument. Nothing secret is logged.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLAIN_VERSION, checkPublicKey, installerNames, sha256 } from './lib.mjs';
import { verifyMinisign } from './verify-artifact.mjs';
import { buildManifest } from './make-manifest.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const tauriEntry = path.join(repoRoot, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');

function insideRepo(file) {
  const rel = path.relative(repoRoot, path.resolve(file));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Reads the Authenticode status and the signer subject of a file. Runs Get-AuthenticodeSignature
// on Windows only. Elsewhere it refuses, because a production check cannot be made there.
export function defaultAuthenticodeCheck(file) {
  if (process.platform !== 'win32') {
    throw new Error('Authenticode verification runs only on Windows, with Get-AuthenticodeSignature. Production signing cannot run on this machine.');
  }
  const quoted = `'${file.replace(/'/g, "''")}'`;
  // The module is loaded by full path. Loading it by name depends on PSModulePath, which failed on a
  // CI runner when Node started this shell.
  const security = "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop";
  const script = `${security}; $s = Get-AuthenticodeSignature -LiteralPath ${quoted}; [pscustomobject]@{ Status = $s.Status.ToString(); Subject = $s.SignerCertificate.Subject } | ConvertTo-Json -Compress`;
  const text = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  return JSON.parse(text.trim());
}

// Requires status Valid and an O= value in the signer subject that equals the expected publisher.
export function requirePublisher(info, publisher) {
  if (info.Status !== 'Valid') throw new Error(`Authenticode status is ${info.Status}, not Valid. Sign the installer and check it again before production signing.`);
  const org = String(info.Subject ?? '').split(',').map(part => part.trim()).find(part => part.startsWith('O='));
  if (!org || org.slice(2) !== publisher) throw new Error(`The Authenticode publisher is not the expected publisher "${publisher}".`);
  return { status: info.Status, publisher };
}

// kind: 'test' (disposable keys, any feed) or 'production'. Production needs the expected publisher
// and a real Authenticode check of the installer, made on Windows before the updater signature.
export function signRelease({ exe, version, keyFile, pubkeyFile, baseUrl, notes, outDir, kind, publisher, authenticodeCheck = defaultAuthenticodeCheck, password = '', pubDate = new Date().toISOString() }) {
  if (!PLAIN_VERSION.test(version ?? '')) throw new Error('The release version must be plain MAJOR.MINOR.PATCH.');
  if (kind !== 'test' && kind !== 'production') throw new Error('kind must be test or production.');
  let authenticode = 'not required for test';
  if (kind === 'production') {
    if (!publisher) throw new Error('Production signing needs --publisher with the expected Authenticode publisher name.');
    const checked = requirePublisher(authenticodeCheck(exe), publisher);
    authenticode = `${checked.status}, publisher ${checked.publisher}`;
  }
  if (insideRepo(keyFile)) throw new Error('The updater key must not be inside the repository. Move it to a folder outside the repository first.');
  if (!fs.existsSync(keyFile)) throw new Error('The updater key file was not found.');
  const pubkeyB64 = checkPublicKey(fs.readFileSync(pubkeyFile, 'utf8'));

  fs.mkdirSync(outDir, { recursive: true });
  const names = installerNames(version);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-offline-sign-'));
  try {
    const copy = path.join(work, names.exe);
    fs.copyFileSync(exe, copy);
    const before = sha256(copy);
    const env = { ...process.env };
    if (password) env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = password;
    else delete env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
    execFileSync(process.execPath, [tauriEntry, 'signer', 'sign', '-f', keyFile, '--app-version', version, copy], { env, stdio: ['ignore', 'pipe', 'pipe'] });

    const signatureText = fs.readFileSync(`${copy}.sig`, 'utf8');
    verifyMinisign({ publicKeyB64: pubkeyB64, data: fs.readFileSync(copy), signatureText, expectedVersion: version });

    const files = [names.exe, names.sig];
    fs.copyFileSync(copy, path.join(outDir, names.exe));
    fs.copyFileSync(`${copy}.sig`, path.join(outDir, names.sig));
    const manifest = buildManifest({ version, notes, baseUrl, dir: outDir, pubDate });
    fs.writeFileSync(path.join(outDir, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
    const sums = [...files, 'latest.json'].map(name => `${sha256(path.join(outDir, name))}  ${name}`);
    fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
    const log = [
      `version: ${version}`,
      `kind: ${kind}`,
      `installer sha256 before updater signing: ${before}`,
      `installer sha256 after updater signing: ${sha256(copy)}`,
      `authenticode: ${authenticode}`,
      `signed at: ${pubDate}`,
      'The updater private key and its password are not recorded here.',
    ];
    fs.writeFileSync(path.join(outDir, 'SIGNING-LOG.txt'), log.join('\n') + '\n');
    return { files: [...files, 'latest.json', 'SHA256SUMS.txt', 'SIGNING-LOG.txt'], manifest };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// Command line for an operator. Example (PowerShell, after Authenticode if production):
//   $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = Read-Host -AsSecureString ...   (see RELEASE.md)
//   node scripts/release/offline-sign.mjs --exe installer.exe --version 0.1.3 --key-file C:\keys\x.key
//     --pubkey-file C:\keys\x.key.pub --base-url https://feed.example.org/securevault --notes-file notes.txt
//     --out C:\release\0.1.3 --kind test   (production also needs --publisher "<name on the certificate>")
if (process.argv[1] && process.argv[1].endsWith('offline-sign.mjs')) {
  const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const notesFile = arg('notes-file');
  const result = signRelease({
    exe: arg('exe'),
    version: arg('version'),
    keyFile: arg('key-file'),
    pubkeyFile: arg('pubkey-file'),
    baseUrl: arg('base-url'),
    notes: notesFile ? fs.readFileSync(notesFile, 'utf8') : '',
    outDir: arg('out'),
    kind: arg('kind') ?? 'test',
    publisher: arg('publisher'),
    password: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '',
  });
  console.log(`Wrote ${result.files.join(', ')}.`);
}
