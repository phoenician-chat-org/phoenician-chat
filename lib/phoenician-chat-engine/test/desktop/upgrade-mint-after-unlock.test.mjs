import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir, toxLikeDriver } from '../helpers.mjs';
import { MODES, makeHost } from './helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';
import { createContactRecord } from '../../lib/phoenician-core/js/core/contact.js';
import { freshWorld, roomsOf } from '../helpers/roomProfilesWorld.mjs';
import { manualTimers } from '../helpers/roomSessionWorld.mjs';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import {
  DURESS as MOVE_DURESS, NORMAL as MOVE_NORMAL, builds, copyDir, oldProfileIn, roomsOn,
} from '../helpers/roomMigrateWorld.mjs';

const NORMAL = 'correct horse 1';
const DURESS = 'duress horse 2';
const OLD_CONTACTS = 16;

const b64 = (bytes, fill) => Buffer.alloc(bytes, fill).toString('base64');
const p256 = (fill) => ({
  kty: 'EC', crv: 'P-256', x: b64(32, fill).replace(/=+$/, ''), y: b64(32, fill + 1).replace(/=+$/, ''),
});

function v5Contact(i) {
  return {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    name: `Old ${i}`,
    format: 5,
    myPublicKey: p256(i),
    myPrivateKey: { ...p256(i), d: b64(32, i + 2).replace(/=+$/, '') },
    myKemSeed: b64(64, i),
    myKemPublicKey: b64(1184, i),
    myKemKeyHash: b64(32, i),
    theirPublicKey: p256(i + 100),
    theirKemKeyHash: b64(32, i + 100),
    pseudonym: `old-${i}`,
    verified: true,
    replayCache: [],
    createdAt: 1_700_000_000_000 + i,
    fakeRef: `${i % 10}`.repeat(32),
  };
}

const v6Contact = async (i) => ({ ...(await createContactRecord(`New ${i}`)), fakeRef: `${i % 10}`.repeat(32) });

async function slotProfileWith(makeContact) {
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers: [toxLikeDriver()], halves: ['direct'] });
  const session = await profiles.create({ normalPin: NORMAL, duressPin: DURESS, name: 'Work' });
  for (let i = 0; i < OLD_CONTACTS; i += 1) await session.store.addContact(await makeContact(i));
  session.lock();
  await profiles.close();
  return dataDir;
}

async function copyOf(dataDir) {
  const copy = await tempDir();
  await fs.cp(dataDir, copy, { recursive: true });
  return copy;
}

function countWork() {
  const counts = { keyPairs: 0, slotWrites: 0 };
  const realRename = fs.rename;
  const realGenerate = crypto.subtle.generateKey;
  fs.rename = async function countedRename(from, to) {
    if (path.basename(path.dirname(String(to))) === 'slots') counts.slotWrites += 1;
    return realRename.call(this, from, to);
  };
  crypto.subtle.generateKey = function countedGenerate(algorithm, ...rest) {
    if (algorithm?.name === 'ECDH') counts.keyPairs += 1;
    return realGenerate.call(this, algorithm, ...rest);
  };
  const restore = () => {
    fs.rename = realRename;
    crypto.subtle.generateKey = realGenerate;
  };
  return { counts, restore };
}

async function unlockAndCount(t, h, pin) {
  const { counts, restore } = countWork();
  let answer;
  let beforeAnswer;
  try {
    answer = await h.call('profile:unlock', { pin });
    beforeAnswer = { ...counts };
    await h.host.idle();
  } finally {
    restore();
  }
  const afterAnswer = { keyPairs: counts.keyPairs - beforeAnswer.keyPairs, slotWrites: counts.slotWrites - beforeAnswer.slotWrites };
  const contacts = (await h.value('chat:overview')).contacts.length;
  await h.value('session:lock');
  await h.host.close();
  return {
    answer, beforeAnswer, afterAnswer, contacts,
  };
}

const unlockSlotProfile = async (t, dataDir, pin) => unlockAndCount(
  t,
  await makeHost(t, null, { waitForStart: false, dataDir, drivers: [MODES['tox-like']().driver], rooms: false }),
  pin,
);

test('the count of key generations and slot writes of an unlock that upgrades v5 contacts', async (t) => {
  const profile = await slotProfileWith(v5Contact);
  const normal = await unlockSlotProfile(t, await copyOf(profile), NORMAL);
  const duress = await unlockSlotProfile(t, await copyOf(profile), DURESS);
  assert.deepEqual(normal.answer, { ok: true, value: true });
  assert.deepEqual(duress.answer, { ok: true, value: true });
  assert.equal(normal.contacts, OLD_CONTACTS);
  assert.equal(duress.contacts, 0);
  assert.deepEqual(normal.beforeAnswer, duress.beforeAnswer);
});

test('the identities of upgraded v5 contacts are minted after the unlock answers, saved in one slot write', async (t) => {
  const profile = await slotProfileWith(v5Contact);
  const normal = await unlockSlotProfile(t, await copyOf(profile), NORMAL);
  const duress = await unlockSlotProfile(t, await copyOf(profile), DURESS);
  assert.deepEqual(normal.afterAnswer, { keyPairs: OLD_CONTACTS, slotWrites: 1 });
  assert.deepEqual(duress.afterAnswer, { keyPairs: 0, slotWrites: 0 });
});

