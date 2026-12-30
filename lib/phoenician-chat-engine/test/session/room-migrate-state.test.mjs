import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTACT_FORMAT } from '../../lib/phoenician-core/js/core/contact.js';
import { regionLayout, ROOM_CELL_STATE } from '../../lib/phoenician-core/js/lib/room.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { DB_HALVES } from '../../src/session/roomStore.js';
import { ROOM_DATABASE_FILES, encodeRoomSession, genRoomSession } from '../../src/session/roomState.js';
import { roomCellKinds } from '../../src/session/roomSession.js';
import {
  MIGRATED_CONTACTS, answeredKeys, migratedState, migrationDummies,
} from '../../src/session/migrate.js';
import { seeded } from '../helpers/roomDriver.mjs';
import { CLOCK } from '../helpers/roomUnlockWorld.mjs';

const LAYOUT = regionLayout();
const KINDS = roomCellKinds(LAYOUT.cellCount);
const DRIVERS = ['toxlike', 'simplexlike'];
const KEY = toBase64(new Uint8Array(32).fill(1));
const MEDIA_ID = `${'a'.repeat(21)}A`;

const noSalts = () => Object.fromEntries(DB_HALVES.map((half) => [half, {
  started: 0, salts: Object.fromEntries(ROOM_DATABASE_FILES.map((f) => [f, null])),
}]));

function vaultFile(cell, n) {
  return {
    id: `f${n}`.padEnd(32, '0'), mime: 'image/png', b: 10, w: 1, h: 1, k: KEY, cell, z: 40, at: CLOCK, note: 'x'.repeat(200),
  };
}

function imageMessage(cell, n) {
  return {
    c: 'c0', d: 'in', i: { id: MEDIA_ID, mime: 'image/png', b: 10, w: 1, h: 1, k: KEY, cell, z: 40 }, at: CLOCK + n,
  };
}

const V6_IDENTITY = {
  myPublicKey: { kty: 'EC', crv: 'P-384', x: 'x', y: 'y' }, myKemSeed: 'seed', myKemPublicKey: 'kem', myKemKeyHash: 'kem hash', format: CONTACT_FORMAT,
};

function contact(n, extra = {}) {
  return {
    id: `c${n}`, name: `contact ${n}`, createdAt: CLOCK, pseudonym: `x${n}`, ...V6_IDENTITY, ...extra,
  };
}

const bigIdentity = (id) => ({
  id, encodeIdentity: () => ({ blob: 'y'.repeat(40_000), dbKey: KEY }),
});

function overfullOld() {
  const contacts = Array.from({ length: MIGRATED_CONTACTS + 6 }, (_, n) => contact(n));
  contacts[3] = contact(3, { name: 'too big', blob: 'z'.repeat(20_000) });
  contacts[4] = contact(4, { name: 'bad pending', pendingSeed: { send: 'AA==', receive: 'AA==', at: 1 } });
  return {
    identities: [
      { half: 'direct', driver: bigIdentity('toxlike'), state: {} },
      { half: 'direct', driver: bigIdentity('simplexlike'), state: {} },
    ],
    history: { v: 1, messages: [imageMessage(0, 0), imageMessage(1, 1), imageMessage(KINDS.images + 1, 2)] },
    groups: Array.from({ length: 400 }, (_, n) => ({ id: `g${n}`, name: 'g'.repeat(200) })),
    vault: {
      files: Array.from({ length: 200 }, (_, n) => vaultFile(n % 32, n)),
      devices: Array.from({ length: 200 }, (_, n) => ({ name: `d${n}`, card: 'c'.repeat(100) })),
    },
    contacts,
    name: 'n'.repeat(5000),
    historyKey: new Uint8Array(32).fill(2),
  };
}

function oldCells() {
  const blob = new Uint8Array(40).fill(5);
  const images = new Map(Array.from({ length: 32 }, (_, cell) => [cell, blob]));
  const vault = new Map(Array.from({ length: 32 }, (_, cell) => [cell, blob]));
  return { images, vault, wrongSize: ['media'] };
}

