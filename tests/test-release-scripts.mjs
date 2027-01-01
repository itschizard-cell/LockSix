import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// Runs the Tauri CLI through node, without a shell. `npx` is npx.cmd on Windows, which spawn
// cannot start without a shell, and a shell would split the empty `-p ''` argument.
function tauri(args, options) {
  return execFileSync(process.execPath, [tauriEntry, ...args], options);
}
import { fileURLToPath } from 'node:url';
import { checkEndpoint, checkPublicKey, signatureVersion, cleanNotes } from '../scripts/release/lib.mjs';
import { buildManifest } from '../scripts/release/make-manifest.mjs';
import { mismatches, readVersions } from '../scripts/check-versions.mjs';
import { verifyMinisign } from '../scripts/release/verify-artifact.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const tauriEntry = path.join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const feed = 'https://updates.example-feed.dev/securevault/latest.json';

// Endpoint rules: HTTPS, public host, latest.json, no credentials, no placeholders.
assert.equal(checkEndpoint(feed), feed);
for (const bad of [
  'http://updates.example-feed.dev/securevault/latest.json',
  'ftp://updates.example-feed.dev/securevault/latest.json',
  'https://user:pass@updates.example-feed.dev/securevault/latest.json',
  'https://updates.example-feed.dev/securevault/latest.json?x=1',
  'https://127.0.0.1/securevault/latest.json',
  'https://192.168.1.5/securevault/latest.json',
  'https://localhost/securevault/latest.json',
  'https://update-feed-not-configured.invalid/securevault/latest.json',
  'https://updates.example.com/securevault/latest.json',
  'https://updates.example-feed.dev/securevault/manifest.json',
  'not a url',
]) {
  assert.throws(() => checkEndpoint(bad), undefined, `endpoint should be refused: ${bad}`);
}

// Key rules: a minisign public key only, never a private key or an empty value.
assert.throws(() => checkPublicKey(''), /empty/);
assert.throws(() => checkPublicKey('UNCONFIGURED-REPLACED-BY-RELEASE-WORKFLOW'), /not a minisign public key/);
assert.throws(() => checkPublicKey(Buffer.from('untrusted comment: signature from tauri secret key\nRUQ=').toString('base64')), /private key/);

// The trusted comment carries the signed version.
const withVersion = Buffer.from('untrusted comment: x\nSIG\ntrusted comment: timestamp:1\tfile:a.zip\tversion:0.1.2\nGLOBAL\n').toString('base64');
const withoutVersion = Buffer.from('untrusted comment: x\nSIG\ntrusted comment: timestamp:1\tfile:a.zip\nGLOBAL\n').toString('base64');
assert.equal(signatureVersion(withVersion), '0.1.2');
assert.equal(signatureVersion(withoutVersion), null);

// Notes: control characters removed and capped.
assert.equal(cleanNotes('ok\u0001\nnext'), 'ok\nnext');
assert.equal(cleanNotes('x'.repeat(4100)).length, 4000);

