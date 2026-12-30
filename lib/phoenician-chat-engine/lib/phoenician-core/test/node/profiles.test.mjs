// Tests node/profiles.js against a real node/slots.js over a real tmpdir -
// no mocking, no Electron, no TTY. The credential-scanning logic
// (scanProfiles/openSession) is exactly what a future GUI multi-profile
// unlock screen will also need.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAST_KDF } from '../helpers/fast-kdf.mjs';
import { countingStretch } from '../helpers/count-stretch.mjs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  openDataDir, openSession, scanProfiles, listProfileIds,
} from '../../node/profiles.js';
import { createProfile, changeCredentials } from '../helpers/fast-profiles.mjs';
import { listSlots, writeSlot, createSlot } from '../../node/slots.js';
import { generateSalt, hashPin } from '../../js/lib/pin.js';

function bytes(str) {
  return new TextEncoder().encode(str);
}

async function freshDataDir() {
  return mkdtemp(path.join(tmpdir(), 'phoenician-cli-context-test-'));
}

test('openDataDir creates the structure and acquires the lock; close() releases it', async () => {
  const dataDir = await freshDataDir();
  const ctx = await openDataDir(dataDir);

  await assert.doesNotReject(readFile(path.join(dataDir, 'lock')));
  await ctx.close();
  await assert.rejects(readFile(path.join(dataDir, 'lock')));

  await rm(dataDir, { recursive: true, force: true });
});

test('createProfile makes an immediately-usable, unlocked profile', async () => {
  const dataDir = await freshDataDir();
  const { store } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });

  await store.addContact({ id: 'c1', name: 'Bob' });
  assert.equal((await store.getContacts()).length, 1);

  await rm(dataDir, { recursive: true, force: true });
});

test('createProfile with a name saves it as the encrypted profile name', async () => {
  const dataDir = await freshDataDir();
  const { store } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999'), name: 'Work' });
  assert.equal(await store.getProfileName(), 'Work');

  await rm(dataDir, { recursive: true, force: true });
});

test('openSession with the correct normal credential unlocks that profile', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });

  const session = await openSession(dataDir, bytes('1234'));
  assert.equal(session.outcome, 'normal');
  assert.equal((await session.store.getContacts()).length, 0);

  await rm(dataDir, { recursive: true, force: true });
});

test('openSession with a wrong credential rejects', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });

  const session = await openSession(dataDir, bytes('0000'));
  assert.equal(session.outcome, 'reject');

  await rm(dataDir, { recursive: true, force: true });
});

test('openSession with the duress credential wipes contacts and reports outcome "duress"', async () => {
  const dataDir = await freshDataDir();
  const { store: setup } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  await setup.addContact({ id: 'c1', name: 'Bob' });
  assert.equal((await setup.getContacts()).length, 1);

  const session = await openSession(dataDir, bytes('9999'));
  assert.equal(session.outcome, 'duress');
  assert.equal((await session.store.getContacts()).length, 0);

  // And the wipe actually persisted - a completely fresh session still
  // sees no contacts, not just the in-memory store from this call.
  const reopened = await openSession(dataDir, bytes('1234'));
  assert.equal((await reopened.store.getContacts()).length, 0);

  await rm(dataDir, { recursive: true, force: true });
});

test('openSession makes a number of AES-GCM calls set by the records of the profile', async (t) => {
  async function countWhileOpening(pin) {
    const dataDir = await freshDataDir();
    const { store: setup } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999'), name: 'Work' });
    await setup.addContact({ id: 'c1', name: 'Bob' });
    const counts = { decrypt: 0, encrypt: 0 };
    for (const op of ['decrypt', 'encrypt']) {
      const real = crypto.subtle[op].bind(crypto.subtle);
      t.mock.method(crypto.subtle, op, (algorithm, ...rest) => {
        if (algorithm?.name === 'AES-GCM') counts[op] += 1;
        return real(algorithm, ...rest);
      });
    }
    try {
      await openSession(dataDir, bytes(pin));
    } finally {
      t.mock.restoreAll();
      await rm(dataDir, { recursive: true, force: true });
    }
    return counts;
  }

  const normal = await countWhileOpening('1234');
  const duress = await countWhileOpening('9999');
  assert.ok(normal.decrypt > 0);
  assert.deepEqual(duress, normal);
});

test('openSession does not touch profiles the credential does not match', async () => {
  const dataDir = await freshDataDir();
  const alice = await createProfile(dataDir, { normalPin: bytes('1111'), duressPin: bytes('1119') });
  await alice.store.addContact({ id: 'c1', name: 'AliceContact' });
  const bob = await createProfile(dataDir, { normalPin: bytes('2222'), duressPin: bytes('2229') });
  await bob.store.addContact({ id: 'c2', name: 'BobContact' });

  const session = await openSession(dataDir, bytes('1111'));
  assert.equal(session.slotId, alice.slotId);
  assert.equal((await session.store.getContacts())[0].name, 'AliceContact');

  // Bob's profile is completely untouched.
  const bobSlot = (await listSlots(dataDir)).find((s) => s.id === bob.slotId);
  assert.ok(bobSlot);

  await rm(dataDir, { recursive: true, force: true });
});