async function build(old) {
  const random = seeded('migrate state');
  const gen = await genRoomSession(random(32), { drivers: DRIVERS, halves: ['direct'], clock: CLOCK });
  return migratedState(gen, old, {
    layout: LAYOUT, cells: oldCells(), salts: noSalts(), rho: 0, ring: null, keys: answeredKeys(new Map()), effective: CLOCK,
    dummies: await migrationDummies(CLOCK, random), random,
  });
}

test('a contact from before v6 moves through core\'s upgrade: its keys are dropped and it waits for an identity made after the screen', async () => {
  const old = overfullOld();
  old.contacts[5] = { id: 'c5', name: 'old peer', createdAt: CLOCK, pseudonym: 'x5', myPublicKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }, myPrivateKey: { kty: 'EC', crv: 'P-256', d: 'd' }, myKemCheck: 'check' };
  const { state } = await build(old);
  const moved = state.contacts.find((c) => c.id === 'c5');
  assert.equal(moved.name, 'old peer');
  assert.equal(moved.needsIdentity, true);
  assert.equal(moved.myPublicKey ?? null, null);
  assert.equal(moved.myPrivateKey ?? null, null);
  assert.equal(moved.myKemCheck, undefined);
  assert.equal(state.contacts.find((c) => c.id === 'c6').needsIdentity, undefined, 'a v6 contact is carried as it is');
});

test('a profile over every limit of the room moves what fits, as a whole that always encodes, and lists the rest', async () => {
  const { state, cells, notMoved } = await build(overfullOld());
  assert.doesNotThrow(() => encodeRoomSession(state));
  assert.equal(state.contacts.length, MIGRATED_CONTACTS - 2);
  assert.deepEqual(notMoved.contacts.sort(), ['bad pending', 'too big', ...Array.from({ length: 6 }, (_, n) => `contact ${MIGRATED_CONTACTS + n}`)].sort());
  assert.equal(notMoved.identities, 1);
  assert.equal(state.identities.filter((e) => e.make === false).length, 1);
  assert.ok(notMoved.vaultFiles > 0);
  assert.equal(state.vaultIndex.length + notMoved.vaultFiles, 200);
  assert.ok(notMoved.groups > 0);
  assert.ok(notMoved.devices > 0);
  assert.equal(notMoved.name, true);
  assert.equal(state.profile.name, '');
  assert.equal(notMoved.images, 1);
  assert.deepEqual(notMoved.cellFiles, ['media']);
  assert.ok(cells.length > 0);
});

test('every room cell the moved state marks referenced is named by a kept history image or Vault entry, and every kept one has its cell', async () => {
  const { state, cells } = await build(overfullOld());
  const named = new Set([
    ...state.history.filter((m) => m.i?.cell !== undefined).map((m) => m.i.cell),
    ...state.vaultIndex.map((f) => KINDS.images + f.cell),
  ]);
  const referenced = new Set(state.cells.flatMap((entry, cell) => (entry.state === ROOM_CELL_STATE.referenced ? [cell] : [])));
  assert.deepEqual([...referenced].sort((a, b) => a - b), [...named].sort((a, b) => a - b));
  assert.deepEqual(cells.map((c) => c.cell).sort((a, b) => a - b), [...named].sort((a, b) => a - b));
  assert.equal(new Set(state.vaultIndex.map((f) => f.cell)).size, state.vaultIndex.length);
});

test('entries that are not objects in the old lists are left out, and the rest moves', async () => {
  const old = {
    identities: [],
    history: { v: 1, messages: [null, 7, 'text', imageMessage(0, 0)] },
    groups: [null],
    vault: { files: [null, 'x', vaultFile(1, 1)], devices: [null] },
    contacts: [null, contact(0)],
    name: 'old',
    historyKey: new Uint8Array(32).fill(2),
  };
  const { state } = await build(old);
  assert.doesNotThrow(() => encodeRoomSession(state));
  assert.equal(state.contacts.length, 1);
  assert.equal(state.vaultIndex.length, 1);
});
