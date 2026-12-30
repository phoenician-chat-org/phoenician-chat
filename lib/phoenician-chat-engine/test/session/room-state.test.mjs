import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOM_CELL_STATE, ROOM_RECORD_TABLES } from '../../lib/phoenician-core/js/lib/room.js';
import {
  CHAIN_SPECS, CLASSES, HELD_DEAD, HELD_ENTRY_BYTES, HELD_SEALED, heldTableSlots, keyDeletionTime, seedSealedClassChains, slotAt,
} from '../../lib/phoenician-core/js/lib/chain.js';
import { fakeDeadlineKeys } from '../../lib/phoenician-core/test/helpers/deadlineKeys.mjs';
import { fromBase64, toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import {
  ROOM_CHAIN_BLOCK_BYTES, ROOM_PENDING_ENTRY_BYTES, ROOM_PENDING_ROOTS, RoomStateError, roomContactRestLength, databaseKey, decodeRoomSession, encodePackedRoomSession, encodeRoomSession,
  ROOM_INBOX_MIN_WIRE_BYTES, expireHeldKeys, genRoomSession, openRoomSession, packRoomSession, roomContactRestBytes, roomInboxBytes, roomStreamBytes,
} from '../../src/session/roomState.js';

const roundTrip = (state) => {
  const decoded = decodeRoomSession(encodeRoomSession(state));
  return { ok: decoded.ok, state: openRoomSession(decoded.state) };
};

const D = new Uint8Array(32).fill(5);
const CLOCK = 1_765_600_000;

async function filled() {
  const state = await genRoomSession(D, { drivers: ['tox', 'simplex'], clock: CLOCK });
  state.contacts = [{ id: 'c1', name: 'Bea', verified: true }, null, {
    id: 'c3', name: 'Cy', pendingSeed: { send: toBase64(new Uint8Array(32).fill(8)), receive: toBase64(new Uint8Array(32).fill(7)), at: CLOCK - 5 },
  }];
  state.history = [{ c: 'c1', t: 'hello', x: CLOCK + 60 }];
  state.vaultIndex = [{ id: 'v1', cell: 33 }];
  state.groups = [{ id: 'g1', name: 'Team', members: [] }];
  state.devices = [{ name: 'laptop', card: 'PHD1:abc', at: CLOCK }];
  state.profile.name = 'Alice';
  state.containerRecord = { v: 1, bytes: 0 };
  state.databaseSalts[databaseKey('a', 'direct')] = { started: 1, salts: { '_chat.db': new Uint8Array(16).fill(1), '_agent.db': null } };
  state.cells[4] = { ...state.cells[4], state: ROOM_CELL_STATE.referenced };
  return state;
}

test('a room state round-trips through its sections', async () => {
  const state = await filled();
  const { ok, state: back } = roundTrip(state);
  assert.equal(ok, 1);
  assert.deepEqual(back.contacts.slice(0, 3), state.contacts);
  assert.equal(back.contacts.length, ROOM_RECORD_TABLES.contacts.count);
  assert.deepEqual(back.history[0], state.history[0]);
  assert.deepEqual(back.vaultIndex[0], state.vaultIndex[0]);
  assert.deepEqual(back.groups[0], state.groups[0]);
  assert.deepEqual(back.devices[0], state.devices[0]);
  assert.deepEqual(back.identities.slice(0, 4), state.identities);
  assert.deepEqual(back.profile, state.profile);
  assert.deepEqual(back.containerRecord, state.containerRecord);
  assert.deepEqual(back.databaseSalts, state.databaseSalts);
  assert.deepEqual(back.flags, state.flags);
  assert.equal(back.cells[4].state, ROOM_CELL_STATE.referenced);
  assert.deepEqual(back.cells[0].current, state.cells[0].current);
});

test('a record that fills its table entry fits; one byte more is refused before any write', async () => {
  const state = await filled();
  const room = roomContactRestBytes();
  assert.equal(room + ROOM_CHAIN_BLOCK_BYTES + 4, ROOM_RECORD_TABLES.contacts.bytes - 2);
  const overhead = JSON.stringify({ id: 'c', pad: '' }).length;
  state.contacts = [{ id: 'c', pad: 'x'.repeat(room - overhead) }];
  const { ok, state: back } = roundTrip(state);
  assert.equal(ok, 1);
  assert.equal(back.contacts[0].pad.length, room - overhead);
  state.contacts = [{ id: 'c', pad: 'x'.repeat(room - overhead + 1) }];
  assert.throws(() => encodeRoomSession(state), (err) => err instanceof RoomStateError && err.code === 'ROOM_RECORD_TOO_LARGE');
  state.contacts = Array.from({ length: ROOM_RECORD_TABLES.contacts.count + 1 }, () => null);
  assert.throws(() => encodeRoomSession(state), (err) => err instanceof RoomStateError && err.code === 'ROOM_TOO_MANY');
});

test('damaged state bytes decode as not ok, with the same record count', async () => {
  const bytes = encodeRoomSession(await filled());
  const broken = bytes.slice();
  const at = 8192 + 64 + 4 + 2;
  broken[at] = 0x5d;
  const { ok, state } = decodeRoomSession(broken);
  assert.equal(ok, 0);
  assert.equal(state.contacts.length, ROOM_RECORD_TABLES.contacts.count);
  assert.equal(decodeRoomSession(new Uint8Array(bytes.length)).ok, 0);
});

test('a fresh room takes everything from its seed: no OS random, the clock as an input, identities marked to make', async () => {
  const realRandom = globalThis.crypto.getRandomValues;
  globalThis.crypto.getRandomValues = () => { throw new Error('OS random called'); };
  let a;
  let b;
  try {
    a = await genRoomSession(D, { drivers: ['tox', 'simplex'], clock: CLOCK });
    b = await genRoomSession(D, { drivers: ['tox', 'simplex'], clock: CLOCK });
  } finally {
    globalThis.crypto.getRandomValues = realRandom;
  }
  assert.deepEqual(encodeRoomSession(a), encodeRoomSession(b));
  const other = await genRoomSession(new Uint8Array(32).fill(6), { drivers: ['tox', 'simplex'], clock: CLOCK });
  assert.notDeepEqual(other.cells[0].current, a.cells[0].current);
  assert.notDeepEqual(other.profile.historyKey, a.profile.historyKey);
  assert.equal(a.profile.made, CLOCK);
  assert.deepEqual(a.identities.map((e) => `${e.half} ${e.driver} ${e.make}`), ['direct tox true', 'direct simplex true', 'tor tox true', 'tor simplex true']);
  assert.ok(a.cells.every((e) => e.state === ROOM_CELL_STATE.free));
  assert.equal(new Set(a.identities.map((e) => e.dbKey)).size, 4);
  await assert.rejects(genRoomSession(D, { drivers: ['a', 'b', 'c'], clock: CLOCK }), (err) => err.code === 'ROOM_TOO_MANY');
  await assert.rejects(genRoomSession(D, { drivers: ['tox'] }), (err) => err.code === 'ROOM_BAD_CLOCK');
});

function sealedChain(cls, epoch, live) {
  const spec = CHAIN_SPECS[cls];
  const rows = new Uint8Array(heldTableSlots(spec) * HELD_ENTRY_BYTES);
  for (let i = 0; i < heldTableSlots(spec); i += 1) rows[i * HELD_ENTRY_BYTES] = live ? HELD_SEALED : HELD_DEAD;
  const state = {
    v: 2, epoch, first: epoch - spec.graceSlots, cursor: epoch + spec.leadSlots,
    chainKey: toBase64(new Uint8Array(32).fill(1)), nonce: toBase64(new Uint8Array(16).fill(2)), held: toBase64(rows),
  };
  if (spec.periodSlots) state.periodKey = toBase64(new Uint8Array(32).fill(3));
  return state;
}

test('the expired-key walk tombstones expired held keys of every contact and walks the same count for an empty room', async () => {
  const later = CLOCK + 30 * 86400;
  const chains = Object.fromEntries(['h', 'd', 'w'].map((cls) => [cls, sealedChain(cls, slotAt(CLOCK, CHAIN_SPECS[cls]), true)]));
  const state = await genRoomSession(D, { drivers: ['tox'], clock: CLOCK });
  state.contacts = [{ id: 'c1', fsSend: chains, fsReceive: chains }];
  const walks = { full: 0, empty: 0 };
  const expired = openRoomSession(await expireHeldKeys(packRoomSession(state), later, undefined, { count: () => { walks.full += 1; } }));
  await expireHeldKeys(packRoomSession({ ...state, contacts: [] }), later, undefined, { count: () => { walks.empty += 1; } });
  assert.equal(walks.full, walks.empty);
  assert.equal(walks.full, ROOM_RECORD_TABLES.contacts.count * 2 * 3);
  for (const cls of ['h', 'd', 'w']) {
    const held = fromBase64(expired.contacts[0].fsSend[cls].held);
    for (let i = 0; i < heldTableSlots(CHAIN_SPECS[cls]); i += 1) assert.equal(held[i * HELD_ENTRY_BYTES], HELD_DEAD);
  }
  assert.equal(expired.contacts[1], null);
});

test('a pending seed keeps both roots and its time through the table, outside the contact record, and a root of another length is refused', async () => {
  const state = await genRoomSession(D, { drivers: ['tox', 'simplex'], clock: CLOCK });
  const seed = { send: toBase64(new Uint8Array(32).fill(4)), receive: toBase64(new Uint8Array(32).fill(5)), at: CLOCK };
  state.contacts = [{ id: 'a', name: 'A', pendingSeed: seed }, { id: 'b', name: 'B' }];
  const packed = packRoomSession(state);
  assert.equal(packed.pending.length, 1);
  assert.equal(packed.pending[0].index, 0);
  const { ok, state: back } = roundTrip(state);
  assert.equal(ok, 1);
  assert.deepEqual(back.contacts[0].pendingSeed, seed);
  assert.equal(back.contacts[1].pendingSeed, undefined);
  const restOnly = { ...state.contacts[0] };
  delete restOnly.pendingSeed;
  assert.equal(roomContactRestLength(state.contacts[0]), roomContactRestLength(restOnly));
  state.contacts = [{ id: 'a', pendingSeed: { ...seed, send: toBase64(new Uint8Array(40)) } }];
  assert.throws(() => encodeRoomSession(state), (err) => err instanceof RoomStateError && err.code === 'ROOM_BAD_PENDING');
  assert.equal(ROOM_PENDING_ROOTS * ROOM_PENDING_ENTRY_BYTES, 4736);
});

test('the walk before the screen tombstones expired keys and moves no chain cursor', async () => {
  const now = 1_797_000_000;
  const at = now - 10 * 86_400;
  const deadlines = fakeDeadlineKeys({ nowSeconds: at });
  deadlines.makeAround(at);
  const state = await genRoomSession(D, { drivers: ['tox', 'simplex'], clock: now });
  const chains = await seedSealedClassChains(new Uint8Array(32).fill(9), at, deadlines.keys);
  state.contacts = [{ id: 'c', fsSend: chains, fsReceive: chains }];
  const walked = openRoomSession(await expireHeldKeys(packRoomSession(state), now));
  for (const direction of ['fsSend', 'fsReceive']) {
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      const before = chains[cls];
      const after = walked.contacts[0][direction][cls];
      assert.equal(after.cursor, before.cursor, `${direction} ${cls}`);
      assert.equal(after.chainKey, before.chainKey, `${direction} ${cls}`);
      const held = fromBase64(after.held);
      for (let i = 0; i < heldTableSlots(spec); i += 1) {
        if (keyDeletionTime(after.first + i, spec) <= now) assert.equal(held[i * HELD_ENTRY_BYTES], HELD_DEAD);
      }
    }
  }
});

