import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HISTORY_RECORD_BYTES, RING_FILE } from '../../src/session/session.js';
import { DEFAULT_KDF } from '../../lib/phoenician-core/js/lib/kdf.js';
import { deriveUnlockVaultKey } from '../../lib/phoenician-core/js/core/security.js';
import { encryptVault } from '../../lib/phoenician-core/js/lib/crypto.js';
import { readSlot, writeSlot } from '../../lib/phoenician-core/node/slots.js';
import { createContactRecord } from '../../lib/phoenician-core/js/core/contact.js';
import { createGroup } from '../../lib/phoenician-core/js/core/group.js';
import {
  tempDir, toxLikeDriver, simplexLikeDriver, slotPath, secretHex, pbkdf2Profile,
} from '../helpers.mjs';
import { DRIVER_SWITCHES_FILE, writeDriverSwitches } from '../../src/session/switches.js';
import { MODES, makeHost } from '../desktop/helpers.mjs';
import { EXPIRY_INTERVAL_MS } from '../../src/engine/engine.js';
import {
  IMAGE_CELLS, IMAGE_CELL_BYTES, VAULT_CELLS_DIR, imageCellsPath,
} from '../../src/session/imageCells.js';
import { png } from '../desktop/helpers.mjs';
import { makeDevice } from '../helpers/device.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';
import { CONTAINER_BLOCK_BYTES, CONTAINER_CURSOR_BYTES, CONTAINER_SIZES } from '../../lib/phoenician-core/js/lib/container.js';
import { CONTAINER_DIR } from '../../src/session/container.js';
import syncFs from 'node:fs';
import { comparable, sameDisk, workSummary } from '../helpers/roomUnlockBranches.mjs';
import { checkProfilesParity, slotBranchesBesideRooms } from '../helpers/roomProfilesWorld.mjs';
import { variantUnlock } from '../helpers/roomUnlockVariants.mjs';
import {
  FIXED_NOW, TEST_BLOCKS, TEST_FILE_BYTES, addBytes, blocksOpeningUnder, changedBetween, containerRootOf, contentOf, discard, lockAndSettle,
  makeContainerProfile, patterned, stopPoints, unlocked, observeUnlock as observeContainerUnlock,
} from '../helpers/containerFiles.mjs';

const NORMAL = 'correct horse 1';
const DURESS = 'duress horse 2';
const entry = (i) => ({
  c: 'contact-1', d: 'in', w: Buffer.alloc(90, i).toString('base64'), at: 1_700_000_000_000 + i, x: 1_900_000_000_000,
});

function countingDriver(driver, calls) {
  return Object.freeze({
    ...driver,
    async mintIdentity() {
      calls.push(`${driver.id}:mint`);
      return driver.mintIdentity();
    },
    decodeIdentity(plain) {
      calls.push(`${driver.id}:decode`);
      return driver.decodeIdentity(plain);
    },
    get recordType() {
      calls.push(`${driver.id}:type`);
      return driver.recordType;
    },
  });
}

function recordSlotWrites(t) {
  const writes = [];
  const realRename = fs.rename;
  fs.rename = async function recordedRename(from, to) {
    if (path.basename(path.dirname(String(to))) === 'slots') {
      const doc = JSON.parse(await fs.readFile(from, 'utf8'));
      writes.push(Object.entries(doc).map(([field, value]) => [field, JSON.stringify(value).length]));
    }
    return realRename.call(this, from, to);
  };
  t.after(() => { fs.rename = realRename; });
  return writes;
}

async function makeProfile(t, drivers, messages = [entry(1), entry(2)], halves = ['direct'], options = {}) {
  const dataDir = await tempDir(t);
  const profiles = await openSlotProfiles(dataDir, { drivers, halves, ...options });
  const session = await profiles.create({ normalPin: NORMAL, duressPin: DURESS, name: 'Work' });
  await session.store.addContact({ ...(await createContactRecord('Zed')), fakeRef: 'ab'.repeat(16) });
  await session.saveHistory({ v: 1, messages });
  await session.saveGroups([createGroup({ name: 'Crew' })]);
  const identities = Object.fromEntries(drivers.map((d) => [d.id, secretHex(session.identity(d.id))]));
  session.lock();
  await profiles.close();
  return { dataDir, slotId: session.slotId, identities };
}

async function copyProfile(t, profile) {
  const dataDir = await tempDir(t);
  await fs.cp(profile.dataDir, dataDir, { recursive: true });
  return { ...profile, dataDir };
}

async function observeUnlock(t, profile, makeDrivers, pin, halves = ['direct']) {
  const calls = [];
  const drivers = makeDrivers().map((driver) => countingDriver(driver, calls));
  const profiles = await openSlotProfiles(profile.dataDir, { drivers, halves });
  const writes = recordSlotWrites(t);
  try {
    const { outcome, session } = await profiles.unlock(pin);
    const result = {
      outcome,
      history: session.history.messages,
      writes: [...writes],
      calls,
      fresh: Object.fromEntries(drivers.map((d) => [d.id, session.fresh(d.id)])),
      identities: Object.fromEntries(drivers.map((d) => [d.id, secretHex(session.identity(d.id))])),
    };
    session.lock();
    return result;
  } finally {
    await profiles.close();
  }
}

const mintsOf = (calls) => calls.filter((call) => call.endsWith(':mint'));
const decodesOf = (calls) => calls.filter((call) => call.endsWith(':decode'));

const BUILDS = {
  'one driver': () => [toxLikeDriver()],
  'two drivers': () => [toxLikeDriver(), simplexLikeDriver()],
};

