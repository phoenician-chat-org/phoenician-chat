import { utf8Bytes, toBase64, fromBase64, concatBytes } from './bytes.js';
import { CHAIN_SPECS, CLASSES, keyDeletionTime } from './chain.js';
import { askDeadlineKey, RingNotReadyError, DEADLINE_KEY, DEADLINE_NOT_NOW } from './deadline.js';
import { RING_ID_BYTES, RING_KEY_BYTES, RING_VERSION, isRing } from './ring.js';

export const SEALED_RING_VERSION = 1;
export const SEALED_RING_CELL_EMPTY = 0;
export const SEALED_RING_CELL_SEALED = 1;
export const SEALED_RING_IV_BYTES = 12;
export const SEALED_RING_HEADER_BYTES = 1 + RING_ID_BYTES + 8;
export const SEALED_RING_CELL_BYTES = 1 + 8 + SEALED_RING_IV_BYTES + RING_KEY_BYTES + 16;
export const SEALED_RING_CELL_COUNTS = Object.freeze(Object.fromEntries(
  CLASSES.map((cls) => [cls, CHAIN_SPECS[cls].graceSlots + CHAIN_SPECS[cls].leadSlots + 1]),
));
export const SEALED_RING_CELLS = CLASSES.reduce((sum, cls) => sum + SEALED_RING_CELL_COUNTS[cls], 0);
export const SEALED_RING_BYTES = SEALED_RING_HEADER_BYTES + SEALED_RING_CELLS * SEALED_RING_CELL_BYTES;

export const SEALED_RING_HKDF_LABELS = Object.freeze({ cell: 'phoenician/ring-seal/1' });
const SEAL_LABEL = utf8Bytes(SEALED_RING_HKDF_LABELS.cell);
const HKDF_SALT = new Uint8Array(32);
const CLASS_OFFSETS = Object.freeze(Object.fromEntries(CLASSES.map((cls, i) => [
  cls, CLASSES.slice(0, i).reduce((sum, c) => sum + SEALED_RING_CELL_COUNTS[c], 0),
])));

function slotBytes(slot) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(slot));
  return bytes;
}

export function sealedRingCellIndex(cls, slot) {
  if (!CLASSES.includes(cls) || !Number.isSafeInteger(slot) || slot < 0) throw new RangeError('sealed ring: invalid cell');
  return CLASS_OFFSETS[cls] + (slot % SEALED_RING_CELL_COUNTS[cls]);
}

function cellAt(bytes, index) {
  const at = SEALED_RING_HEADER_BYTES + index * SEALED_RING_CELL_BYTES;
  return bytes.subarray(at, at + SEALED_RING_CELL_BYTES);
}

function cellAad(id, cls, slot) {
  return concatBytes(Uint8Array.of(SEALED_RING_VERSION), id, utf8Bytes(cls), slotBytes(slot));
}

async function cellKey(deadlineKey, id, cls, slot, usage) {
  const ikm = await crypto.subtle.importKey('raw', deadlineKey, 'HKDF', false, ['deriveBits']);
  const info = concatBytes(SEAL_LABEL, id, utf8Bytes(cls), slotBytes(slot));
  const raw = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info }, ikm, 256));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);
  raw.fill(0);
  return key;
}

function liveRingSlots(ring, effectiveSeconds) {
  const slots = [];
  const used = new Set();
  for (const cls of CLASSES) {
    for (const name of Object.keys(ring.keys[cls])) {
      const slot = Number(name);
      if (keyDeletionTime(slot, CHAIN_SPECS[cls]) <= effectiveSeconds) continue;
      const index = sealedRingCellIndex(cls, slot);
      if (used.has(index)) throw new RangeError('sealed ring: more live slots than cells');
      used.add(index);
      slots.push({ cls, slot, index });
    }
  }
  return slots;
}

async function askEvery(keys, cells) {
  const answers = [];
  for (const { cls, slot } of cells) answers.push(await askDeadlineKey(keys, cls, slot));
  if (answers.some((answer) => answer.status === DEADLINE_NOT_NOW)) throw new RingNotReadyError(null);
  return answers;
}