function denseState(state) {
  const dense = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`k${i}`, { a: i, b: [i, i], c: 'x' }]));
  return {
    ...state,
    contacts: Array.from({ length: ROOM_RECORD_TABLES.contacts.count }, (_, i) => ({ id: `c${i}`, extra: dense })),
    history: Array.from({ length: 400 }, (_, i) => ({ c: `c${i}`, n: [1, 2, 3], o: { p: i } })),
  };
}

test('the decode, walk and encode before the screen parse no JSON, and count the same work for a dense and an empty room', async () => {
  const empty = await genRoomSession(D, { drivers: ['tox', 'simplex'], clock: CLOCK });
  const dense = denseState(empty);
  const work = async (state) => {
    const seen = [];
    const opts = { count: (kind) => seen.push(kind) };
    const bytes = encodeRoomSession(state);
    const realParse = JSON.parse;
    JSON.parse = () => { throw new Error('JSON parsed before the screen'); };
    try {
      const { ok, state: packed } = decodeRoomSession(bytes, undefined, opts);
      assert.equal(ok, 1);
      encodePackedRoomSession(await expireHeldKeys(packed, CLOCK, undefined, opts));
    } finally {
      JSON.parse = realParse;
    }
    return seen;
  };
  assert.deepEqual(await work(dense), await work(empty));
});