for (const [buildName, makeDrivers] of Object.entries(BUILDS)) {
  test(`${buildName}: an unlock writes the slot twice, with one field order and one set of field sizes under either PIN`, async (t) => {
    const profile = await makeProfile(t, makeDrivers());
    const normal = await observeUnlock(t, await copyProfile(t, profile), makeDrivers, NORMAL);
    const duress = await observeUnlock(t, await copyProfile(t, profile), makeDrivers, DURESS);
    assert.equal(normal.outcome, 'normal');
    assert.equal(duress.outcome, 'duress');
    assert.equal(normal.writes.length, 2, 'the store write, then the one session write');
    assert.deepEqual(duress.writes, normal.writes, 'same count, field order and field sizes');
    const sessionWrite = normal.writes.at(-1).map(([field]) => field);
    for (const driver of makeDrivers()) assert.ok(sessionWrite.includes(driver.id), `${driver.id} in the session write`);
    assert.ok(sessionWrite.includes('history') && sessionWrite.includes('groups'));
  });

  test(`${buildName}: an unlock mints every identity in driver order`, async (t) => {
    const profile = await makeProfile(t, makeDrivers());
    const normal = await observeUnlock(t, await copyProfile(t, profile), makeDrivers, NORMAL);
    const duress = await observeUnlock(t, await copyProfile(t, profile), makeDrivers, DURESS);
    const ids = makeDrivers().map((d) => d.id);
    assert.deepEqual(mintsOf(normal.calls), ids.map((id) => `${id}:mint`));
    assert.deepEqual(mintsOf(duress.calls), mintsOf(normal.calls));
    assert.deepEqual(decodesOf(normal.calls), ids.map((id) => `${id}:decode`));
    assert.deepEqual(decodesOf(duress.calls), [], 'nothing reaches decodeIdentity');
    assert.deepEqual(normal.identities, profile.identities);
    for (const id of ids) assert.notEqual(duress.identities[id], profile.identities[id]);
  });

  test(`${buildName}: routed history entries change no slot write of an unlock`, async (t) => {
    const routed = [{ ...entry(1), o: 'tox' }, { ...entry(2), o: 'simplex' }, entry(3)];
    const plain = await makeProfile(t, makeDrivers());
    const profile = await makeProfile(t, makeDrivers(), routed);
    const normal = await observeUnlock(t, await copyProfile(t, profile), makeDrivers, NORMAL);
    const duress = await observeUnlock(t, await copyProfile(t, profile), makeDrivers, DURESS);
    const plainNormal = await observeUnlock(t, await copyProfile(t, plain), makeDrivers, NORMAL);
    assert.deepEqual(normal.history, routed, 'the normal unlock keeps the marks');
    assert.deepEqual(duress.history, []);
    assert.deepEqual(duress.writes, normal.writes, 'same count, field order and field sizes');
    assert.deepEqual(normal.writes, plainNormal.writes, 'the marks change no record size');
  });

  test(`${buildName}: contacts past one 64 KB block change no field size in the slot writes of an unlock`, async (t) => {
    const one = await makeProfile(t, makeDrivers());
    const many = await makeProfile(t, makeDrivers());
    const profiles = await openSlotProfiles(many.dataDir, { drivers: makeDrivers(), halves: ['direct'] });
    const { session } = await profiles.unlock(NORMAL);
    for (let i = 0; i < 7; i += 1) {
      await session.store.addContact({ ...(await createContactRecord(`Member ${i}`)), fakeRef: `${i}`.repeat(32), bulk: 'k'.repeat(12_000) });
    }
    session.lock();
    await profiles.close();

    const normal = await observeUnlock(t, await copyProfile(t, many), makeDrivers, NORMAL);
    const duress = await observeUnlock(t, await copyProfile(t, many), makeDrivers, DURESS);
    const oneNormal = await observeUnlock(t, await copyProfile(t, one), makeDrivers, NORMAL);
    assert.deepEqual(duress.writes, normal.writes, 'same count, field order and field sizes');
    const withoutSeq = (writes) => writes.map((fields) => fields.filter(([field]) => field !== 'seq'));
    assert.deepEqual(withoutSeq(normal.writes), withoutSeq(oneNormal.writes), 'the contacts record is one size however many contacts it holds');
  });
}

const hostDrivers = () => [MODES['tox-like']().driver, MODES['simplex-like']().driver];
const STARTED = { tox: false, simplex: true };
const SAVED = { tox: true, simplex: true };

async function observeHostUnlockAfterSave(t, profile, pin) {
  const h = await makeHost(t, null, {
    dataDir: profile.dataDir, drivers: hostDrivers(), switches: STARTED, rooms: false,
  });
  assert.equal(await h.value('profile:unlock', { pin: NORMAL }), true);
  assert.equal(await h.value('drivers:write', { switches: SAVED }), true);
  await h.value('session:lock');
  const switchesBefore = await fs.readFile(path.join(profile.dataDir, DRIVER_SWITCHES_FILE));
  const eventsBefore = h.events.length;
  const writes = recordSlotWrites(t);
  const answer = await h.call('profile:unlock', { pin });
  await h.host.idle();
  const overview = await h.value('chat:overview');
  const result = {
    answer,
    writes: [...writes],
    lanes: (await h.value('drivers:read')).drivers.map(({ id, on, startedOn, running }) => [id, on, startedOn, running]),
    transports: overview.transports.map(({ id, online, delivery }) => [id, online, delivery]),
    capabilities: overview.capabilities,
    events: h.events.slice(eventsBefore).map((e) => e.type),
    switchesKept: (await fs.readFile(path.join(profile.dataDir, DRIVER_SWITCHES_FILE))).equals(switchesBefore),
  };
  await h.value('session:lock');
  await h.host.close();
  return result;
}

async function putV4History(profile, pin, messages) {
  const doc = await readSlot(profile.dataDir, profile.slotId);
  const { vaultKey } = await deriveUnlockVaultKey(pin, doc.security);
  const text = JSON.stringify({ v: 1, messages });
  const sealed = await encryptVault(vaultKey, text + ' '.repeat(HISTORY_RECORD_BYTES - text.length));
  await writeSlot(profile.dataDir, profile.slotId, { ...doc, history: { phoenician: 1, type: doc.history.type, ...sealed } });
}

