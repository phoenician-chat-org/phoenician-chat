import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createContactRecord, applyHandshakePayload, shareHandshakePayload, advanceContactChains, seedPendingContact, isPendingSeed,
  isHandshakeComplete, PENDING_SEED_SEEDED, PENDING_SEED_OVERDUE, regenerateContactIdentity,
} from '../../js/core/contact.js';
import {
  encodeMessage, decodeMessage, encodeMessageWire, decodeMessageWire, openSentMessage, openKeptMessageWire, MessageError,
  decodeFromContacts,
} from '../../js/core/message.js';
import {
  CHAIN_SPECS, CLASSES, FS_EPOCH_SECONDS, slotAt, isSealedChain, CHAIN_FORMAT, HELD_DEAD, HELD_ENTRY_BYTES, heldTableSlots,
  convertLegacyClassChains,
} from '../../js/lib/chain.js';
import { RING_NOT_READY } from '../../js/lib/deadline.js';
import {
  createInbox, inboxAdd, inboxRetry, INBOX_OPENED, INBOX_KEEP, INBOX_LOST,
} from '../../js/lib/inbox.js';
import { createRing, tendRing } from '../../js/lib/ring.js';
import { fromBase64 } from '../../js/lib/bytes.js';
import { fakeDeadlineKeys } from '../helpers/deadlineKeys.mjs';
import { createStore, MAX_CONTACTS } from '../../js/lib/store.js';
import { createMemoryBackend } from '../../js/lib/backends/memory.js';
import { deriveVaultKey, decryptBackup } from '../../js/lib/crypto.js';
import { generateSalt } from '../../js/lib/pin.js';
import { pairContactsAt } from '../helpers/handshake.mjs';

const T0 = (20800 * FS_EPOCH_SECONDS + 5 * 3600 + 123) * 1000;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const LIFETIMES = [3600, 86400, 604800, 0];
const LIMIT_SECONDS = 7 * 86400;

function deviceAt(ms) {
  const device = fakeDeadlineKeys({ nowSeconds: Math.floor(ms / 1000) });
  device.makeAround(Math.floor(ms / 1000));
  return device;
}

function moveTo(device, ms) {
  device.now = Math.floor(ms / 1000);
  device.makeAround(device.now);
}

async function apply(to, from, now, keys, extra = {}) {
  const { patch, keyChange } = await applyHandshakePayload(to, await shareHandshakePayload(from), { now, keys, ...extra });
  Object.assign(to, patch);
  return { patch, keyChange };
}

async function pairSealed(now, alice, bob, { aliceKeys = alice.keys, bobKeys = bob.keys } = {}) {
  const a = await createContactRecord('Bob');
  const b = await createContactRecord('Alice');
  await apply(b, a, now, bobKeys);
  await apply(a, b, now, aliceKeys);
  const last = await apply(b, a, now, bobKeys);
  return { a, b, last };
}

const notNow = (error) => error?.code === RING_NOT_READY;

test('a message under deadline keys opens at its peer and reads back to its sender, in every lifetime', async () => {
  const alice = deviceAt(T0);
  const bob = deviceAt(T0);
  const { a, b } = await pairSealed(T0, alice, bob);
  for (const lifetime of LIFETIMES) {
    const now = T0 + 5 * MINUTE;
    const { glyphs } = await encodeMessage({ contact: a, message: `hello ${lifetime}`, now, lifetime, keys: alice.keys });
    const opened = await decodeMessage({ contact: b, text: glyphs, now, keys: bob.keys });
    assert.equal(opened.plaintext, `hello ${lifetime}`);
    assert.equal(opened.lifetime, lifetime);
    assert.equal((await openSentMessage({ contact: a, text: glyphs, now, keys: alice.keys })).plaintext, `hello ${lifetime}`);
  }
});

test('a handshake under deadline keys seeds sealed chains in both directions and erases both KEM secrets', async () => {
  const { a, b } = await pairSealed(T0, deviceAt(T0), deviceAt(T0));
  for (const contact of [a, b]) {
    assert.equal(isHandshakeComplete(contact), true);
    for (const direction of ['fsSend', 'fsReceive']) {
      for (const cls of CLASSES) assert.equal(isSealedChain(contact[direction][cls], CHAIN_SPECS[cls]), true);
    }
    assert.equal(contact.myKemSecret, null);
    assert.equal(contact.theirKemSecret, null);
    assert.equal(contact.pendingSeed, null);
  }
});