test('sealed chains travel in the binary block, and any other chain value stays with the contact', async () => {
  const at = 1_797_000_000 - 86_400;
  const deadlines = fakeDeadlineKeys({ nowSeconds: at });
  deadlines.makeAround(at);
  const chains = await seedSealedClassChains(new Uint8Array(32).fill(7), at, deadlines.keys);
  const state = await genRoomSession(D, { drivers: ['tox'], clock: CLOCK });
  state.contacts = [
    { id: 'a', fsSend: chains, fsReceive: { ...chains, w: { v: 1, old: true } } },
    { id: 'b', fsSend: null, fsReceive: null },
    { id: 'c' },
  ];
  const packed = packRoomSession(state);
  const flags = (record, direction) => Object.fromEntries(Object.entries(record.chains[direction]).map(([cls, slot]) => [cls, slot.flag]));
  assert.deepEqual(flags(packed.contacts[0], 'fsReceive'), { h: 1, d: 1, w: 0 });
  assert.deepEqual(flags(packed.contacts[1], 'fsSend'), { h: 0, d: 0, w: 0 });
  const { ok, state: back } = roundTrip(state);
  assert.equal(ok, 1);
  assert.deepEqual(back.contacts.slice(0, 3), state.contacts);
});

test('each other table is one stream over its records, and a stream over its room is refused before any write', async () => {
  const state = await genRoomSession(D, { drivers: ['tox'], clock: CLOCK });
  const room = roomStreamBytes('history');
  assert.equal(room, ROOM_RECORD_TABLES.history.count * (ROOM_RECORD_TABLES.history.bytes - 2) - 4);
  const entry = { w: 'y'.repeat(3000) };
  const fit = Math.floor((room - 2) / (JSON.stringify(entry).length + 1));
  state.history = Array.from({ length: fit }, () => entry);
  const { ok, state: back } = roundTrip(state);
  assert.equal(ok, 1);
  assert.equal(back.history.length, fit);
  assert.equal(back.history[fit - 1].w.length, 3000);
  state.history = Array.from({ length: fit + 1 }, () => entry);
  assert.throws(() => encodeRoomSession(state), (err) => err instanceof RoomStateError && err.code === 'ROOM_RECORD_TOO_LARGE');
});