for (const [buildName, makeDrivers] of Object.entries(BUILDS)) {
  test(`${buildName}: an unlock loads no entry of a history kept before v5 (entries without an expiry) and writes the slot twice`, async (t) => {
    const profile = await makeProfile(t, makeDrivers());
    const v4Shaped = [1, 2, 3].map((i) => {
      const { x, ...old } = entry(i);
      return old;
    });
    await putV4History(profile, NORMAL, v4Shaped);
    const normal = await observeUnlock(t, await copyProfile(t, profile), makeDrivers, NORMAL);
    const duress = await observeUnlock(t, await copyProfile(t, profile), makeDrivers, DURESS);
    assert.equal(normal.outcome, 'normal');
    assert.equal(duress.outcome, 'duress');
    assert.equal(normal.writes.length, 2);
    assert.deepEqual(duress.writes, normal.writes, 'same count, field order and field sizes');
    assert.deepEqual(normal.history, []);
    assert.deepEqual(duress.history, []);
    assert.deepEqual(mintsOf(normal.calls), mintsOf(duress.calls));
  });
}

test('an unlock starts the saved network set, not the one the host started with', async (t) => {
  const profile = await makeProfile(t, hostDrivers());
  await writeDriverSwitches(profile.dataDir, STARTED);
  const normal = await observeHostUnlockAfterSave(t, await copyProfile(t, profile), NORMAL);
  const duress = await observeHostUnlockAfterSave(t, await copyProfile(t, profile), DURESS);
  assert.deepEqual(normal.answer, { ok: true, value: true });
  assert.deepEqual(normal.lanes, [['tox', true, true, true], ['simplex', true, true, true]]);
  assert.deepEqual(normal.transports.map(([id]) => id), ['tox', 'simplex']);
  assert.equal(normal.switchesKept, true);
  assert.ok(normal.writes.length > 0);
  assert.deepEqual(duress, normal, 'same answer, lanes, capabilities, events and slot writes, field by field');
});

async function observeHostUnlockToFirstExpiryTick(t, profile, pin) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    const h = await makeHost(t, null, { dataDir: profile.dataDir, drivers: hostDrivers(), rooms: false });
    const writes = recordSlotWrites(t);
    assert.equal(await h.value('profile:unlock', { pin }), true);
    await h.host.idle();
    const atUnlock = writes.length;
    t.mock.timers.tick(EXPIRY_INTERVAL_MS);
    await h.host.idle();
    const afterTick = writes.length;
    await h.value('session:lock');
    await h.host.close();
    return { atUnlock, afterTick };
  } finally {
    t.mock.timers.reset();
  }
}

test('an expired kept message: an unlock does not write the slot again before the first expiry tick', async (t) => {
  const profile = await makeProfile(t, hostDrivers(), [{ ...entry(1), c: 'gone-contact' }]);
  const normal = await observeHostUnlockToFirstExpiryTick(t, await copyProfile(t, profile), NORMAL);
  const duress = await observeHostUnlockToFirstExpiryTick(t, await copyProfile(t, profile), DURESS);
  assert.equal(normal.atUnlock, 2, 'the store write and the one session write, no history save at load');
  assert.equal(duress.atUnlock, normal.atUnlock);
  assert.equal(normal.afterTick, normal.atUnlock + 1, 'the expiry tick saves what load expired');
});

async function ringAcrossUnlock(profile, pin, now) {
  const profiles = await openSlotProfiles(profile.dataDir, { drivers: [toxLikeDriver()], now: () => now });
  try {
    const before = await fs.readFile(path.join(profile.dataDir, RING_FILE));
    const { session } = await profiles.unlock(pin);
    const after = await fs.readFile(path.join(profile.dataDir, RING_FILE));
    session.lock();
    return { before, after };
  } finally {
    await profiles.close();
  }
}

test('with the clock fixed an unlock leaves ring.json byte for byte', async (t) => {
  const profile = await makeProfile(t, [toxLikeDriver()]);
  const now = Date.now();
  const normal = await ringAcrossUnlock(await copyProfile(t, profile), NORMAL, now);
  const duress = await ringAcrossUnlock(await copyProfile(t, profile), DURESS, now);
  assert.ok(normal.before.equals(normal.after));
  assert.ok(duress.before.equals(duress.after));
});

test('a profile made by a one-driver build opens in a two-driver build, the second record added in the same one write', async (t) => {
  const oneDriver = () => [toxLikeDriver()];
  const twoDrivers = () => [toxLikeDriver(), simplexLikeDriver()];
  const profile = await makeProfile(t, oneDriver());
  const before = JSON.parse(await fs.readFile(slotPath(profile.dataDir, profile.slotId), 'utf8'));
  assert.equal(before.simplex, undefined);

  const asBefore = await observeUnlock(t, await copyProfile(t, profile), oneDriver, NORMAL);
  const upgraded = await observeUnlock(t, await copyProfile(t, profile), twoDrivers, NORMAL);
  const upgradedDuress = await observeUnlock(t, await copyProfile(t, profile), twoDrivers, DURESS);

  assert.equal(upgraded.writes.length, asBefore.writes.length, 'no extra write for the new driver');
  assert.deepEqual(upgraded.writes.slice(0, -1), asBefore.writes.slice(0, -1));
  const lastFields = upgraded.writes.at(-1).map(([field]) => field);
  assert.deepEqual(lastFields, [...asBefore.writes.at(-1).map(([field]) => field), 'simplex']);
  assert.deepEqual(upgradedDuress.writes, upgraded.writes, 'the upgraded profile writes the same records');
  assert.equal(upgraded.identities.tox, profile.identities.tox);
  assert.deepEqual(upgraded.fresh, { tox: false, simplex: true });
  assert.deepEqual(decodesOf(upgraded.calls), ['tox:decode']);
});