test('duress on one profile does not affect a different profile', async () => {
  const dataDir = await freshDataDir();
  const alice = await createProfile(dataDir, { normalPin: bytes('1111'), duressPin: bytes('1119') });
  await alice.store.addContact({ id: 'c1', name: 'AliceContact' });
  const bob = await createProfile(dataDir, { normalPin: bytes('2222'), duressPin: bytes('2229') });
  await bob.store.addContact({ id: 'c2', name: 'BobContact' });

  const session = await openSession(dataDir, bytes('1119')); // Alice's duress credential
  assert.equal(session.outcome, 'duress');
  assert.equal(session.slotId, alice.slotId);

  const bobSession = await openSession(dataDir, bytes('2222'));
  assert.equal((await bobSession.store.getContacts()).length, 1, "Bob's contacts must survive Alice's duress wipe");

  await rm(dataDir, { recursive: true, force: true });
});

test('listProfileIds reports opaque ids without requiring or revealing a credential', async () => {
  const dataDir = await freshDataDir();
  const a = await createProfile(dataDir, { normalPin: bytes('1111'), duressPin: bytes('1119'), name: 'Alice profile' });
  const b = await createProfile(dataDir, { normalPin: bytes('2222'), duressPin: bytes('2229'), name: 'Bob profile' });

  const ids = await listProfileIds(dataDir);
  assert.deepEqual(ids.sort(), [a.slotId, b.slotId].sort());

  await rm(dataDir, { recursive: true, force: true });
});

// --- normal-beats-duress collision resolution --------------------------------

test('scanProfiles resolves a normal-vs-duress hash collision in favor of the normal match, firing no wipe', async () => {
  const dataDir = await freshDataDir();

  // Alice's real normal credential is 'collide' - her vault key is derived
  // from it normally, nothing about her profile is forged. Only Bob's
  // duressHash is overwritten (a pure verification hash, independent of
  // any vault key) to force it to equal Alice's normalHash for 'collide' -
  // simulating a cross-profile credential collision without needing to find
  // a real PBKDF2 collision or touch any encrypted contents.
  const alice = await createProfile(dataDir, { normalPin: bytes('collide'), duressPin: bytes('alice-duress') });
  await alice.store.addContact({ id: 'c1', name: 'ShouldSurvive' });

  const bob = await createProfile(dataDir, { normalPin: bytes('bob-normal'), duressPin: bytes('bob-duress-placeholder') });
  const aliceSlot = (await listSlots(dataDir)).find((s) => s.id === alice.slotId);
  const bobSlotBefore = (await listSlots(dataDir)).find((s) => s.id === bob.slotId);

  await writeSlot(dataDir, bob.slotId, {
    ...bobSlotBefore.doc,
    security: { ...bobSlotBefore.doc.security, duressHash: aliceSlot.doc.security.normalHash },
  });

  const decision = await scanProfiles(dataDir, bytes('collide'));
  assert.equal(decision.outcome, 'normal', 'a normal match anywhere must win over a duress match elsewhere');
  assert.equal(decision.slot.id, alice.slotId);

  const session = await openSession(dataDir, bytes('collide'));
  assert.equal(session.outcome, 'normal');
  assert.equal(
    (await session.store.getContacts()).length, 1,
    "Alice's own contacts must survive - the collision must not trigger Bob's duress wipe",
  );

  // Bob's profile itself was never touched beyond the one deliberate setup
  // write above (no wipe, no other write) - his seq should have advanced
  // by exactly one from bobSlotBefore.
  const bobAfter = (await listSlots(dataDir)).find((s) => s.id === bob.slotId);
  assert.equal(bobAfter.doc.seq, bobSlotBefore.doc.seq + 1);

  await rm(dataDir, { recursive: true, force: true });
});

// --- collision check at profile creation --------------------------------------

test('createProfile refuses a normal PIN that collides with an existing profile\'s normal hash', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('1119') });

  await assert.rejects(
    createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('2229') }),
    /collides with an existing profile/,
  );
  assert.equal((await listProfileIds(dataDir)).length, 1, 'the rejected profile must not have been created');

  await rm(dataDir, { recursive: true, force: true });
});

test('createProfile refuses a new normal PIN that collides with an existing profile\'s duress hash', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1111'), duressPin: bytes('9999') });

  await assert.rejects(
    createProfile(dataDir, { normalPin: bytes('9999'), duressPin: bytes('2229') }),
    /collides with an existing profile/,
  );

  await rm(dataDir, { recursive: true, force: true });
});

test('createProfile refuses a new duress PIN that collides with an existing profile\'s normal hash', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1111'), duressPin: bytes('9999') });

  await assert.rejects(
    createProfile(dataDir, { normalPin: bytes('2222'), duressPin: bytes('1111') }),
    /collides with an existing profile/,
  );

  await rm(dataDir, { recursive: true, force: true });
});

test('createProfile allows genuinely distinct credentials across profiles', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1111'), duressPin: bytes('1119') });
  await assert.doesNotReject(createProfile(dataDir, { normalPin: bytes('2222'), duressPin: bytes('2229') }));

  assert.equal((await listProfileIds(dataDir)).length, 2);

  await rm(dataDir, { recursive: true, force: true });
});

// --- optional duress (REFINEMENTS.md §14) -----------------------------------

