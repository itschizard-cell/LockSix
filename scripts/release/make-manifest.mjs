// Builds latest.json and SHA256SUMS.txt from the artifacts that tauri build produced. It does not
// sign anything. It checks that the signature names the version it is published under.
import fs from 'node:fs';
import path from 'node:path';
import { PLAIN_VERSION, checkEndpoint, cleanNotes, installerNames, requireFile, sha256, signatureVersion } from './lib.mjs';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

export function buildManifest({ version, notes, baseUrl, dir, pubDate }) {
  if (!PLAIN_VERSION.test(version ?? '')) throw new Error('The release version must be plain MAJOR.MINOR.PATCH.');
  const names = installerNames(version);
  const sigFile = requireFile(dir, names.sig);
  requireFile(dir, names.exe);
  const signature = fs.readFileSync(sigFile, 'utf8').trim();
  if (signatureVersion(signature) !== version) {
    throw new Error(`The signature does not name version ${version}. Sign with --app-version ${version}, as tauri build does.`);
  }
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  const url = `${base}/${names.exe}`;
  checkEndpoint(`${base}/latest.json`);
  return {
    version,
    notes: cleanNotes(notes),
    pub_date: pubDate,
    platforms: { 'windows-x86_64': { signature, url } },
  };
}

// Only for direct use from the command line.
if (process.argv[1] && process.argv[1].endsWith('make-manifest.mjs')) {
  const version = arg('version');
  const dir = arg('dir');
  const outDir = arg('out');
  const notesFile = arg('notes');
  const baseUrl = arg('base-url');
  const notes = notesFile ? fs.readFileSync(notesFile, 'utf8') : '';
  const manifest = buildManifest({ version, notes, baseUrl, dir, pubDate: arg('pub-date') ?? new Date().toISOString() });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const names = installerNames(version);
  const files = [names.exe, names.sig].filter(n => fs.existsSync(path.join(dir, n)));
  for (const name of files) fs.copyFileSync(path.join(dir, name), path.join(outDir, name));
  const sums = [...files, 'latest.json'].map(name => `${sha256(path.join(outDir, name))}  ${name}`);
  fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
  console.log(`Wrote latest.json and SHA256SUMS.txt for ${version} with ${files.length} installer files.`);
}