test('a profile made by a one-driver build keeps the second identity once a two-driver build has written it', async (t) => {
  const twoDrivers = () => [toxLikeDriver(), simplexLikeDriver()];
  const profile = await makeProfile(t, [toxLikeDriver()]);
  const first = await observeUnlock(t, profile, twoDrivers, NORMAL);
  const second = await observeUnlock(t, profile, twoDrivers, NORMAL);
  assert.deepEqual(second.identities, first.identities);
  assert.deepEqual(second.fresh, { tox: false, simplex: false });
});

async function rewriteSlot(profile, change) {
  const file = slotPath(profile.dataDir, profile.slotId);
  const doc = JSON.parse(await fs.readFile(file, 'utf8'));
  change(doc);
  await fs.writeFile(file, JSON.stringify(doc));
}

const flipFirst = (text) => (text[0] === 'A' ? 'B' : 'A') + text.slice(1);

const UNOPENABLE = {
  missing: (doc) => { delete doc.tox; },
  foreign: (doc) => { doc.tox.type = 'encrypted-simplex'; },
  'not decrypting': (doc) => { doc.tox.ciphertext = flipFirst(doc.tox.ciphertext); },
  'sealed under another profile key': (doc, otherDoc) => { doc.tox = otherDoc.tox; },
};

for (const [name, change] of Object.entries(UNOPENABLE)) {
  test(`a ${name} identity record gives a fresh identity without calling decodeIdentity`, async (t) => {
    const twoDrivers = () => [toxLikeDriver(), simplexLikeDriver()];
    const profile = await makeProfile(t, twoDrivers());
    const other = await makeProfile(t, twoDrivers());
    const otherDoc = JSON.parse(await fs.readFile(slotPath(other.dataDir, other.slotId), 'utf8'));
    await rewriteSlot(profile, (doc) => change(doc, otherDoc));
    const result = await observeUnlock(t, profile, twoDrivers, NORMAL);
    assert.equal(result.outcome, 'normal');
    assert.deepEqual(decodesOf(result.calls), ['simplex:decode']);
    assert.deepEqual(result.fresh, { tox: true, simplex: false });
    assert.notEqual(result.identities.tox, profile.identities.tox);
    assert.equal(result.identities.simplex, profile.identities.simplex);
  });
}

const TWO_HALVES = ['direct', 'tor'];
const typesOf = (calls) => calls.filter((call) => call.endsWith(':type'));

const SLOTS_FOR_TWO_HALVES = {
  'a two-half slot': TWO_HALVES,
  'a slot without Tor records': ['direct'],
};

for (const [buildName, makeDrivers] of Object.entries(BUILDS)) {
  for (const [slotName, madeWith] of Object.entries(SLOTS_FOR_TWO_HALVES)) {
    test(`two halves, ${buildName}, ${slotName}: an unlock mints every identity in both halves and writes every record in one session write`, async (t) => {
      const ids = makeDrivers().map((d) => d.id);
      const fields = [...ids, ...ids.map((id) => `tor:${id}`)];
      const profile = await makeProfile(t, makeDrivers(), undefined, madeWith);
      const normal = await observeUnlock(t, await copyProfile(t, profile), makeDrivers, NORMAL, TWO_HALVES);
      const duress = await observeUnlock(t, await copyProfile(t, profile), makeDrivers, DURESS, TWO_HALVES);
      assert.equal(normal.writes.length, 2, 'the store write, then the one session write');
      assert.deepEqual(duress.writes, normal.writes, 'same count, field order and field sizes');
      const sessionWrite = normal.writes.at(-1).map(([field]) => field);
      for (const field of fields) assert.ok(sessionWrite.includes(field), `${field} in the session write`);
      const mints = [...ids, ...ids].map((id) => `${id}:mint`);
      assert.deepEqual(mintsOf(normal.calls), mints);
      assert.deepEqual(mintsOf(duress.calls), mints);
      assert.equal(typesOf(duress.calls).length, typesOf(normal.calls).length, 'the same stored records opened');
      const storedFields = madeWith.length === 2 ? fields : ids;
      assert.deepEqual(decodesOf(normal.calls), storedFields.map((field) => `${field.replace('tor:', '')}:decode`));
      assert.deepEqual(decodesOf(duress.calls), []);
    });
  }

  test(`two halves, ${buildName}: a credential change makes one write holding both halves' records`, async (t) => {
    const ids = makeDrivers().map((d) => d.id);
    const writes = recordSlotWrites(t);
    for (const madeWith of Object.values(SLOTS_FOR_TWO_HALVES)) {
      const profile = await copyProfile(t, await makeProfile(t, makeDrivers(), undefined, madeWith));
      const profiles = await openSlotProfiles(profile.dataDir, { drivers: makeDrivers(), halves: TWO_HALVES });
      const { session } = await profiles.unlock(NORMAL);
      const tor = Object.fromEntries(ids.map((id) => [id, secretHex(session.forHalf('tor').identity(id))]));
      const writesBefore = writes.length;
      assert.equal(await session.changeCredentials({ currentPin: NORMAL, normalPin: 'new normal 3', duressPin: undefined }), true);
      assert.equal(writes.length - writesBefore, 1);
      const written = writes.at(-1).map(([field]) => field);
      for (const id of ids) assert.ok(written.includes(id) && written.includes(`tor:${id}`));
      session.lock();
      await profiles.close();
      const reopened = await openSlotProfiles(profile.dataDir, { drivers: makeDrivers(), halves: TWO_HALVES });
      const { session: after } = await reopened.unlock('new normal 3');
      assert.deepEqual(Object.fromEntries(ids.map((id) => [id, secretHex(after.forHalf('tor').identity(id))])), tor);
      after.lock();
      await reopened.close();
    }
  });
}

test('a record decodeIdentity refuses gives a fresh identity', async (t) => {
  const refusing = () => [Object.freeze({ ...toxLikeDriver(), decodeIdentity: () => null })];
  const profile = await makeProfile(t, [toxLikeDriver()]);
  const result = await observeUnlock(t, profile, refusing, NORMAL);
  assert.deepEqual(decodesOf(result.calls), ['tox:decode']);
  assert.deepEqual(result.fresh, { tox: true });
  assert.notEqual(result.identities.tox, profile.identities.tox);
});

