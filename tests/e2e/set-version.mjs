// Sets the app version in the working copy for one build. CI only. The edits are never committed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const version = process.argv[2];
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? '')) throw new Error('usage: set-version.mjs <x.y.z>');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function editJson(rel, change) {
  const file = path.join(root, rel);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  change(data);
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}
editJson('package.json', (d) => { d.version = version; });
editJson('package-lock.json', (d) => { d.version = version; d.packages[''].version = version; });
editJson('src-tauri/tauri.conf.json', (d) => { d.version = version; });
const cargo = path.join(root, 'src-tauri', 'Cargo.toml');
fs.writeFileSync(cargo, fs.readFileSync(cargo, 'utf8').replace(/^version = "[^"]+"/m, `version = "${version}"`));
console.log(`Set app version to ${version} in the working copy.`);
