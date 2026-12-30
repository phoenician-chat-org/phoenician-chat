// Tests js/lib/backends/host.js against the real node/slots.js backed by
// a tmpdir - i.e. the exact seam Electron's renderer/main split introduces
// (host.js on the renderer side, slots.js on the main-process side), minus
// Electron and IPC themselves. window.phoenicianHost in production is just
// this same {listSlots, createSlot, writeSlot} shape, wired across
// contextBridge instead of called directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHostBackend } from '../../../js/lib/backends/host.js';
import { listSlots, createSlot, writeSlot } from '../../../node/slots.js';

async function freshHost() {
  const root = await mkdtemp(path.join(tmpdir(), 'phoenician-host-test-'));
  const host = {
    listSlots: () => listSlots(root),
    createSlot: (doc) => createSlot(root, doc),
    writeSlot: (id, doc) => writeSlot(root, id, doc),
  };
  return { root, host };
}

test('get() on a fresh profile (no slots yet) creates one and returns undefined for every key', async () => {
  const { root, host } = await freshHost();
  const backend = createHostBackend(host);

  assert.equal(await backend.get('phoenician.contacts'), undefined);
  assert.equal(await backend.get('phoenician.security'), undefined);
  assert.equal(await backend.get('phoenician.onboarded'), undefined);
  assert.equal(await backend.get('phoenician.separator'), undefined);

  const slots = await listSlots(root);
  assert.equal(slots.length, 1, 'a slot should have been created on first access');

  await rm(root, { recursive: true, force: true });
});

test('a second host backend instance over the same profile reuses the one slot rather than creating another', async () => {
  const { root, host } = await freshHost();
  await createHostBackend(host).get('phoenician.onboarded');
  await createHostBackend(host).get('phoenician.onboarded');

  assert.equal((await listSlots(root)).length, 1);

  await rm(root, { recursive: true, force: true });
});

test('set()/get() round-trips each key to its mapped document path', async () => {
  const { root, host } = await freshHost();
  const backend = createHostBackend(host);

  const contacts = [{ id: 'c1', name: 'Bob' }];
  const security = { salt: 'abc', normalHash: 'n', duressHash: 'd' };
  const profile = { phoenician: 1, type: 'encrypted-profile', iv: 'x', ciphertext: 'y' };

  await backend.set('phoenician.contacts', contacts);
  await backend.set('phoenician.security', security);
  await backend.set('phoenician.onboarded', true);
  await backend.set('phoenician.separator', 'space');
  await backend.set('phoenician.profile', profile);

  assert.deepEqual(await backend.get('phoenician.contacts'), contacts);
  assert.deepEqual(await backend.get('phoenician.security'), security);
  assert.equal(await backend.get('phoenician.onboarded'), true);
  assert.equal(await backend.get('phoenician.separator'), 'space');
  assert.deepEqual(await backend.get('phoenician.profile'), profile);

  // And on disk, they landed at exactly the paths storage.js/store.js expect.
  const [{ doc }] = await listSlots(root);
  assert.deepEqual(doc.contacts, contacts);
  assert.deepEqual(doc.security, security);
  assert.equal(doc.meta.onboarded, true);
  assert.equal(doc.meta.separator, 'space');
  assert.deepEqual(doc.profile, profile);

  await rm(root, { recursive: true, force: true });
});

test('set() on one key does not disturb a value already set at a different path', async () => {
  const { root, host } = await freshHost();
  const backend = createHostBackend(host);

  await backend.set('phoenician.onboarded', true);
  await backend.set('phoenician.separator', 'none');

  assert.equal(await backend.get('phoenician.onboarded'), true);
  assert.equal(await backend.get('phoenician.separator'), 'none');

  await rm(root, { recursive: true, force: true });
});

test('remove() deletes only the targeted key and leaves the rest of the document intact', async () => {
  const { root, host } = await freshHost();
  const backend = createHostBackend(host);

  await backend.set('phoenician.contacts', [{ id: 'c1' }]);
  await backend.set('phoenician.onboarded', true);

  await backend.remove('phoenician.contacts');

  assert.equal(await backend.get('phoenician.contacts'), undefined);
  assert.equal(await backend.get('phoenician.onboarded'), true);

  await rm(root, { recursive: true, force: true });
});

