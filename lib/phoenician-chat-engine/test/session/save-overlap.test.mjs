import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createGroup } from '../../lib/phoenician-core/js/core/group.js';
import {
  tempDir, DRIVER_BUILDS, identitiesOf, slotPath,
} from '../helpers.mjs';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import {
  holdSlotFiles, settlesWithin, countDecrypts, holdEncrypt,
} from '../helpers/slotHolds.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const utf8 = (s) => new TextEncoder().encode(s);
const NORMAL = 'normal-pin-1';
const SECOND_PIN = 'second-pin-1';
const NEW_NORMAL = 'normal-pin-2';
const NEW_SECOND_PIN = 'second-pin-2';
const UNORDERED_REACH_MS = 1000;
const makeDrivers = Object.values(DRIVER_BUILDS)[0];
const entry = (contact, i) => ({
  c: contact, d: 'in', w: Buffer.alloc(80, i).toString('base64'), at: 1_700_000_000_000 + i, x: 1_900_000_000_000,
});
const hex = (bytes) => (bytes ? Buffer.from(bytes).toString('hex') : null);
const ids = (contacts) => contacts.map((c) => c.id).sort();
const KEYSTORES = { 'hardware layer': () => createFakeHardware(), 'no hardware layer': () => null };

async function setUp(t, { hardware = null, build = makeDrivers } = {}) {
  const drivers = build();
  const dataDir = await tempDir(t);
  const env = {
    drivers, dataDir, hardware, profiles: await openSlotProfiles(dataDir, { drivers, hardware }),
  };
  env.session = await env.profiles.create({ normalPin: utf8(NORMAL), duressPin: utf8(SECOND_PIN), name: 'Me' });
  env.store = env.session.forHalf('direct').store;
  env.slotFile = slotPath(dataDir, env.session.slotId);
  env.holds = holdSlotFiles(t, dataDir);
  await env.store.addContact({ id: 'c1', name: 'Bob' });
  await env.session.saveHistory({ v: 1, messages: [entry('c1', 1)] });
  env.identities = identitiesOf(env.session, drivers);
  env.before = await recordsOf(env.session);
  t.after(async () => {
    env.session?.lock();
    await env.profiles.close().catch(() => {});
  });
  return env;
}

async function recordsOf(session) {
  const { store } = session.forHalf('direct');
  return {
    contacts: ids(await store.getContacts()),
    historyKey: hex(await store.getHistoryKey()),
    secondPinSet: await store.getDuressState(),
    name: await store.getProfileName(),
    messages: session.history.messages.length,
  };
}

async function outcomeOf(env, pin) {
  env.session?.lock();
  env.session = null;
  const result = await env.profiles.unlock(utf8(pin));
  if (!result.session) return { outcome: result.outcome };
  const seen = { outcome: result.outcome, records: await recordsOf(result.session), identities: identitiesOf(result.session, env.drivers) };
  result.session.lock();
  return seen;
}

function assertOneLiveSlotKey(env) {
  if (!env.hardware) return;
  return fs.readFile(env.slotFile, 'utf8').then((text) => {
    const alias = Buffer.from(JSON.parse(text).envelope.blob, 'base64').subarray(0, 24).toString('ascii');
    assert.deepEqual(env.hardware.historyAliases(), [alias]);
  });
}

async function assertPinsAfterChange(env, expected) {
  const normal = await outcomeOf(env, NEW_NORMAL);
  assert.equal(normal.outcome, 'normal');
  assert.deepEqual(normal.records, expected);
  assert.deepEqual(normal.identities, env.identities);
  assert.equal((await outcomeOf(env, NORMAL)).outcome, 'reject');
  assert.equal((await outcomeOf(env, SECOND_PIN)).outcome, 'reject');
  assert.equal((await outcomeOf(env, NEW_SECOND_PIN)).outcome, 'duress');
  await assertOneLiveSlotKey(env);
}

async function storedContactsFormatChanged(env) {
  const doc = JSON.parse(readFileSync(env.slotFile, 'utf8'));
  if (!env.hardware) return Array.isArray(doc.contacts);
  const dataKey = env.hardware.unwrap(Buffer.from(doc.envelope.blob, 'base64'));
  const key = await crypto.subtle.importKey('raw', dataKey, 'AES-GCM', false, ['decrypt']);
  const opened = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(doc.contacts.iv, 'base64') }, key, Buffer.from(doc.contacts.ciphertext, 'base64'));
  return Array.isArray(JSON.parse(new TextDecoder().decode(opened)));
}

