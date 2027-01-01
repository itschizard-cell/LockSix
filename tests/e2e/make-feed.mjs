// Builds the disposable package set for the test feed. Output:
//   pkg/valid.exe       the signed 0.1.3 test installer (copied, not moved)
//   pkg/valid.sig       its updater signature text
//   pkg/slow.exe        the same bytes, served slowly so a download can be cancelled
//   pkg/tampered.exe    one byte changed, so the signature must fail
// Test use only. Every file is disposable and signed with the per-run test key.
import fs from 'node:fs';
import path from 'node:path';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`missing --${name}`);
  return process.argv[i + 1];
}

const installer = arg('installer');
const sigFile = arg('sig');
const out = arg('out');
const pkg = path.join(out, 'pkg');
fs.mkdirSync(pkg, { recursive: true });

fs.copyFileSync(installer, path.join(pkg, 'valid.exe'));
fs.copyFileSync(sigFile, path.join(pkg, 'valid.sig'));
fs.copyFileSync(installer, path.join(pkg, 'slow.exe'));

const bytes = fs.readFileSync(installer);
const middle = Math.floor(bytes.length / 2);
bytes[middle] ^= 0x01;
fs.writeFileSync(path.join(pkg, 'tampered.exe'), bytes);
console.log(`Wrote test packages to ${pkg}: valid, slow, tampered (one bit flipped at offset ${middle}).`);