test('kept texts round-trip through the tail of the deadlines section, with their counts, and a removed contact\'s are dropped', async () => {
  const state = await genRoomSession(D, { drivers: ['tox', 'simplex'], clock: CLOCK });
  state.contacts = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
  state.inbox = {
    entries: [
      { contact: 'b', arrival: CLOCK - 3, bytes: new Uint8Array(61).fill(1) },
      { contact: 'a', arrival: CLOCK - 2, bytes: new Uint8Array(90).fill(2) },
      { contact: 'gone', arrival: CLOCK - 1, bytes: new Uint8Array(70).fill(3) },
    ],
    dropped: 4,
    expired: 5,
    lost: 6,
  };
  const decoded = decodeRoomSession(encodeRoomSession(state));
  assert.equal(decoded.ok, 1);
  assert.ok(decoded.state.inbox instanceof Uint8Array, 'kept texts stay bytes until the session opens');
  const back = openRoomSession(decoded.state);
  assert.deepEqual(back.inbox, { ...state.inbox, entries: state.inbox.entries.slice(0, 2) });
  const again = openRoomSession(decodeRoomSession(encodePackedRoomSession(decoded.state)).state);
  assert.deepEqual(again.inbox, back.inbox, 'a commit that does not open the session keeps the kept texts as they were');
});