test('a ring and deadline keys together are refused, and neither path reads the other\'s chains', async () => {
  const alice = deviceAt(T0);
  const { a } = await pairSealed(T0, alice, deviceAt(T0));
  const ring = (await tendRing(createRing(), T0 / 1000)).ring;
  const [masked] = await pairContactsAt(T0, 'Alice', 'Bob', { rings: [ring, ring] });
  await assert.rejects(encodeMessage({ contact: a, message: 'x', now: T0, ring, keys: alice.keys }), TypeError);
  await assert.rejects(encodeMessage({ contact: a, message: 'x', now: T0, ring }), { code: CHAIN_FORMAT });
  await assert.rejects(encodeMessage({ contact: masked, message: 'x', now: T0, keys: alice.keys }), { code: CHAIN_FORMAT });
  await assert.rejects(advanceContactChains(a, T0 / 1000 + 3600, ring), { code: CHAIN_FORMAT });
  await assert.rejects(advanceContactChains(masked, T0 / 1000 + 3600, null, { keys: alice.keys }), { code: CHAIN_FORMAT });
});

test('a send whose key answers "not now" is refused as not now, and a message call\'s refusal carries no state to save', async () => {
  const alice = deviceAt(T0);
  const { a } = await pairSealed(T0, alice, deviceAt(T0));
  alice.block('w', slotAt(T0 / 1000, CHAIN_SPECS.w));
  await assert.rejects(encodeMessageWire({ contact: a, message: 'later', now: T0, keys: alice.keys }), (error) => notNow(error) && error.state === null);
  alice.unblock();
  alice.blockAll();
  await assert.rejects(encodeMessageWire({ contact: a, message: 'later', now: T0 + 3 * HOUR, keys: alice.keys }), (error) => notNow(error) && error.state === null);
});

test('a send whose key is gone is refused as unavailable, never sealed under another key', async () => {
  const alice = deviceAt(T0);
  const { a } = await pairSealed(T0, alice, deviceAt(T0));
  alice.lose('w', slotAt(T0 / 1000, CHAIN_SPECS.w));
  await assert.rejects(encodeMessageWire({ contact: a, message: 'gone', now: T0, keys: alice.keys }), (error) => error instanceof MessageError && error.code === 'KEYS_UNAVAILABLE');
});

test('a text whose candidate keys answer "not now" is refused as not now, and opens once they answer', async () => {
  const alice = deviceAt(T0);
  const bob = deviceAt(T0);
  const { a, b } = await pairSealed(T0, alice, bob);
  const { wire } = await encodeMessageWire({ contact: a, message: 'wait for it', now: T0, keys: alice.keys });
  bob.blockAll();
  await assert.rejects(decodeMessageWire({ contact: b, wire, now: T0, keys: bob.keys }), notNow);
  bob.unblock();
  assert.equal((await decodeMessageWire({ contact: b, wire, now: T0, keys: bob.keys })).plaintext, 'wait for it');
});

test('a replaced deadline key opens nothing: the text is unreadable, never a wrong plaintext', async () => {
  const alice = deviceAt(T0);
  const bob = deviceAt(T0);
  const { a, b } = await pairSealed(T0, alice, bob);
  const { wire } = await encodeMessageWire({ contact: a, message: 'sealed', now: T0, keys: alice.keys });
  bob.replace('w', slotAt(T0 / 1000, CHAIN_SPECS.w));
  await assert.rejects(decodeMessageWire({ contact: b, wire, now: T0, keys: bob.keys }), (error) => error instanceof MessageError && error.code === 'MESSAGE_UNREADABLE');
});