// End to end with a disposable key in a temporary directory. The key is deleted afterwards and is
// never written inside the repository.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-release-test-'));
try {
  const keyPath = path.join(tmp, 'disposable.key');
  tauri(['signer', 'generate', '--ci', '-w', keyPath, '-p', '', '-f'], { cwd: root, stdio: 'ignore' });
  const pubkey = fs.readFileSync(`${keyPath}.pub`, 'utf8');
  const pubB64 = pubkey.trim();
  assert.equal(checkPublicKey(pubB64), pubB64);

  const artifacts = path.join(tmp, 'bundle');
  fs.mkdirSync(artifacts);
  const zip = path.join(artifacts, 'SecureVault_0.1.3_x64-setup.exe');
  fs.writeFileSync(zip, 'synthetic installer payload, not a real installer');
  tauri(['signer', 'sign', '-f', keyPath, '-p', '', '--app-version', '0.1.3', zip], { cwd: root, stdio: 'ignore' });

  const manifest = buildManifest({ version: '0.1.3', notes: 'Synthetic release notes', baseUrl: 'https://updates.example-feed.dev/securevault', dir: artifacts, pubDate: '2026-12-28T00:00:00Z' });
  assert.equal(manifest.version, '0.1.3');
  assert.equal(manifest.platforms['windows-x86_64'].url, 'https://updates.example-feed.dev/securevault/SecureVault_0.1.3_x64-setup.exe');
  assert.match(manifest.platforms['windows-x86_64'].signature, /\S/);
  assert.equal(signatureVersion(manifest.platforms['windows-x86_64'].signature), '0.1.3');

  // A manifest for a different version than the one signed is refused.
  // Independent Ed25519 and BLAKE2b check, using the same public key, matches the signer's output.
  const payload = fs.readFileSync(zip);
  const sigText = fs.readFileSync(`${zip}.sig`, 'utf8');
  assert.deepEqual(verifyMinisign({ publicKeyB64: pubB64, data: payload, signatureText: sigText, expectedVersion: '0.1.3' }), { version: '0.1.3' });
  assert.throws(() => verifyMinisign({ publicKeyB64: pubB64, data: Buffer.concat([payload, Buffer.from('X')]), signatureText: sigText }), /verification failed/, 'tampered package');
  assert.throws(() => verifyMinisign({ publicKeyB64: pubB64, data: payload, signatureText: sigText, expectedVersion: '0.1.4' }), /signed for version 0.1.3/, 'wrong version');
// CRLF checkouts (Windows runners) must give the same answers: the lock version is found, and a
// signature file with CRLF line endings still verifies.
{
  const crlfRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-crlf-'));
  for (const rel of ['package.json', 'package-lock.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/tauri.conf.json']) {
    fs.mkdirSync(path.dirname(path.join(crlfRoot, rel)), { recursive: true });
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    fs.writeFileSync(path.join(crlfRoot, rel), text.replace(/\r?\n/g, '\r\n'));
  }
  assert.deepEqual(mismatches(readVersions(crlfRoot)), [], 'CRLF lock version must be found');
  assert.equal(readVersions(crlfRoot)['src-tauri/Cargo.lock'], readVersions(root)['src-tauri/Cargo.lock']);
  fs.rmSync(crlfRoot, { recursive: true, force: true });
  assert.deepEqual(verifyMinisign({ publicKeyB64: pubB64.replace(/\n/g, '\r\n'), data: payload, signatureText: sigText.replace(/\n/g, '\r\n'), expectedVersion: '0.1.3' }), { version: '0.1.3' }, 'CRLF signature file');
}
  const otherKey = path.join(tmp, 'other.key');
  tauri(['signer', 'generate', '--ci', '-w', otherKey, '-p', '', '-f'], { cwd: root, stdio: 'ignore' });
  assert.throws(() => verifyMinisign({ publicKeyB64: fs.readFileSync(`${otherKey}.pub`, 'utf8').trim(), data: payload, signatureText: sigText }), /different key/, 'wrong key');
  // The installer for 0.1.4 exists, but its signature is the one made for 0.1.3. The binding check must catch it.
  const rebound = path.join(tmp, 'rebound');
  fs.mkdirSync(rebound);
  fs.copyFileSync(zip, path.join(rebound, 'SecureVault_0.1.4_x64-setup.exe'));
  fs.copyFileSync(`${zip}.sig`, path.join(rebound, 'SecureVault_0.1.4_x64-setup.exe.sig'));
  assert.throws(() => buildManifest({ version: '0.1.4', notes: '', baseUrl: 'https://updates.example-feed.dev/securevault', dir: rebound, pubDate: '2026-12-28T00:00:00Z' }), /does not name version 0.1.4/);
  // A version that is not plain is refused.
  assert.throws(() => buildManifest({ version: '0.1.3-beta', notes: '', baseUrl: 'https://updates.example-feed.dev/securevault', dir: artifacts, pubDate: 'x' }), /plain/);
  // An unsigned artifact is refused.
  const unsignedDir = path.join(tmp, 'unsigned');
  fs.mkdirSync(unsignedDir);
  fs.writeFileSync(path.join(unsignedDir, 'SecureVault_0.1.3_x64-setup.exe'), 'x');
  assert.throws(() => buildManifest({ version: '0.1.3', notes: '', baseUrl: 'https://updates.example-feed.dev/securevault', dir: unsignedDir, pubDate: 'x' }), /Missing release artifact/);
  // A tampered payload still has the original signature, so the manifest hash check catches the change
  // on the client. Here the script only checks the version binding.
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// Versions: the repository is consistent, and a mismatch is reported.
const versions = readVersions(root);
assert.deepEqual(mismatches(versions), [], `version mismatch: ${JSON.stringify(versions)}`);
assert.deepEqual(mismatches({ a: '0.1.2', b: '0.1.1' }).length, 2);

// Offline signing: a disposable key signs a copy, the result verifies, production refuses an
// installer that was not Authenticode-checked, and a key file inside the repository is refused.
{
  const { signRelease, defaultAuthenticodeCheck, requirePublisher } = await import('../scripts/release/offline-sign.mjs');
  const offlineKey = path.join(tmp, 'offline.key');
  tauri(['signer', 'generate', '--ci', '-w', offlineKey, '-p', '', '-f'], { cwd: root, stdio: 'ignore' });
  const pubFile = path.join(tmp, 'offline.pub');
  fs.copyFileSync(`${offlineKey}.pub`, pubFile);
  const exe = path.join(tmp, 'SecureVault_0.1.5_x64-setup.exe');
  fs.writeFileSync(exe, 'synthetic installer, not a real program');
  const base = { exe, version: '0.1.5', keyFile: offlineKey, pubkeyFile: pubFile, baseUrl: 'https://updates.example-feed.dev/securevault', notes: 'Test release', kind: 'test' };
  const out = path.join(tmp, 'offline-out');
  signRelease({ ...base, outDir: out });
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'latest.json'), 'utf8')).version, '0.1.5');
  const log = fs.readFileSync(path.join(out, 'SIGNING-LOG.txt'), 'utf8');
  assert.ok(log.includes('kind: test'));
  const keyText = fs.readFileSync(offlineKey, 'utf8').trim();
  const keyDecoded = Buffer.from(keyText, 'base64').toString('utf8');
  assert.ok(!log.includes(keyText) && !log.includes(keyDecoded.split('\n')[1] ?? keyText), 'the signing log must not contain the key');
  // Production uses the real Authenticode check. Tests inject a fake check, because only Windows can run the real one.
  const valid = (subject) => () => ({ Status: 'Valid', Subject: subject });
  assert.throws(() => signRelease({ ...base, kind: 'production', outDir: path.join(tmp, 'prod-a') }), /publisher/, 'production needs a publisher');
  assert.throws(() => signRelease({ ...base, kind: 'production', publisher: 'Example Publisher', authenticodeCheck: () => ({ Status: 'NotSigned', Subject: '' }), outDir: path.join(tmp, 'prod-c') }), /NotSigned/, 'an unsigned installer is refused');
  assert.throws(() => signRelease({ ...base, kind: 'production', publisher: 'Example Publisher', authenticodeCheck: valid('CN=Other, O=Someone Else, C=US'), outDir: path.join(tmp, 'prod-d') }), /expected publisher/, 'a different publisher is refused');
  assert.throws(() => signRelease({ ...base, kind: 'production', publisher: 'Example Publisher', authenticodeCheck: valid('CN=Example, O=Example Publisher Ltd, C=US'), outDir: path.join(tmp, 'prod-e') }), /expected publisher/, 'a publisher name that only starts the same is refused');
  const prodOut = path.join(tmp, 'prod-ok');
  signRelease({ ...base, kind: 'production', publisher: 'Example Publisher', authenticodeCheck: valid('CN=Example, O=Example Publisher, C=US'), outDir: prodOut });
  assert.ok(fs.readFileSync(path.join(prodOut, 'SIGNING-LOG.txt'), 'utf8').includes('authenticode: Valid, publisher Example Publisher'));
  if (process.platform !== 'win32') {
    assert.throws(() => defaultAuthenticodeCheck(exe), /only on Windows/, 'the real check refuses to run off Windows');
  } else {
    // Real check on Windows: notepad.exe is signed by Microsoft, so the publisher check must pass for it and fail for another name.
    const notepad = path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'notepad.exe');
    const info = defaultAuthenticodeCheck(notepad);
    assert.equal(info.Status, 'Valid', 'notepad.exe must be Authenticode Valid');
    assert.deepEqual(requirePublisher(info, 'Microsoft Corporation'), { status: 'Valid', publisher: 'Microsoft Corporation' });
    assert.throws(() => requirePublisher(info, 'Not The Publisher'), /expected publisher/);
  }
  assert.throws(() => signRelease({ ...base, keyFile: path.join(root, 'package.json'), outDir: path.join(tmp, 'prod-b') }), /inside the repository/, 'key inside the repository');
}
console.log('Passed endpoint, key, signed-version, notes, end-to-end manifest and version consistency checks.');
