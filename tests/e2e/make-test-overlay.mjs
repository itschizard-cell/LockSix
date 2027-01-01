// Writes the TEST-ONLY config overlay for the Windows UI test. It points the app at the local test
// feed on localhost and sets the per-run disposable public key. It does NOT go through
// scripts/release/make-release-config.mjs, which refuses localhost feeds on purpose. Production
// releases never use this overlay.
import fs from 'node:fs';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`missing --${name}`);
  return process.argv[i + 1];
}

const pubkey = fs.readFileSync(arg('pubkey-file'), 'utf8').trim();
const port = Number(arg('https-port'));
const overlay = {
  plugins: { updater: { pubkey, endpoints: [`https://localhost:${port}/latest.json`] } },
};
fs.writeFileSync(arg('out'), JSON.stringify(overlay, null, 2) + '\n');
console.log(`Wrote test overlay pointing at https://localhost:${port}/latest.json.`);