const changeAll = (env) => env.session.changeCredentials({ currentPin: utf8(NORMAL), normalPin: utf8(NEW_NORMAL), duressPin: utf8(NEW_SECOND_PIN) });

for (const [layer, makeHardware] of Object.entries(KEYSTORES)) {
  test(`${layer}: a contact save that overlaps a PIN change keeps the new PINs and every record`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    const changeRename = env.holds.hold('rename', env.slotFile);
    const change = changeAll(env);
    await changeRename.reached;
    const saveRename = env.holds.hold('rename', env.slotFile);
    const save = env.store.addContact({ id: 'c2', name: 'Carol' });
    await settlesWithin(saveRename.reached, UNORDERED_REACH_MS);
    changeRename.release();
    assert.equal(await change, true);
    saveRename.release();
    await save;
    await env.session.saveHistory({ v: 1, messages: [entry('c1', 1), entry('c2', 2)] });
    await assertPinsAfterChange(env, { ...env.before, contacts: ['c1', 'c2'], messages: 2 });
  });

  test(`${layer}: control: the same contact save after the PIN change`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    assert.equal(await changeAll(env), true);
    await env.store.addContact({ id: 'c2', name: 'Carol' });
    await env.session.saveHistory({ v: 1, messages: [entry('c1', 1), entry('c2', 2)] });
    await assertPinsAfterChange(env, { ...env.before, contacts: ['c1', 'c2'], messages: 2 });
  });

  test(`${layer}: a contact read held across a PIN change returns the stored contacts`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    const readHeld = env.holds.hold('readFile', env.slotFile, { after: true });
    const read = env.store.getContacts();
    await readHeld.reached;
    const change = changeAll(env);
    await settlesWithin(change, UNORDERED_REACH_MS);
    readHeld.release();
    assert.deepEqual(ids(await read), ['c1']);
    assert.equal(await change, true);
    await assertPinsAfterChange(env, env.before);
  });

  test(`${layer}: a contact read that lands between the PIN change's rename and its key switch returns the stored contacts`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    const directorySync = env.holds.hold('open', env.holds.slotsRoot);
    const change = changeAll(env);
    await directorySync.reached;
    const read = env.store.getContacts();
    await settlesWithin(read, UNORDERED_REACH_MS);
    directorySync.release();
    assert.equal(await change, true);
    assert.deepEqual(ids(await read), ['c1']);
    await assertPinsAfterChange(env, env.before);
  });

  test(`${layer}: a contact added while a PIN change lands keeps the contacts already stored`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    const readHeld = env.holds.hold('readFile', env.slotFile, { after: true });
    const add = env.store.addContact({ id: 'c2', name: 'Carol' });
    await readHeld.reached;
    const change = changeAll(env);
    await settlesWithin(change, UNORDERED_REACH_MS);
    readHeld.release();
    await add;
    assert.equal(await change, true);
    await assertPinsAfterChange(env, { ...env.before, contacts: ['c1', 'c2'] });
  });

  test(`${layer}: control: a contact read and a contact add with no PIN change`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    assert.deepEqual(ids(await env.store.getContacts()), ['c1']);
    await env.store.addContact({ id: 'c2', name: 'Carol' });
    const normal = await outcomeOf(env, NORMAL);
    assert.equal(normal.outcome, 'normal');
    assert.deepEqual(normal.records, { ...env.before, contacts: ['c1', 'c2'] });
  });

  test(`${layer}: a lock while a contact save is in flight: the stored contacts record keeps its format`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    const readHeld = env.holds.hold('readFile', env.slotFile, { after: true });
    const add = env.store.addContact({ id: 'c2', name: 'Carol' });
    await readHeld.reached;
    const locked = env.session.lock();
    readHeld.release();
    await add.catch(() => {});
    await locked;
    env.session = null;
    assert.equal(await storedContactsFormatChanged(env), false);
    const normal = await outcomeOf(env, NORMAL);
    assert.equal(normal.outcome, 'normal');
    assert.ok(normal.records.contacts.includes('c1'));
  });

  test(`${layer}: a store call after lock writes nothing`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    await env.session.lock();
    const before = await fs.readFile(env.slotFile, 'utf8');
    await Promise.resolve().then(() => env.store.addContact({ id: 'c2', name: 'Carol' })).catch(() => {});
    assert.equal(await fs.readFile(env.slotFile, 'utf8'), before);
    env.session = null;
    const normal = await outcomeOf(env, NORMAL);
    assert.deepEqual(normal.records, env.before);
  });
}

