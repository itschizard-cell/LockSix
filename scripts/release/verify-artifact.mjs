// Independent minisign check for an updater package, run before a release is drafted. It uses
// Node's Ed25519 and BLAKE2b-512. It does not read any private key. It checks the file against the
// public key, the key id, and the version in the signed trusted comment.
import crypto from 'node:crypto';
import fs from 'node:fs';

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function verifyMinisign({ publicKeyB64, data, signatureText, expectedVersion }) {
  const pubLines = Buffer.from(publicKeyB64.trim(), 'base64').toString('utf8').split(/\r?\n/);
  const pub = Buffer.from(pubLines[1].trim(), 'base64');
  if (pub.length !== 42 || pub.subarray(0, 2).toString() !== 'Ed') throw new Error('Unsupported public key format.');
  const keyId = pub.subarray(2, 10);
  const pk = pub.subarray(10);

  const lines = Buffer.from(signatureText.trim(), 'base64').toString('utf8').split(/\r?\n/);
  if (lines.length < 4 || !lines[2].startsWith('trusted comment: ')) throw new Error('Malformed signature file.');
  const sig = Buffer.from(lines[1].trim(), 'base64');
  if (sig.length !== 74 || sig.subarray(0, 2).toString() !== 'ED') throw new Error('Unsupported signature algorithm.');
  if (!sig.subarray(2, 10).equals(keyId)) throw new Error('The signature was made with a different key.');
  const trusted = lines[2].slice('trusted comment: '.length);
  const globalSig = Buffer.from(lines[3].trim(), 'base64');

  const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, pk]), format: 'der', type: 'spki' });
  const digest = crypto.createHash('blake2b512').update(data).digest();
  if (!crypto.verify(null, digest, key, sig.subarray(10))) throw new Error('The signature verification failed.');
  if (!crypto.verify(null, Buffer.concat([sig.subarray(10), Buffer.from(trusted)]), key, globalSig)) {
    throw new Error('The trusted comment signature failed.');
  }
  const version = trusted.split(/\s+/).find(t => t.startsWith('version:'))?.slice('version:'.length) ?? null;
  if (expectedVersion !== undefined && version !== expectedVersion) {
    throw new Error(`The package is signed for version ${version ?? 'none'}, not ${expectedVersion}.`);
  }
  return { version };
}

if (process.argv[1] && process.argv[1].endsWith('verify-artifact.mjs')) {
  const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const publicKeyB64 = process.env.SECUREVAULT_UPDATER_PUBKEY;
  if (!publicKeyB64) throw new Error('Set SECUREVAULT_UPDATER_PUBKEY to the public key to check against.');
  const file = arg('file');
  const sigFile = arg('sig') ?? `${file}.sig`;
  const result = verifyMinisign({
    publicKeyB64,
    data: fs.readFileSync(file),
    signatureText: fs.readFileSync(sigFile, 'utf8'),
    expectedVersion: arg('version'),
  });
  console.log(`Signature verified for version ${result.version}.`);
}
