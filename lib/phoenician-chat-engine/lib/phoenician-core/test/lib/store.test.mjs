import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, AUTO_LOCK_MINUTES_OPTIONS, DEFAULT_AUTO_LOCK_MINUTES, MAX_CONTACTS } from '../../js/lib/store.js';
import { createMemoryBackend } from '../../js/lib/backends/memory.js';
import { deriveVaultKey, decryptVault } from '../../js/lib/crypto.js';
import { generateSalt } from '../../js/lib/pin.js';
import { toBase64 } from '../../js/lib/bytes.js';
import { CLASSES, CHAIN_SPECS, slotAt } from '../../js/lib/chain.js';
import {
  createContactRecord, mintContactIdentity, needsContactIdentity, isLegacyContact, upgradeLegacyContact, CONTACT_FORMAT,
} from '../../js/core/contact.js';
import { seededV5Contact } from '../helpers/v5-contact.mjs';
import { encodeMessage, decodeMessage, keyLifeEnd } from '../../js/core/message.js';
import { pairContactsAt } from '../helpers/handshake.mjs';
import { createRing, tendRing } from '../../js/lib/ring.js';

async function makeStore({ supportsWipeByRemoval = true } = {}) {
  const backend = createMemoryBackend({ supportsWipeByRemoval });
  const store = createStore();
  store.setBackend(backend);
  const salt = generateSalt();
  const normalKey = await deriveVaultKey('normal passphrase', salt);
  const duressKey = await deriveVaultKey('duress passphrase', salt);
  return { store, backend, normalKey, duressKey };
}

const opens = (key, envelope) => decryptVault(key, envelope).then(() => true, () => false);

test('auto-lock options are 1/5/15/30 minutes, defaulting to 5, with no "never"', () => {
  assert.deepEqual(AUTO_LOCK_MINUTES_OPTIONS, [1, 5, 15, 30]);
  assert.equal(DEFAULT_AUTO_LOCK_MINUTES, 5);
});

test('auto-lock: round-trips under the vault key and reads as the default without it', async () => {
  const { store, normalKey, duressKey } = await makeStore();
  assert.equal(await store.getAutoLockMinutes(), 5);
  store.setVaultKey(normalKey);
  await store.saveAutoLockMinutes(15);
  assert.equal(await store.getAutoLockMinutes(), 15);
  store.setVaultKey(duressKey);
  assert.equal(await store.getAutoLockMinutes(), 5, 'a different key fails closed to the default');
  store.clearVaultKey();
  assert.equal(await store.getAutoLockMinutes(), 5);
});

test('auto-lock: rejects values outside the options, and saving without a key', async () => {
  const { store, normalKey } = await makeStore();
  await assert.rejects(store.saveAutoLockMinutes(15), /vault key/);
  store.setVaultKey(normalKey);
  for (const bad of [0, 2, 60, Infinity, '5', null]) {
    await assert.rejects(store.saveAutoLockMinutes(bad), /one of/);
  }
});

test('auto-lock: a filesystem backend never stores it and always reads the default', async () => {
  const { store, backend, normalKey } = await makeStore({ supportsWipeByRemoval: false });
  store.setVaultKey(normalKey);
  await assert.rejects(store.saveAutoLockMinutes(15), /only stored by the web app/);
  assert.equal(await store.getAutoLockMinutes(), 5);
  assert.equal(await backend.get('phoenician.autolock'), undefined);
});