test('a refused seeding keeps both roots and the handshake time, erases at derivation, and later reaches the keys a seed at once would have', async () => {
  const alice = deviceAt(T0);
  const bob = deviceAt(T0);
  bob.blockAll();
  const { a, b, last } = await pairSealed(T0, alice, bob);
  assert.equal(isPendingSeed(b), true);
  assert.deepEqual(Object.keys(last.patch.pendingSeed).sort(), ['at', 'receive', 'send']);
  assert.equal(b.pendingSeed.at, Math.floor(T0 / 1000));
  assert.equal(b.fsSend, null);
  for (const field of ['myKemSecret', 'theirKemSecret', 'myKemSeed', 'myPrivateKey']) {
    assert.equal(last.patch[field], null, field);
    assert.equal(b[field], null, field);
  }
  assert.equal(typeof b.expectedConfirmTag, 'string');

  const sent = await encodeMessageWire({ contact: a, message: 'sent while pending', now: T0 + 10 * MINUTE, lifetime: 86400, keys: alice.keys });
  await assert.rejects(decodeMessageWire({ contact: b, wire: sent.wire, now: T0 + 10 * MINUTE, keys: bob.keys }), notNow);
  await assert.rejects(encodeMessageWire({ contact: b, message: 'too early', now: T0 + 10 * MINUTE, keys: bob.keys }), notNow);

  const later = T0 + 2 * HOUR;
  bob.unblock();
  moveTo(bob, later);
  moveTo(alice, later);
  const { outcome, patch } = await seedPendingContact(b, { keys: bob.keys, nowSeconds: later / 1000, limitSeconds: LIMIT_SECONDS });
  assert.equal(outcome, PENDING_SEED_SEEDED);
  assert.equal(patch.pendingSeed, null);
  Object.assign(b, patch);
  assert.equal((await decodeMessageWire({ contact: b, wire: sent.wire, now: later, keys: bob.keys })).plaintext, 'sent while pending');
  const reply = await encodeMessageWire({ contact: b, message: 'seeded now', now: later, keys: bob.keys });
  assert.equal((await decodeMessageWire({ contact: a, wire: reply.wire, now: later, keys: alice.keys })).plaintext, 'seeded now');
});

test('a pending seed still refused stays pending, and one past its limit gives a new identity with no handshake and no roots, marked with the peer it replaced', async () => {
  const bob = deviceAt(T0);
  bob.blockAll();
  const { b } = await pairSealed(T0, deviceAt(T0), bob);
  await assert.rejects(seedPendingContact(b, { keys: bob.keys, nowSeconds: T0 / 1000 + 60, limitSeconds: LIMIT_SECONDS }), notNow);
  const oldKey = b.myPublicKey;
  const { outcome, patch } = await seedPendingContact(b, { keys: bob.keys, nowSeconds: T0 / 1000 + LIMIT_SECONDS, limitSeconds: LIMIT_SECONDS });
  assert.equal(outcome, PENDING_SEED_OVERDUE);
  const overdue = { ...b, ...patch };
  assert.notDeepEqual(overdue.myPublicKey, oldKey);
  assert.equal(overdue.pendingSeed, null);
  assert.equal(overdue.theirPublicKey, null);
  assert.equal(overdue.fsSend, null);
  assert.equal(isHandshakeComplete(overdue), false);
  assert.deepEqual(overdue.regeneratedFrom, { publicKey: b.theirPublicKey, kemKeyHash: b.theirKemKeyHash });
});

test('an accepted key change is one patch: the new key, cleared chains and pending seed; its completing handshake can pend again', async () => {
  const alice = deviceAt(T0);
  const bob = deviceAt(T0);
  bob.blockAll();
  const { a, b } = await pairSealed(T0, alice, bob);
  Object.assign(a, await regenerateContactIdentity());
  const offered = await apply(b, a, T0, bob.keys);
  assert.ok(offered.keyChange);
  assert.deepEqual(offered.patch, {});
  const { patch } = await apply(b, a, T0, bob.keys, { acceptKeyChange: true });
  assert.deepEqual([patch.theirPublicKey.x, patch.theirPublicKey.y], [a.myPublicKey.x, a.myPublicKey.y]);
  assert.equal(patch.pendingSeed, null);
  assert.equal(patch.fsSend, null);
  assert.equal(patch.fsReceive, null);
  await apply(a, b, T0, alice.keys);
  await apply(b, a, T0, bob.keys);
  assert.equal(isPendingSeed(b), true);
});