test('the inbox capacity holds its smallest texts in the section, and a fresh room has an empty inbox', async () => {
  const state = await genRoomSession(D, { drivers: ['tox', 'simplex'], clock: CLOCK });
  state.contacts = [{ id: 'a', name: 'A' }];
  const count = Math.floor(roomInboxBytes() / ROOM_INBOX_MIN_WIRE_BYTES);
  state.inbox = {
    entries: Array.from({ length: count }, (_, i) => ({ contact: 'a', arrival: CLOCK + i, bytes: new Uint8Array(ROOM_INBOX_MIN_WIRE_BYTES).fill(i & 0xff) })),
    dropped: 0,
    expired: 0,
    lost: 0,
  };
  const back = openRoomSession(decodeRoomSession(encodeRoomSession(state)).state);
  assert.equal(back.inbox.entries.length, count);
  assert.ok(roomInboxBytes() > 32 * 1024);
  const fresh = openRoomSession(decodeRoomSession(encodeRoomSession(await genRoomSession(D, { drivers: ['tox'], clock: CLOCK }))).state);
  assert.deepEqual(fresh.inbox, { entries: [], dropped: 0, expired: 0, lost: 0 });
});

test('an inbox past the section, or with entries too short to be texts, still encodes: the newest that fit are kept, the rest count as dropped, and the counts stop at their top', async () => {
  const state = await genRoomSession(D, { drivers: ['tox', 'simplex'], clock: CLOCK });
  state.contacts = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
  const size = 400;
  const count = Math.ceil((roomInboxBytes() * 2) / size);
  const top = 0xffffffff;
  state.inbox = {
    entries: [
      { contact: 'a', arrival: CLOCK + count, bytes: new Uint8Array(5).fill(9) },
      ...Array.from({ length: count }, (_, i) => ({ contact: i % 2 ? 'a' : 'b', arrival: CLOCK + i, bytes: new Uint8Array(size).fill(i & 0xff) })),
    ],
    dropped: top,
    expired: top + 7,
    lost: top,
  };
  const back = openRoomSession(decodeRoomSession(encodeRoomSession(state)).state);
  assert.ok(back.inbox.entries.length > 0);
  assert.ok(back.inbox.entries.length < count);
  const newest = state.inbox.entries.slice(1).slice(-back.inbox.entries.length);
  assert.deepEqual(back.inbox.entries, newest);
  assert.deepEqual([back.inbox.dropped, back.inbox.expired, back.inbox.lost], [top, top, top]);

  state.inbox = { ...state.inbox, entries: state.inbox.entries.slice(0, 3), dropped: 1, expired: 0, lost: 0 };
  const short = openRoomSession(decodeRoomSession(encodeRoomSession(state)).state);
  assert.deepEqual(short.inbox.entries, state.inbox.entries.slice(1));
  assert.equal(short.inbox.dropped, 2);
});