async function treeOf(dataDir) {
  const entries = await fs.readdir(dataDir, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => path.relative(dataDir, path.join(e.parentPath, e.name)));
  return Object.fromEntries(await Promise.all(files.sort().map(async (file) => [file, (await fs.stat(path.join(dataDir, file))).size])));
}

async function unlockOnce(profile, pin) {
  const profiles = await openSlotProfiles(profile.dataDir, { drivers: [toxLikeDriver()] });
  try {
    const { outcome, session } = await profiles.unlock(pin);
    session.lock();
    return outcome;
  } finally {
    await profiles.close();
  }
}

const cellsOf = (profile) => imageCellsPath(profile.dataDir, profile.slotId);

test('an unlock makes a missing image cell file at full size', async (t) => {
  const profile = await makeProfile(t, [toxLikeDriver()]);
  await fs.rm(cellsOf(profile));
  const normal = await copyProfile(t, profile);
  const duress = await copyProfile(t, profile);
  assert.equal(await unlockOnce(normal, NORMAL), 'normal');
  assert.equal(await unlockOnce(duress, DURESS), 'duress');
  const tree = await treeOf(normal.dataDir);
  assert.deepEqual(await treeOf(duress.dataDir), tree);
  assert.equal(tree[path.relative(normal.dataDir, cellsOf(normal))], IMAGE_CELLS * IMAGE_CELL_BYTES);
});

test('an unlock leaves an intact image cell file with its bytes and mtime', async (t) => {
  const profile = await makeProfile(t, [toxLikeDriver()]);
  for (const pin of [NORMAL, DURESS]) {
    const copy = await copyProfile(t, profile);
    const bytes = await fs.readFile(cellsOf(copy));
    const { mtimeMs } = await fs.stat(cellsOf(copy));
    await unlockOnce(copy, pin);
    assert.ok(bytes.equals(await fs.readFile(cellsOf(copy))), pin);
    assert.equal((await fs.stat(cellsOf(copy))).mtimeMs, mtimeMs, pin);
  }
});

test('an unlock remakes a short image cell file at full size', async (t) => {
  const profile = await makeProfile(t, [toxLikeDriver()]);
  await fs.truncate(cellsOf(profile), IMAGE_CELL_BYTES);
  const sizes = [];
  for (const pin of [NORMAL, DURESS]) {
    const copy = await copyProfile(t, profile);
    await unlockOnce(copy, pin);
    sizes.push((await fs.stat(cellsOf(copy))).size);
  }
  assert.deepEqual(sizes, [IMAGE_CELLS * IMAGE_CELL_BYTES, IMAGE_CELLS * IMAGE_CELL_BYTES]);
});

async function withVaultFiles(t, count) {
  const profile = await makeProfile(t, [toxLikeDriver()]);
  const profiles = await openSlotProfiles(profile.dataDir, { drivers: [toxLikeDriver()] });
  const { session } = await profiles.unlock(NORMAL);
  if (count > 0) await session.vault.addDevice({ name: 'laptop', card: (await makeDevice()).card, at: 1 });
  for (let i = 0; i < count; i += 1) {
    await session.vault.add({
      mime: 'image/png', bytes: png(2000), w: 40, h: 30, at: Date.UTC(2027, 0, 1) + i,
    });
  }
  session.lock();
  await profiles.close();
  return profile;
}

for (const count of [0, 3]) {
  test(`the Vault with ${count} files: an unlock leaves the cell files at their sizes, and a duress unlock lists no file`, async (t) => {
    const profile = await withVaultFiles(t, count);
    const normal = await copyProfile(t, profile);
    const duress = await copyProfile(t, profile);
    assert.equal(await unlockOnce(normal, NORMAL), 'normal');
    assert.equal(await unlockOnce(duress, DURESS), 'duress');
    const tree = await treeOf(normal.dataDir);
    assert.deepEqual(await treeOf(duress.dataDir), tree);
    assert.equal(tree[path.relative(normal.dataDir, imageCellsPath(normal.dataDir, normal.slotId, VAULT_CELLS_DIR))], IMAGE_CELLS * IMAGE_CELL_BYTES);

    const profiles = await openSlotProfiles(profile.dataDir, { drivers: [toxLikeDriver()] });
    t.after(() => profiles.close());
    const { session: hidden } = await profiles.unlock(DURESS);
    assert.deepEqual(await hidden.vault.list(), []);
    assert.deepEqual(await hidden.vault.devices(), []);
    hidden.lock();
    const { session: after } = await profiles.unlock(NORMAL);
    assert.deepEqual(await after.vault.list(), [], 'the Vault is empty');
    after.lock();
  });
}

const securityOf = async (profile) => JSON.stringify((await readSlot(profile.dataDir, profile.slotId)).security);

test('a profile in the 0.2.0 record form opens under both of its 4-digit PINs and keeps its security record', async (t) => {
  const makeDrivers = BUILDS['one driver'];
  const [forNormal, forDuress, forWrong] = [await pbkdf2Profile(), await pbkdf2Profile(), await pbkdf2Profile()];
  const stored = await securityOf(forNormal);
  assert.equal('kdf' in JSON.parse(stored), false);

  const normal = await observeUnlock(t, forNormal, makeDrivers, forNormal.normalPin);
  const duress = await observeUnlock(t, forDuress, makeDrivers, forDuress.duressPin);
  assert.equal(normal.outcome, 'normal');
  assert.equal(duress.outcome, 'duress');
  assert.equal(normal.writes.length, 2, 'the store write, then the one session write');
  assert.deepEqual(duress.writes, normal.writes, 'same count, field order and field sizes');
  assert.equal(normal.identities.tox, forNormal.identity);
  assert.notEqual(duress.identities.tox, forDuress.identity);
  assert.deepEqual(mintsOf(duress.calls), mintsOf(normal.calls));

  const profiles = await openSlotProfiles(forWrong.dataDir, { drivers: makeDrivers() });
  assert.deepEqual(await profiles.unlock('9999'), { outcome: 'reject' });
  await profiles.close();
  for (const profile of [forNormal, forDuress, forWrong]) assert.equal(await securityOf(profile), stored);
});