test('createProfile with duressPin: null creates a usable profile with no real duress credential', async () => {
  const dataDir = await freshDataDir();
  const { store } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: null });

  await store.addContact({ id: 'c1', name: 'Bob' });
  assert.equal((await store.getContacts()).length, 1);
  assert.equal(await store.getDuressState(), false);

  await rm(dataDir, { recursive: true, force: true });
});

test('openSession never resolves outcome "duress" for a profile created with duressPin: null, for any credential tried', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: null });

  for (const candidate of ['', '0000', '1234', 'duress', 'null']) {
    const result = await openSession(dataDir, bytes(candidate));
    assert.notEqual(result.outcome, 'duress', `credential ${JSON.stringify(candidate)} unexpectedly triggered duress`);
  }

  const normalResult = await openSession(dataDir, bytes('1234'));
  assert.equal(normalResult.outcome, 'normal');

  await rm(dataDir, { recursive: true, force: true });
});

test('createProfile still refuses a new normal PIN that collides with an existing profile\'s hashes when the new profile\'s own duress is skipped', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1111'), duressPin: bytes('9999') });

  await assert.rejects(
    createProfile(dataDir, { normalPin: bytes('9999'), duressPin: null }),
    /collides with an existing profile/,
  );

  await rm(dataDir, { recursive: true, force: true });
});

test('createProfile with duressPin: null does not throw trying to hash a nonexistent duress candidate during collision-checking', async () => {
  // Regression check for the real bug this design has to avoid: hashPin(null, salt)
  // would throw (null is not valid key material) if checkCredentialCollisions
  // naively hashed a skipped duressPin the same way it hashes a real one.
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1111'), duressPin: bytes('9999') });

  await assert.doesNotReject(createProfile(dataDir, { normalPin: bytes('2222'), duressPin: null }));

  await rm(dataDir, { recursive: true, force: true });
});

// --- the contacts record on a filesystem (REFINEMENTS.md §13) ----------------

test('a new profile is created with an encrypted contacts record', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });

  const [{ doc }] = await listSlots(dataDir);
  assert.ok(doc.contacts, 'contacts field must be present immediately after creation');
  assert.equal(doc.contacts.type, 'encrypted-contacts');
  assert.equal(typeof doc.contacts.iv, 'string');
  assert.equal(typeof doc.contacts.ciphertext, 'string');

  await rm(dataDir, { recursive: true, force: true });
});

test('openSession with the duress credential writes an encrypted contacts record that decrypts to []', async () => {
  const dataDir = await freshDataDir();
  const { store: setup } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  await setup.addContact({ id: 'c1', name: 'Bob' });

  const session = await openSession(dataDir, bytes('9999'));
  assert.equal(session.outcome, 'duress');

  const [{ doc }] = await listSlots(dataDir);
  assert.ok(doc.contacts, 'the contacts record must be written');
  assert.equal(doc.contacts.type, 'encrypted-contacts');
  assert.deepEqual(await session.store.getContacts(), []);

  await rm(dataDir, { recursive: true, force: true });
});

test('a small contacts record has one length, at creation and after panicWipe', async () => {
  const dataDir = await freshDataDir();

  const fresh = await createProfile(dataDir, { normalPin: bytes('1111'), duressPin: bytes('1119') });
  const freshLength = (await listSlots(dataDir)).find((s) => s.id === fresh.slotId).doc.contacts.ciphertext.length;

  const { store: setup, slotId: wipedId } = await createProfile(dataDir, { normalPin: bytes('2222'), duressPin: bytes('2229') });
  await setup.addContact({ id: 'c1', name: 'Bob' });
  await setup.addContact({ id: 'c2', name: 'Carol' });
  await openSession(dataDir, bytes('2229')); // duress-wipe it

  const wipedLength = (await listSlots(dataDir)).find((s) => s.id === wipedId).doc.contacts.ciphertext.length;

  assert.equal(
    freshLength, wipedLength,
    'both contacts records must have the one-block length',
  );

  await rm(dataDir, { recursive: true, force: true });
});

test('an unlock with nothing to migrate still advances seq', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });

  const before = (await listSlots(dataDir))[0].doc.seq;
  const session = await openSession(dataDir, bytes('1234'));
  assert.equal(session.outcome, 'normal');
  const after = (await listSlots(dataDir))[0].doc.seq;

  assert.ok(after > before, 'the unlock must advance seq');

  await rm(dataDir, { recursive: true, force: true });
});

