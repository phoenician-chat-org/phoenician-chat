import {
  ROOM_CELL_COUNT, ROOM_CELL_STATE, ROOM_RECORD_TABLES, ROOM_STATE_BLOCKS, ROOM_STATE_SECTIONS,
  ctSelect, decodeCellKeyTable, decodeRoomContent, drawIndexedValue, drawValue, encodeCellKeyTable, encodeRoomContent,
} from '../../lib/phoenician-core/js/lib/room.js';
import {
  CHAIN_SPECS, CLASSES, HELD_ENTRY_BYTES, SEALED_CHAIN_VERSION, heldTableSlots, isSealedChain, tombstoneSealedChain,
} from '../../lib/phoenician-core/js/lib/chain.js';
import {
  concatBytes, fromBase64, toBase64, utf8Bytes, utf8Text,
} from '../../lib/phoenician-core/js/lib/bytes.js';
import { MESSAGE_OVERHEAD_BYTES } from '../../lib/phoenician-core/js/lib/crypto.js';
import { createInbox } from '../../lib/phoenician-core/js/lib/inbox.js';
import { DB_HALVES, DB_SETS } from './roomStore.js';
import {
  CARRIED_SEED, ROOM_CHAIN_FLAGS, isCarriedContact,
} from './carriedChains.js';

export const ROOM_SESSION_FORMAT = Object.freeze({
  sections: ROOM_STATE_SECTIONS, tables: ROOM_RECORD_TABLES, stateBlocks: ROOM_STATE_BLOCKS,
});
export const ROOM_ITEM_TABLES = Object.freeze(['contacts', 'history', 'vaultIndex', 'groups', 'identities', 'devices']);
export const ROOM_FLAGS_BYTES = 16;
export const ROOM_FLAG_RESTORE_DURESS = 1;
export const ROOM_PENDING_ROOTS = 64;
export const ROOM_PENDING_ROOT_BYTES = 32;
export const ROOM_PENDING_ENTRY_BYTES = 1 + 1 + 2 * ROOM_PENDING_ROOT_BYTES + 8;
export const ROOM_PENDING_TABLE_BYTES = ROOM_PENDING_ROOTS * ROOM_PENDING_ENTRY_BYTES;
export const ROOM_INBOX_HEADER_BYTES = 2 + 3 * 4;
export const ROOM_INBOX_ENTRY_HEAD_BYTES = 1 + 8 + 2;
export const ROOM_INBOX_MIN_WIRE_BYTES = MESSAGE_OVERHEAD_BYTES + 1;
export const ROOM_DATABASE_FILES = Object.freeze(['_chat.db', '_agent.db']);
export const ROOM_DATABASE_SALT_BYTES = 16;
export const ROOM_DATABASE_ENTRY_BYTES = 2 + ROOM_DATABASE_SALT_BYTES;
export const ROOM_FRESH_LABELS = Object.freeze({
  cellId: 'v1 fresh cell id',
  cellCurrent: 'v1 fresh cell current',
  cellNext: 'v1 fresh cell next',
  flags: 'v1 fresh flags',
  historyKey: 'v1 fresh history key',
  dbKey: 'v1 fresh dbKey',
});
export const ROOM_CHAIN_DIRECTIONS = Object.freeze(['fsSend', 'fsReceive']);

const PAD = 0x20;
const FRESH = 'v1 fresh';
const CELL_SECTION = 'cells';
const LENGTH_BYTES = 4;
const CHAIN_INT_BYTES = 8;
const CHAIN_KEY_BYTES = 32;
const CHAIN_NONCE_BYTES = 16;

export const ROOM_STREAM_TABLES = Object.freeze(['history', 'vaultIndex', 'groups', 'identities', 'devices', 'profile']);
export const ROOM_STREAM_SECTIONS = Object.freeze(['containerRecord']);

export class RoomStateError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'RoomStateError';
    this.code = code;
  }
}

