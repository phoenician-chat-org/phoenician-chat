import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HALVES, RING_FILE, openProfiles } from '../lib/phoenician-chat-engine/src/session/session.js';
import { RING_FILE as DEVICE_RING_FILE, RING_MARK_FILE as DEVICE_RING_MARK_FILE } from '../lib/phoenician-chat-engine/src/session/deadlineKeys.js';
import { brandDrivers } from '../lib/phoenician-chat-engine/desktop/brand.js';
import { DRIVER_SWITCHES_FILE, writeDriverSwitches } from '../lib/phoenician-chat-engine/src/session/switches.js';
import { createContactRecord } from '../lib/phoenician-chat-engine/lib/phoenician-core/js/core/contact.js';
import { fakeBrand, fakeNetworks, tempDir } from './helpers.mjs';

const NORMAL = 'normal-pin-1';
const DURESS = 'duress-pin-1';
const NOW = Date.now();
const ROOMS_OFF_HERE = process.platform !== 'linux' && 'rooms are on by default on Linux and Android only';
const IDENTITY_RECORDS = [['direct', 'simplex'], ['direct', 'tox'], ['tor', 'simplex'], ['tor', 'tox']];
const ROOM_SIDE = /^(db\/[^/]+\/)([ab])(?=\/|$)/;

const relativeTo = (dataDir, file) => path.relative(dataDir, String(file)).split(path.sep).join('/');

async function recordWrites(work, roomDataDir = null) {
  const writes = [];
  const realRename = fs.rename;
  const realOpen = fs.open;
  fs.rename = async function recordedRename(from, to) {
    const target = String(to);
    if (path.basename(path.dirname(target)) === 'slots') {
      const doc = JSON.parse(await fs.readFile(from, 'utf8'));
      writes.push(Object.entries(doc).map(([field, value]) => [field, JSON.stringify(value).length]));
    } else {
      writes.push(path.basename(target));
    }
    return realRename.call(this, from, to);
  };
  if (roomDataDir) {
    fs.open = async function recordedOpen(file, ...rest) {
      const handle = await realOpen.call(this, file, ...rest);
      const realWrite = handle.write;
      handle.write = function recordedWrite(bytes, offset, length, position) {
        writes.push(['write', relativeTo(roomDataDir, file), length, position]);
        return realWrite.call(this, bytes, offset, length, position);
      };
      return handle;
    };
  }
  try {
    return { result: await work(), writes };
  } finally {
    fs.rename = realRename;
    fs.open = realOpen;
  }
}

function liveSideOf(writes) {
  const live = writes.filter((w) => w[0] === 'write').map((w) => w[1].match(ROOM_SIDE)?.[2]).find(Boolean);
  assert.ok(live, 'an unlock with rooms writes one database side');
  return live;
}

const byRole = (live) => (file) => file.replace(ROOM_SIDE, (_, dir, side) => dir + (side === live ? 'live' : 'spare'));

function writesByRole(writes) {
  const role = byRole(liveSideOf(writes));
  return writes.map((w) => (w[0] === 'write' ? [w[0], role(w[1]), ...w.slice(2)] : w));
}

