import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { HARDWARE_BLOB_BYTES, HISTORY_RECORD_BYTES } from '../../src/session/session.js';
import {
  createEnvelope, isEnveloped, ENVELOPE_PLAIN_FIELDS, ENVELOPE_BLOB_BYTES, ENVELOPE_FIELD_UNREADABLE,
} from '../../src/session/envelope.js';
import { createContactRecord } from '../../lib/phoenician-core/js/core/contact.js';
import { deriveUnlockVaultKey } from '../../lib/phoenician-core/js/core/security.js';
import { encryptVault } from '../../lib/phoenician-core/js/lib/crypto.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { CHAIN_SPECS } from '../../lib/phoenician-core/js/lib/chain.js';
import { readSlot, writeSlot } from '../../lib/phoenician-core/node/slots.js';
import { tempDir, DRIVER_BUILDS, slotPath } from '../helpers.mjs';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const NORMAL = 'normal pin 1';
const DURESS = 'duress pin 2';
const RING_SLOT_MS = CHAIN_SPECS.h.slotSeconds * 1000;
const UNLOCK_OPS =['unwrap', 'wrap', 'commit', 'wrap', 'commit'];
const entry = (i) => ({
  c: 'contact-1', d: 'in', w: Buffer.alloc(80, i).toString('base64'), at: 1_700_000_000_000 + i, x: 1_900_000_000_000,
});
const sealedFieldsOf = (doc) => Object.keys(doc).filter((field) => !ENVELOPE_PLAIN_FIELDS.includes(field));
const fileLength = async (file) => {
  const text = await fs.readFile(file, 'utf8');
  return text.length - String(JSON.parse(text).seq).length;
};

test('the plain fields are the ones read before a credential is known, and the blob size is the hardware blob', () => {
  assert.deepEqual(ENVELOPE_PLAIN_FIELDS, ['v', 'seq', 'security', 'meta', 'envelope']);
  assert.equal(ENVELOPE_BLOB_BYTES, HARDWARE_BLOB_BYTES);
});