async function keptInbox(seed) {
  const alice = deviceAt(T0);
  const bob = deviceAt(T0);
  const { a, b } = await pairSealed(T0, alice, bob);
  const kept = await encodeMessageWire({ contact: a, message: 'kept', now: T0, lifetime: 86400, keys: alice.keys });
  const short = await encodeMessageWire({ contact: a, message: 'short', now: T0, lifetime: 3600, keys: alice.keys });
  const stranger = crypto.getRandomValues(new Uint8Array(kept.wire.length));
  bob.blockAll();
  let inbox = createInbox();
  for (const wire of [kept.wire, short.wire, stranger]) {
    await assert.rejects(decodeMessageWire({ contact: b, wire, now: T0, keys: bob.keys }), notNow);
    inbox = inboxAdd(inbox, { contact: seed, arrival: T0 / 1000, bytes: wire }, { contactCount: 1 });
  }
  const tryOpen = (now) => (entry, order) => openKeptMessageWire({ contact: b, wire: entry.bytes, order, now, keys: bob.keys });
  return { bob, inbox, tryOpen };
}

test('the kept inbox keeps texts while their keys answer "not now", then opens those in time and drops one no key opens as lost', async () => {
  const { bob, inbox, tryOpen } = await keptInbox('v1m-11');
  const stillBlocked = await inboxRetry(inbox, T0 / 1000 + 60, tryOpen(T0 + MINUTE));
  assert.equal(stillBlocked.inbox.entries.length, 3);
  assert.equal(stillBlocked.opened.length, 0);
  bob.unblock();
  const retried = await inboxRetry(inbox, T0 / 1000 + 120, tryOpen(T0 + 2 * MINUTE));
  assert.deepEqual(retried.opened.map(({ result }) => result.message.plaintext), ['kept', 'short']);
  assert.ok(retried.opened.every(({ result }) => result.status === INBOX_OPENED));
  assert.equal(retried.inbox.lost, 1);
  assert.equal(retried.inbox.expired, 0);
  assert.equal(retried.inbox.entries.length, 0);
});

test('a kept text whose lifetime or key has lapsed by the retry is dropped as expired, never opened late', async () => {
  const { bob, inbox, tryOpen } = await keptInbox('v1m-11b');
  bob.unblock();
  const later = T0 + 90 * MINUTE;
  moveTo(bob, later);
  const retried = await inboxRetry({ ...inbox, entries: inbox.entries.slice(0, 2) }, later / 1000, tryOpen(later));
  assert.deepEqual(retried.opened.map(({ result }) => result.message.plaintext), ['kept']);
  assert.equal(retried.inbox.expired, 1);
  assert.equal(retried.inbox.lost, 0);
});

test('a kept text for a contact still pending stays kept', async () => {
  const bob = deviceAt(T0);
  bob.blockAll();
  const { b } = await pairSealed(T0, deviceAt(T0), bob);
  const result = await openKeptMessageWire({ contact: b, wire: new Uint8Array(64), order: [], now: T0, keys: bob.keys });
  assert.equal(result.status, INBOX_KEEP);
  assert.notEqual(result.status, INBOX_LOST);
});

function deadRows(chain, cls) {
  const held = fromBase64(chain.held);
  return Array.from({ length: heldTableSlots(CHAIN_SPECS[cls]) }, (_, i) => held[i * HELD_ENTRY_BYTES]).filter((state) => state === HELD_DEAD).length;
}

test('an advance refused as not now carries the contact with expired keys already dead, and a later advance moves on', async () => {
  const alice = deviceAt(T0);
  const { a } = await pairSealed(T0, alice, deviceAt(T0));
  const later = T0 + 3 * HOUR;
  alice.now = later / 1000;
  alice.blockAll();
  let refused;
  await assert.rejects(advanceContactChains(a, later / 1000, null, { keys: alice.keys }), (error) => { refused = error; return notNow(error); });
  assert.ok(deadRows(refused.state.fsSend.h, 'h') > deadRows(a.fsSend.h, 'h'));
  assert.ok(deadRows(refused.state.fsReceive.h, 'h') > deadRows(a.fsReceive.h, 'h'));
  alice.unblock();
  moveTo(alice, later);
  const moved = await advanceContactChains(refused.state, later / 1000, null, { keys: alice.keys });
  assert.equal(moved.fsSend.h.epoch, slotAt(later / 1000, CHAIN_SPECS.h));
});

