import fs from 'node:fs';
import assert from 'node:assert/strict';
import ts from 'typescript';

// Loads the real TypeScript modules without a bundler. The backend is a fake. The Rust side is
// covered by the Rust tests in src-tauri/src/updater.rs and by the Windows runbook.
const load = async (file) => {
  const source = fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
};
const { UpdateController, isStrictlyNewer, cleanNotes, readCheckResult, parseVersion } = await load('updater-core.ts');
const { VaultStore } = await load('vault-store.ts');

const INSTALLED = '0.1.2';
const offer = (version, notes = 'Synthetic notes') => ({ currentVersion: INSTALLED, available: { version, notes } });
const none = { currentVersion: INSTALLED, available: null };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const tick = () => new Promise(r => setTimeout(r, 0));

// Fake backend. Every method call is recorded by one wrapper. Tests change behavior by replacing
// entries in backend.impl, so no call can slip past the recorder.
function fakeBackend(overrides = {}) {
  const calls = [];
  const defaults = {
    check: async () => none,
    download: async (onEvent) => { onEvent({ event: 'started', data: { contentLength: 100 } }); onEvent({ event: 'chunk', data: { length: 50, downloaded: 50 } }); onEvent({ event: 'finished' }); },
    install: async () => {},
    discard: async () => {},
    prepareInstall: async () => {},
    nativeLocked: async () => true,
  };
  const impl = { ...defaults, ...overrides };
  const backend = { calls, impl };
  for (const name of Object.keys(defaults)) {
    backend[name] = (...args) => { calls.push(name); return impl[name](...args); };
  }
  return backend;
}

// 1. Current version and no update
{
  const b = fakeBackend({ check: async () => none });
  const c = new UpdateController(b, INSTALLED);
  await c.check();
  assert.equal(c.status.kind, 'current');
  assert.deepEqual(b.calls, ['check'], 'no download or install without approval');
}

// 2. Newer release: shown with notes, not downloaded
{
  const b = fakeBackend({ check: async () => offer('0.1.3', 'Fixes stale saves.') });
  const c = new UpdateController(b, INSTALLED);
  await c.check();
  assert.equal(c.status.kind, 'available');
  assert.equal(c.status.offer.version, '0.1.3');
  assert.equal(c.status.offer.notes, 'Fixes stale saves.');
  assert.deepEqual(b.calls, ['check'], 'a newer version is never downloaded before the user approves');
}

// 3. Offline / network failure keeps the vault usable and can be retried
{
  let online = false;
  const b = fakeBackend({ check: async () => { if (!online) throw new Error('Could not reach the update feed. SecureVault works offline.'); return none; } });
  const c = new UpdateController(b, INSTALLED);
  await c.check();
  assert.equal(c.status.kind, 'error');
  assert.match(c.status.message, /works offline/);
  assert.equal(c.busy, false, 'a failed check leaves the panel usable');
  online = true;
  await c.check();
  assert.equal(c.status.kind, 'current', 'retry after reconnecting');
}

// 4. Malformed manifests and responses
for (const raw of [
  'not-an-object',
  null,
  { currentVersion: '0.9.9', available: null },
  { currentVersion: INSTALLED, available: { version: '0.1.3.4' } },
  { currentVersion: INSTALLED, available: { version: '0.1.3-beta.1' } },
  { currentVersion: INSTALLED, available: { version: 3 } },
  { currentVersion: INSTALLED, available: 'string' },
]) {
  const b = fakeBackend({ check: async () => raw });
  const c = new UpdateController(b, INSTALLED);
  await c.check();
  assert.equal(c.status.kind, 'error', `malformed response ${JSON.stringify(raw)} must be an error`);
  assert.deepEqual(b.calls, ['check'], 'malformed responses never reach download');
}
// Notes that are not text are treated as empty, not rendered
assert.equal(readCheckResult({ currentVersion: INSTALLED, available: { version: '0.1.3', notes: { html: 1 } } }, INSTALLED).offer.notes, '');

// 5. Invalid signature: the download fails, nothing is installed, bytes are dropped
{
  const b = fakeBackend({ download: async () => { throw new Error('The update was rejected because its signature did not verify. Nothing was installed.'); } });
  b.impl.check = async () => offer('0.1.3');
  const c = new UpdateController(b, INSTALLED);
  await c.check();
  c.requestInstall();
  await c.approveInstall();
  assert.equal(c.status.kind, 'error');
  assert.match(c.status.message, /signature did not verify/);
  assert.ok(!b.calls.includes('install'), 'an unverified package is never installed');
  assert.ok(b.calls.includes('discard'), 'bytes from a failed download are discarded');
}

// 6. Downgrade and same-version attempts are refused before any download
for (const version of ['0.1.1', '0.1.2', '0.0.1']) {
  const b = fakeBackend({ check: async () => offer(version) });
  const c = new UpdateController(b, INSTALLED);
  await c.check();
  assert.equal(c.status.kind, 'error', `${version} must not be offered`);
  assert.match(c.status.message, /not newer/);
  c.requestInstall();
  assert.equal(c.status.kind, 'error', 'a refused version cannot be confirmed');
  assert.deepEqual(b.calls, ['check']);
}
assert.equal(isStrictlyNewer('0.1.10', '0.1.9'), true, 'numeric, not string, comparison');
assert.equal(isStrictlyNewer('0.2.0', '0.10.0'), false);
assert.equal(isStrictlyNewer('garbage', INSTALLED), false);
assert.equal(parseVersion('01.1.1'), null, 'leading zeros are not plain versions');