test('an unlock advances seq by one, reseals the contacts, profile and duress records and leaves the security record alone', async () => {
  const dataDirA = await freshDataDir();
  const a = await createProfile(dataDirA, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  await a.store.addContact({ id: 'c1', name: 'Bob' });
  const beforeA = (await listSlots(dataDirA))[0].doc;
  await openSession(dataDirA, bytes('1234')); // normal
  const afterA = (await listSlots(dataDirA))[0].doc;

  const dataDirB = await freshDataDir();
  const b = await createProfile(dataDirB, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  await b.store.addContact({ id: 'c1', name: 'Bob' });
  const beforeB = (await listSlots(dataDirB))[0].doc;
  await openSession(dataDirB, bytes('9999')); // duress
  const afterB = (await listSlots(dataDirB))[0].doc;

  assert.equal(afterA.seq, beforeA.seq + 1);
  assert.equal(afterB.seq, beforeB.seq + 1);
  for (const field of ['profile', 'duress']) {
    assert.ok(afterA[field] && afterB[field], `an unlock must write ${field}`);
    assert.notEqual(afterA[field].iv, beforeA[field]?.iv, `normal branch must re-seal ${field} in the same write`);
    assert.notEqual(afterB[field].iv, beforeB[field]?.iv, `duress branch must re-seal ${field} in the same write`);
  }
  assert.deepEqual(Object.keys(afterA).sort(), Object.keys(afterB).sort());
  assert.deepEqual(afterA.security, beforeA.security);
  assert.deepEqual(afterB.security, beforeB.security);
  assert.notEqual(afterA.contacts.iv, beforeA.contacts.iv, 'normal branch must use a fresh IV');
  assert.notEqual(afterB.contacts.iv, beforeB.contacts.iv, 'duress branch must use a fresh IV');

  await rm(dataDirA, { recursive: true, force: true });
  await rm(dataDirB, { recursive: true, force: true });
});

test('contacts larger than one pad block: an unlock writes a contacts record of one fixed length', async () => {
  const lengths = {};
  for (const [branch, pin] of [['normal', '1234'], ['duress', '9999']]) {
    const dataDir = await freshDataDir();
    const { store } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
    for (let i = 0; i < 3; i += 1) await store.addContact({ id: `c${i}`, name: `Contact ${i}`, bulk: 'x'.repeat(40_000) });
    const before = (await listSlots(dataDir))[0].doc.contacts.ciphertext.length;
    await openSession(dataDir, bytes(pin));
    lengths[branch] = { before, after: (await listSlots(dataDir))[0].doc.contacts.ciphertext.length };
    await rm(dataDir, { recursive: true, force: true });
  }
  assert.equal(lengths.normal.before, lengths.duress.before);
  assert.equal(lengths.duress.after, lengths.normal.after);
});

// --- timing floor ------------------------------------------------------------

test('scanProfiles never returns before the timing-floor granularity has elapsed', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });

  const start = Date.now();
  await scanProfiles(dataDir, bytes('1234'));
  const elapsed = Date.now() - start;

  assert.ok(elapsed >= 50, `expected at least the 50ms floor granularity, took ${elapsed}ms`);

  await rm(dataDir, { recursive: true, force: true });
});

test('scanProfiles derives for every profile before it returns', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  await createProfile(dataDir, { normalPin: bytes('5678'), duressPin: bytes('8765') });
  await createProfile(dataDir, { normalPin: bytes('1357'), duressPin: bytes('7531') });

  const countsFor = async (pin) => {
    const { counts, stretch } = countingStretch();
    const { outcome } = await scanProfiles(dataDir, bytes(pin), { stretch });
    return { outcome, counts };
  };
  const match = await countsFor('1234');
  const duress = await countsFor('9999');
  const reject = await countsFor('0000');

  assert.deepEqual([match.outcome, duress.outcome, reject.outcome], ['normal', 'duress', 'reject']);
  assert.equal(match.counts.argon2id, 3);
  assert.deepEqual(duress.counts, match.counts);
  assert.deepEqual(reject.counts, match.counts);

  await rm(dataDir, { recursive: true, force: true });
});

test('an unlock upgrades a seeded v5 contact in its one write, generates no key and leaves a seeded v6 contact unchanged', async (t) => {
  const { pairContacts } = await import('../helpers/handshake.mjs');
  const { seededV5Contact } = await import('../helpers/v5-contact.mjs');
  const { handshakeState, needsContactIdentity } = await import('../../js/core/contact.js');
  const [seeded] = await pairContacts('Me', 'Peer');
  const v5Contact = { ...(await seededV5Contact('Old')), id: 'v5' };
  const OPERATIONS = ['decrypt', 'encrypt', 'deriveBits', 'deriveKey', 'generateKey', 'importKey', 'exportKey', 'digest'];

  async function unlock(pin) {
    const dataDir = await freshDataDir();
    const { store: setup } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999'), name: 'Work' });
    await setup.addContact(structuredClone(v5Contact));
    await setup.addContact({ ...structuredClone(seeded), id: 'v6' });
    const before = (await listSlots(dataDir))[0].doc;
    const counts = Object.fromEntries(OPERATIONS.map((op) => [op, 0]));
    for (const op of OPERATIONS) {
      const real = crypto.subtle[op].bind(crypto.subtle);
      t.mock.method(crypto.subtle, op, (...args) => { counts[op] += 1; return real(...args); });
    }
    let session;
    try {
      session = await openSession(dataDir, bytes(pin));
    } finally {
      t.mock.restoreAll();
    }
    const after = (await listSlots(dataDir))[0].doc;
    const contacts = await session.store.getContacts();
    await rm(dataDir, { recursive: true, force: true });
    return { counts, before, after, contacts, outcome: session.outcome };
  }

  const normal = await unlock('1234');
  const duress = await unlock('9999');
  assert.equal(normal.outcome, 'normal');
  assert.equal(duress.outcome, 'duress');
  assert.deepEqual(duress.counts, normal.counts);
  assert.ok(normal.counts.decrypt > 0 && normal.counts.encrypt > 0);
  assert.equal(normal.after.seq, normal.before.seq + 1);
  assert.equal(duress.after.seq, duress.before.seq + 1);
  assert.deepEqual(Object.keys(normal.after).sort(), Object.keys(duress.after).sort());
  assert.deepEqual(normal.after.security, normal.before.security);
  assert.deepEqual(duress.after.security, duress.before.security);

  assert.deepEqual(duress.contacts, []);
  assert.equal(normal.counts.generateKey, 0);
  const [upgraded, untouched] = normal.contacts;
  assert.equal(upgraded.format, 6);
  assert.equal(needsContactIdentity(upgraded), true);
  assert.equal(upgraded.myPublicKey, null);
  assert.equal(upgraded.theirPublicKey, null);
  assert.equal(upgraded.verified, false);
  assert.equal(handshakeState(upgraded), 'new');
  assert.deepEqual(untouched, { ...seeded, id: 'v6' });
});

