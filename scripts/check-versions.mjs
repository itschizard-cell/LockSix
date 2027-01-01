// Fails when the version differs between package.json, package-lock.json, Cargo.toml, Cargo.lock
// and tauri.conf.json. Run as part of npm test.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function readVersions(root) {
  const json = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));
  const cargoToml = fs.readFileSync(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
  const cargoLock = fs.readFileSync(path.join(root, 'src-tauri/Cargo.lock'), 'utf8');
  // Cargo.lock can have CRLF line endings on a Windows checkout, so the pattern accepts either.
  const lockEntry = cargoLock.match(/\[\[package\]\]\r?\nname = "securevault"\r?\nversion = "([^"]+)"/);
  return {
    'package.json': json('package.json').version,
    'package-lock.json (root)': json('package-lock.json').version,
    'package-lock.json (packages[""])': json('package-lock.json').packages[''].version,
    'src-tauri/Cargo.toml': cargoToml.match(/^version = "([^"]+)"/m)?.[1],
    'src-tauri/Cargo.lock': lockEntry?.[1],
    'src-tauri/tauri.conf.json': json('src-tauri/tauri.conf.json').version,
  };
}

export function mismatches(versions) {
  const values = [...new Set(Object.values(versions))];
  return values.length === 1 && values[0] ? [] : Object.entries(versions);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = readVersions(process.cwd());
  const bad = mismatches(found);
  if (bad.length) { console.error('Version mismatch:', found); process.exit(1); }
  console.log(`All manifests report ${Object.values(found)[0]}.`);
}