// 7. Duplicate clicks
{
  const gate = deferred();
  const b = fakeBackend({ check: async () => { await gate.promise; return offer('0.1.3'); } });
  const c = new UpdateController(b, INSTALLED);
  const first = c.check();
  const second = c.check();
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(b.calls.filter(x => x === 'check').length, 1, 'second check click ignored');
}
{
  const b = fakeBackend({ check: async () => offer('0.1.3') });
  const c = new UpdateController(b, INSTALLED);
  await c.check();
  c.requestInstall(); c.requestInstall();
  const gate = deferred();
  b.impl.prepareInstall = async () => { await gate.promise; };
  const a = c.approveInstall();
  const again = c.approveInstall();
  await tick();
  gate.resolve();
  await Promise.all([a, again]);
  assert.equal(b.calls.filter(x => x === 'prepareInstall').length, 1, 'double confirm locks once');
  assert.equal(b.calls.filter(x => x === 'download').length, 1, 'double confirm downloads once');
  assert.equal(b.calls.filter(x => x === 'install').length, 1);
}

// 8. Cancellation
{
  const gate = deferred();
  const b = fakeBackend({ check: async () => offer('0.1.3'), download: async () => { await gate.promise; throw new Error('cancelled by the user'); } });
  const c = new UpdateController(b, INSTALLED);
  await c.check();
  c.requestInstall();
  const run = c.approveInstall();
  await tick();
  assert.equal(c.status.kind, 'downloading');
  await c.cancel();
  gate.resolve();
  await run;
  assert.equal(c.status.kind, 'idle');
  assert.match(c.status.note, /cancelled/);
  assert.ok(b.calls.includes('discard'));
  assert.ok(!b.calls.includes('install'), 'a cancelled download is never installed');
}
{
  // Download finishes after cancel: the bytes are discarded and install does not run
  const gate = deferred();
  const b = fakeBackend({ check: async () => offer('0.1.3'), download: async () => { await gate.promise; } });
  const c = new UpdateController(b, INSTALLED);
  await c.check(); c.requestInstall();
  const run = c.approveInstall();
  await tick();
  await c.cancel();
  gate.resolve(); await run;
  assert.equal(c.status.note && c.status.note.includes('cancelled'), true);
  assert.ok(!b.calls.includes('install'));
}
{
  // Cancel while only confirming returns to the offer without locking anything
  const b = fakeBackend({ check: async () => offer('0.1.3') });
  const c = new UpdateController(b, INSTALLED);
  await c.check(); c.requestInstall();
  await c.cancel();
  assert.equal(c.status.kind, 'available');
  assert.deepEqual(b.calls, ['check'], 'cancel before approval does not lock or download');
}
{
  // Cancel during install is ignored
  const gate = deferred();
  const b = fakeBackend({ check: async () => offer('0.1.3'), install: async () => { await gate.promise; } });
  const c = new UpdateController(b, INSTALLED);
  await c.check(); c.requestInstall();
  const run = c.approveInstall();
  await tick();
  assert.equal(c.status.kind, 'installing');
  await c.cancel();
  assert.equal(c.status.kind, 'installing');
  gate.resolve(); await run;
}