test('an envelope round-trips a document, reuses its key without the hardware, drops every field of a blob with no key, and refuses a field that fails under its key except during an unlock', async () => {
  const hardware = createFakeHardware();
  const envelope = createEnvelope(hardware);
  const doc = {
    v: 1, seq: 4, security: { salt: 's' }, meta: { onboarded: true }, contacts: { type: 'x', iv: 'a', ciphertext: 'b' }, note: [1, 2], zero: 0, gone: undefined,
  };
  const sealed = await envelope.seal(doc);
  assert.deepEqual(hardware.ops, ['wrap']);
  for (const field of ['v', 'seq', 'security', 'meta']) assert.deepEqual(sealed.doc[field], doc[field]);
  for (const field of ['contacts', 'note', 'zero']) assert.ok(isEnveloped(sealed.doc[field]), field);
  assert.equal('gone' in sealed.doc, false);
  assert.equal(Buffer.from(sealed.doc.envelope.blob, 'base64').length, ENVELOPE_BLOB_BYTES);
  assert.ok(!JSON.stringify(sealed.doc.contacts).includes('"type"'));
  sealed.commit();
  assert.deepEqual(hardware.ops, ['wrap', 'commit']);

  const { gone, ...expected } = doc;
  assert.deepEqual(await envelope.open(sealed.doc), { ...expected, envelope: sealed.doc.envelope });
  assert.deepEqual(hardware.ops, ['wrap', 'commit'], 'the cached key opens the blob it just sealed');

  const other = createEnvelope(hardware);
  assert.deepEqual(await other.open(sealed.doc), { ...expected, envelope: sealed.doc.envelope });
  await other.open(sealed.doc);
  assert.deepEqual(hardware.ops, ['wrap', 'commit', 'unwrap'], 'one unwrap per blob');

  const again = await envelope.seal(doc);
  again.commit();
  assert.equal(hardware.historyAliases().length, 1, 'commit deleted the blob this envelope sealed before');
  const stale = createEnvelope(hardware);
  assert.deepEqual(await stale.open(sealed.doc), {
    v: 1, seq: 4, security: doc.security, meta: doc.meta, envelope: sealed.doc.envelope,
  });

  const tampered = structuredClone(again.doc);
  tampered.note.ciphertext = `${tampered.note.ciphertext.slice(0, -4)}AAAA`;
  await assert.rejects(createEnvelope(hardware).open(tampered), { code: ENVELOPE_FIELD_UNREADABLE, field: 'note' });
  const swapped = { ...again.doc, note: sealed.doc.note };
  await assert.rejects(createEnvelope(hardware).open(swapped), { code: ENVELOPE_FIELD_UNREADABLE, field: 'note' });
  assert.deepEqual(await createEnvelope(hardware).open(again.doc), { ...expected, envelope: again.doc.envelope });

  const unlocking = createEnvelope(hardware);
  const skipped = await unlocking.skipUnreadableDuring(() => unlocking.open(tampered));
  assert.equal('note' in skipped, false);
  assert.deepEqual(skipped.contacts, doc.contacts);
  await assert.rejects(unlocking.open(tampered), { code: ENVELOPE_FIELD_UNREADABLE, field: 'note' }, 'the skip ends with the unlock');
  await assert.rejects(unlocking.skipUnreadableDuring(async () => { throw new Error('unlock failed'); }), /unlock failed/);
  await assert.rejects(unlocking.open(tampered), { code: ENVELOPE_FIELD_UNREADABLE, field: 'note' }, 'the skip ends with a failed unlock');

  const mixed = { ...again.doc, legacy: { type: 'plain record', iv: 'i', ciphertext: 'c' }, odd: { env: 1, iv: 'i', ciphertext: 'c', extra: 1 } };
  const passed = await createEnvelope(hardware).open(mixed);
  assert.deepEqual(passed.legacy, mixed.legacy);
  assert.deepEqual(passed.odd, mixed.odd);
});

test('an envelope that never opened or sealed commits with no previous blob, and forget drops the key', async () => {
  const hardware = createFakeHardware();
  const commits = [];
  const recording = { ...hardware, commit: (newBlob, previousBlob) => { commits.push(previousBlob === null ? null : Buffer.from(previousBlob).toString('base64')); hardware.commit(newBlob, previousBlob); } };
  const envelope = createEnvelope(recording);
  const first = await envelope.seal({ seq: 1, a: 1 });
  first.commit();
  const second = await envelope.seal({ seq: 2, a: 2 });
  second.commit();
  assert.deepEqual(commits, [null, first.doc.envelope.blob]);
  envelope.forget();
  const before = hardware.ops.length;
  await envelope.open(second.doc);
  assert.deepEqual(hardware.ops.slice(before), ['unwrap'], 'after forget the blob is unwrapped again');
});

test('without hardware the envelope changes nothing', async () => {
  const envelope = createEnvelope(null);
  const doc = { seq: 1, contacts: { type: 'x' } };
  assert.equal(await envelope.open(doc), doc);
  const sealed = await envelope.seal(doc);
  assert.equal(sealed.doc, doc);
  sealed.commit();
  envelope.forget();
});

