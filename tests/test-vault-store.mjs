import fs from 'node:fs';
import assert from 'node:assert/strict';
import ts from 'typescript';

// Load src/vault-store.ts without a bundler. Type-only imports are erased by transpilation.
const source = fs.readFileSync(new URL('../src/vault-store.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
const { VaultStore } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

const entry = (id) => ({ id, name: id, username: 'u', password: 'synthetic-password', website: '', notes: '', tags: [], created_at: 'a', updated_at: 'a' });
const ids = (payload) => payload.entries.map(e => e.id);
const tick = () => new Promise(r => setTimeout(r, 0));

// Deferred-resolve helper so a test controls when a native save finishes.
function gate() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Simulated native side. It stores one revision per session and rejects any save whose base revision is stale.
function fakeNative() {
  const state = { sessionId: 1, revision: 0, payload: { entries: [] } };
  const calls = [];
  const holds = [];
  const save = (payload, sessionId, baseRevision) => {
    calls.push({ sessionId, baseRevision, ids: ids(payload) });
    const hold = holds.shift();
    const commit = async () => {
      if (sessionId !== state.sessionId) throw new Error('session ended');
      if (baseRevision !== state.revision) throw new Error('stale revision');
      state.payload = payload;
      state.revision += 1;
      return state.revision;
    };
    if (hold) return hold.promise.then(commit);
    return commit();
  };
  return { state, calls, holds, save };
}

// 1. Rapid edits run one at a time, and each one is built from the previous committed result.
{
  const native = fakeNative();
  const store = new VaultStore(native.save);
  store.open({ sessionId: 1, revision: 0, payload: { entries: [] } });
  const gateA = gate();
  native.holds.push(gateA);
  const first = store.update(p => ({ entries: [...p.entries, entry('A')] }));
  const second = store.update(p => ({ entries: [...p.entries, entry('B')] }));
  const third = store.update(p => ({ entries: p.entries.filter(e => e.id !== 'A') }));
  assert.equal(store.pending, true);
  gateA.resolve();
  await Promise.all([first, second, third]);
  assert.deepEqual(native.calls.map(c => c.baseRevision), [0, 1, 2]);
  assert.deepEqual(ids(native.state.payload), ['B']);
  assert.deepEqual(ids(store.payload), ['B']);
  assert.equal(store.pending, false);
}

// 2. A delayed save followed by another change must keep both entries, the Cancel-during-save case from F-01.
{
  const native = fakeNative();
  const store = new VaultStore(native.save);
  store.open({ sessionId: 1, revision: 0, payload: { entries: [entry('old')] } });
  const g = gate();
  native.holds.push(g);
  const slow = store.update(p => ({ entries: [...p.entries, entry('new')] }));
  // The UI would now refuse another user action while pending. Show that a later change still rebases on the first.
  const later = store.update(p => ({ entries: [...p.entries, entry('later')] }));
  g.resolve();
  await slow;
  await later;
  assert.deepEqual(ids(store.payload), ['old', 'new', 'later']);
  assert.deepEqual(ids(native.state.payload), ['old', 'new', 'later']);
}

// 3. A save the backend rejects leaves the committed state and revision unchanged, and later changes still work.
{
  const native = fakeNative();
  const store = new VaultStore(native.save);
  store.open({ sessionId: 1, revision: 0, payload: { entries: [entry('keep')] } });
  const failing = gate();
  native.holds.push(failing);
  const attempt = store.update(p => ({ entries: [...p.entries, entry('lost')] }));
  await tick(); // let the save start and attach to the held promise before it fails
  failing.reject(new Error('disk full'));
  await assert.rejects(attempt, /disk full/);
  assert.deepEqual(ids(store.payload), ['keep']);
  assert.equal(store.pending, false);
  await store.update(p => ({ entries: [...p.entries, entry('next')] }));
  assert.deepEqual(native.calls.map(c => c.baseRevision), [0, 0]);
  assert.deepEqual(ids(store.payload), ['keep', 'next']);
}

// 4. Lock while a save is in flight: the change is not shown, the old session cannot write, and the closed store stays closed.
{
  const native = fakeNative();
  const store = new VaultStore(native.save);
  store.open({ sessionId: 1, revision: 0, payload: { entries: [] } });
  const g = gate();
  native.holds.push(g);
  const pendingSave = store.update(p => ({ entries: [...p.entries, entry('x')] }));
  await tick(); // the native save is now in flight
  store.close();
  g.resolve();
  await assert.rejects(pendingSave, /locked while saving/);
  assert.equal(store.isOpen, false);
  assert.deepEqual(ids(store.payload), []);
  await assert.rejects(store.update(p => p), /Vault is locked/);
}

// 5. Profile switch: an old session's save finishes after a new session opened. It must not replace the new state.
{
  const native = fakeNative();
  const store = new VaultStore(native.save);
  store.open({ sessionId: 1, revision: 0, payload: { entries: [entry('owner-old')] } });
  const g = gate();
  native.holds.push(g);
  const oldSave = store.update(p => ({ entries: [...p.entries, entry('owner-new')] }));
  await tick(); // the old session's save is now in flight
  store.close();
  native.state.sessionId = 2;
  native.state.revision = 0;
  native.state.payload = { entries: [entry('wife')] };
  store.open({ sessionId: 2, revision: 0, payload: { entries: [entry('wife')] } });
  g.resolve();
  await assert.rejects(oldSave);
  assert.deepEqual(ids(store.payload), ['wife']);
  await store.update(p => ({ entries: [...p.entries, entry('wife-2')] }));
  assert.deepEqual(native.calls.at(-1), { sessionId: 2, baseRevision: 0, ids: ['wife', 'wife-2'] });
  assert.deepEqual(ids(store.payload), ['wife', 'wife-2']);
}

// 6. A change that cannot be applied, such as editing an entry that no longer exists, saves nothing.
{
  const native = fakeNative();
  const store = new VaultStore(native.save);
  store.open({ sessionId: 1, revision: 0, payload: { entries: [entry('one')] } });
  await assert.rejects(store.update(p => {
    if (!p.entries.some(e => e.id === 'missing')) throw new Error('Entry no longer exists');
    return p;
  }), /no longer exists/);
  assert.equal(native.calls.length, 0);
  assert.equal(store.pending, false);
}

// 7. The first queued change failing must not block the ones after it.
{
  const native = fakeNative();
  const store = new VaultStore(native.save);
  store.open({ sessionId: 1, revision: 0, payload: { entries: [] } });
  const bad = store.update(() => { throw new Error('bad change'); });
  const good = store.update(p => ({ entries: [...p.entries, entry('ok')] }));
  await assert.rejects(bad, /bad change/);
  await good;
  assert.deepEqual(ids(store.payload), ['ok']);
}

await tick();
console.log('Passed serialized save, rebase, rejected-save, lock-during-save, profile-switch and failed-change checks.');