test('remove() accepts an array of keys, matching the backend contract used elsewhere', async () => {
  const { root, host } = await freshHost();
  const backend = createHostBackend(host);

  await backend.set('phoenician.contacts', [{ id: 'c1' }]);
  await backend.set('phoenician.security', { salt: 'x' });
  await backend.set('phoenician.onboarded', true);

  await backend.remove(['phoenician.contacts', 'phoenician.security']);

  assert.equal(await backend.get('phoenician.contacts'), undefined);
  assert.equal(await backend.get('phoenician.security'), undefined);
  assert.equal(await backend.get('phoenician.onboarded'), true);

  await rm(root, { recursive: true, force: true });
});

test('setMany() writes every entry in a single writeSlot call', async () => {
  const { root, host } = await freshHost();
  let writeCount = 0;
  const countingHost = {
    ...host,
    writeSlot: (...args) => { writeCount += 1; return host.writeSlot(...args); },
  };
  const backend = createHostBackend(countingHost);
  await backend.get('phoenician.onboarded'); // establishes the slot first

  writeCount = 0;
  await backend.setMany({ 'phoenician.contacts': [{ id: 'c1' }], 'phoenician.security': { salt: 'y' } });

  assert.equal(writeCount, 1, 'setMany should be a single atomic write, not one per key');
  assert.deepEqual(await backend.get('phoenician.contacts'), [{ id: 'c1' }]);
  assert.deepEqual(await backend.get('phoenician.security'), { salt: 'y' });

  await rm(root, { recursive: true, force: true });
});

test('a write from another host-backend instance is picked up before the next mutation, not clobbered', async () => {
  const { root, host } = await freshHost();
  const backendA = createHostBackend(host);
  const backendB = createHostBackend(host);

  await backendA.set('phoenician.onboarded', true); // establishes the slot, seq advances
  await backendB.get('phoenician.onboarded'); // B caches the slot at its current seq

  await backendA.set('phoenician.separator', 'space'); // A writes again, seq advances further

  // B's next mutation must re-read before writing, or this would throw a
  // seq-conflict error from the underlying writeSlot (see slots.test.mjs).
  await backendB.set('phoenician.onboarded', false);

  assert.equal(await backendA.get('phoenician.onboarded'), false);
  assert.equal(await backendA.get('phoenician.separator'), 'space');

  await rm(root, { recursive: true, force: true });
});

test('get() throws for a key outside the known set, rather than silently returning undefined', async () => {
  const { root, host } = await freshHost();
  const backend = createHostBackend(host);
  await assert.rejects(backend.get('phoenician.somethingElse'), /unknown key/);

  await rm(root, { recursive: true, force: true });
});

// --- slotId pinning (the CLI's multi-profile case) ---------------------------

test('with slotId given, the backend operates on that slot even when other slots exist', async () => {
  const { root, host } = await freshHost();

  const a = await createSlot(root, {});
  const b = await createSlot(root, {});
  await writeSlot(root, a.id, { ...a.doc, meta: { onboarded: true } });
  await writeSlot(root, b.id, { ...b.doc, meta: { onboarded: false } });

  const backendA = createHostBackend(host, { slotId: a.id });
  const backendB = createHostBackend(host, { slotId: b.id });

  assert.equal(await backendA.get('phoenician.onboarded'), true);
  assert.equal(await backendB.get('phoenician.onboarded'), false);

  await rm(root, { recursive: true, force: true });
});

test('with slotId given, the backend never creates a new slot', async () => {
  const { root, host } = await freshHost();
  const { id } = await createSlot(root, {});

  const backend = createHostBackend(host, { slotId: id });
  await backend.get('phoenician.onboarded');

  assert.equal((await listSlots(root)).length, 1, 'no extra slot should have been created');

  await rm(root, { recursive: true, force: true });
});

test('with slotId given, mutations write to that slot and are visible to a fresh lookup by id', async () => {
  const { root, host } = await freshHost();
  const { id } = await createSlot(root, {});

  const backend = createHostBackend(host, { slotId: id });
  await backend.set('phoenician.contacts', [{ id: 'c1' }]);

  const [slot] = await listSlots(root);
  assert.equal(slot.id, id);
  assert.deepEqual(slot.doc.contacts, [{ id: 'c1' }]);

  await rm(root, { recursive: true, force: true });
});

test('with a slotId that does not exist, get() throws rather than silently creating or picking another slot', async () => {
  const { root, host } = await freshHost();
  await createSlot(root, {}); // a real slot exists, but not the one asked for

  const backend = createHostBackend(host, { slotId: '0000000000000000' });
  await assert.rejects(backend.get('phoenician.onboarded'), /not found/);

  assert.equal((await listSlots(root)).length, 1, 'the unrelated slot should be untouched, and no new one created');

  await rm(root, { recursive: true, force: true });
});