test('the masked ring path is unchanged: a ringed pair still talks with no deadline keys', async () => {
  const ring = (await tendRing(createRing(), T0 / 1000)).ring;
  const [a, b] = await pairContactsAt(T0, 'Alice', 'Bob', { rings: [ring, ring] });
  const { glyphs } = await encodeMessage({ contact: a, message: 'ring', now: T0, ring });
  assert.equal((await decodeMessage({ contact: b, text: glyphs, now: T0, ring })).plaintext, 'ring');
  assert.equal(a.pendingSeed, null);
});

async function sealedStore() {
  const store = createStore();
  store.setBackend(createMemoryBackend({ supportsWipeByRemoval: false }));
  store.setVaultKey(await deriveVaultKey('normal passphrase', generateSalt()));
  return store;
}

test('the stored advance under deadline keys saves once, and keeps the expired-only state of a contact whose keys answer "not now"', async () => {
  const alice = deviceAt(T0);
  const { a } = await pairSealed(T0, alice, deviceAt(T0));
  const store = await sealedStore();
  await store.addContact(a);
  const later = T0 + 3 * HOUR;
  alice.now = later / 1000;
  alice.blockAll();
  assert.equal(await store.advanceStoredChains(later, { keys: alice.keys }), true);
  assert.equal(await store.advanceStoredChains(later, { keys: alice.keys }), false);
  const [kept] = await store.getContacts();
  assert.ok(deadRows(kept.fsSend.h, 'h') > deadRows(a.fsSend.h, 'h'));
  alice.unblock();
  moveTo(alice, later);
  assert.equal(await store.advanceStoredChains(later, { keys: alice.keys }), true);
  assert.equal(await store.advanceStoredChains(later, { keys: alice.keys }), false);
  await assert.rejects(store.advanceStoredChains(later, { keys: alice.keys, ring: createRing() }), TypeError);
});

test('a backup of a sealed profile restores under another device\'s deadline keys and still opens the peer\'s texts; "not now" refuses the export', async () => {
  const alice = deviceAt(T0);
  const bob = deviceAt(T0);
  const { a, b } = await pairSealed(T0, alice, bob);
  const before = await encodeMessageWire({ contact: a, message: 'before the backup', now: T0, lifetime: 86400, keys: alice.keys });
  const store = await sealedStore();
  await store.addContact(b);
  const now = T0 + 5 * MINUTE;
  bob.blockAll();
  await assert.rejects(store.exportEncryptedBackup('backup passphrase', { keys: bob.keys, now }), notNow);
  bob.unblock();
  const backup = await store.exportEncryptedBackup('backup passphrase', { keys: bob.keys, now });
  const [inFile] = JSON.parse(await decryptBackup('backup passphrase', backup)).contacts;
  for (const cls of CLASSES) assert.equal(isSealedChain(inFile.fsReceive[cls], CHAIN_SPECS[cls]), false);

  const newDevice = deviceAt(now);
  const restored = await sealedStore();
  assert.equal(await restored.importEncryptedBackup('backup passphrase', backup, { now, keys: newDevice.keys }), 1);
  const [contact] = await restored.getContacts();
  for (const cls of CLASSES) assert.equal(isSealedChain(contact.fsReceive[cls], CHAIN_SPECS[cls]), true);
  const { wire } = await encodeMessageWire({ contact: a, message: 'after restore', now, keys: alice.keys });
  assert.equal((await decodeMessageWire({ contact, wire, now, keys: newDevice.keys })).plaintext, 'after restore');
  assert.equal((await decodeMessageWire({ contact, wire: before.wire, now, keys: newDevice.keys })).plaintext, 'before the backup');
});