export async function sealRing(ring, keys, effectiveSeconds) {
  if (!isRing(ring)) throw new TypeError('sealed ring: not a ring');
  if (!Number.isFinite(effectiveSeconds)) throw new RangeError('sealed ring: invalid time');
  const id = fromBase64(ring.id);
  const cells = liveRingSlots(ring, effectiveSeconds);
  const answers = await askEvery(keys, cells);
  const out = crypto.getRandomValues(new Uint8Array(SEALED_RING_BYTES));
  out[0] = SEALED_RING_VERSION;
  out.set(id, 1);
  new DataView(out.buffer).setBigUint64(1 + RING_ID_BYTES, BigInt(ring.seen ?? 0));
  for (let index = 0; index < SEALED_RING_CELLS; index++) cellAt(out, index)[0] = SEALED_RING_CELL_EMPTY;
  for (const [i, { cls, slot, index }] of cells.entries()) {
    if (answers[i].status !== DEADLINE_KEY) continue;
    const cell = cellAt(out, index);
    const iv = crypto.getRandomValues(new Uint8Array(SEALED_RING_IV_BYTES));
    const key = await cellKey(answers[i].key, id, cls, slot, 'encrypt');
    const plain = fromBase64(ring.keys[cls][String(slot)]);
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: cellAad(id, cls, slot) }, key, plain));
    plain.fill(0);
    cell[0] = SEALED_RING_CELL_SEALED;
    cell.set(slotBytes(slot), 1);
    cell.set(iv, 9);
    cell.set(sealed, 9 + SEALED_RING_IV_BYTES);
  }
  return out;
}

export function readSealedRing(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== SEALED_RING_BYTES || bytes[0] !== SEALED_RING_VERSION) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seen = view.getBigUint64(1 + RING_ID_BYTES);
  if (seen > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const cells = [];
  for (const cls of CLASSES) {
    for (let i = 0; i < SEALED_RING_CELL_COUNTS[cls]; i++) {
      const index = CLASS_OFFSETS[cls] + i;
      const cell = cellAt(bytes, index);
      if (cell[0] !== SEALED_RING_CELL_SEALED) continue;
      const slot = new DataView(cell.buffer, cell.byteOffset + 1, 8).getBigUint64(0);
      if (slot > BigInt(Number.MAX_SAFE_INTEGER) || sealedRingCellIndex(cls, Number(slot)) !== index) return null;
      cells.push({ cls, slot: Number(slot), index });
    }
  }
  return { id: toBase64(bytes.subarray(1, 1 + RING_ID_BYTES)), seen: Number(seen), cells };
}

export function sealedRingLive(bytes, effectiveSeconds) {
  const header = readSealedRing(bytes);
  if (!header) return false;
  return header.cells.some(({ cls, slot }) => keyDeletionTime(slot, CHAIN_SPECS[cls]) > effectiveSeconds);
}

export async function openSealedRing(bytes, keys, effectiveSeconds) {
  if (!Number.isFinite(effectiveSeconds)) throw new RangeError('sealed ring: invalid time');
  const header = readSealedRing(bytes);
  if (!header) return null;
  const id = fromBase64(header.id);
  const cells = header.cells.filter(({ cls, slot }) => keyDeletionTime(slot, CHAIN_SPECS[cls]) > effectiveSeconds);
  const answers = await askEvery(keys, cells);
  const ring = { v: RING_VERSION, id: header.id, seen: header.seen, keys: Object.fromEntries(CLASSES.map((cls) => [cls, {}])) };
  for (const [i, { cls, slot, index }] of cells.entries()) {
    if (answers[i].status !== DEADLINE_KEY) continue;
    const cell = cellAt(bytes, index);
    try {
      const key = await cellKey(answers[i].key, id, cls, slot, 'decrypt');
      const plain = new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: cell.subarray(9, 9 + SEALED_RING_IV_BYTES), additionalData: cellAad(id, cls, slot) },
        key,
        cell.subarray(9 + SEALED_RING_IV_BYTES),
      ));
      ring.keys[cls][String(slot)] = toBase64(plain);
      plain.fill(0);
    } catch {
      continue;
    }
  }
  return ring;
}
