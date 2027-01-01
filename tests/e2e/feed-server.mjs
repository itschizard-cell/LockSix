// Test-only update feed for the Windows UI test. It serves manifests that a scenario switch
// chooses, and disposable packages built by make-feed.mjs. The HTTPS listener binds 127.0.0.1
// and uses a throwaway certificate that the CI runner trusts. The control listener is plain HTTP
// on 127.0.0.1 and is used only by the UI test. This is never a production feed.
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`missing --${name}`);
  return process.argv[i + 1];
}

const feedDir = path.resolve(arg('feed'));
const httpsPort = Number(arg('https-port'));
const controlPort = Number(arg('control-port'));
const base = `https://localhost:${httpsPort}`;
const MIB = 1024 * 1024;
const OVERSIZE = 200 * MIB + 1;

// Scenario table. A scenario picks the manifest version and which package the feed serves.
const SCENARIOS = {
  same: { version: '0.1.2', pkg: 'valid' },
  newer: { version: '0.1.3', pkg: 'valid' },
  tampered: { version: '0.1.3', pkg: 'tampered' },
  'version-binding': { version: '0.1.4', pkg: 'valid' },
  downgrade: { version: '0.1.1', pkg: 'valid' },
  malformed: null,
  'oversize-declared': { version: '0.1.3', pkg: 'oversize-declared' },
  'oversize-chunked': { version: '0.1.3', pkg: 'oversize-chunked' },
  slow: { version: '0.1.3', pkg: 'slow' },
};

let scenario = 'same';
const log = [];
const signature = fs.readFileSync(path.join(feedDir, 'pkg', 'valid.sig'), 'utf8');

function manifest(name) {
  const entry = SCENARIOS[name];
  if (entry === null) return '{"version": "0.1.3", "platforms": ';
  return JSON.stringify({
    version: entry.version,
    notes: `Disposable test release ${entry.version}. Not for distribution.`,
    pub_date: '2026-12-28T00:00:00Z',
    platforms: { 'windows-x86_64': { signature, url: `${base}/pkg/${entry.pkg}.exe` } },
  });
}

function streamZeros(res, total, chunkSize, delayMs) {
  let sent = 0;
  const chunk = Buffer.alloc(chunkSize);
  const pump = () => {
    if (res.destroyed) return;
    if (sent >= total) return res.end();
    const size = Math.min(chunkSize, total - sent);
    sent += size;
    res.write(size === chunkSize ? chunk : chunk.subarray(0, size));
    if (delayMs) setTimeout(pump, delayMs); else setImmediate(pump);
  };
  pump();
}

function servePackage(req, res, name) {
  const file = path.join(feedDir, 'pkg', `${name}.exe`);
  if (name === 'oversize-declared') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(OVERSIZE) });
    return streamZeros(res, OVERSIZE, MIB, 0);
  }
  if (name === 'oversize-chunked') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    return streamZeros(res, OVERSIZE, MIB, 0);
  }
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  const size = fs.statSync(file).size;
  if (name === 'slow') return throttle(file, res, size);
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) });
  fs.createReadStream(file).pipe(res);
}

function throttle(file, res, size) {
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) });
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(64 * 1024);
  let pos = 0;
  let closed = false;
  // Closing can be reached from the close event and from the timer, so it runs once. A second close
  // threw EBADF and stopped the feed in run 52869578342, after a cancelled download.
  const close = () => {
    if (closed) return;
    closed = true;
    try { fs.closeSync(fd); } catch {}
  };
  const step = () => {
    if (closed) return;
    if (res.destroyed) { close(); return; }
    const n = fs.readSync(fd, buf, 0, buf.length, pos);
    if (n <= 0) { close(); return res.end(); }
    pos += n;
    res.write(Buffer.from(buf.subarray(0, n)));
    setTimeout(step, 100);
  };
  res.on('close', close);
  step();
}

function handle(req, res) {
  const url = new URL(req.url, base);
  const entry = { time: new Date().toISOString(), method: req.method, path: url.pathname, scenario };
  log.push(entry);
  if (url.pathname === '/latest.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(manifest(scenario));
  }
  if (url.pathname.startsWith('/pkg/')) {
    return servePackage(req, res, url.pathname.slice('/pkg/'.length).replace(/\.exe$/, ''));
  }
  res.writeHead(404);
  res.end();
}

https.createServer({ key: fs.readFileSync(arg('key')), cert: fs.readFileSync(arg('cert')) }, handle)
  .listen(httpsPort, '127.0.0.1', () => console.log(`feed https://127.0.0.1:${httpsPort}`));

// Control listener: set the scenario, read the request log.
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/scenario' && req.method === 'POST') {
    const name = url.searchParams.get('name');
    if (!(name in SCENARIOS)) { res.writeHead(400); return res.end('unknown scenario'); }
    scenario = name;
    return res.end(name);
  }
  if (url.pathname === '/log') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(log));
  }
  res.writeHead(404);
  res.end();
}).listen(controlPort, '127.0.0.1', () => console.log(`control http://127.0.0.1:${controlPort}`));