const sectionOf = (format, name) => format.sections.find((s) => s.name === name);
const roomOf = (format, name) => {
  const table = format.tables[name];
  if (table) return table.bytes - 2;
  return sectionOf(format, name).bytes - 4;
};
const streamRoomOf = (format, name) => {
  const table = format.tables[name];
  return table ? table.count * (table.bytes - 2) : roomOf(format, name);
};

export function roomChainBytes(cls) {
  const spec = CHAIN_SPECS[cls];
  return 1 + 2 * CHAIN_INT_BYTES + 2 * CHAIN_KEY_BYTES + CHAIN_NONCE_BYTES + heldTableSlots(spec) * HELD_ENTRY_BYTES;
}

export const ROOM_CHAIN_BLOCK_BYTES = ROOM_CHAIN_DIRECTIONS.length * CLASSES.reduce((sum, cls) => sum + roomChainBytes(cls), 0);

export function roomContactRestBytes(format = ROOM_SESSION_FORMAT) {
  return roomOf(format, 'contacts') - ROOM_CHAIN_BLOCK_BYTES - LENGTH_BYTES;
}

export function roomStreamBytes(name, format = ROOM_SESSION_FORMAT) {
  return streamRoomOf(format, name) - LENGTH_BYTES;
}

function lengthPrefixed(body, room, where) {
  if (body.length > room - LENGTH_BYTES) throw new RoomStateError('ROOM_RECORD_TOO_LARGE', `${where}: ${body.length} > ${room - LENGTH_BYTES}`);
  const out = new Uint8Array(room).fill(PAD);
  new DataView(out.buffer).setUint32(0, body.length);
  out.set(body, LENGTH_BYTES);
  return out;
}

function prefixedBody(bytes) {
  const length = bytes.length >= LENGTH_BYTES ? new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(0) : 0;
  const ok = Number(length <= bytes.length - LENGTH_BYTES);
  return { ok, body: bytes.subarray(LENGTH_BYTES, LENGTH_BYTES + Math.min(length, Math.max(0, bytes.length - LENGTH_BYTES))) };
}

const jsonBytes = (value) => utf8Bytes(JSON.stringify(value ?? null));

function parseJson(bytes, fallback) {
  if (bytes.length === 0) return fallback;
  try {
    return JSON.parse(utf8Text(bytes));
  } catch {
    return fallback;
  }
}

function encodeChain(slot, cls) {
  const out = new Uint8Array(roomChainBytes(cls));
  const { chain } = slot;
  const view = new DataView(out.buffer);
  let at = 0;
  out[at] = 1;
  at += 1;
  view.setBigInt64(at, BigInt(chain.epoch));
  at += CHAIN_INT_BYTES;
  view.setBigInt64(at, BigInt(chain.cursor));
  at += CHAIN_INT_BYTES;
  out.set(fromBase64(chain.chainKey), at);
  at += CHAIN_KEY_BYTES;
  if (chain.periodKey) out.set(fromBase64(chain.periodKey), at);
  at += CHAIN_KEY_BYTES;
  out.set(fromBase64(chain.nonce), at);
  at += CHAIN_NONCE_BYTES;
  out.set(fromBase64(chain.held), at);
  out[0] = slot.flag;
  return ctSelect(Number(slot.flag !== ROOM_CHAIN_FLAGS.absent), out, new Uint8Array(out.length));
}

