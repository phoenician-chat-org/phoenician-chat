import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ENVELOPE_FIELD_UNREADABLE } from '../../src/session/envelope.js';
import { REKEY_JOURNAL_FILE } from '../../src/session/rekey.js';
import { createContactRecord } from '../../lib/phoenician-core/js/core/contact.js';
import { tempDir, DRIVER_BUILDS, slotPath, secretHex } from '../helpers.mjs';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import { openProfiles, openSlotProfiles } from '../fast-kdf.mjs';
import {
  DURESS as OLD_DURESS, NORMAL as OLD_NORMAL, builds, bytesOf, listing, oldProfileIn, roomsOn,
} from '../helpers/roomMigrateWorld.mjs';

const NORMAL = 'normal pin 1';
const DURESS = 'duress pin 2';
const ENVELOPE_PROFILE = new URL('../fixtures/profile-envelope/', import.meta.url);
const makeDrivers = DRIVER_BUILDS['two drivers'];
const unreadable = { code: ENVELOPE_FIELD_UNREADABLE };

async function envelopeProfile(t) {
  const dataDir = await tempDir(t);
  await fs.cp(new URL('data/', ENVELOPE_PROFILE), dataDir, { recursive: true });
  const about = JSON.parse(await fs.readFile(new URL('about.json', ENVELOPE_PROFILE), 'utf8'));
  const hardware = createFakeHardware();
  for (const [alias, hex] of Object.entries(about.hardwareKeys)) hardware.keys.set(alias, Buffer.from(hex, 'hex'));
  return { dataDir, hardware, about, path: slotPath(dataDir, about.slotId) };
}

async function look(dataDir, hardware, pin) {
  const drivers = makeDrivers();
  const profiles = await openSlotProfiles(dataDir, { drivers, hardware });
  try {
    const { outcome, session } = await profiles.unlock(pin);
    const seen = {
      outcome,
      contacts: (await session.store.getContacts()).map((c) => c.name),
      messages: session.history.messages.length,
      identities: Object.fromEntries(drivers.map((driver) => [driver.id, secretHex(session.identity(driver.id))])),
      fresh: drivers.map((driver) => session.fresh(driver.id)),
    };
    session.lock();
    return seen;
  } finally {
    await profiles.close();
  }
}

function tamperField(text, field) {
  const doc = JSON.parse(text);
  const { ciphertext } = doc[field];
  doc[field] = { ...doc[field], ciphertext: `${ciphertext.slice(0, 8)}${ciphertext[8] === 'A' ? 'B' : 'A'}${ciphertext.slice(9)}` };
  return JSON.stringify(doc);
}

async function filled(t, hardware) {
  const dataDir = await tempDir(t);
  const profiles = await openSlotProfiles(dataDir, { drivers: makeDrivers(), hardware });
  const session = await profiles.create({ normalPin: NORMAL, duressPin: DURESS, name: 'Work' });
  await session.store.addContact({ ...(await createContactRecord('Zed')), fakeRef: 'ab'.repeat(16) });
  return { dataDir, profiles, session, path: slotPath(dataDir, session.slotId) };
}

test('a hardware profile written before unreadable fields were refused opens as before under either credential, and again after', async (t) => {
  for (const pin of [NORMAL, DURESS]) {
    const { dataDir, hardware, about } = await envelopeProfile(t);
    assert.deepEqual([about.normalPin, about.duressPin], [NORMAL, DURESS]);
    const first = await look(dataDir, hardware, pin);
    const again = await look(dataDir, hardware, pin);
    if (pin === NORMAL) {
      assert.deepEqual(first, {
        outcome: 'normal', contacts: [about.contact], messages: about.messages, identities: about.identities, fresh: [false, false],
      });
      assert.deepEqual(again, first);
    } else {
      assert.deepEqual([first.outcome, first.contacts, first.messages, first.fresh], ['duress', [], 0, [true, true]]);
      assert.deepEqual([again.outcome, again.contacts, again.messages], ['duress', [], 0]);
    }
  }
});

