// Writes the release-only Tauri config overlay with the real endpoint and public key. It does not
// turn on updater signing: the build job runs without the signing key, and a separate job signs the
// installer with `tauri signer sign`. The values come from CI variables. The output file is temporary and is
// never committed. The overlay holds only public values.
import fs from 'node:fs';
import { checkEndpoint, checkPublicKey } from './lib.mjs';

const out = process.argv[2];
if (!out) throw new Error('Usage: make-release-config.mjs <output.json>');
const endpoint = checkEndpoint(process.env.SECUREVAULT_UPDATE_ENDPOINT ?? '');
const pubkey = checkPublicKey(process.env.SECUREVAULT_UPDATER_PUBKEY ?? '');
const overlay = {
  plugins: { updater: { pubkey, endpoints: [endpoint] } },
};
fs.writeFileSync(out, JSON.stringify(overlay, null, 2) + '\n', { mode: 0o600 });
console.log(`Wrote release overlay for ${new URL(endpoint).host}.`);