test('a new profile has a sealed history key record, and an unlock reseals it at its length in the one write', async (t) => {
  const { pairContactsAt } = await import('../helpers/handshake.mjs');
  const OPERATIONS = ['decrypt', 'encrypt', 'deriveBits', 'deriveKey', 'generateKey', 'importKey', 'digest'];
  const NINE_DAYS_MS = 9 * 24 * 3600 * 1000;

  async function unlock(pin) {
    const dataDir = await freshDataDir();
    const { store: setup } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999'), name: 'Work' });
    const [seeded] = await pairContactsAt(Date.now());
    await setup.addContact(seeded);
    const keyBefore = await setup.getHistoryKey();
    const before = (await listSlots(dataDir))[0].doc;
    const counts = Object.fromEntries(OPERATIONS.map((op) => [op, 0]));
    const realNow = Date.now;
    t.mock.method(Date, 'now', () => realNow() + NINE_DAYS_MS);
    for (const op of OPERATIONS) {
      const real = crypto.subtle[op].bind(crypto.subtle);
      t.mock.method(crypto.subtle, op, (...args) => { counts[op] += 1; return real(...args); });
    }
    let session;
    try {
      session = await openSession(dataDir, bytes(pin));
    } finally {
      t.mock.restoreAll();
    }
    const after = (await listSlots(dataDir))[0].doc;
    const keyAfter = await session.store.getHistoryKey();
    const contacts = await session.store.getContacts();
    await rm(dataDir, { recursive: true, force: true });
    return { counts, before, after, keyBefore, keyAfter, contacts, seeded };
  }

  const normal = await unlock('1234');
  const duress = await unlock('9999');
  for (const run of [normal, duress]) {
    assert.equal(run.keyBefore.length, 32);
    assert.equal(run.before.historyKey.type, 'encrypted-history-key');
    assert.equal(run.after.historyKey.type, 'encrypted-history-key');
    assert.notEqual(run.after.historyKey.iv, run.before.historyKey.iv);
    assert.equal(run.after.historyKey.ciphertext.length, run.before.historyKey.ciphertext.length);
    assert.equal(run.after.seq, run.before.seq + 1);
    assert.equal(run.keyAfter.length, 32);
  }
  assert.deepEqual(duress.counts, normal.counts);
  assert.deepEqual(Object.keys(normal.after).sort(), Object.keys(duress.after).sort());
  assert.deepEqual(normal.keyAfter, normal.keyBefore);
  assert.notDeepEqual(duress.keyAfter, duress.keyBefore);
  assert.deepEqual(normal.contacts[0].fsSend, normal.seeded.fsSend);
  assert.deepEqual(duress.contacts, []);
});

let seededContactOnce = null;
async function seededContact() {
  if (!seededContactOnce) {
    const { pairContacts } = await import('../helpers/handshake.mjs');
    seededContactOnce = pairContacts('M'.repeat(200), 'P'.repeat(200)).then(([mine]) => mine);
  }
  return structuredClone(await seededContactOnce);
}

async function contactsLength(dataDir, slotId) {
  const slots = await listSlots(dataDir);
  return (slotId ? slots.find((s) => s.id === slotId) : slots[0]).doc.contacts.ciphertext.length;
}

async function writeContactsUnderVaultKey(dataDir, pin, contacts) {
  const { encryptVault } = await import('../../js/lib/crypto.js');
  const { slot, vaultKey } = await scanProfiles(dataDir, bytes(pin));
  const sealed = await encryptVault(vaultKey, JSON.stringify(contacts));
  await writeSlot(dataDir, slot.id, { ...slot.doc, contacts: { phoenician: 1, type: 'encrypted-contacts', ...sealed } });
}

test('fixed-size contacts: contacts that fit in one record give one length, at creation, in use and after panicWipe', async () => {
  const dataDir = await freshDataDir();
  const fresh = await createProfile(dataDir, { normalPin: bytes('1111'), duressPin: bytes('1119') });
  const used = await createProfile(dataDir, { normalPin: bytes('2222'), duressPin: bytes('2229') });
  for (let i = 0; i < 7; i += 1) await used.store.addContact({ ...(await seededContact()), id: `c${i}` });

  const freshLength = await contactsLength(dataDir, fresh.slotId);
  const usedLength = await contactsLength(dataDir, used.slotId);
  await openSession(dataDir, bytes('2229'));
  const wipedLength = await contactsLength(dataDir, used.slotId);

  assert.equal(usedLength, freshLength);
  assert.equal(wipedLength, freshLength);
  await rm(dataDir, { recursive: true, force: true });
});