test('control: an unlock of v6 contacts generates no key and writes nothing after the answer', async (t) => {
  const profile = await slotProfileWith(v6Contact);
  const normal = await unlockSlotProfile(t, await copyOf(profile), NORMAL);
  const duress = await unlockSlotProfile(t, await copyOf(profile), DURESS);
  assert.equal(normal.contacts, OLD_CONTACTS);
  assert.deepEqual(normal.beforeAnswer, duress.beforeAnswer);
  assert.deepEqual(normal.afterAnswer, { keyPairs: 0, slotWrites: 0 });
});

async function moveIntoRoom(t, dataDir, pin) {
  const w = freshWorld('upgrade mint after unlock');
  const net = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096 });
  const h = await makeHost(t, net, { waitForStart: false, dataDir, rooms: roomsOf(w, { timers: manualTimers() }) });
  return unlockAndCount(t, h, pin);
}

test('the count of key generations of the move of a v5 profile into a room', async (t) => {
  const profile = await slotProfileWith(v5Contact);
  const normal = await moveIntoRoom(t, await copyOf(profile), NORMAL);
  const duress = await moveIntoRoom(t, await copyOf(profile), DURESS);
  assert.deepEqual(normal.answer, { ok: true, value: true });
  assert.deepEqual(duress.answer, { ok: true, value: true });
  assert.equal(normal.contacts, OLD_CONTACTS);
  assert.equal(duress.contacts, 0);
  assert.equal(normal.beforeAnswer.keyPairs, duress.beforeAnswer.keyPairs);
  assert.equal(normal.afterAnswer.keyPairs, OLD_CONTACTS);
  assert.equal(duress.afterAnswer.keyPairs, 0);
});

function countingRooms(dataDir) {
  const counts = { asks: 0, writes: 0 };
  const writes = { push: ([op]) => { if (op === 'write') counts.writes += 1; } };
  const rooms = roomsOn(dataDir, { log: () => writes });
  const { deadlines } = rooms;
  return {
    counts,
    rooms: {
      ...rooms,
      deadlines: {
        ...deadlines,
        ask: (cls, slot) => {
          counts.asks += 1;
          return deadlines.ask(cls, slot);
        },
      },
    },
  };
}

function slowToStart(driver) {
  return {
    ...driver,
    open: (options) => {
      const connection = driver.open(options);
      const start = connection.start.bind(connection);
      connection.start = async () => {
        await new Promise((resolve) => { setTimeout(resolve, 200); });
        return start();
      };
      return connection;
    },
  };
}

async function firstAskAfter(counts, asked, { waitMs }) {
  for (const until = Date.now() + waitMs; counts.asks === asked && Date.now() < until;) {
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  return counts.asks - asked;
}

async function moveCarriedIntoRoom(t, dataDir, pin, { waitMs = 0 } = {}) {
  const { counts, rooms } = countingRooms(dataDir);
  const h = await makeHost(t, null, { waitForStart: false, dataDir, drivers: builds().map(slowToStart), rooms });
  const answer = await h.call('profile:unlock', { pin });
  const beforeAnswer = { ...counts };
  await h.host.idle();
  const afterAnswer = { asks: await firstAskAfter(counts, beforeAnswer.asks, { waitMs }) };
  await h.value('session:lock');
  await h.host.close();
  return { answer, beforeAnswer, afterAnswer };
}

test('the count of deadline asks and room writes of the move of a profile with carried chains', async (t) => {
  const profile = await tempDir();
  await oldProfileIn(profile, { image: false, vault: false, databases: false });
  const normal = await moveCarriedIntoRoom(t, await copyDir(profile), MOVE_NORMAL, { waitMs: 10_000 });
  const duress = await moveCarriedIntoRoom(t, await copyDir(profile), MOVE_DURESS, { waitMs: 10_000 });
  assert.deepEqual(normal.answer, { ok: true, value: true });
  assert.deepEqual(duress.answer, { ok: true, value: true });
  assert.deepEqual(normal.beforeAnswer, duress.beforeAnswer);
  assert.ok(normal.afterAnswer.asks > 0);
  assert.equal(duress.afterAnswer.asks, 0);
});

test('a lock between the answer and the mint mints nothing, and the next unlock mints after its answer', async (t) => {
  const dataDir = await slotProfileWith(v5Contact);
  const h = await makeHost(t, null, { waitForStart: false, dataDir, drivers: [MODES['tox-like']().driver], rooms: false });
  const { counts, restore } = countWork();
  try {
    assert.deepEqual(await h.call('profile:unlock', { pin: NORMAL }), { ok: true, value: true });
    const locking = h.call('session:lock');
    await h.host.idle();
    assert.deepEqual(await locking, { ok: true, value: true });
    assert.equal(counts.keyPairs, 0);
    assert.deepEqual(await h.call('profile:unlock', { pin: NORMAL }), { ok: true, value: true });
    assert.equal(counts.keyPairs, 0);
    await h.host.idle();
    assert.equal(counts.keyPairs, OLD_CONTACTS);
  } finally {
    restore();
  }
  assert.equal((await h.value('chat:overview')).contacts.length, OLD_CONTACTS);
  await h.value('session:lock');
});