test('hardware layer: a save after a late read of an older slot file stores every record', async (t) => {
  const env = await setUp(t, { hardware: createFakeHardware() });
  const decrypts = countDecrypts(t);
  const lateRead = env.holds.hold('readFile', env.slotFile, { after: true });
  const read = env.store.getContacts();
  await lateRead.reached;
  const firstSave = env.session.saveHistory({ v: 1, messages: [entry('c1', 1), entry('c1', 2)] });
  const unordered = await settlesWithin(firstSave, UNORDERED_REACH_MS);
  if (!unordered) {
    lateRead.release();
    await read;
  }
  await firstSave;
  const secondRead = env.holds.hold('readFile', env.slotFile, { after: true });
  const secondSave = env.session.saveGroups([createGroup({ name: 'Crew' })]);
  await secondRead.reached;
  const seen = decrypts.count;
  secondRead.release();
  if (unordered) {
    await decrypts.passed(seen);
    lateRead.release();
  }
  await secondSave;
  await read;
  const after = { ...env.before, messages: 2 };
  assert.deepEqual(await recordsOf(env.session), after);
  const normal = await outcomeOf(env, NORMAL);
  assert.deepEqual(normal.records, after);
  assert.deepEqual(normal.identities, env.identities);
  await assertOneLiveSlotKey(env);
});

test('hardware layer: a session save with a lock in between stores every record', async (t) => {
  const env = await setUp(t, { hardware: createFakeHardware() });
  const decrypts = countDecrypts(t);
  const saveRead = env.holds.hold('readFile', env.slotFile, { after: true });
  const save = env.session.saveGroups([createGroup({ name: 'Crew' })]);
  await saveRead.reached;
  const seen = decrypts.count;
  saveRead.release();
  await decrypts.passed(seen);
  const locked = env.session.lock();
  await save.catch(() => {});
  await locked;
  env.session = null;
  const normal = await outcomeOf(env, NORMAL);
  assert.deepEqual(normal.records, env.before);
  assert.deepEqual(normal.identities, env.identities);
});

const changeFrom = (env, currentPin) => env.session.changeCredentials({ currentPin: utf8(currentPin), normalPin: utf8(NEW_NORMAL), duressPin: utf8(NEW_SECOND_PIN) });

async function intoSecondPinSession(env) {
  env.session.lock();
  const opened = await env.profiles.unlock(utf8(SECOND_PIN));
  assert.equal(opened.outcome, 'duress');
  env.session = opened.session;
  env.store = env.session.forHalf('direct').store;
  await env.store.addContact({ id: 'd1', name: 'Dan' });
  env.identities = identitiesOf(env.session, env.drivers);
  env.before = await recordsOf(env.session);
}