test('fixed-size contacts: panicWipe of seeded contacts seals the padded empty list', async () => {
  const { decryptVault } = await import('../../js/lib/crypto.js');
  const plaintextOf = async (dataDir, pin) => {
    const { slot, vaultKey } = await scanProfiles(dataDir, bytes(pin));
    return decryptVault(vaultKey, slot.doc.contacts);
  };
  const freshDir = await freshDataDir();
  await createProfile(freshDir, { normalPin: bytes('1111'), duressPin: bytes('1119') });
  await openSession(freshDir, bytes('1119'));
  const wipedDir = await freshDataDir();
  const { store } = await createProfile(wipedDir, { normalPin: bytes('2222'), duressPin: bytes('2229') });
  for (let i = 0; i < 7; i += 1) await store.addContact({ ...(await seededContact()), id: `c${i}` });
  await openSession(wipedDir, bytes('2229'));

  assert.equal(await plaintextOf(wipedDir, '2229'), await plaintextOf(freshDir, '1119'));
  await rm(freshDir, { recursive: true, force: true });
  await rm(wipedDir, { recursive: true, force: true });
});

test('fixed-size contacts: an unlock keeps the record length', async () => {
  const dataDir = await freshDataDir();
  const { store } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  for (let i = 0; i < 7; i += 1) await store.addContact({ ...(await seededContact()), id: `c${i}` });
  const lengths = [await contactsLength(dataDir)];
  for (const pin of ['1234', '9999', '1234']) {
    await openSession(dataDir, bytes(pin));
    lengths.push(await contactsLength(dataDir));
  }
  assert.equal(new Set(lengths).size, 1);
  await rm(dataDir, { recursive: true, force: true });
});

test('fixed-size contacts: MAX_CONTACTS seeded contacts with long names and driver fields fit in one record', async () => {
  const { CONTACTS_RECORD_BYTES, MAX_CONTACTS } = await import('../../js/lib/store.js');
  const worst = { ...(await seededContact()), driverFields: 'd'.repeat(2048), transport: 'simplex', retention: 'w' };
  const json = JSON.stringify(Array.from({ length: MAX_CONTACTS }, (_, i) => ({ ...worst, id: `contact-${String(i).padStart(4, '0')}` })));
  assert.ok(new TextEncoder().encode(json).byteLength <= CONTACTS_RECORD_BYTES);
});

test('fixed-size contacts: the contact after MAX_CONTACTS is refused with CONTACTS_FULL and the slot is unchanged', async () => {
  const { MAX_CONTACTS } = await import('../../js/lib/store.js');
  const dataDir = await freshDataDir();
  const { store } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  await writeContactsUnderVaultKey(dataDir, '1234', Array.from({ length: MAX_CONTACTS }, (_, i) => ({ id: `c${i}`, name: `Contact ${i}` })));
  const session = await openSession(dataDir, bytes('1234'));
  const before = (await listSlots(dataDir))[0].doc;

  assert.equal(await session.store.hasRoomForContact(), false);
  await assert.rejects(session.store.addContact({ id: 'one-more', name: 'One more' }), { code: 'CONTACTS_FULL' });
  assert.deepEqual((await listSlots(dataDir))[0].doc, before);
  assert.equal(await store.hasRoomForContact(), false);
  await rm(dataDir, { recursive: true, force: true });
});

test('fixed-size contacts: a normal unlock of a profile over the cap keeps every contact, and an unlock writes a record of one fixed length', async () => {
  const { MAX_CONTACTS } = await import('../../js/lib/store.js');
  const overCap = Array.from({ length: MAX_CONTACTS + 6 }, (_, i) => ({ id: `c${i}`, name: `Contact ${i}` }));
  const lengths = {};
  for (const [branch, pin] of [['normal', '1234'], ['duress', '9999']]) {
    const dataDir = await freshDataDir();
    await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
    await writeContactsUnderVaultKey(dataDir, '1234', overCap);
    const session = await openSession(dataDir, bytes(pin));
    lengths[branch] = await contactsLength(dataDir);
    if (branch === 'normal') assert.equal((await session.store.getContacts()).length, overCap.length);
    await rm(dataDir, { recursive: true, force: true });
  }
  assert.equal(lengths.duress, lengths.normal);
});

test('fixed-size contacts: contacts past one record grow it by whole records and lose nothing, and an unlock keeps that size', async () => {
  const { CONTACTS_RECORD_BYTES } = await import('../../js/lib/store.js');
  const { fromBase64 } = await import('../../js/lib/bytes.js');
  const dataDir = await freshDataDir();
  const { store } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  const oneRecord = await contactsLength(dataDir);
  const replayCache = Array.from({ length: 20000 }, (_, i) => ({ key: `replay-key-${String(i).padStart(40, '0')}`, ts: 1_800_000_000 + i }));
  await store.addContact({ id: 'busy', name: 'Busy', replayCache });

  const grown = await contactsLength(dataDir);
  const plainBytes = fromBase64((await listSlots(dataDir))[0].doc.contacts.ciphertext).length - 16;
  assert.ok(grown > oneRecord);
  assert.equal(plainBytes % CONTACTS_RECORD_BYTES, 0);
  assert.equal((await store.getContacts())[0].replayCache.length, replayCache.length);

  await openSession(dataDir, bytes('9999'));
  assert.equal(await contactsLength(dataDir), grown);
  await rm(dataDir, { recursive: true, force: true });
});