test('removal backend: migrateContactsToVault and panicWipe reseal the profile records that exist and create none', async () => {
  const { store, backend, normalKey, duressKey } = await makeStore();
  store.setVaultKey(normalKey);
  await store.saveDuressState(true);
  await store.saveAutoLockMinutes(30);

  const before = await backend.get('phoenician.duress');
  await store.migrateContactsToVault(undefined, { resealProfile: true });
  assert.notEqual((await backend.get('phoenician.duress')).iv, before.iv);
  assert.equal(await backend.get('phoenician.profile'), undefined);
  assert.equal(await store.getAutoLockMinutes(), 30);

  store.setVaultKey(duressKey);
  await store.panicWipe({ resealProfile: true });
  assert.equal(await backend.get('phoenician.contacts'), undefined);
  for (const key of ['phoenician.duress', 'phoenician.autolock']) {
    const record = await backend.get(key);
    assert.ok(record, `${key} is kept`);
    assert.equal(await opens(duressKey, record), true, `${key} opens under the duress key`);
    assert.equal(await opens(normalKey, record), false, `${key} no longer opens under the normal key`);
  }
  assert.equal(await store.getDuressState(), false);
  assert.equal(await store.getAutoLockMinutes(), 5);
  assert.equal(await backend.get('phoenician.profile'), undefined);
});

test('filesystem backend: panicWipe writes contacts, both profile records and the history key in one write', async () => {
  const { store, backend, duressKey } = await makeStore({ supportsWipeByRemoval: false });
  store.setVaultKey(duressKey);
  const calls = [];
  const realSetMany = backend.setMany.bind(backend);
  backend.setMany = async (entries) => { calls.push(Object.keys(entries).sort()); return realSetMany(entries); };
  await store.panicWipe({ resealProfile: true });
  assert.deepEqual(calls, [['phoenician.contacts', 'phoenician.duress', 'phoenician.historyKey', 'phoenician.profile']]);
});

async function countAesGcmCalls(t, run) {
  const counts = { decrypt: 0, encrypt: 0 };
  for (const op of ['decrypt', 'encrypt']) {
    const real = crypto.subtle[op].bind(crypto.subtle);
    t.mock.method(crypto.subtle, op, (algorithm, ...rest) => {
      if (algorithm?.name === 'AES-GCM') counts[op] += 1;
      return real(algorithm, ...rest);
    });
  }
  try {
    await run();
  } finally {
    t.mock.restoreAll();
  }
  return counts;
}

async function profileWithContactsUnderNormalKey(options) {
  const made = await makeStore(options);
  made.store.setVaultKey(made.normalKey);
  await made.store.addContact({ id: 'c1', name: 'Bob' });
  await made.store.saveDuressState(true);
  if (!options.supportsWipeByRemoval) await made.store.saveProfileName('Work');
  else await made.store.saveAutoLockMinutes(30);
  return made;
}

for (const supportsWipeByRemoval of [true, false]) {
  const kind = supportsWipeByRemoval ? 'removal' : 'filesystem';
  test(`${kind} backend: panicWipe makes at least one AES-GCM decrypt call and leaves an empty contact list`, async (t) => {
    const normal = await profileWithContactsUnderNormalKey({ supportsWipeByRemoval });
    const normalCounts = await countAesGcmCalls(t, () =>
      normal.store.migrateContactsToVault(undefined, { resealProfile: true }));

    const duress = await profileWithContactsUnderNormalKey({ supportsWipeByRemoval });
    duress.store.setVaultKey(duress.duressKey);
    const duressCounts = await countAesGcmCalls(t, () => duress.store.panicWipe({ resealProfile: true }));

    assert.ok(normalCounts.decrypt > 0);
    assert.equal(duressCounts.decrypt, normalCounts.decrypt);
    if (!supportsWipeByRemoval) assert.equal(duressCounts.encrypt, normalCounts.encrypt);
    assert.deepEqual(await duress.store.getContacts(), []);
  });
}

test('separator preference: defaults to glyph, round-trips the known values, ignores unknown ones', async () => {
  const { store, backend } = await makeStore();
  assert.equal(await store.getSeparatorPreference(), 'glyph');
  for (const value of ['space', 'none', 'glyph']) {
    await store.saveSeparatorPreference(value);
    assert.equal(await store.getSeparatorPreference(), value);
  }
  await backend.set('phoenician.separator', 'newline');
  assert.equal(await store.getSeparatorPreference(), 'glyph');
});