test('a profile in the 0.2.0 record form keeps its contact through a normal unlock and loses it to a duress one', async () => {
  for (const [which, contacts] of [['normalPin', ['Zed']], ['duressPin', []]]) {
    const profile = await pbkdf2Profile();
    const profiles = await openSlotProfiles(profile.dataDir, { drivers: BUILDS['one driver']() });
    const { session } = await profiles.unlock(profile[which]);
    assert.deepEqual((await session.store.getContacts()).map((c) => c.name), contacts);
    session.lock();
    await profiles.close();
  }
});

test('a new profile stores core\'s default Argon2id parameters and opens under both PINs', async (t) => {
  const makeDrivers = BUILDS['one driver'];
  const profile = await makeProfile(t, makeDrivers(), undefined, undefined, { kdf: undefined });
  assert.deepEqual((await readSlot(profile.dataDir, profile.slotId)).security.kdf, { ...DEFAULT_KDF });
  const stored = await securityOf(profile);
  const copies = [await copyProfile(t, profile), await copyProfile(t, profile)];
  const normal = await observeUnlock(t, copies[0], makeDrivers, NORMAL);
  const duress = await observeUnlock(t, copies[1], makeDrivers, DURESS);
  assert.equal(normal.outcome, 'normal');
  assert.equal(duress.outcome, 'duress');
  assert.deepEqual(duress.writes, normal.writes);
  assert.deepEqual(normal.identities, profile.identities);
  for (const copy of copies) assert.equal(await securityOf(copy), stored);
});

const CONTAINER_FILES = [{ bytes: patterned(3 * 1024 * 1024 + 17, 1) }, { bytes: patterned(700_000, 2), mime: 'image/png' }, { bytes: patterned(5, 3) }];
const containerOf = (profile) => `${CONTAINER_DIR}/${profile.slotId}`;

async function observeBoth(t, state, options = {}) {
  const forNormal = await copyProfile(t, state);
  const forDuress = await copyProfile(t, state);
  const before = await contentOf(state.dataDir);
  const slotWrites = recordSlotWrites(t);
  const normal = await observeContainerUnlock(t, forNormal, NORMAL, options);
  const normalSlotWrites = slotWrites.splice(0);
  const duress = await observeContainerUnlock(t, forDuress, DURESS, options);
  const trees = [await treeOf(forNormal.dataDir), await treeOf(forDuress.dataDir)];
  const changed = [changedBetween(before, await contentOf(forNormal.dataDir)), changedBetween(before, await contentOf(forDuress.dataDir))];
  await discard(forNormal, forDuress);
  return {
    normal, duress, trees, changed, slotWrites: [normalSlotWrites, slotWrites.splice(0)],
  };
}

function assertSameContainerWork(seen, profile, where) {
  assert.equal(seen.normal.outcome, 'normal', where);
  assert.equal(seen.duress.outcome, 'duress', where);
  assert.deepEqual(seen.duress.events, seen.normal.events, `${where}: positions, lengths, order, syncs and renames`);
  assert.deepEqual(seen.slotWrites[1], seen.slotWrites[0], `${where}: slot writes`);
  assert.deepEqual(seen.trees[1], seen.trees[0], `${where}: paths and sizes`);
  assert.deepEqual(seen.changed[1], seen.changed[0], `${where}: which files' bytes changed`);
  assert.ok(seen.changed[0].includes(`${containerOf(profile)}: changed`), where);
  assert.deepEqual([seen.normal.state, seen.duress.state], ['open', 'open'], where);
  assert.equal(seen.trees[0][path.normalize(containerOf(profile))], TEST_FILE_BYTES, where);
}

for (const [name, files] of [['an empty', []], ['a filled', CONTAINER_FILES]]) {
  test(`${name} container: an unlock writes every position once, in one fixed order of lengths, syncs and renames, upward and downward`, async (t) => {
    const profile = await makeContainerProfile(t, { files });
    for (const direction of ['upward', 'downward']) {
      const seen = await observeBoth(t, profile);
      assertSameContainerWork(seen, profile, direction);
      const blockWrites = seen.normal.events.filter((event) => event.op === 'write' && event.file === containerOf(profile));
      assert.ok(blockWrites.every((event) => event.length === CONTAINER_BLOCK_BYTES));
      assert.deepEqual(
        blockWrites.map((event) => event.position).sort((a, b) => a - b),
        Array.from({ length: TEST_FILE_BYTES / CONTAINER_BLOCK_BYTES }, (_, i) => i * CONTAINER_BLOCK_BYTES),
        `${direction}: every position is written once`,
      );
      assert.ok(seen.slotWrites[0].at(-1).some(([field]) => field === 'container'));
      assert.equal(seen.normal.listed.length, files.length);
      assert.deepEqual(seen.duress.listed, []);
      assert.equal((await observeContainerUnlock(t, profile, NORMAL)).outcome, 'normal');
    }
  });
}

const blockWritesOf = (events, profile) => events.filter((event) => event.op === 'write' && event.file === containerOf(profile)).length;
const STOPPED_PASSES = {
  upward: [
    ['inside the first interval', 'normal', NORMAL], ['at the first cursor rename', 'duress', DURESS],
    ['at the first directory sync', 'normal', NORMAL], ['inside the second interval', 'duress', DURESS],
    ['inside the second interval', 'normal', NORMAL], ['inside the closing writes', 'duress', DURESS],
  ],
  downward: [
    ['inside the first interval', 'duress', DURESS], ['inside the second interval', 'normal', NORMAL],
    ['at the last cursor rename', 'duress', DURESS], ['inside the closing writes', 'normal', NORMAL],
  ],
};