test('a hardware profile whose blob key is gone still opens empty under either credential', async (t) => {
  for (const pin of [NORMAL, DURESS]) {
    const { dataDir, hardware } = await envelopeProfile(t);
    for (const alias of hardware.historyAliases()) hardware.keys.delete(alias);
    const seen = await look(dataDir, hardware, pin);
    assert.deepEqual([seen.contacts, seen.messages, seen.fresh], [[], 0, [true, true]], pin);
  }
});

async function dataDirShape(dataDir, slotFile) {
  const files = {};
  for (const name of await listing(dataDir)) {
    const stat = await fs.stat(path.join(dataDir, name));
    files[name] = stat.isFile() ? stat.size : 'dir';
  }
  const slot = JSON.parse(await fs.readFile(slotFile, 'utf8'));
  const fields = Object.fromEntries(Object.entries(slot).map(([field, value]) => [field, JSON.stringify(value).length]));
  return { files, fields };
}

async function unlockedShape(t, pin, { damage = null } = {}) {
  const { dataDir, hardware, path: slotFile } = await envelopeProfile(t);
  if (damage) await fs.writeFile(slotFile, tamperField(await fs.readFile(slotFile, 'utf8'), damage));
  hardware.ops.length = 0;
  const seen = await look(dataDir, hardware, pin);
  return {
    seen, ops: [...hardware.ops], keys: hardware.historyAliases().length, dataDir, hardware, slotFile, ...(await dataDirShape(dataDir, slotFile)),
  };
}

test('a slot field that fails under its key is skipped at unlock as before: the duress credential wipes and decoys as on an undamaged profile, with the same work and the same files as the normal one', async (t) => {
  const normal = await unlockedShape(t, NORMAL, { damage: 'contacts' });
  const duress = await unlockedShape(t, DURESS, { damage: 'contacts' });
  const undamagedDuress = await unlockedShape(t, DURESS);
  const about = JSON.parse(await fs.readFile(new URL('about.json', ENVELOPE_PROFILE), 'utf8'));

  assert.deepEqual(normal.seen, {
    outcome: 'normal', contacts: [], messages: about.messages, identities: about.identities, fresh: [false, false],
  });
  const decoy = ({ seen }) => [seen.outcome, seen.contacts, seen.messages, seen.fresh];
  assert.deepEqual(decoy(duress), ['duress', [], 0, [true, true]]);
  assert.deepEqual(decoy(duress), decoy(undamagedDuress));
  assert.notDeepEqual(duress.seen.identities, about.identities);

  for (const side of [duress, undamagedDuress]) {
    assert.deepEqual(side.ops, normal.ops);
    assert.deepEqual(side.keys, normal.keys);
    assert.deepEqual(side.files, normal.files);
    assert.deepEqual(side.fields, normal.fields);
  }
  assert.deepEqual(normal.ops, ['unwrap', 'wrap', 'commit', 'wrap', 'commit']);
});

test('the unlock that skipped a field writes the slot without it, so the next save goes through and the field is gone', async (t) => {
  const { dataDir, hardware, slotFile } = await unlockedShape(t, NORMAL, { damage: 'contacts' });
  const profiles = await openSlotProfiles(dataDir, { drivers: makeDrivers(), hardware });
  const { session } = await profiles.unlock(NORMAL);
  assert.deepEqual(await session.store.getContacts(), []);
  await session.store.addContact({ ...(await createContactRecord('Amy')), fakeRef: 'cd'.repeat(16) });
  assert.deepEqual((await session.store.getContacts()).map((c) => c.name), ['Amy']);
  assert.equal(JSON.parse(await fs.readFile(slotFile, 'utf8')).contacts.env, 1);
  session.lock();
  await profiles.close();
});