function decodeChain(bytes, cls) {
  const spec = CHAIN_SPECS[cls];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let at = 0;
  const flag = bytes[at];
  at += 1;
  const epoch = Number(view.getBigInt64(at));
  at += CHAIN_INT_BYTES;
  const cursor = Number(view.getBigInt64(at));
  at += CHAIN_INT_BYTES;
  const chainKey = toBase64(bytes.subarray(at, at + CHAIN_KEY_BYTES));
  at += CHAIN_KEY_BYTES;
  const periodKey = toBase64(bytes.subarray(at, at + CHAIN_KEY_BYTES));
  at += CHAIN_KEY_BYTES;
  const nonce = toBase64(bytes.subarray(at, at + CHAIN_NONCE_BYTES));
  at += CHAIN_NONCE_BYTES;
  const held = toBase64(bytes.subarray(at));
  const state = {
    v: SEALED_CHAIN_VERSION, epoch, first: epoch - spec.graceSlots, cursor, chainKey, nonce, held,
  };
  if (spec.periodSlots) state.periodKey = periodKey;
  const ok = Number(flag <= ROOM_CHAIN_FLAGS.carried) & Number(Number.isSafeInteger(epoch)) & Number(Number.isSafeInteger(cursor));
  return { ok, flag, chain: state };
}

const ZERO_CHAINS = Object.freeze(Object.fromEntries(CLASSES.map((cls) => [cls, decodeChain(new Uint8Array(roomChainBytes(cls)), cls).chain])));

function checkChainKeys(chain, cls) {
  const keys = [chain.chainKey, ...(CHAIN_SPECS[cls].periodSlots ? [chain.periodKey ?? ''] : [])];
  if (keys.some((key) => fromBase64(key).length !== CHAIN_KEY_BYTES)) throw new RoomStateError('ROOM_BAD_CHAIN', cls);
}

function sealedChainsOf(contact) {
  const chains = {};
  const rest = contact ? { ...contact } : null;
  if (rest) {
    delete rest.pendingSeed;
    delete rest.carried;
  }
  if (isCarriedContact(contact) && contact.carried) {
    for (const direction of ROOM_CHAIN_DIRECTIONS) {
      chains[direction] = {};
      for (const cls of CLASSES) {
        const { flag, chain } = contact.carried[direction][cls];
        if (flag === ROOM_CHAIN_FLAGS.sealed) checkChainKeys(chain, cls);
        chains[direction][cls] = { flag, chain };
      }
      delete rest[direction];
    }
    return { chains, rest };
  }
  for (const direction of ROOM_CHAIN_DIRECTIONS) {
    chains[direction] = {};
    const set = contact?.[direction];
    const kept = set && typeof set === 'object' ? { ...set } : null;
    for (const cls of CLASSES) {
      const chain = set?.[cls];
      if (kept && isSealedChain(chain, CHAIN_SPECS[cls])) {
        checkChainKeys(chain, cls);
        chains[direction][cls] = { flag: ROOM_CHAIN_FLAGS.sealed, chain };
        delete kept[cls];
      } else {
        chains[direction][cls] = { flag: ROOM_CHAIN_FLAGS.absent, chain: ZERO_CHAINS[cls] };
      }
    }
    if (kept) rest[direction] = kept;
  }
  return { chains, rest };
}

function contactRestArea(format) {
  return roomOf(format, 'contacts') - ROOM_CHAIN_BLOCK_BYTES;
}

function encodeContactRecord(record, room, where) {
  const area = room - ROOM_CHAIN_BLOCK_BYTES;
  if (record.rest.length !== area) throw new RoomStateError('ROOM_BAD_RECORD', where);
  const out = new Uint8Array(room);
  let at = 0;
  for (const direction of ROOM_CHAIN_DIRECTIONS) {
    for (const cls of CLASSES) {
      out.set(encodeChain(record.chains[direction][cls], cls), at);
      at += roomChainBytes(cls);
    }
  }
  out.set(record.rest, at);
  return out;
}

export function roomContactRestLength(contact) {
  return contact === null || contact === undefined ? 0 : jsonBytes(sealedChainsOf(contact).rest).length;
}

export function packRoomContact(contact, format = ROOM_SESSION_FORMAT, where = 'contact') {
  const { chains, rest } = sealedChainsOf(contact);
  const body = contact === null || contact === undefined ? new Uint8Array(0) : jsonBytes(rest);
  return { chains, rest: lengthPrefixed(body, contactRestArea(format), where) };
}