test('panicWipe without resealing, on a backend that can remove a record', async () => {
  const { store, backend, normalKey } = await makeStore();
  store.setVaultKey(normalKey);
  await store.saveAutoLockMinutes(30);
  const written = [];
  const realSetMany = backend.setMany.bind(backend);
  backend.setMany = async (entries) => { written.push(Object.keys(entries)); return realSetMany(entries); };
  await store.panicWipe();
  assert.deepEqual(written, []);
  assert.equal(await backend.get('phoenician.contacts'), undefined);
  assert.equal(await store.getAutoLockMinutes(), 30);
});

test('panicWipe without resealing: a filesystem backend rewrites the contacts as an encrypted empty list', async () => {
  const { store, backend, duressKey } = await makeStore({ supportsWipeByRemoval: false });
  store.setVaultKey(duressKey);
  await store.panicWipe();
  const envelope = await backend.get('phoenician.contacts');
  assert.ok(envelope, 'the contacts entry still exists');
  assert.equal(await opens(duressKey, envelope), true);
  assert.deepEqual(await store.getContacts(), []);
});

const HOUR_MS = 3600 * 1000;
const H_SLOT_MS = 600 * 1000;
const nextHourSlotStart = (afterMs) => Math.ceil(afterMs / H_SLOT_MS) * H_SLOT_MS;

function keysHeld(contact) {
  return ['fsSend', 'fsReceive'].flatMap((direction) => CLASSES.flatMap((cls) => {
    const { first, epoch } = contact[direction][cls];
    return Array.from({ length: epoch - first }, (_, i) => ({ direction, cls, slot: first + i }));
  }));
}

async function countingWrites(backend, run) {
  const writes = [];
  const realSet = backend.set.bind(backend);
  const realSetMany = backend.setMany.bind(backend);
  backend.set = async (key, value) => { writes.push([key]); return realSet(key, value); };
  backend.setMany = async (entries) => { writes.push(Object.keys(entries).sort()); return realSetMany(entries); };
  try {
    await run();
  } finally {
    backend.set = realSet;
    backend.setMany = realSetMany;
  }
  return writes;
}

test('advanceStoredChains: two hours on, no h key whose slot ended more than 60 minutes ago remains, in one write; a repeat writes nothing', async () => {
  const { store, backend, normalKey } = await makeStore({ supportsWipeByRemoval: false });
  store.setVaultKey(normalKey);
  const seededAt = nextHourSlotStart(Date.now());
  const [alice, bob] = await pairContactsAt(seededAt);
  await store.addContact(alice);
  await store.addContact({ ...(await createContactRecord('Pending')), id: 'pending' });

  const midway = seededAt + 50 * 60 * 1000;
  assert.equal(await store.advanceStoredChains(midway), true);
  const live = await encodeMessage({ contact: bob, message: 'within the hour', now: midway, lifetime: 3600 });
  const [aliceMidway] = await store.getContacts();
  const heldMidway = (direction) => keysHeld(aliceMidway).filter((held) => held.cls === 'h' && held.direction === direction).length;
  assert.equal(heldMidway('fsSend'), 5);
  assert.equal(heldMidway('fsReceive'), CHAIN_SPECS.h.graceSlots);

  const now = seededAt + 2 * HOUR_MS;
  const writes = await countingWrites(backend, async () => {
    assert.equal(await store.advanceStoredChains(now), true);
  });
  assert.deepEqual(writes, [['phoenician.contacts']]);

  const [aliceNow, pending] = await store.getContacts();
  const hSpec = CHAIN_SPECS.h;
  const nowSeconds = now / 1000;
  const stale = keysHeld(aliceNow).filter((held) => held.cls === 'h' && (held.slot + 1) * hSpec.slotSeconds < nowSeconds - 3600);
  assert.deepEqual(stale, []);
  assert.equal(keysHeld(aliceNow).filter((held) => held.cls === 'h').length, 2 * hSpec.graceSlots);
  for (const cls of CLASSES) assert.equal(aliceNow.fsReceive[cls].epoch, slotAt(nowSeconds, CHAIN_SPECS[cls]), cls);
  assert.equal(pending.fsSend, null);
  await assert.rejects(decodeMessage({ contact: aliceNow, text: live.glyphs, now }), (err) => err.code === 'MESSAGE_UNREADABLE');
  assert.equal((await decodeMessage({ contact: aliceMidway, text: live.glyphs, now: midway })).plaintext, 'within the hour');

  const repeat = await countingWrites(backend, async () => {
    assert.equal(await store.advanceStoredChains(now), false);
    assert.equal(await store.advanceStoredChains(now - HOUR_MS), false);
  });
  assert.deepEqual(repeat, []);
});