for (const [direction, chosen] of Object.entries(STOPPED_PASSES)) {
  test(`a rewrite going ${direction} that was stopped: wherever it stopped, the next unlock writes at least one full pass and leaves the files at their sizes`, async (t) => {
    const profile = await makeContainerProfile(t, { files: CONTAINER_FILES });
    if (direction === 'downward') await observeContainerUnlock(t, profile, NORMAL);
    const reference = await copyProfile(t, profile);
    const stops = stopPoints((await observeContainerUnlock(t, reference, NORMAL)).events, profile.slotId);
    await discard(reference);
    for (const [i, [where, stopper, pin]] of chosen.entries()) {
      const stoppedState = await copyProfile(t, profile);
      const stopped = await observeContainerUnlock(t, stoppedState, pin, { stopAt: stops[where], seed: i + 1 });
      assert.equal(stopped.outcome, 'stopped', where);
      const seen = await observeBoth(t, stoppedState);
      assertSameContainerWork(seen, profile, `${stopper} unlock stopped ${where}`);
      assert.ok(blockWritesOf(seen.normal.events, profile) >= TEST_FILE_BYTES / CONTAINER_BLOCK_BYTES, `${where}: at least one full pass follows a stop`);
      await discard(stoppedState);
    }
  });

  test(`a normal rewrite going ${direction} that was stopped, then a duress unlock: no block opens under the old root, wherever the stop fell`, async (t) => {
    const profile = await makeContainerProfile(t, { files: CONTAINER_FILES });
    if (direction === 'downward') await observeContainerUnlock(t, profile, NORMAL);
    const oldRoot = await containerRootOf(profile);
    const reference = await copyProfile(t, profile);
    const stops = stopPoints((await observeContainerUnlock(t, reference, NORMAL)).events, profile.slotId);
    await discard(reference);
    for (const where of ['inside the first interval', 'at the first directory sync', 'inside the second interval', 'at the last cursor rename', 'inside the closing writes']) {
      const state = await copyProfile(t, profile);
      assert.equal((await observeContainerUnlock(t, state, NORMAL, { stopAt: stops[where], seed: 3 })).outcome, 'stopped', where);
      assert.ok(await blocksOpeningUnder(state, oldRoot) >= 50, `${where}: the files are there after the stop`);
      const duress = await observeContainerUnlock(t, state, DURESS);
      assert.equal(duress.outcome, 'duress');
      assert.deepEqual(duress.listed, []);
      assert.equal(await blocksOpeningUnder(state, oldRoot), 0, where);
      await discard(state);
    }
  });
}

for (const earlierUnlocks of [0, 1]) {
  test(`the container after ${earlierUnlocks} earlier unlocks: a duress session lists nothing, the normal session after it lists nothing, and no block opens under the old root`, async (t) => {
    const profile = await makeContainerProfile(t, { files: CONTAINER_FILES });
    for (let i = 0; i < earlierUnlocks; i += 1) await observeContainerUnlock(t, profile, NORMAL);
    const oldRoot = await containerRootOf(profile);
    assert.ok(await blocksOpeningUnder(profile, oldRoot) >= 50, 'the files are there before');

    const duress = await observeContainerUnlock(t, profile, DURESS);
    assert.equal(duress.outcome, 'duress');
    assert.deepEqual(duress.listed, []);
    assert.equal(await blocksOpeningUnder(profile, oldRoot), 0);

    const { session } = await unlocked(t, profile, NORMAL);
    assert.deepEqual(await session.container.list(), []);
    const id = await addBytes(session, CONTAINER_FILES[1]);
    assert.deepEqual(await session.container.read(id), CONTAINER_FILES[1].bytes);
    await lockAndSettle(session);
    assert.equal(await blocksOpeningUnder(profile, oldRoot), 0);
  });
}

test('a profile with no container: an unlock touches no container file, writes no container field and gives no store', async (t) => {
  const profile = await makeProfile(t, [toxLikeDriver()], undefined, undefined, { now: () => FIXED_NOW });
  const seen = await observeBoth(t, profile, { rooms: false });
  assert.ok(seen.normal.events.every((event) => event.dir === 'slots' || event.op === 'mkdir'), 'an unlock writes only slots');
  assert.deepEqual(seen.duress.events, seen.normal.events);
  assert.equal(seen.normal.listed, null);
  assert.equal(seen.duress.listed, null);
  assert.deepEqual([seen.normal.state, seen.duress.state], ['none', 'none']);
  assert.deepEqual(seen.changed[1], seen.changed[0]);
  assert.deepEqual(seen.slotWrites[1], seen.slotWrites[0]);
  assert.equal(seen.slotWrites[0].length, 2);
  assert.ok(seen.slotWrites[0].every((write) => write.every(([field]) => field !== 'container')));
  assert.deepEqual(seen.trees[1], seen.trees[0]);
  assert.ok(Object.keys(seen.trees[0]).every((file) => !file.startsWith(CONTAINER_DIR)));
});

const cursorOf = (profile) => path.join(profile.dataDir, CONTAINER_DIR, `${profile.slotId}.cursor`);
const cursorBytes = (direction, next) => {
  const bytes = new Uint8Array(CONTAINER_CURSOR_BYTES);
  bytes[0] = direction;
  new DataView(bytes.buffer).setBigUint64(1, BigInt(next));
  return bytes;
};
const UNUSABLE = {
  'a missing cursor': (profile) => fs.rm(cursorOf(profile)),
  'a short cursor': (profile) => fs.writeFile(cursorOf(profile), new Uint8Array(CONTAINER_CURSOR_BYTES - 1)),
  'a cursor between two intervals': (profile) => fs.writeFile(cursorOf(profile), cursorBytes(0, 7)),
  'a cursor past the last block': (profile) => fs.writeFile(cursorOf(profile), cursorBytes(1, TEST_BLOCKS)),
  'a container file of another size': (profile) => fs.truncate(path.join(profile.dataDir, CONTAINER_DIR, profile.slotId), TEST_FILE_BYTES - CONTAINER_BLOCK_BYTES),
};