async function movedIntoRoom(t, pin, { damage = null } = {}) {
  const dataDir = await tempDir(t);
  const hardware = createFakeHardware();
  const id = await oldProfileIn(dataDir, {
    hardware, image: false, vault: false, databases: false, contacts: 1,
  });
  const slotFile = slotPath(dataDir, id);
  if (damage) await fs.writeFile(slotFile, tamperField(await fs.readFile(slotFile, 'utf8'), damage));
  const profiles = await openProfiles(dataDir, { drivers: builds(), hardware, rooms: roomsOn(dataDir) });
  try {
    const { outcome, session } = await profiles.unlock(bytesOf(pin));
    const seen = {
      outcome,
      name: await session.store.getProfileName(),
      contacts: (await session.store.getContacts()).map((c) => c.name),
      messages: session.history.messages.length,
      listing: (await listing(dataDir)).map((name) => name.replace(id, 'ID').replace(/^db\/ID\/[ab]/, 'db/ID/side')).sort(),
    };
    await session.lock();
    return seen;
  } finally {
    await profiles.close();
  }
}

test('a move into a room skips an old slot field that fails under its key as before: the duress credential wipes and decoys, the normal one moves without the field', async (t) => {
  const normal = await movedIntoRoom(t, OLD_NORMAL, { damage: 'contacts' });
  const duress = await movedIntoRoom(t, OLD_DURESS, { damage: 'contacts' });
  const undamagedNormal = await movedIntoRoom(t, OLD_NORMAL);
  const undamagedDuress = await movedIntoRoom(t, OLD_DURESS);

  assert.deepEqual(undamagedNormal.contacts, ['contact 0']);
  assert.deepEqual(normal, { ...undamagedNormal, contacts: [] });
  assert.deepEqual(duress, undamagedDuress);
  assert.deepEqual(duress.contacts, []);
  assert.deepEqual(duress.listing, normal.listing);
});

test('a save over a slot field that fails under its key refuses and leaves the file as it was', async (t) => {
  const env = await filled(t, createFakeHardware());
  await env.session.saveHistory({ v: 1, messages: [] });
  const tampered = tamperField(await fs.readFile(env.path, 'utf8'), 'history');
  await fs.writeFile(env.path, tampered);
  await assert.rejects(env.session.saveHistory({ v: 1, messages: [] }), unreadable);
  await assert.rejects(env.session.store.addContact({ ...(await createContactRecord('Amy')), fakeRef: 'cd'.repeat(16) }), unreadable);
  assert.equal(await fs.readFile(env.path, 'utf8'), tampered);
  env.session.lock();
  await env.profiles.close();
});

test('a PIN change over a slot field damaged after the unlock refuses and leaves the file as it was', async (t) => {
  const env = await filled(t, createFakeHardware());
  const tampered = tamperField(await fs.readFile(env.path, 'utf8'), 'contacts');
  await fs.writeFile(env.path, tampered);
  await assert.rejects(env.session.changeCredentials({ currentPin: NORMAL, normalPin: 'normal pin 3', duressPin: 'duress pin 4' }), unreadable);
  assert.equal(await fs.readFile(env.path, 'utf8'), tampered);
  env.session.lock();
  await env.profiles.close();
});

test('a rekey over a slot field damaged after the unlock refuses, rolls the slot back to its fields as they were and keeps the hardware keys', async (t) => {
  const hardware = createFakeHardware();
  const env = await filled(t, hardware);
  env.session.lock();
  const tampered = tamperField(await fs.readFile(env.path, 'utf8'), 'contacts');
  await fs.writeFile(env.path, tampered);
  const keys = [...hardware.keys.keys()].sort();
  await assert.rejects(env.profiles.rekey([{ currentPin: NORMAL, normalPin: 'normal pin 3', duressPin: 'duress pin 4' }], { screenLock: true }), unreadable);
  const { seq: rolledBackSeq, ...rolledBack } = JSON.parse(await fs.readFile(env.path, 'utf8'));
  const { seq: tamperedSeq, ...asTampered } = JSON.parse(tampered);
  assert.deepEqual(rolledBack, asTampered);
  assert.ok(rolledBackSeq > tamperedSeq);
  await assert.rejects(fs.access(path.join(env.dataDir, REKEY_JOURNAL_FILE)));
  assert.deepEqual([...hardware.keys.keys()].sort(), keys);
  await env.profiles.close();
});