test('a sealed profile\'s backup asked for without deadline keys is refused, never written without its keys', async () => {
  const bob = deviceAt(T0);
  const { b } = await pairSealed(T0, deviceAt(T0), bob);
  const store = await sealedStore();
  await store.addContact(b);
  await assert.rejects(store.exportEncryptedBackup('backup passphrase', { now: T0 }), { code: CHAIN_FORMAT });
  await assert.rejects(store.exportEncryptedBackup('backup passphrase', { ring: createRing(), now: T0 }), { code: CHAIN_FORMAT });
});

test('a text tried against every contact whose keys answer "not now" is refused as not now, not as unreadable', async () => {
  const alice = deviceAt(T0);
  const bob = deviceAt(T0);
  const { a, b } = await pairSealed(T0, alice, bob);
  const { glyphs } = await encodeMessage({ contact: a, message: 'keep me', now: T0, keys: alice.keys });
  bob.blockAll();
  await assert.rejects(decodeFromContacts({ contacts: [b], text: glyphs, now: T0, keys: bob.keys }), notNow);
  bob.unblock();
  assert.equal((await decodeFromContacts({ contacts: [b], text: glyphs, now: T0, keys: bob.keys })).plaintext, 'keep me');
});

test('a backup of chains converted from a ring still opens the texts the profile opens, and sends under no unverified key', async () => {
  const ring = (await tendRing(createRing(), T0 / 1000)).ring;
  const [a, b] = await pairContactsAt(T0, 'Alice', 'Bob', { rings: [ring, ring] });
  const { wire } = await encodeMessageWire({ contact: a, message: 'from the ring', now: T0, lifetime: 86400, ring });
  const later = T0 + HOUR;
  const bob = deviceAt(T0);
  moveTo(bob, later);
  const sealedB = {
    ...b,
    fsSend: await convertLegacyClassChains(b.fsSend, ring, bob.keys, later / 1000),
    fsReceive: await convertLegacyClassChains(b.fsReceive, ring, bob.keys, later / 1000),
  };
  assert.equal((await decodeMessageWire({ contact: sealedB, wire, now: later, keys: bob.keys })).plaintext, 'from the ring');
  const store = await sealedStore();
  await store.addContact(sealedB);
  const backup = await store.exportEncryptedBackup('backup passphrase', { keys: bob.keys, now: later });

  const newDevice = deviceAt(later);
  const restored = await sealedStore();
  await restored.importEncryptedBackup('backup passphrase', backup, { now: later, keys: newDevice.keys });
  const [contact] = await restored.getContacts();
  assert.equal((await decodeMessageWire({ contact, wire, now: later, keys: newDevice.keys })).plaintext, 'from the ring');
  const unavailable = (error) => error instanceof MessageError && error.code === 'KEYS_UNAVAILABLE';
  await assert.rejects(encodeMessageWire({ contact: sealedB, message: 'x', now: later, lifetime: 86400, keys: bob.keys }), unavailable);
  await assert.rejects(encodeMessageWire({ contact, message: 'x', now: later, lifetime: 86400, keys: newDevice.keys }), unavailable);
});

test('a backup import prepares only the contacts the profile has room for', async () => {
  const alice = deviceAt(T0);
  const { a } = await pairSealed(T0, alice, deviceAt(T0));
  const { a: second } = await pairSealed(T0, alice, deviceAt(T0));
  const source = await sealedStore();
  await source.addContact(a);
  await source.addContact(second);
  const backup = await source.exportEncryptedBackup('backup passphrase', { keys: alice.keys, now: T0 });

  const full = await sealedStore();
  for (let i = 0; i < MAX_CONTACTS - 1; i++) await full.addContact({ ...a, id: `kept-${i}` });
  const newDevice = deviceAt(T0);
  newDevice.asked.length = 0;
  assert.equal(await full.importEncryptedBackup('backup passphrase', backup, { now: T0, keys: newDevice.keys }), 1);
  const askedForRoomOfOne = newDevice.asked.length;
  const empty = await sealedStore();
  const other = deviceAt(T0);
  other.asked.length = 0;
  assert.equal(await empty.importEncryptedBackup('backup passphrase', backup, { now: T0, keys: other.keys }), 2);
  assert.equal(askedForRoomOfOne * 2, other.asked.length);
});