// 9. Save and lock races
{
  // A save is still pending: prepare refuses, so nothing is locked by the update and nothing downloads
  const b = fakeBackend({ check: async () => offer('0.1.3'), prepareInstall: async () => { throw new Error('A change is still being saved. The update did not start.'); } });
  const c = new UpdateController(b, INSTALLED);
  await c.check(); c.requestInstall(); await c.approveInstall();
  assert.equal(c.status.kind, 'error');
  assert.match(c.status.message, /still being saved/);
  assert.ok(!b.calls.includes('download') && !b.calls.includes('install'));
}
{
  // The native vault is still unlocked: the update stops before download
  const b = fakeBackend({ check: async () => offer('0.1.3'), nativeLocked: async () => false });
  const c = new UpdateController(b, INSTALLED);
  await c.check(); c.requestInstall(); await c.approveInstall();
  assert.equal(c.status.kind, 'error');
  assert.match(c.status.message, /still unlocked/);
  assert.ok(!b.calls.includes('download'));
}
{
  // The native side refuses install while the key is present, even if the UI said it was locked
  const b = fakeBackend({ check: async () => offer('0.1.3'), install: async () => { throw new Error('Lock the vault before installing an update. Nothing was installed.'); } });
  const c = new UpdateController(b, INSTALLED);
  await c.check(); c.requestInstall(); await c.approveInstall();
  assert.equal(c.status.kind, 'error');
  assert.match(c.status.message, /Lock the vault/);
}
{
  // Real save queue: a save in flight finishes before prepare can lock or download
  const saves = [];
  let release;
  const store = new VaultStore((payload, sessionId, baseRevision) => new Promise((resolve) => {
    saves.push({ count: payload.entries.length, sessionId, baseRevision });
    release = () => resolve(baseRevision + 1);
  }));
  store.open({ sessionId: 3, revision: 0, payload: { entries: [] } });
  const pendingSave = store.update(p => ({ entries: [...p.entries, { id: 'a' }] }));
  const order = [];
  const b = fakeBackend({
    check: async () => offer('0.1.3'),
    prepareInstall: async () => {
      order.push('prepare-start');
      await store.settled();
      if (store.pending) throw new Error('A change is still being saved. The update did not start.');
      if (store.lastFailed) throw new Error('The last change was not saved.');
      order.push('locked');
    },
    download: async () => { order.push('download'); },
  });
  const c = new UpdateController(b, INSTALLED);
  await c.check(); c.requestInstall();
  const run = c.approveInstall();
  await tick();
  assert.equal(store.pending, true);
  assert.deepEqual(order, ['prepare-start'], 'prepare waits behind the pending save');
  release();
  await pendingSave;
  await run;
  assert.deepEqual(order, ['prepare-start', 'locked', 'download'], 'save finished before lock and download');
  assert.equal(store.payload.entries.length, 1, 'the save reached the committed state');
}
{
  // A failed save blocks the install until a later change succeeds
  const store = new VaultStore(async () => { throw new Error('disk full'); });
  store.open({ sessionId: 1, revision: 0, payload: { entries: [] } });
  await store.update(p => p).catch(() => undefined);
  await store.update(p => ({ entries: [...p.entries, { id: 'x' }] })).catch(() => undefined);
  assert.equal(store.lastFailed, true);
  const b = fakeBackend({
    check: async () => offer('0.1.3'),
    prepareInstall: async () => { await store.settled(); if (store.lastFailed) throw new Error('The last change was not saved.'); },
  });
  const c = new UpdateController(b, INSTALLED);
  await c.check(); c.requestInstall(); await c.approveInstall();
  assert.equal(c.status.kind, 'error');
  assert.ok(!b.calls.includes('download') && !b.calls.includes('install'), 'a failed save never gets installed over');
}

// 10. Interrupted download and restart recovery
{
  const b = fakeBackend({ check: async () => offer('0.1.3'), download: async (onEvent) => { onEvent({ event: 'started', data: { contentLength: 100 } }); throw new Error('Could not reach the update feed. SecureVault works offline, so try again when you are connected.'); } });
  const c = new UpdateController(b, INSTALLED);
  await c.check(); c.requestInstall(); await c.approveInstall();
  assert.equal(c.status.kind, 'error');
  assert.ok(b.calls.includes('discard'), 'partial download is discarded');
  assert.ok(!b.calls.includes('install'));
  // A fresh controller after restart starts idle and cannot install without a new check and approval
  const restarted = new UpdateController(fakeBackend(), INSTALLED);
  restarted.requestInstall();
  await restarted.approveInstall();
  assert.equal(restarted.status.kind, 'idle', 'no staged update survives a restart');
  assert.deepEqual(restarted.status, { kind: 'idle', currentVersion: INSTALLED });
}

// 11. Install happens once the vault is locked and the download is verified; a clean install path
{
  const b = fakeBackend({ check: async () => offer('0.1.3') });
  const c = new UpdateController(b, INSTALLED);
  await c.check(); c.requestInstall(); await c.approveInstall();
  assert.deepEqual(b.calls, ['check', 'prepareInstall', 'nativeLocked', 'download', 'install'], 'order: lock, verify, install');
  assert.equal(c.status.kind, 'installing');
}

// 12. The unlock form is blocked while a step runs
{
  const gate = deferred();
  const b = fakeBackend({ check: async () => offer('0.1.3'), download: async () => { await gate.promise; } });
  const c = new UpdateController(b, INSTALLED);
  await c.check(); c.requestInstall();
  const run = c.approveInstall();
  await tick();
  assert.equal(c.busy, true, 'busy while downloading, so unlock stays disabled');
  gate.resolve(); await run;
}

// 13. Notes are cleaned and capped, and progress is reported
assert.equal(cleanNotes('a\u0000b\u0007c\nd'), 'abc\nd');
assert.equal(cleanNotes('x'.repeat(5000)).length, 4000);
assert.equal(cleanNotes(42), '');
{
  const b = fakeBackend({ check: async () => offer('0.1.3'), download: async (onEvent) => { onEvent({ event: 'started', data: { contentLength: 200 } }); onEvent({ event: 'chunk', data: { length: 50, downloaded: 50 } }); } });
  const seen = [];
  const c = new UpdateController(b, INSTALLED);
  c.subscribe(s => seen.push(s));
  await c.check(); c.requestInstall(); const run = c.approveInstall(); await run;
  const downloading = seen.filter(s => s.kind === 'downloading');
  assert.ok(downloading.some(s => s.downloaded === 50 && s.total === 200));
}

console.log('Passed update check, malformed response, signature, downgrade, duplicate click, cancellation, save/lock race, restart and progress checks.');