const NINE_DAYS_MS = 9 * 24 * HOUR_MS;

function lockedForNineDays(t) {
  const real = Date.now;
  t.mock.method(Date, 'now', () => real() + NINE_DAYS_MS);
}

test('an unlock nine days later does not advance chains: the stored chain states are the same before and after, on both backends', async (t) => {
  for (const supportsWipeByRemoval of [true, false]) {
    const { store, normalKey } = await makeStore({ supportsWipeByRemoval });
    store.setVaultKey(normalKey);
    const [alice] = await pairContactsAt(Date.now());
    await store.addContact(alice);
    lockedForNineDays(t);
    await store.migrateContactsToVault(undefined, { resealProfile: true });
    t.mock.restoreAll();
    const [after] = await store.getContacts();
    assert.deepEqual(after.fsSend, alice.fsSend);
    assert.deepEqual(after.fsReceive, alice.fsReceive);
  }
});

async function profileWithSeededContacts(ring = null) {
  const made = await makeStore({ supportsWipeByRemoval: false });
  made.store.setVaultKey(made.normalKey);
  for (let i = 0; i < 3; i += 1) {
    const [contact] = await pairContactsAt(Date.now(), 'Alice', 'Bob', { rings: [ring, null] });
    await made.store.addContact({ ...contact, id: `c${i}` });
  }
  await made.store.saveDuressState(true);
  await made.store.saveProfileName('Work');
  await made.store.ensureHistoryKey();
  return made;
}

const UNLOCK_OPERATIONS = ['decrypt', 'encrypt', 'deriveBits', 'deriveKey', 'importKey', 'generateKey', 'digest'];

async function unlockCounting(t, profile, run) {
  const counts = Object.fromEntries(UNLOCK_OPERATIONS.map((op) => [op, 0]));
  lockedForNineDays(t);
  for (const op of UNLOCK_OPERATIONS) {
    const real = crypto.subtle[op].bind(crypto.subtle);
    t.mock.method(crypto.subtle, op, (...args) => { counts[op] += 1; return real(...args); });
  }
  let writes;
  try {
    writes = await countingWrites(profile.backend, run);
  } finally {
    t.mock.restoreAll();
  }
  return { counts, writes };
}

const heldStrings = (contacts) => contacts.flatMap((c) => ['fsSend', 'fsReceive'].flatMap((d) => CLASSES.map((cls) => c[d][cls].held)));

test('with a ring, an unlock after nine days writes its four records in one write and makes no deriveBits call, and a normal one keeps the held keys', async (t) => {
  const ring = tendRing(createRing(), Math.floor(Date.now() / 1000)).ring;
  const normal = await profileWithSeededContacts(ring);
  const before = heldStrings(await normal.store.getContacts());
  assert.ok((await normal.store.getContacts()).every((c) => c.fsSend.w.ringId === ring.id));
  const normalRun = await unlockCounting(t, normal, () => normal.store.migrateContactsToVault(undefined, { resealProfile: true }));

  const duress = await profileWithSeededContacts(ring);
  duress.store.setVaultKey(duress.duressKey);
  const duressRun = await unlockCounting(t, duress, () => duress.store.panicWipe({ resealProfile: true }));

  const expectedRecords = ['phoenician.contacts', 'phoenician.duress', 'phoenician.historyKey', 'phoenician.profile'];
  assert.deepEqual(normalRun.writes, [expectedRecords]);
  assert.deepEqual(duressRun.writes, [expectedRecords]);
  assert.deepEqual(duressRun.counts, normalRun.counts);
  assert.equal(normalRun.counts.deriveBits, 0);
  assert.deepEqual(heldStrings(await normal.store.getContacts()), before);
});