function assertContainerLeftAlone(seen, profile) {
  const inContainerDir = (event) => (event.file ?? event.dir).startsWith(CONTAINER_DIR);
  assert.deepEqual(seen.normal.events.filter(inContainerDir), []);
  assert.deepEqual(seen.duress.events, seen.normal.events);
  assert.deepEqual([seen.normal.listed, seen.duress.listed], [null, null]);
  assert.deepEqual([seen.normal.state, seen.duress.state], ['unusable', 'unusable']);
  assert.deepEqual(seen.slotWrites[1], seen.slotWrites[0]);
  assert.ok(seen.slotWrites[0].at(-1).some(([field]) => field === 'container'), 'the record is still written');
  assert.deepEqual(seen.trees[1], seen.trees[0]);
  assert.deepEqual(seen.changed[1], seen.changed[0]);
  assert.ok(seen.changed[0].every((line) => !line.startsWith(containerOf(profile))));
}

for (const code of ['EACCES', 'EMFILE', 'EIO']) {
  test(`a container that fails to open with ${code}: an unlock never writes to it and the session says it is unusable`, async (t) => {
    const profile = await makeContainerProfile(t, { files: CONTAINER_FILES.slice(1) });
    const realOpen = syncFs.openSync;
    t.after(() => { syncFs.openSync = realOpen; });
    syncFs.openSync = function openSync(file, ...rest) {
      if (path.basename(String(file)) === profile.slotId) throw Object.assign(new Error(code), { code });
      return realOpen.call(this, file, ...rest);
    };
    assertContainerLeftAlone(await observeBoth(t, profile), profile);
    syncFs.openSync = realOpen;
    const { session } = await unlocked(t, profile, NORMAL);
    assert.equal(session.containerState, 'open');
    assert.deepEqual(await session.container.read(profile.ids[0]), CONTAINER_FILES[1].bytes);
    await lockAndSettle(session);
  });
}

for (const [name, damage] of Object.entries(UNUSABLE)) {
  test(`${name}: an unlock never writes to the container, gives no store and leaves the files at their sizes`, async (t) => {
    const profile = await makeContainerProfile(t, { files: CONTAINER_FILES.slice(1) });
    const cursor = await fs.readFile(cursorOf(profile));
    await damage(profile);
    const seen = await observeBoth(t, profile);
    assert.equal(seen.normal.outcome, 'normal');
    assert.equal(seen.duress.outcome, 'duress');
    assertContainerLeftAlone(seen, profile);

    if (name !== 'a missing cursor') return;
    assert.equal((await observeContainerUnlock(t, profile, NORMAL)).listed, null);
    await fs.writeFile(cursorOf(profile), cursor);
    const { session } = await unlocked(t, profile, NORMAL);
    assert.deepEqual(await session.container.read(profile.ids[0]), CONTAINER_FILES[1].bytes, 'the files are kept for a repaired cursor');
    await lockAndSettle(session);
  });
}

test('at the real 1 GiB size an unlock writes the container in one fixed order and leaves the files at their sizes', {
  skip: process.env.PHOENICIAN_CONTAINER_REAL_SIZE ? false : 'set PHOENICIAN_CONTAINER_REAL_SIZE=1 (about 3 GiB of disk)',
}, async (t) => {
  const real = { containerBlocks: null };
  const profile = await makeContainerProfile(t, { files: CONTAINER_FILES, options: real });
  const [forNormal, forDuress] = [await copyProfile(t, profile), await copyProfile(t, profile)];
  const normal = await observeContainerUnlock(t, forNormal, NORMAL, real);
  const duress = await observeContainerUnlock(t, forDuress, DURESS, real);
  assert.equal(normal.outcome, 'normal');
  assert.equal(duress.outcome, 'duress');
  assert.equal(normal.events.filter((event) => event.op === 'write' && event.file === containerOf(profile)).length, CONTAINER_SIZES[0] / CONTAINER_BLOCK_BYTES);
  assert.deepEqual(duress.events, normal.events);
  const tree = await treeOf(forNormal.dataDir);
  assert.deepEqual(await treeOf(forDuress.dataDir), tree);
  assert.equal(tree[path.normalize(containerOf(profile))], CONTAINER_SIZES[0]);
  assert.equal(normal.listed.length, CONTAINER_FILES.length);
  assert.deepEqual(duress.listed, []);
  await discard(profile, forNormal, forDuress);
});

for (const containers of [1, 3]) {
  test(`an unlock through openProfiles, ${containers} room(s) beside an old-format profile: the order of its room reads, writes and key calls, and of its core work`, () => checkProfilesParity(containers));
}

test('teeth: an unlock that skips the database check, or the held-key walk, on a fresh room fails the check through openProfiles', async () => {
  for (const name of ['freshRoomSkipsDatabaseCheck', 'freshRoomSkipsHeldKeys']) {
    const createUnlock = await variantUnlock(name);
    await assert.rejects(checkProfilesParity(1, { rooms: { createUnlock } }), assert.AssertionError, name);
  }
});

test('an old-format profile beside a room on the device moves into a room: the order of the room reads, writes and key calls, and of the core work', async () => {
  const seen = await slotBranchesBesideRooms();
  assert.equal(seen.normal.outcome, 'open');
  assert.equal(seen.duress.outcome, 'open');
  assert.ok(seen.normal.log.length > 0);
  assert.deepEqual(sameDisk(seen.duress.log), sameDisk(seen.normal.log));
  assert.deepEqual(comparable(seen.duress.log), comparable(seen.normal.log));
  assert.deepEqual(workSummary(seen.duress.work), workSummary(seen.normal.work));
});