for (const [buildName, makeDrivers] of Object.entries(DRIVER_BUILDS)) {
  async function setUp(t, hardware) {
    const drivers = makeDrivers();
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers, hardware });
    const session = await profiles.create({ normalPin: NORMAL, duressPin: DURESS, name: 'Work' });
    return {
      drivers, dataDir, profiles, session, hardware, slotId: session.slotId, path: slotPath(dataDir, session.slotId),
    };
  }

  async function closeEnv(env) {
    env.session.lock();
    await env.profiles.close();
  }

  async function unlockAndLook(env, pin) {
    const profiles = await openSlotProfiles(env.dataDir, { drivers: env.drivers, hardware: env.hardware });
    try {
      const { outcome, session } = await profiles.unlock(pin);
      const seen = {
        outcome,
        contacts: (await session.store.getContacts()).map((c) => c.name),
        messages: session.history.messages,
        fresh: env.drivers.map((driver) => session.fresh(driver.id)),
        profileName: await session.store.getProfileName(),
      };
      session.lock();
      return seen;
    } finally {
      await profiles.close();
    }
  }

  async function filled(t, hardware) {
    const env = await setUp(t, hardware);
    await env.session.store.addContact({ ...(await createContactRecord('Zed')), fakeRef: 'ab'.repeat(16) });
    await env.session.saveHistory({ v: 1, messages: [entry(1), entry(2), entry(3)] });
    await closeEnv(env);
    return env;
  }

  test(`${buildName}: after an unlock with hardware every slot field outside the plain ones is an envelope and nothing else`, async (t) => {
    const env = await filled(t, createFakeHardware());
    await unlockAndLook(env, NORMAL);
    const doc = JSON.parse(await fs.readFile(env.path, 'utf8'));
    const sealed = sealedFieldsOf(doc);
    assert.ok(sealed.includes('contacts') && sealed.includes('history') && sealed.includes('groups') && sealed.includes('historyKey'));
    for (const driver of env.drivers) assert.ok(sealed.includes(driver.id), driver.id);
    for (const field of sealed) assert.deepEqual(Object.keys(doc[field]), ['env', 'iv', 'ciphertext'], field);
    assert.deepEqual(Object.keys(doc.envelope), ['blob']);
    assert.ok(doc.security.normalHash && doc.meta);
  });

  test(`${buildName}: a copy of the slot from before a later save opens as an empty profile under either credential`, async (t) => {
    for (const pin of [NORMAL, DURESS]) {
      const env = await setUp(t, createFakeHardware());
      await env.session.store.addContact({ ...(await createContactRecord('Zed')), fakeRef: 'ab'.repeat(16) });
      await env.session.saveHistory({ v: 1, messages: [entry(1)] });
      const copy = await fs.readFile(env.path, 'utf8');
      await env.session.saveHistory({ v: 1, messages: [entry(1), entry(2)] });
      await closeEnv(env);
      await fs.writeFile(env.path, copy);
      const seen = await unlockAndLook(env, pin);
      assert.deepEqual(seen.contacts, [], pin);
      assert.deepEqual(seen.messages, [], pin);
      assert.deepEqual(seen.fresh, env.drivers.map(() => true), pin);
      assert.equal(seen.profileName, null, pin);
    }
  });

  test(`${buildName}: an unlock unwraps once and wraps twice, in a fixed order, and leaves the slot at one size`, async (t) => {
    const seen = {};
    for (const pin of [NORMAL, DURESS]) {
      const hardware = createFakeHardware();
      const env = await filled(t, hardware);
      hardware.ops.length = 0;
      const before = hardware.counts();
      const aliases = hardware.historyAliases().length;
      const looked = await unlockAndLook(env, pin);
      const after = hardware.counts();
      seen[pin] = {
        ops: [...hardware.ops],
        counts: Object.fromEntries(Object.keys(after).map((k) => [k, after[k] - before[k]])),
        aliases: [aliases, hardware.historyAliases().length],
        length: await fileLength(env.path),
        outcome: looked.outcome,
        messages: looked.messages.length,
      };
    }
    assert.deepEqual(seen[NORMAL].ops, UNLOCK_OPS);
    assert.deepEqual(seen[NORMAL].counts, {
      unwrap: 1, wrap: 2, generate: 2, delete: 2,
    });
    assert.deepEqual(seen[NORMAL].aliases, [1, 1]);
    assert.deepEqual({ ...seen[DURESS], outcome: 0, messages: 0 }, { ...seen[NORMAL], outcome: 0, messages: 0 });
    assert.deepEqual([seen[NORMAL].outcome, seen[DURESS].outcome], ['normal', 'duress']);
    assert.deepEqual([seen[NORMAL].messages, seen[DURESS].messages], [3, 0]);
  });

  test(`${buildName}: a ring slot boundary between opening and unlocking adds ring work, not unlock work`, async (t) => {
    const boundary = Math.ceil(Date.now() / RING_SLOT_MS) * RING_SLOT_MS;
    const seen = {};
    for (const pin of [NORMAL, DURESS]) {
      const hardware = createFakeHardware();
      const drivers = makeDrivers();
      const dataDir = await tempDir(t);
      const created = await openSlotProfiles(dataDir, { drivers, hardware, now: () => boundary - 1000 });
      const session = await created.create({ normalPin: NORMAL, duressPin: DURESS, name: 'Work' });
      await session.saveHistory({ v: 1, messages: [entry(1)] });
      session.lock();
      await created.close();
      const before = hardware.counts();
      const ringBefore = hardware.ringCounts();
      const profiles = await openSlotProfiles(dataDir, { drivers, hardware, now: () => boundary + 1000 });
      const { session: unlocked } = await profiles.unlock(pin);
      unlocked.lock();
      await profiles.close();
      const after = hardware.counts();
      seen[pin] = {
        counts: Object.fromEntries(Object.keys(after).map((k) => [k, after[k] - before[k]])),
        ringWraps: hardware.ringCounts().wrap - ringBefore.wrap,
      };
    }
    assert.deepEqual(seen[NORMAL], {
      counts: {
        unwrap: 1, wrap: 2, generate: 2, delete: 2,
      },
      ringWraps: 1,
    });
    assert.deepEqual(seen[DURESS], seen[NORMAL]);
  });

  test(`${buildName}: the slot file is the same size after either unlock and after saving a history of 0 or 3 entries`, async (t) => {
    const env = await setUp(t, createFakeHardware());
    const sizes = [await fileLength(env.path)];
    await env.session.saveHistory({ v: 1, messages: [entry(1), entry(2), entry(3)] });
    sizes.push(await fileLength(env.path));
    await env.session.saveHistory({ v: 1, messages: [] });
    sizes.push(await fileLength(env.path));
    await closeEnv(env);
    for (const pin of [NORMAL, DURESS]) {
      await unlockAndLook(env, pin);
      sizes.push(await fileLength(env.path));
    }
    assert.deepEqual(sizes, sizes.map(() => sizes[0]));
  });

  test(`${buildName}: a slot written before the envelope opens with its data, is fully enveloped by that unlock, and costs one fixed set of hardware calls`, async (t) => {
    const seen = {};
    for (const pin of [NORMAL, DURESS]) {
      const plain = await filled(t, null);
      const hardware = createFakeHardware();
      const doc = await readSlot(plain.dataDir, plain.slotId);
      const { vaultKey } = await deriveUnlockVaultKey(NORMAL, doc.security);
      const dataKey = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const text = JSON.stringify({ v: 1, messages: [entry(1), entry(2), entry(3)] });
      const key = await crypto.subtle.importKey('raw', dataKey, 'AES-GCM', false, ['encrypt']);
      const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text + ' '.repeat(HISTORY_RECORD_BYTES - text.length))));
      const blob = hardware.wrap(dataKey);
      await writeSlot(plain.dataDir, plain.slotId, {
        ...doc,
        history: {
          phoenician: 1, type: doc.history.type, hw: 1, hk: await encryptVault(vaultKey, toBase64(blob)), iv: toBase64(iv), ciphertext: toBase64(ciphertext),
        },
      });
      hardware.ops.length = 0;
      const env = { ...plain, hardware };
      const looked = await unlockAndLook(env, pin);
      const after = JSON.parse(await fs.readFile(env.path, 'utf8'));
      seen[pin] = { ops: [...hardware.ops], looked, enveloped: sealedFieldsOf(after).every((field) => isEnveloped(after[field])), blob: typeof after.envelope?.blob };
    }
    assert.deepEqual(seen[NORMAL].ops, ['unwrap', 'unwrap', 'wrap', 'commit', 'wrap', 'commit'], 'the absent envelope, then the old history key');
    assert.deepEqual(seen[DURESS].ops, seen[NORMAL].ops);
    assert.deepEqual(seen[NORMAL].looked.contacts, ['Zed']);
    assert.equal(seen[NORMAL].looked.messages.length, 3);
    assert.deepEqual(seen[NORMAL].looked.fresh, seen[NORMAL].looked.fresh.map(() => false));
    assert.deepEqual(seen[DURESS].looked.contacts, []);
    assert.deepEqual(seen[DURESS].looked.messages, []);
    for (const pin of [NORMAL, DURESS]) {
      assert.equal(seen[pin].enveloped, true, pin);
      assert.equal(seen[pin].blob, 'string', pin);
    }
  });

  test(`${buildName}: after a credential change the slot is fully enveloped, opens under the new credential, and the old blob's key is gone`, async (t) => {
    const hardware = createFakeHardware();
    const env = await setUp(t, hardware);
    await env.session.store.addContact({ ...(await createContactRecord('Zed')), fakeRef: 'ab'.repeat(16) });
    await env.session.saveHistory({ v: 1, messages: [entry(1)] });
    const oldAlias = hardware.historyAliases();
    assert.equal(oldAlias.length, 1);
    assert.equal(await env.session.changeCredentials({ currentPin: NORMAL, normalPin: 'a new normal pin', duressPin: undefined }), true);
    const doc = JSON.parse(await fs.readFile(env.path, 'utf8'));
    for (const field of sealedFieldsOf(doc)) assert.ok(isEnveloped(doc[field]), field);
    assert.equal(hardware.historyAliases().length, 1);
    assert.notDeepEqual(hardware.historyAliases(), oldAlias);
    await closeEnv(env);
    const seen = await unlockAndLook(env, 'a new normal pin');
    assert.deepEqual([seen.outcome, seen.contacts, seen.messages.length, seen.profileName], ['normal', ['Zed'], 1, 'Work']);
    assert.equal((await unlockAndLook(env, DURESS)).outcome, 'duress');
  });

  test(`${buildName}: two profiles on one device keep each other's keys through unlocks, saves and a duress unlock`, async (t) => {
    const hardware = createFakeHardware();
    const drivers = makeDrivers();
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers, hardware });
    const first = await profiles.create({ normalPin: 'first normal 1', duressPin: 'first duress 1', name: 'First' });
    await first.store.addContact({ ...(await createContactRecord('Ann')), fakeRef: 'ab'.repeat(16) });
    first.lock();
    const second = await profiles.create({ normalPin: 'second normal 2', duressPin: 'second duress 2', name: 'Second' });
    await second.store.addContact({ ...(await createContactRecord('Ben')), fakeRef: 'cd'.repeat(16) });
    await second.saveHistory({ v: 1, messages: [entry(1)] });
    second.lock();
    assert.equal(hardware.historyAliases().length, 2);

    const namesUnder = async (pin) => {
      const { session } = await profiles.unlock(pin);
      const names = (await session.store.getContacts()).map((c) => c.name);
      session.lock();
      return names;
    };
    assert.deepEqual(await namesUnder('first normal 1'), ['Ann']);
    assert.deepEqual(await namesUnder('second normal 2'), ['Ben']);
    assert.deepEqual(await namesUnder('second duress 2'), []);
    assert.deepEqual(await namesUnder('first normal 1'), ['Ann'], 'the other profile survives a duress unlock next to it');
    assert.equal(hardware.historyAliases().length, 2);
    await profiles.close();
  });

  test(`${buildName}: without hardware the slot has no envelope field and no enveloped field`, async (t) => {
    const env = await filled(t, null);
    await unlockAndLook(env, NORMAL);
    const doc = JSON.parse(await fs.readFile(env.path, 'utf8'));
    assert.equal('envelope' in doc, false);
    for (const [field, value] of Object.entries(doc)) assert.equal(isEnveloped(value), false, field);
    assert.equal(doc.history.hw, undefined);
  });
}