test('advanceStoredChains with a ring writes once when a chain moved and not otherwise', async () => {
  const { store, backend, normalKey } = await makeStore({ supportsWipeByRemoval: false });
  store.setVaultKey(normalKey);
  const seededAt = nextHourSlotStart(Date.now());
  let ring = tendRing(createRing(), seededAt / 1000).ring;
  const [alice] = await pairContactsAt(seededAt, 'Alice', 'Bob', { rings: [ring, null] });
  await store.addContact(alice);
  const unmoved = await countingWrites(backend, async () => {
    assert.equal(await store.advanceStoredChains(seededAt, { ring }), false);
  });
  assert.deepEqual(unmoved, []);
  const later = seededAt + HOUR_MS;
  ring = tendRing(ring, later / 1000).ring;
  const moved = await countingWrites(backend, async () => {
    assert.equal(await store.advanceStoredChains(later, { ring }), true);
  });
  assert.deepEqual(moved, [['phoenician.contacts']]);
  const [advanced] = await store.getContacts();
  assert.equal(advanced.fsReceive.h.ringId, ring.id);
  assert.equal(advanced.fsReceive.h.epoch, slotAt(later / 1000, CHAIN_SPECS.h));
  const repeat = await countingWrites(backend, async () => {
    assert.equal(await store.advanceStoredChains(later, { ring }), false);
  });
  assert.deepEqual(repeat, []);
});

test('a backup exported with ring A holds no ringId but null and imports under ring B, opening a message sealed after the export', async () => {
  const { store, normalKey } = await makeStore({ supportsWipeByRemoval: false });
  store.setVaultKey(normalKey);
  const seededAt = nextHourSlotStart(Date.now());
  const ringA = tendRing(createRing(), seededAt / 1000).ring;
  const [alice, bob] = await pairContactsAt(seededAt, 'Alice', 'Bob', { rings: [ringA, null] });
  await store.addContact(alice);
  const backup = await store.exportEncryptedBackup('backup passphrase', { ring: ringA });
  const { decryptBackup } = await import('../../js/lib/crypto.js');
  const exported = JSON.parse(await decryptBackup('backup passphrase', backup));
  const ringIds = exported.contacts.flatMap((c) => ['fsSend', 'fsReceive'].flatMap((d) => CLASSES.map((cls) => c[d][cls].ringId)));
  assert.deepEqual([...new Set(ringIds)], [null]);
  assert.ok(!JSON.stringify(exported).includes(ringA.id));

  const sentAt = seededAt + 10 * 60 * 1000;
  const restoreAt = sentAt + 60 * 1000;
  const ringB = tendRing(createRing(), restoreAt / 1000).ring;
  const other = await makeStore({ supportsWipeByRemoval: false });
  other.store.setVaultKey(other.normalKey);
  assert.equal(await other.store.importEncryptedBackup('backup passphrase', backup, { now: restoreAt, ring: ringB }), 1);
  const [restored] = await other.store.getContacts();
  for (const cls of CLASSES) assert.equal(restored.fsReceive[cls].ringId, ringB.id);
  for (const lifetime of [3600, 86400, 0]) {
    const sent = await encodeMessage({ contact: bob, message: 'after the export', now: sentAt, lifetime });
    assert.equal((await decodeMessage({ contact: restored, text: sent.glyphs, now: restoreAt, ring: ringB })).plaintext, 'after the export');
    await assert.rejects(decodeMessage({ contact: restored, text: sent.glyphs, now: restoreAt, ring: ringA }), (err) => err.code === 'MESSAGE_UNREADABLE');
  }
  const back = await encodeMessage({ contact: restored, message: 'from the restore', now: restoreAt, ring: ringB });
  assert.equal((await decodeMessage({ contact: bob, text: back.glyphs, now: restoreAt })).plaintext, 'from the restore');
});