test('fixed-size contacts: a backup import stops at MAX_CONTACTS and returns the number imported', async () => {
  const { MAX_CONTACTS } = await import('../../js/lib/store.js');
  const dataDir = await freshDataDir();
  const { store } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  const contact = await seededContact();
  const incoming = Array.from({ length: MAX_CONTACTS + 6 }, (_, i) => ({ ...contact, id: `b${i}`, name: `Backup ${i}` }));

  assert.equal(await store.importBackupContacts(incoming), MAX_CONTACTS);
  assert.equal((await store.getContacts()).length, MAX_CONTACTS);
  await rm(dataDir, { recursive: true, force: true });
});

const pbkdf2Fixture = JSON.parse(await readFile(new URL('../fixtures/security-record-pbkdf2.json', import.meta.url), 'utf8'));

async function dataDirWithFixtureProfile() {
  const dataDir = await freshDataDir();
  const { v, seq, ...doc } = pbkdf2Fixture.doc;
  const { id } = await createSlot(dataDir, doc);
  return { dataDir, slotId: id };
}

async function pbkdf2Security(normalPin, duressPin) {
  const salt = generateSalt();
  return {
    salt, normalHash: await hashPin(normalPin, salt), duressHash: await hashPin(duressPin, salt), vaultSalt: generateSalt(),
  };
}

async function storedSecurity(dataDir, slotId) {
  return (await listSlots(dataDir)).find((s) => s.id === slotId).doc.security;
}

test('a 0.2.0 profile opens with its normal PIN, keeps what it stored and its record stays in the PBKDF2 form', async () => {
  const { dataDir, slotId } = await dataDirWithFixtureProfile();

  const session = await openSession(dataDir, bytes(pbkdf2Fixture.normalPin));
  assert.equal(session.outcome, 'normal');
  assert.equal(await session.store.getProfileName(), pbkdf2Fixture.profileName);
  assert.deepEqual(await storedSecurity(dataDir, slotId), pbkdf2Fixture.doc.security);

  const again = await openSession(dataDir, bytes(pbkdf2Fixture.normalPin));
  assert.equal(await again.store.getProfileName(), pbkdf2Fixture.profileName);

  await rm(dataDir, { recursive: true, force: true });
});

test('a 0.2.0 profile opens as duress with its duress PIN, rejects a wrong PIN, and neither changes its security record', async () => {
  const { dataDir, slotId } = await dataDirWithFixtureProfile();

  assert.equal((await openSession(dataDir, bytes('0000'))).outcome, 'reject');
  assert.deepEqual(await storedSecurity(dataDir, slotId), pbkdf2Fixture.doc.security);

  const session = await openSession(dataDir, bytes(pbkdf2Fixture.duressPin));
  assert.equal(session.outcome, 'duress');
  assert.equal(await session.store.getProfileName(), null);
  assert.deepEqual(await storedSecurity(dataDir, slotId), pbkdf2Fixture.doc.security);

  await rm(dataDir, { recursive: true, force: true });
});

test('an unlock of a 0.2.0 profile is one write to a fixed set of fields', async () => {
  async function fieldsWritten(pin) {
    const { dataDir, slotId } = await dataDirWithFixtureProfile();
    const before = (await listSlots(dataDir)).find((s) => s.id === slotId).doc;
    await openSession(dataDir, bytes(pin));
    const after = (await listSlots(dataDir)).find((s) => s.id === slotId).doc;
    await rm(dataDir, { recursive: true, force: true });
    return {
      seq: after.seq - before.seq,
      changed: Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k])).sort(),
      lengths: Object.fromEntries(Object.keys(after).sort().map((k) => [k, JSON.stringify(after[k]).length])),
    };
  }

  const normal = await fieldsWritten(pbkdf2Fixture.normalPin);
  const duress = await fieldsWritten(pbkdf2Fixture.duressPin);
  assert.equal(normal.seq, 1);
  assert.deepEqual(duress, normal);
});

test('a normal-only change of a 0.2.0 profile writes one record with a kdf under which the kept duress PIN still opens as duress', async () => {
  const { dataDir, slotId } = await dataDirWithFixtureProfile();
  const { store } = await openSession(dataDir, bytes(pbkdf2Fixture.normalPin));
  const seqBefore = (await listSlots(dataDir)).find((s) => s.id === slotId).doc.seq;

  const result = await changeCredentials(dataDir, {
    slotId, store, currentPin: bytes(pbkdf2Fixture.normalPin), normalPin: bytes('482193'),
  });
  assert.equal(result.outcome, 'changed');

  const slot = (await listSlots(dataDir)).find((s) => s.id === slotId);
  assert.equal(slot.doc.seq, seqBefore + 1);
  assert.deepEqual(slot.doc.security.kdf, FAST_KDF);
  assert.equal(slot.doc.security.duressHash, await hashPin(pbkdf2Fixture.duressPin, slot.doc.security.salt, slot.doc.security.kdf));

  assert.equal((await scanProfiles(dataDir, bytes(pbkdf2Fixture.normalPin))).outcome, 'reject');
  const reopened = await openSession(dataDir, bytes('482193'));
  assert.equal(reopened.outcome, 'normal');
  assert.equal(await reopened.store.getProfileName(), pbkdf2Fixture.profileName);
  assert.equal((await openSession(dataDir, bytes(pbkdf2Fixture.duressPin))).outcome, 'duress');

  await rm(dataDir, { recursive: true, force: true });
});