export function openRoomContact(record) {
  const value = parseJson(prefixedBody(record.rest).body, null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const carried = ROOM_CHAIN_DIRECTIONS.some((d) => CLASSES.some((cls) => record.chains[d][cls].flag === ROOM_CHAIN_FLAGS.carried));
  if (carried) {
    return {
      ...value, fsSend: null, fsReceive: null, pendingSeed: CARRIED_SEED, carried: structuredClone(record.chains),
    };
  }
  for (const direction of ROOM_CHAIN_DIRECTIONS) {
    const sealed = {};
    for (const cls of CLASSES) if (record.chains[direction][cls].flag === ROOM_CHAIN_FLAGS.sealed) sealed[cls] = record.chains[direction][cls].chain;
    if (Object.keys(sealed).length === 0) continue;
    value[direction] = { ...(value[direction] ?? {}), ...sealed };
  }
  return value;
}

function decodeContactRecord(bytes, room) {
  const whole = bytes.length === room ? bytes : new Uint8Array(room);
  let ok = Number(bytes.length === room);
  let at = 0;
  const chains = {};
  for (const direction of ROOM_CHAIN_DIRECTIONS) {
    chains[direction] = {};
    for (const cls of CLASSES) {
      const decoded = decodeChain(whole.subarray(at, at + roomChainBytes(cls)), cls);
      ok &= decoded.ok;
      chains[direction][cls] = { flag: decoded.flag, chain: decoded.chain };
      at += roomChainBytes(cls);
    }
  }
  const rest = whole.slice(at);
  ok &= prefixedBody(rest).ok;
  return { ok, record: { chains, rest } };
}

function splitStream(stream, table) {
  const room = table.bytes - 2;
  return Array.from({ length: table.count }, (_, r) => stream.subarray(r * room, (r + 1) * room));
}

export function databaseKey(set, half) {
  return `${set}/${half}`;
}

export function emptyDatabaseSalts() {
  const out = {};
  for (const set of DB_SETS) {
    for (const half of DB_HALVES) {
      out[databaseKey(set, half)] = { started: 0, salts: Object.fromEntries(ROOM_DATABASE_FILES.map((f) => [f, null])) };
    }
  }
  return out;
}

function encodeDatabaseSalts(salts) {
  const parts = [];
  for (const set of DB_SETS) {
    for (const half of DB_HALVES) {
      const rec = salts?.[databaseKey(set, half)] ?? { started: 0, salts: {} };
      for (const file of ROOM_DATABASE_FILES) {
        const entry = new Uint8Array(ROOM_DATABASE_ENTRY_BYTES);
        const salt = rec.salts?.[file] ?? null;
        entry[0] = rec.started ? 1 : 0;
        if (salt) {
          if (salt.length !== ROOM_DATABASE_SALT_BYTES) throw new RoomStateError('ROOM_BAD_SALT', databaseKey(set, half));
          entry[1] = 1;
          entry.set(salt, 2);
        }
        parts.push(entry);
      }
    }
  }
  return concatBytes(...parts);
}

function decodeDatabaseSalts(bytes) {
  const out = {};
  let at = 0;
  let ok = 1;
  for (const set of DB_SETS) {
    for (const half of DB_HALVES) {
      const rec = { started: 0, salts: {} };
      for (const file of ROOM_DATABASE_FILES) {
        const entry = bytes.subarray(at, at + ROOM_DATABASE_ENTRY_BYTES);
        const whole = entry.length === ROOM_DATABASE_ENTRY_BYTES ? 1 : 0;
        ok &= whole;
        const flag = whole ? entry[1] : 0;
        ok &= Number(flag <= 1) & Number(whole ? entry[0] <= 1 : 1);
        rec.started |= whole ? entry[0] & 1 : 0;
        const salt = whole ? entry.slice(2) : new Uint8Array(ROOM_DATABASE_SALT_BYTES);
        rec.salts[file] = flag === 1 ? salt : null;
        at += ROOM_DATABASE_ENTRY_BYTES;
      }
      out[databaseKey(set, half)] = rec;
    }
  }
  return { ok, salts: out };
}

function pendingOfContacts(contacts) {
  const pending = [];
  contacts.forEach((contact, index) => {
    const seed = contact?.pendingSeed;
    if (!seed || isCarriedContact(contact)) return;
    pending.push({
      index, send: fromBase64(seed.send), receive: fromBase64(seed.receive), at: seed.at,
    });
  });
  return pending;
}

function encodePendingRoots(pending) {
  const out = new Uint8Array(ROOM_PENDING_TABLE_BYTES);
  const view = new DataView(out.buffer);
  (pending ?? []).forEach((entry, i) => {
    if (!entry) return;
    if (i >= ROOM_PENDING_ROOTS) throw new RoomStateError('ROOM_BAD_PENDING', 'too many');
    if (!Number.isSafeInteger(entry.index) || entry.index < 0 || entry.index >= ROOM_PENDING_ROOTS) throw new RoomStateError('ROOM_BAD_PENDING', `index ${entry.index}`);
    for (const root of [entry.send, entry.receive]) {
      if (!(root instanceof Uint8Array) || root.length !== ROOM_PENDING_ROOT_BYTES) throw new RoomStateError('ROOM_BAD_PENDING', 'root');
    }
    if (!Number.isSafeInteger(entry.at) || entry.at < 0) throw new RoomStateError('ROOM_BAD_PENDING', 'time');
    const at = i * ROOM_PENDING_ENTRY_BYTES;
    out[at] = 1;
    out[at + 1] = entry.index;
    out.set(entry.send, at + 2);
    out.set(entry.receive, at + 2 + ROOM_PENDING_ROOT_BYTES);
    view.setBigUint64(at + 2 + 2 * ROOM_PENDING_ROOT_BYTES, BigInt(entry.at));
  });
  return out;
}

function decodePendingRoots(bytes) {
  const pending = [];
  const whole = bytes.length >= ROOM_PENDING_TABLE_BYTES ? bytes : new Uint8Array(ROOM_PENDING_TABLE_BYTES);
  let ok = Number(bytes.length >= ROOM_PENDING_TABLE_BYTES);
  const view = new DataView(whole.buffer, whole.byteOffset, whole.length);
  for (let i = 0; i < ROOM_PENDING_ROOTS; i += 1) {
    const at = i * ROOM_PENDING_ENTRY_BYTES;
    const state = whole[at];
    const entry = {
      index: whole[at + 1],
      send: whole.slice(at + 2, at + 2 + ROOM_PENDING_ROOT_BYTES),
      receive: whole.slice(at + 2 + ROOM_PENDING_ROOT_BYTES, at + 2 + 2 * ROOM_PENDING_ROOT_BYTES),
      at: Number(view.getBigUint64(at + 2 + 2 * ROOM_PENDING_ROOT_BYTES)),
    };
    ok &= Number(state <= 1) & Number(entry.index < ROOM_PENDING_ROOTS);
    pending.push(state === 1 ? entry : null);
  }
  return { ok, pending };
}

export function roomInboxRoom(format = ROOM_SESSION_FORMAT) {
  return roomOf(format, 'deadlines') - ROOM_PENDING_TABLE_BYTES;
}

export function roomInboxBytes(format = ROOM_SESSION_FORMAT) {
  const body = roomInboxRoom(format) - ROOM_INBOX_HEADER_BYTES;
  return Math.floor((body * ROOM_INBOX_MIN_WIRE_BYTES) / (ROOM_INBOX_MIN_WIRE_BYTES + ROOM_INBOX_ENTRY_HEAD_BYTES));
}

const saturatingCount = (count) => Math.min(Math.max(0, Math.floor(count)), 0xffffffff);

function encodeInbox(inbox, contacts, room) {
  const out = new Uint8Array(room);
  const view = new DataView(out.buffer);
  const candidates = [];
  for (const entry of inbox?.entries ?? []) {
    const index = contacts.findIndex((contact) => contact?.id === entry.contact);
    if (index >= 0) candidates.push({ index, entry });
  }
  const fitting = new Set();
  let free = room - ROOM_INBOX_HEADER_BYTES;
  let dropped = 0;
  for (const candidate of [...candidates].sort((a, b) => b.entry.arrival - a.entry.arrival)) {
    const { length } = candidate.entry.bytes;
    const size = ROOM_INBOX_ENTRY_HEAD_BYTES + length;
    if (length < ROOM_INBOX_MIN_WIRE_BYTES || length > 0xffff || size > free || fitting.size === 0xffff) {
      dropped += 1;
      continue;
    }
    fitting.add(candidate);
    free -= size;
  }
  const kept = candidates.filter((candidate) => fitting.has(candidate));
  view.setUint16(0, kept.length);
  view.setUint32(2, saturatingCount((inbox?.dropped ?? 0) + dropped));
  view.setUint32(6, saturatingCount(inbox?.expired ?? 0));
  view.setUint32(10, saturatingCount(inbox?.lost ?? 0));
  let at = ROOM_INBOX_HEADER_BYTES;
  for (const { index, entry } of kept) {
    const { bytes } = entry;
    out[at] = index;
    view.setBigUint64(at + 1, BigInt(Math.max(0, Math.floor(entry.arrival))));
    view.setUint16(at + 9, bytes.length);
    out.set(bytes, at + ROOM_INBOX_ENTRY_HEAD_BYTES);
    at += ROOM_INBOX_ENTRY_HEAD_BYTES + bytes.length;
  }
  return out;
}

function decodeInbox(bytes, contacts) {
  const inbox = createInbox();
  if (bytes.length < ROOM_INBOX_HEADER_BYTES) return inbox;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const count = view.getUint16(0);
  inbox.dropped = view.getUint32(2);
  inbox.expired = view.getUint32(6);
  inbox.lost = view.getUint32(10);
  let at = ROOM_INBOX_HEADER_BYTES;
  for (let i = 0; i < count && at + ROOM_INBOX_ENTRY_HEAD_BYTES <= bytes.length; i += 1) {
    const index = bytes[at];
    const arrival = Number(view.getBigUint64(at + 1));
    const length = view.getUint16(at + 9);
    const from = at + ROOM_INBOX_ENTRY_HEAD_BYTES;
    if (from + length > bytes.length) break;
    const contact = contacts[index];
    if (contact?.id) inbox.entries.push({ contact: contact.id, arrival, bytes: bytes.slice(from, from + length) });
    at = from + length;
  }
  return inbox;
}

function fullTable(items, count, name) {
  const list = items ?? [];
  if (!Array.isArray(list) || list.length > count) throw new RoomStateError('ROOM_TOO_MANY', name);
  return Array.from({ length: count }, (_, i) => list[i] ?? null);
}

const STREAM_NAMES = [...ROOM_STREAM_TABLES, ...ROOM_STREAM_SECTIONS];
const STREAM_EMPTY = Object.freeze({
  history: () => [], vaultIndex: () => [], groups: () => [], identities: () => [], devices: () => [], profile: () => null, containerRecord: () => null,
});

export function packRoomSession(state, format = ROOM_SESSION_FORMAT) {
  const contacts = fullTable(state.contacts, format.tables.contacts.count, 'contacts').map((contact, i) => packRoomContact(contact, format, `contacts[${i}]`));
  const streams = {};
  for (const name of STREAM_NAMES) streams[name] = lengthPrefixed(jsonBytes(state[name]), streamRoomOf(format, name), name);
  const table = fullTable(state.contacts, format.tables.contacts.count, 'contacts');
  return {
    cells: state.cells.map((entry) => ({ ...entry })),
    flags: state.flags,
    contacts,
    streams,
    pending: pendingOfContacts(table),
    inbox: encodeInbox(state.inbox, table, roomInboxRoom(format)),
    databaseSalts: state.databaseSalts,
  };
}

export function encodePackedRoomSession(packed, format = ROOM_SESSION_FORMAT) {
  const content = {};
  content[CELL_SECTION] = encodeCellKeyTable(packed.cells);
  if (!(packed.flags instanceof Uint8Array) || packed.flags.length !== ROOM_FLAGS_BYTES) throw new RoomStateError('ROOM_BAD_FLAGS');
  content.flags = packed.flags;
  const contactRoom = roomOf(format, 'contacts');
  content.contacts = packed.contacts.map((record, i) => encodeContactRecord(record, contactRoom, `contacts[${i}]`));
  for (const name of ROOM_STREAM_TABLES) content[name] = splitStream(packed.streams[name], format.tables[name]);
  content.containerRecord = packed.streams.containerRecord;
  const deadlines = new Uint8Array(roomOf(format, 'deadlines'));
  deadlines.set(encodePendingRoots(packed.pending));
  if (packed.inbox) deadlines.set(packed.inbox.subarray(0, deadlines.length - ROOM_PENDING_TABLE_BYTES), ROOM_PENDING_TABLE_BYTES);
  content.deadlines = deadlines;
  const salts = new Uint8Array(roomOf(format, 'databaseSalts'));
  salts.set(encodeDatabaseSalts(packed.databaseSalts));
  content.databaseSalts = salts;
  return encodeRoomContent(content, format);
}

export function encodeRoomSession(state, format = ROOM_SESSION_FORMAT) {
  return encodePackedRoomSession(packRoomSession(state, format), format);
}

function joinStream(records, table) {
  const room = table.bytes - 2;
  const out = new Uint8Array(table.count * room);
  let ok = 1;
  records.forEach((record, r) => {
    ok &= Number(record.length === room);
    out.set(record.subarray(0, room), r * room);
  });
  return { ok, stream: out };
}

export function decodeRoomSession(bytes, format = ROOM_SESSION_FORMAT, opts) {
  const tally = opts?.count ?? (() => {});
  const decoded = decodeRoomContent(bytes, format, opts);
  const s = decoded.sections;
  let ok = decoded.ok ? 1 : 0;
  const cellBytes = s[CELL_SECTION];
  const cellsWhole = Number(cellBytes.length === ROOM_CELL_COUNT * 81);
  ok &= cellsWhole;
  const cells = decodeCellKeyTable(cellsWhole ? cellBytes : new Uint8Array(ROOM_CELL_COUNT * 81));
  const flagsWhole = Number(s.flags.length === ROOM_FLAGS_BYTES);
  ok &= flagsWhole;
  const contactRoom = roomOf(format, 'contacts');
  const contacts = s.contacts.map((record) => {
    tally('contact');
    const one = decodeContactRecord(record, contactRoom);
    ok &= one.ok;
    return one.record;
  });
  const streams = {};
  for (const name of ROOM_STREAM_TABLES) {
    const joined = joinStream(s[name], format.tables[name]);
    ok &= joined.ok;
    streams[name] = joined.stream;
  }
  streams.containerRecord = s.containerRecord.slice();
  const pending = decodePendingRoots(s.deadlines);
  ok &= pending.ok;
  const salts = decodeDatabaseSalts(s.databaseSalts);
  ok &= salts.ok;
  return {
    ok,
    state: {
      cells,
      flags: flagsWhole ? s.flags.slice() : new Uint8Array(ROOM_FLAGS_BYTES),
      contacts,
      streams,
      pending: pending.pending,
      inbox: s.deadlines.slice(Math.min(ROOM_PENDING_TABLE_BYTES, s.deadlines.length)),
      databaseSalts: salts.salts,
    },
  };
}

export function restoreDuressOf(flags) {
  return flags[0] & ROOM_FLAG_RESTORE_DURESS;
}

export function withRestoreDuress(flags, bit) {
  flags[0] = (flags[0] & ~ROOM_FLAG_RESTORE_DURESS & 0xff) | (bit & ROOM_FLAG_RESTORE_DURESS);
  return flags;
}

export function openRoomSession(packed) {
  const contacts = packed.contacts.map(openRoomContact);
  for (const entry of packed.pending ?? []) {
    const contact = entry && contacts[entry.index];
    if (contact) contact.pendingSeed = { send: toBase64(entry.send), receive: toBase64(entry.receive), at: entry.at };
  }
  const state = {
    cells: packed.cells, flags: packed.flags, contacts, inbox: decodeInbox(packed.inbox ?? new Uint8Array(0), contacts), databaseSalts: packed.databaseSalts,
  };
  for (const name of STREAM_NAMES) state[name] = parseJson(prefixedBody(packed.streams[name]).body, STREAM_EMPTY[name]()) ?? STREAM_EMPTY[name]();
  return state;
}

export function freshDriverSlots(drivers, halves) {
  const slots = [];
  for (const half of halves) for (const driver of drivers) slots.push({ half, driver });
  return slots;
}

export async function genRoomSession(D, { drivers = [], halves = DB_HALVES, clock, format = ROOM_SESSION_FORMAT } = {}, opts) {
  if (!Number.isSafeInteger(clock)) throw new RoomStateError('ROOM_BAD_CLOCK');
  const draw = (seedKey, label, length) => drawValue(seedKey, label, length, opts);
  const drawAt = (seedKey, label, i, length) => drawIndexedValue(seedKey, label, i, length, opts);
  const seed = await draw(D, FRESH);
  const L = ROOM_FRESH_LABELS;
  const cells = [];
  for (let i = 0; i < ROOM_CELL_COUNT; i += 1) {
    cells.push({
      id: await drawAt(seed, L.cellId, i, 16),
      current: await drawAt(seed, L.cellCurrent, i, 32),
      next: await drawAt(seed, L.cellNext, i, 32),
      state: ROOM_CELL_STATE.free,
    });
  }
  const slots = freshDriverSlots(drivers, halves);
  if (slots.length > format.tables.identities.count) throw new RoomStateError('ROOM_TOO_MANY', 'identities');
  const identities = [];
  for (const { half, driver } of slots) {
    identities.push({ half, driver, make: true, dbKey: toBase64(await draw(seed, `${L.dbKey} ${half} ${driver}`)) });
  }
  return {
    cells,
    flags: withRestoreDuress(await draw(seed, L.flags, ROOM_FLAGS_BYTES), 0),
    contacts: [],
    history: [],
    vaultIndex: [],
    groups: [],
    identities,
    devices: [],
    profile: { name: '', historyKey: toBase64(await draw(seed, L.historyKey)), made: clock },
    containerRecord: null,
    inbox: createInbox(),
    databaseSalts: emptyDatabaseSalts(),
  };
}

export async function expireHeldKeys(packed, effectiveSeconds, format = ROOM_SESSION_FORMAT, opts) {
  const tally = opts?.count ?? (() => {});
  const contacts = packed.contacts.map((record) => {
    const chains = {};
    for (const direction of ROOM_CHAIN_DIRECTIONS) {
      chains[direction] = {};
      for (const cls of CLASSES) {
        const { flag, chain } = record.chains[direction][cls];
        tally('expire');
        chains[direction][cls] = { flag, chain: tombstoneSealedChain(chain, effectiveSeconds, CHAIN_SPECS[cls]) };
      }
    }
    return { chains, rest: record.rest };
  });
  if (contacts.length !== format.tables.contacts.count) throw new RoomStateError('ROOM_TOO_MANY', 'contacts');
  return { ...packed, contacts };
}

export function markDamagedCells(cells, damaged) {
  return cells.map((entry, i) => (damaged.includes(i) ? { ...entry, state: ROOM_CELL_STATE.damaged } : entry));
}