test('with seeded contacts and no ring, an unlock after nine days writes its four records in one write and makes no deriveBits call', async (t) => {
  const normal = await profileWithSeededContacts();
  const normalRun = await unlockCounting(t, normal, () => normal.store.migrateContactsToVault(undefined, { resealProfile: true }));

  const duress = await profileWithSeededContacts();
  duress.store.setVaultKey(duress.duressKey);
  const duressRun = await unlockCounting(t, duress, () => duress.store.panicWipe({ resealProfile: true }));

  const expectedRecords = ['phoenician.contacts', 'phoenician.duress', 'phoenician.historyKey', 'phoenician.profile'];
  assert.deepEqual(normalRun.writes, [expectedRecords]);
  assert.deepEqual(duressRun.writes, [expectedRecords]);
  assert.deepEqual(duressRun.counts, normalRun.counts);
  assert.equal(normalRun.counts.deriveBits, 0);
  assert.ok(normalRun.counts.decrypt >= 4);
  assert.equal((await normal.store.getContacts()).length, 3);
  assert.deepEqual(await duress.store.getContacts(), []);
});

const V6_UNLOCK_OPERATIONS = [...UNLOCK_OPERATIONS, 'exportKey', 'sign'];

async function unlockCountingAll(t, profile, run) {
  const counts = Object.fromEntries([...V6_UNLOCK_OPERATIONS, 'getRandomValues'].map((op) => [op, 0]));
  for (const op of V6_UNLOCK_OPERATIONS) {
    const real = crypto.subtle[op].bind(crypto.subtle);
    t.mock.method(crypto.subtle, op, (...args) => { counts[op] += 1; return real(...args); });
  }
  const realRandom = crypto.getRandomValues.bind(crypto);
  t.mock.method(crypto, 'getRandomValues', (array) => { counts.getRandomValues += 1; return realRandom(array); });
  let writes;
  try {
    writes = await countingWrites(profile.backend, run);
  } finally {
    t.mock.restoreAll();
  }
  return { counts, writes };
}

async function profileWithV5Contacts(template) {
  const made = await makeStore({ supportsWipeByRemoval: false });
  made.store.setVaultKey(made.normalKey);
  for (let i = 0; i < MAX_CONTACTS; i += 1) await made.store.addContact({ ...structuredClone(template), id: `c${i}`, name: `Contact ${i}` });
  await made.store.saveDuressState(true);
  await made.store.saveProfileName('Work');
  await made.store.ensureHistoryKey();
  return made;
}

test('a profile of 64 seeded v5 contacts is upgraded in the one write of its unlock, which makes no generateKey, exportKey or deriveBits call', async (t) => {
  const template = await seededV5Contact('Peer');
  const normal = await profileWithV5Contacts(template);
  const normalRun = await unlockCountingAll(t, normal, () => normal.store.migrateContactsToVault(undefined, { resealProfile: true }));

  const duress = await profileWithV5Contacts(template);
  duress.store.setVaultKey(duress.duressKey);
  const duressRun = await unlockCountingAll(t, duress, () => duress.store.panicWipe({ resealProfile: true }));

  const expectedRecords = ['phoenician.contacts', 'phoenician.duress', 'phoenician.historyKey', 'phoenician.profile'];
  assert.deepEqual(normalRun.writes, [expectedRecords]);
  assert.deepEqual(duressRun.writes, [expectedRecords]);
  assert.deepEqual(duressRun.counts, normalRun.counts);
  assert.equal(normalRun.counts.generateKey, 0);
  assert.equal(normalRun.counts.exportKey, 0);
  assert.equal(normalRun.counts.deriveBits, 0);

  const upgraded = await normal.store.getContacts();
  assert.equal(upgraded.length, MAX_CONTACTS);
  for (const contact of upgraded) {
    assert.equal(contact.format, CONTACT_FORMAT);
    assert.equal(needsContactIdentity(contact), true);
    assert.equal(isLegacyContact(contact), false);
    assert.equal(contact.myPublicKey, null);
    assert.equal(contact.myKemSeed, null);
    assert.equal(contact.myPrivateKey, null);
  }
  assert.deepEqual(await duress.store.getContacts(), []);
});