async function filesOf(dataDir) {
  const out = new Map();
  for (const entry of await fs.readdir(dataDir, { recursive: true, withFileTypes: true })) {
    const relative = relativeTo(dataDir, path.join(entry.parentPath, entry.name));
    if (!entry.isFile()) {
      out.set(relative, null);
      continue;
    }
    const bytes = await fs.readFile(path.join(dataDir, relative));
    out.set(relative, { size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
  }
  return out;
}

function sizesByRole(observed) {
  const role = byRole(liveSideOf(observed.writes));
  return [...observed.filesAfter].map(([file, content]) => [role(file), content?.size ?? null])
    .sort(([a], [b]) => a.localeCompare(b));
}

function changedOutsideRoom(observed) {
  const inRoom = (file) => file.startsWith(`rooms/${observed.slotId}/`) || file.startsWith(`db/${observed.slotId}/`);
  return [...observed.filesBefore]
    .filter(([file, content]) => !inRoom(file) && JSON.stringify(observed.filesAfter.get(file)) !== JSON.stringify(content))
    .map(([file]) => file);
}

const driversFor = (dataDir) => brandDrivers(fakeBrand(fakeNetworks()), { dataDir, network: {} });

const profileOptions = (dataDir, { halves, rooms }) => ({
  drivers: driversFor(dataDir), now: () => NOW, ...(rooms ? {} : { rooms: false }), ...(halves ? { halves } : {}),
});

async function createWithDuress(profiles, { normalPin, duressPin, ...rest }) {
  const session = await profiles.create({ normalPin, ...rest });
  assert.ok(await session.changeCredentials({ currentPin: normalPin, duressPin }));
  return session;
}

async function makeProfile({ halves, contacts = [['Zed', 'simplex'], ['Yan', 'tox']], rooms = false } = {}) {
  const dataDir = await tempDir();
  const profiles = await openProfiles(dataDir, profileOptions(dataDir, { halves, rooms }));
  const session = await createWithDuress(profiles, { normalPin: NORMAL, duressPin: DURESS });
  for (const [name, transport] of contacts) await session.store.addContact({ ...(await createContactRecord(name)), transport });
  await session.makeIdentities?.();
  await session.lock();
  await profiles.close();
  await writeDriverSwitches(dataDir, { simplex: true, tox: true });
  return dataDir;
}

function identitiesOf(session, halves) {
  const records = halves ? IDENTITY_RECORDS : IDENTITY_RECORDS.filter(([half]) => half === 'direct');
  return records.map(([half, id]) => {
    const side = half === 'direct' ? session : session.forHalf(half);
    return { record: `${half}:${id}`, held: side.identity(id) != null, fresh: side.fresh(id) };
  });
}

async function unlockCopy(source, pin, { halves, rooms = false } = {}) {
  const dataDir = await tempDir();
  await fs.cp(source, dataDir, { recursive: true });
  const before = await fs.readFile(path.join(dataDir, DRIVER_SWITCHES_FILE));
  const profiles = await openProfiles(dataDir, profileOptions(dataDir, { halves, rooms }));
  const filesBefore = await filesOf(dataDir);
  const ringBefore = rooms ? null : await fs.readFile(path.join(dataDir, RING_FILE));
  const { result: { outcome, session }, writes } = await recordWrites(() => profiles.unlock(pin), rooms ? dataDir : null);
  const ringAfter = rooms ? null : await fs.readFile(path.join(dataDir, RING_FILE));
  const filesAfter = await filesOf(dataDir);
  const contacts = (await session.store.getContacts()).length;
  if (rooms) await session.makeIdentities();
  const identities = rooms ? identitiesOf(session, halves) : null;
  const { slotId } = session;
  await session.lock();
  await profiles.close();
  assert.ok((await fs.readFile(path.join(dataDir, DRIVER_SWITCHES_FILE))).equals(before));
  return {
    outcome, writes, ringBefore, ringAfter, filesBefore, filesAfter, contacts, identities, slotId,
  };
}

test('rooms off (Windows): with both networks, an unlock writes a fixed set of fields at fixed sizes, the tox and simplex identities among them', async () => {
  const source = await makeProfile();
  const normal = await unlockCopy(source, NORMAL);
  const duress = await unlockCopy(source, DURESS);
  assert.deepEqual([normal.outcome, duress.outcome], ['normal', 'duress']);
  assert.deepEqual([normal.contacts, duress.contacts], [2, 0]);
  assert.ok(normal.writes.length > 0);
  assert.deepEqual(duress.writes, normal.writes);
  const fields = normal.writes.flat().filter(Array.isArray).map(([field]) => field);
  assert.ok(fields.includes('tox') && fields.includes('simplex'), fields.join(','));
});

test('rooms off (Windows): with both halves, an unlock of a one-contact profile writes a fixed set of fields, all four identity records among them, and leaves the key ring as it was', async () => {
  const source = await makeProfile({ halves: HALVES, contacts: [['Zed', 'simplex']] });
  const normal = await unlockCopy(source, NORMAL, { halves: HALVES });
  const duress = await unlockCopy(source, DURESS, { halves: HALVES });
  assert.deepEqual([normal.outcome, duress.outcome], ['normal', 'duress']);
  assert.deepEqual([normal.contacts, duress.contacts], [1, 0]);
  assert.ok(normal.writes.length > 0);
  assert.deepEqual(duress.writes, normal.writes);
  const lastSlotWrite = normal.writes.filter(Array.isArray).at(-1).map(([field]) => field);
  for (const field of ['simplex', 'tox', 'tor:simplex', 'tor:tox']) assert.ok(lastSlotWrite.includes(field), `${field} in ${lastSlotWrite}`);
  assert.ok(!normal.writes.includes(RING_FILE) && !duress.writes.includes(RING_FILE), 'no unlock writes the ring');
  assert.ok(normal.ringAfter.equals(normal.ringBefore));
  assert.ok(duress.ringAfter.equals(duress.ringBefore));
  assert.ok(duress.ringBefore.equals(normal.ringBefore), 'the ring an unlock reads is the one in the profile copy');
});

function assertRoomParity(normal, duress, contacts) {
  assert.deepEqual([normal.outcome, duress.outcome], ['open', 'open'], 'with rooms an unlock answers open');
  assert.equal(duress.slotId, normal.slotId);
  assert.deepEqual([normal.contacts, duress.contacts], [contacts, 0]);
  assert.ok(normal.writes.some((w) => w[0] === 'write' && w[1].startsWith(`rooms/${normal.slotId}/`)));
  assert.deepEqual(writesByRole(duress.writes), writesByRole(normal.writes), 'an unlock makes a fixed set of writes, by role');
  assert.deepEqual(sizesByRole(duress), sizesByRole(normal), 'an unlock leaves a fixed set of files at fixed sizes, by role');
  assert.deepEqual(changedOutsideRoom(normal), [], 'an unlock changes nothing outside the room and its databases');
  assert.deepEqual(changedOutsideRoom(duress), [], 'an unlock changes nothing outside the room and its databases');
}

test('rooms on (Linux, Android): with both networks, an unlock makes a fixed set of writes at fixed lengths and offsets, and the profile holds a tox and a simplex identity', { skip: ROOMS_OFF_HERE }, async () => {
  const source = await makeProfile({ rooms: true });
  const normal = await unlockCopy(source, NORMAL, { rooms: true });
  const duress = await unlockCopy(source, DURESS, { rooms: true });
  assertRoomParity(normal, duress, 2);
  const records = ['direct:simplex', 'direct:tox'];
  assert.deepEqual(normal.identities, records.map((record) => ({ record, held: true, fresh: false })));
  assert.deepEqual(duress.identities, records.map((record) => ({ record, held: true, fresh: true })));
});

test('rooms on (Linux, Android): with both halves, an unlock of a one-contact profile makes a fixed set of writes, holds all four identity records, and leaves the device key ring as it was', { skip: ROOMS_OFF_HERE }, async () => {
  const source = await makeProfile({ halves: HALVES, contacts: [['Zed', 'simplex']], rooms: true });
  const normal = await unlockCopy(source, NORMAL, { halves: HALVES, rooms: true });
  const duress = await unlockCopy(source, DURESS, { halves: HALVES, rooms: true });
  assertRoomParity(normal, duress, 1);
  const records = IDENTITY_RECORDS.map(([half, id]) => `${half}:${id}`);
  assert.deepEqual(normal.identities, records.map((record) => ({ record, held: true, fresh: false })));
  assert.deepEqual(duress.identities, records.map((record) => ({ record, held: true, fresh: true })));
  for (const observed of [normal, duress]) {
    assert.ok(!observed.filesBefore.has(RING_FILE) && !observed.filesAfter.has(RING_FILE), 'a room profile has no old key ring, and no unlock makes one');
    for (const file of [DEVICE_RING_FILE, DEVICE_RING_MARK_FILE]) {
      assert.ok(observed.filesBefore.get(file), `${file} is there`);
      assert.deepEqual(observed.filesAfter.get(file), observed.filesBefore.get(file), `the unlock leaves ${file} as it was`);
      assert.ok(!observed.writes.some((w) => w[1] === file), `no unlock writes ${file}`);
    }
  }
  assert.deepEqual(duress.filesBefore.get(DEVICE_RING_FILE), normal.filesBefore.get(DEVICE_RING_FILE), 'the device ring an unlock reads is the one in the profile copy');
});