test('scanProfiles runs a number of derivations set by the profiles on disk: PBKDF2 profiles, kdf profiles and both together', async () => {
  async function addPbkdf2Profile(dataDir, normalPin, duressPin) {
    await createSlot(dataDir, { security: await pbkdf2Security(normalPin, duressPin), meta: { onboarded: true } });
  }
  async function addKdfProfile(dataDir, normalPin, duressPin) {
    await createProfile(dataDir, { normalPin: bytes(normalPin), duressPin: bytes(duressPin) });
  }
  const directories = [
    {
      add: [[addPbkdf2Profile, '1234', '9999'], [addPbkdf2Profile, '5678', '8765']],
      pins: { normal: ['1234', '5678'], duress: ['9999', '8765'] },
      expected: { pbkdf2: 3, argon2id: 0 },
    },
    {
      add: [[addKdfProfile, '482193', '739055'], [addKdfProfile, '111222', '333444']],
      pins: { normal: ['482193', '111222'], duress: ['739055', '333444'] },
      expected: { pbkdf2: 2, argon2id: 2 },
    },
    {
      add: [[addKdfProfile, '482193', '739055'], [addPbkdf2Profile, '1234', '9999'], [addKdfProfile, '111222', '333444']],
      pins: { normal: ['482193', '1234', '111222'], duress: ['739055', '9999', '333444'] },
      expected: { pbkdf2: 4, argon2id: 2 },
    },
  ];

  for (const { add, pins, expected } of directories) {
    const dataDir = await freshDataDir();
    for (const [addProfile, normalPin, duressPin] of add) await addProfile(dataDir, normalPin, duressPin);

    for (const [outcome, tried] of [['normal', pins.normal], ['duress', pins.duress], ['reject', ['000000']]]) {
      for (const pin of tried) {
        const { counts, stretch } = countingStretch();
        const decision = await scanProfiles(dataDir, bytes(pin), { stretch });
        assert.equal(decision.outcome, outcome);
        assert.deepEqual(counts, expected);
      }
    }
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('scanProfiles gives a kdf profile the vault key its create made, with other profiles of both forms beside it', async () => {
  const dataDir = await freshDataDir();
  await createSlot(dataDir, { security: await pbkdf2Security('1234', '9999'), meta: { onboarded: true } });
  await createProfile(dataDir, { normalPin: bytes('482193'), duressPin: bytes('739055'), name: 'Work' });
  await createProfile(dataDir, { normalPin: bytes('111222'), duressPin: bytes('333444'), name: 'Home' });

  const session = await openSession(dataDir, bytes('482193'));
  assert.equal(session.outcome, 'normal');
  assert.equal(await session.store.getProfileName(), 'Work');

  await rm(dataDir, { recursive: true, force: true });
});

test('a change that keeps both credentials of a 0.2.0 profile leaves its record in the PBKDF2 form and both PINs working', async () => {
  const { dataDir, slotId } = await dataDirWithFixtureProfile();
  const { store } = await openSession(dataDir, bytes(pbkdf2Fixture.normalPin));

  const result = await changeCredentials(dataDir, { slotId, store, currentPin: bytes(pbkdf2Fixture.normalPin) });
  assert.equal(result.outcome, 'changed');

  const security = await storedSecurity(dataDir, slotId);
  assert.deepEqual(Object.keys(security).sort(), ['duressHash', 'normalHash', 'salt', 'vaultSalt']);
  assert.equal(security.normalHash, pbkdf2Fixture.doc.security.normalHash);
  assert.equal(security.duressHash, pbkdf2Fixture.doc.security.duressHash);

  const reopened = await openSession(dataDir, bytes(pbkdf2Fixture.normalPin));
  assert.equal(reopened.outcome, 'normal');
  assert.equal(await reopened.store.getProfileName(), pbkdf2Fixture.profileName);
  assert.equal((await openSession(dataDir, bytes(pbkdf2Fixture.duressPin))).outcome, 'duress');

  await rm(dataDir, { recursive: true, force: true });
});

test('a profile whose kdf this version cannot read never matches, and the scan of the others runs a fixed number of derivations', async () => {
  const dataDir = await freshDataDir();
  await createProfile(dataDir, { normalPin: bytes('482193'), duressPin: bytes('739055'), name: 'Work' });
  const unreadable = await createProfile(dataDir, { normalPin: bytes('111222'), duressPin: bytes('333444') });
  const slot = (await listSlots(dataDir)).find((s) => s.id === unreadable.slotId);
  await writeSlot(dataDir, unreadable.slotId, { ...slot.doc, security: { ...slot.doc.security, kdf: { ...slot.doc.security.kdf, alg: 'scrypt' } } });

  for (const [pin, outcome] of [['482193', 'normal'], ['739055', 'duress'], ['111222', 'reject'], ['333444', 'reject'], ['000000', 'reject']]) {
    const { counts, stretch } = countingStretch();
    assert.equal((await scanProfiles(dataDir, bytes(pin), { stretch })).outcome, outcome);
    assert.deepEqual(counts, { pbkdf2: 2, argon2id: 1 });
  }
  const session = await openSession(dataDir, bytes('482193'));
  assert.equal(await session.store.getProfileName(), 'Work');

  await rm(dataDir, { recursive: true, force: true });
});