test('mintContactIdentity gives an upgraded contact a v6 identity, and the next unlock leaves it unchanged', async () => {
  const { store, normalKey } = await makeStore({ supportsWipeByRemoval: false });
  store.setVaultKey(normalKey);
  await store.addContact(await seededV5Contact('Peer'));
  await store.migrateContactsToVault(undefined, { resealProfile: true });
  const [upgraded] = await store.getContacts();
  const patch = await mintContactIdentity(upgraded);
  assert.equal(patch.myPublicKey.crv, 'P-384');
  assert.equal(patch.needsIdentity, false);
  assert.deepEqual(await mintContactIdentity({ ...upgraded, ...patch }), {});
  await store.updateContact(upgraded.id, patch);
  const [minted] = await store.getContacts();
  assert.equal(await upgradeLegacyContact(minted), minted);
  await store.migrateContactsToVault(undefined, { resealProfile: true });
  assert.deepEqual(await store.getContacts(), [minted]);
});

test('history key: 32 bytes, kept across normal unlocks and a credential change, readable only under its own vault key, and not stored on a removal backend', async () => {
  const { store, backend, normalKey, duressKey } = await makeStore({ supportsWipeByRemoval: false });
  store.setVaultKey(normalKey);
  assert.equal(await store.getHistoryKey(), null);
  await store.migrateContactsToVault(undefined, { resealProfile: true });
  const first = await store.getHistoryKey();
  assert.ok(first instanceof Uint8Array);
  assert.equal(first.length, 32);
  const sealedOnce = await backend.get('phoenician.historyKey');
  assert.equal(sealedOnce.type, 'encrypted-history-key');
  assert.ok(!JSON.stringify(sealedOnce).includes(toBase64(first)));

  await store.migrateContactsToVault(undefined, { resealProfile: true });
  assert.deepEqual(await store.getHistoryKey(), first);
  assert.notEqual((await backend.get('phoenician.historyKey')).iv, sealedOnce.iv);
  await store.ensureHistoryKey();
  assert.deepEqual(await store.getHistoryKey(), first);

  const rotated = await deriveVaultKey('new passphrase', generateSalt());
  await backend.setMany(await store.resealedRecords(rotated, { hasDuress: true }));
  store.setVaultKey(rotated);
  assert.deepEqual(await store.getHistoryKey(), first);

  store.setVaultKey(duressKey);
  assert.equal(await store.getHistoryKey(), null);
  await store.panicWipe({ resealProfile: true });
  const underDuress = await store.getHistoryKey();
  assert.equal(underDuress.length, 32);
  assert.notDeepEqual(underDuress, first);

  store.setVaultKey(rotated);
  assert.equal(await store.getHistoryKey(), null);
  await store.migrateContactsToVault(undefined, { resealProfile: true });
  assert.notDeepEqual(await store.getHistoryKey(), first);

  const web = await makeStore();
  web.store.setVaultKey(web.normalKey);
  await web.store.saveDuressState(false);
  await web.store.migrateContactsToVault(undefined, { resealProfile: true });
  await web.store.ensureHistoryKey();
  assert.ok((await web.backend.get('phoenician.historyKey')) == null);
  assert.equal(await web.store.getHistoryKey(), null);
});

test('history key: a damaged record reads as no key and the next unlock replaces it', async () => {
  const { store, backend, normalKey } = await makeStore({ supportsWipeByRemoval: false });
  store.setVaultKey(normalKey);
  await store.ensureHistoryKey();
  const good = await store.getHistoryKey();
  const { encryptVault } = await import('../../js/lib/crypto.js');
  for (const value of [{ key: 'AAAA' }, { key: 42 }, { key: '!!' }, {}, 'text', null]) {
    await backend.set('phoenician.historyKey', { phoenician: 1, type: 'encrypted-history-key', ...(await encryptVault(normalKey, JSON.stringify(value))) });
    assert.equal(await store.getHistoryKey(), null, JSON.stringify(value));
  }
  await store.migrateContactsToVault(undefined, { resealProfile: true });
  const replaced = await store.getHistoryKey();
  assert.equal(replaced.length, 32);
  assert.notDeepEqual(replaced, good);
});

