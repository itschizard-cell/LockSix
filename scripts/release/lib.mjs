// Shared checks for the release scripts. Nothing here reads signing keys or passwords.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const PLAIN_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
// Reserved and placeholder names (RFC 2606 and RFC 6761) are never a real release feed.
const PLACEHOLDER_HOSTS = /(^|\.)(invalid|localhost|local|test|example)$|(^|\.)example\.(com|org|net)$/i;

// The update endpoint must be HTTPS with a public host, and must point at a latest.json file.
export function checkEndpoint(text) {
  let url;
  try { url = new URL(text); } catch { throw new Error('The update endpoint is not a URL.'); }
  if (url.protocol !== 'https:') throw new Error('The update endpoint must use https.');
  if (url.username || url.password) throw new Error('The update endpoint must not contain credentials.');
  if (url.search || url.hash) throw new Error('The update endpoint must not have a query or fragment.');
  if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|169\.254\.)/.test(url.hostname) || url.hostname === '[::1]') {
    throw new Error('The update endpoint must not be a private or loopback address.');
  }
  if (PLACEHOLDER_HOSTS.test(url.hostname) || !url.hostname.includes('.')) {
    throw new Error('The update endpoint is a placeholder host. Set the real HTTPS feed before releasing.');
  }
  if (!url.pathname.endsWith('/latest.json')) throw new Error('The update endpoint must end in latest.json.');
  return url.toString();
}

// A Tauri updater public key is the base64 of a minisign public key file.
export function checkPublicKey(b64) {
  const text = String(b64 ?? '').trim();
  if (!text) throw new Error('The updater public key is empty.');
  const decoded = Buffer.from(text, 'base64').toString('utf8');
  if (!decoded.startsWith('untrusted comment: minisign public key')) {
    throw new Error('The updater public key is not a minisign public key. Use the .pub file that the signer wrote, not the private key.');
  }
  if (decoded.includes('PRIVATE') || decoded.includes('secret key')) throw new Error('This looks like a private key. Never put it in a repository variable.');
  return text;
}

// The signature version the updater checks against requireSignedVersion.
export function signatureVersion(sigText) {
  const decoded = Buffer.from(String(sigText).trim(), 'base64').toString('utf8');
  const line = decoded.split(/\r?\n/).find(l => l.startsWith('trusted comment:'));
  if (!line) return null;
  const token = line.split(/\s+/).find(t => t.startsWith('version:'));
  return token ? token.slice('version:'.length) : null;
}

export function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function cleanNotes(text) {
  // eslint-disable-next-line no-control-regex
  return String(text ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, 4000);
}

export function installerNames(version) {
  // With createUpdaterArtifacts, Tauri 2 signs the NSIS installer itself. The .exe is both the
  // update package and the setup file, and the .sig beside it is the update signature.
  const exe = `SecureVault_${version}_x64-setup.exe`;
  return { exe, sig: `${exe}.sig` };
}

export function requireFile(dir, name) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) throw new Error(`Missing release artifact: ${name}`);
  return file;
}