for (const [layer, makeHardware] of Object.entries(KEYSTORES)) {
  test(`${layer}: a lock while a session save is sealing keeps the identities that save seals`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware(), build: DRIVER_BUILDS['two drivers'] });
    const encrypts = holdEncrypt(t);
    const firstSeal = encrypts.next();
    const save = env.session.saveGroups([createGroup({ name: 'Crew' })]);
    await firstSeal.reached;
    const locked = env.session.lock();
    firstSeal.release();
    await save.catch(() => {});
    await locked;
    env.session = null;
    const normal = await outcomeOf(env, NORMAL);
    assert.equal(normal.outcome, 'normal');
    assert.deepEqual(normal.identities, env.identities);
  });

  test(`${layer}: an unlock after a lock that isn't awaited waits for the old session's store call`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    const renameHeld = env.holds.hold('rename', env.slotFile);
    const add = env.store.addContact({ id: 'c2', name: 'Carol' });
    await renameHeld.reached;
    env.session.lock();
    env.session = null;
    const unlock = env.profiles.unlock(utf8(NORMAL));
    await settlesWithin(unlock, UNORDERED_REACH_MS);
    renameHeld.release();
    await add.catch(() => {});
    env.session = (await unlock).session;
    const expected = { ...env.before, contacts: ['c1', 'c2'] };
    assert.deepEqual(await recordsOf(env.session), expected);
    assert.equal(await storedContactsFormatChanged(env), false);
    await assertOneLiveSlotKey(env);
    const normal = await outcomeOf(env, NORMAL);
    assert.deepEqual(normal.records, expected);
    assert.deepEqual(normal.identities, env.identities);
  });

  test(`${layer}: deleting a profile while a store call is held leaves no profile file and no slot key`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    const renameHeld = env.holds.hold('rename', env.slotFile);
    const add = env.store.addContact({ id: 'c2', name: 'Carol' });
    await renameHeld.reached;
    const destroy = env.session.destroy(utf8(NORMAL));
    await settlesWithin(destroy, UNORDERED_REACH_MS);
    renameHeld.release();
    await add.catch(() => {});
    assert.equal((await destroy).outcome, 'deleted');
    env.session = null;
    assert.deepEqual(await env.profiles.listProfileIds(), []);
    await assert.rejects(fs.access(env.slotFile));
    if (env.hardware) assert.deepEqual(env.hardware.historyAliases(), []);
  });

  test(`${layer}: a contact add overlapping a PIN change made in the second PIN's session keeps both`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    await intoSecondPinSession(env);
    const readHeld = env.holds.hold('readFile', env.slotFile, { after: true });
    const add = env.store.addContact({ id: 'c2', name: 'Carol' });
    await readHeld.reached;
    const change = changeFrom(env, SECOND_PIN);
    await settlesWithin(change, UNORDERED_REACH_MS);
    readHeld.release();
    await add;
    assert.equal(await change, true);
    await assertPinsAfterChange(env, { ...env.before, secondPinSet: true, contacts: ['c2', 'd1'] });
  });

  test(`${layer}: a contact add overlapping a PIN change with a wrong current PIN keeps the PINs and the contact`, async (t) => {
    const env = await setUp(t, { hardware: makeHardware() });
    const readHeld = env.holds.hold('readFile', env.slotFile, { after: true });
    const add = env.store.addContact({ id: 'c2', name: 'Carol' });
    await readHeld.reached;
    const change = changeFrom(env, 'wrong-pin-1');
    await settlesWithin(change, UNORDERED_REACH_MS);
    readHeld.release();
    await add;
    assert.equal(await change, false);
    assert.equal((await outcomeOf(env, NEW_NORMAL)).outcome, 'reject');
    const normal = await outcomeOf(env, NORMAL);
    assert.equal(normal.outcome, 'normal');
    assert.deepEqual(normal.records, { ...env.before, contacts: ['c1', 'c2'] });
    assert.equal((await outcomeOf(env, SECOND_PIN)).outcome, 'duress');
    await assertOneLiveSlotKey(env);
  });
}

test('every slot path finishes when it queues behind a held store call', { timeout: 60_000 }, async (t) => {
  const env = await setUp(t, { hardware: createFakeHardware() });
  const first = env.holds.hold('readFile', env.slotFile, { after: true });
  const read = env.store.getContacts();
  await first.reached;
  const queued = [
    env.store.addContact({ id: 'c2', name: 'Carol' }),
    env.session.saveGroups([createGroup({ name: 'Crew' })]),
    changeAll(env),
  ];
  first.release();
  await read;
  const settled = await Promise.allSettled(queued);
  assert.deepEqual(settled.map((r) => r.reason?.message ?? r.status), ['fulfilled', 'fulfilled', 'fulfilled']);

  const second = env.holds.hold('readFile', env.slotFile, { after: true });
  const secondRead = env.store.getContacts();
  await second.reached;
  const locked = env.session.lock();
  const unlock = env.profiles.unlock(utf8(NEW_NORMAL));
  second.release();
  await secondRead;
  await locked;
  env.session = (await unlock).session;
  env.store = env.session.forHalf('direct').store;

  const third = env.holds.hold('readFile', env.slotFile, { after: true });
  const thirdRead = env.store.getContacts();
  await third.reached;
  const destroy = env.session.destroy(utf8(NEW_NORMAL));
  third.release();
  assert.deepEqual(ids(await thirdRead), ['c1', 'c2']);
  assert.equal((await destroy).outcome, 'deleted');
  env.session = null;
});

test('lock settles after a store call already in flight finishes', async (t) => {
  const env = await setUp(t, { hardware: createFakeHardware() });
  const readHeld = env.holds.hold('readFile', env.slotFile, { after: true });
  const read = env.store.getContacts();
  await readHeld.reached;
  const order = [];
  const finished = read.then(() => order.push('store call'));
  const locked = env.session.lock().then(() => order.push('lock'));
  env.session = null;
  await settlesWithin(locked, UNORDERED_REACH_MS);
  readHeld.release();
  await finished;
  await locked;
  assert.deepEqual(order, ['store call', 'lock']);
});