test('a backup exported with a live h key and imported after that key\'s deletion time holds no such key and cannot open the message', async () => {
  const { store, normalKey } = await makeStore({ supportsWipeByRemoval: false });
  store.setVaultKey(normalKey);
  const seededAt = nextHourSlotStart(Date.now());
  const [alice, bob] = await pairContactsAt(seededAt);
  await store.addContact(alice);
  const sentAt = seededAt + 5 * 60 * 1000;
  const sent = await encodeMessage({ contact: bob, message: 'gone in an hour', now: sentAt, lifetime: 3600 });
  const sentSlot = slotAt(sentAt / 1000, CHAIN_SPECS.h);
  const backup = await store.exportEncryptedBackup('backup passphrase');
  assert.equal((await decodeMessage({ contact: alice, text: sent.glyphs, now: sentAt })).plaintext, 'gone in an hour');

  const restoreAt = keyLifeEnd(sentAt / 1000, 3600) * 1000;
  const other = await makeStore({ supportsWipeByRemoval: false });
  other.store.setVaultKey(other.normalKey);
  assert.equal(await other.store.importEncryptedBackup('backup passphrase', backup, { now: restoreAt }), 1);
  const [restored] = await other.store.getContacts();
  assert.ok(!keysHeld(restored).some((held) => held.cls === 'h' && held.slot <= sentSlot));
  assert.ok(restored.fsReceive.h.epoch > sentSlot + CHAIN_SPECS.h.graceSlots);
  await assert.rejects(decodeMessage({ contact: restored, text: sent.glyphs, now: restoreAt }), (err) => err.code === 'MESSAGE_UNREADABLE');
  await assert.rejects(decodeMessage({ contact: restored, text: sent.glyphs, now: sentAt }), (err) => err.code === 'MESSAGE_UNREADABLE');

  const early = await makeStore({ supportsWipeByRemoval: false });
  early.store.setVaultKey(early.normalKey);
  await early.store.importEncryptedBackup('backup passphrase', backup, { now: restoreAt - 1000 });
  const [inTime] = await early.store.getContacts();
  await assert.rejects(decodeMessage({ contact: inTime, text: sent.glyphs, now: restoreAt - 1000 }), (err) => err.code === 'EXPIRED');
});

test('a 20-day-old backup walks forward on import and reads a new message; the history key is not in a backup', async () => {
  const { store, normalKey } = await makeStore({ supportsWipeByRemoval: false });
  store.setVaultKey(normalKey);
  const seededAt = Date.now();
  const [alice, bob] = await pairContactsAt(seededAt);
  await store.addContact(alice);
  await store.ensureHistoryKey();
  const historyKey = toBase64(await store.getHistoryKey());
  const backup = await store.exportEncryptedBackup('backup passphrase');
  const { decryptBackup } = await import('../../js/lib/crypto.js');
  assert.ok(!(await decryptBackup('backup passphrase', backup)).includes(historyKey));

  const later = seededAt + 20 * 24 * HOUR_MS;
  const other = await makeStore({ supportsWipeByRemoval: false });
  other.store.setVaultKey(other.normalKey);
  await other.store.importEncryptedBackup('backup passphrase', backup, { now: later });
  const [restored] = await other.store.getContacts();
  assert.equal(await other.store.getHistoryKey(), null);
  for (const lifetime of [3600, 86400, 0]) {
    const fresh = await encodeMessage({ contact: bob, message: 'still here', now: later, lifetime });
    assert.equal((await decodeMessage({ contact: restored, text: fresh.glyphs, now: later })).plaintext, 'still here');
    const back = await encodeMessage({ contact: restored, message: 'and back', now: later, lifetime });
    assert.equal((await decodeMessage({ contact: bob, text: back.glyphs, now: later })).plaintext, 'and back');
  }
});
