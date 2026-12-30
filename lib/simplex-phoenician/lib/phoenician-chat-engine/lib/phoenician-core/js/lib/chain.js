import { utf8Bytes, toBase64, fromBase64, concatBytes } from './bytes.js';
import { ringMask } from './ring.js';
import { askDeadlineKey, RingNotReadyError, RING_NOT_READY, DEADLINE_KEY, DEADLINE_GONE, DEADLINE_NOT_NOW } from './deadline.js';

export const FS_EPOCH_SECONDS = 86400;
export const FS_GRACE_EPOCHS = 7;
export const FS_ORIGIN_EPOCH = 20775;

export const CHAIN_SPECS = Object.freeze({
  h: Object.freeze({ cls: 'h', slotSeconds: 600, graceSlots: 6, aheadSlots: 2, leadSlots: 72, periodSlots: 144 }),
  d: Object.freeze({ cls: 'd', slotSeconds: 3600, graceSlots: 24, aheadSlots: 1, leadSlots: 6, periodSlots: 24 }),
  w: Object.freeze({ cls: 'w', slotSeconds: FS_EPOCH_SECONDS, graceSlots: FS_GRACE_EPOCHS, aheadSlots: 1, leadSlots: 2 }),
});
export const CLASSES = Object.freeze(['h', 'd', 'w']);
export const MAX_TRIAL_DECRYPTS = 44;

const TRIAL_CLASS_ORDER = ['d', 'h', 'w'];
export const CHAIN_HKDF_LABELS = Object.freeze({
  chain: 'phoenician/v5/chain',
  next: 'phoenician/v5/next',
  message: 'phoenician/v5/msg',
  period: 'phoenician/v5/period',
  classPrefix: 'phoenician/v5/class/',
  held: 'phoenician/v5/held',
});
const CHAIN_LABEL = utf8Bytes(CHAIN_HKDF_LABELS.chain);
const NEXT_LABEL = utf8Bytes(CHAIN_HKDF_LABELS.next);
const MESSAGE_LABEL = utf8Bytes(CHAIN_HKDF_LABELS.message);
const PERIOD_LABEL = utf8Bytes(CHAIN_HKDF_LABELS.period);
const CLASS_LABEL_PREFIX = CHAIN_HKDF_LABELS.classPrefix;
const HKDF_SALT = new Uint8Array(32);
const KEY_BYTES = 32;
const NONCE_BYTES = 16;

async function hkdf(ikm, info) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info }, key, KEY_BYTES * 8));
}

function assertRoot(root32) {
  if (!(root32 instanceof Uint8Array) || root32.length !== KEY_BYTES) throw new TypeError('chain: root must be 32 bytes');
}

function originSlot(spec) {
  return FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS / spec.slotSeconds;
}

function assertSlot(slot, spec) {
  if (!Number.isSafeInteger(slot) || slot < originSlot(spec)) throw new RangeError(`chain: invalid epoch ${slot}`);
}

function assertClass(cls) {
  if (!CLASSES.includes(cls)) throw new RangeError(`chain: unknown class ${cls}`);
}

function ringIdOf(ring) {
  return ring ? ring.id : null;
}

export function slotAt(seconds, spec = CHAIN_SPECS.w) {
  if (!Number.isFinite(seconds)) throw new RangeError('chain: invalid time');
  return Math.floor(seconds / spec.slotSeconds);
}

export function epochAt(seconds) {
  return slotAt(seconds);
}

export function keyDeletionTime(slot, spec = CHAIN_SPECS.w) {
  return (slot + 1 + spec.graceSlots) * spec.slotSeconds;
}

async function stepCursor(cursor, spec) {
  const slot = cursor.slot + 1;
  if (spec.periodSlots && slot % spec.periodSlots === 0) {
    return { slot, chainKey: await hkdf(cursor.periodKey, PERIOD_LABEL), periodKey: await hkdf(cursor.periodKey, NEXT_LABEL) };
  }
  return { slot, chainKey: await hkdf(cursor.chainKey, NEXT_LABEL), periodKey: cursor.periodKey };
}

async function jumpCursor(cursor, toSlot, spec) {
  if (spec.periodSlots) {
    const toPeriod = Math.floor(toSlot / spec.periodSlots);
    if (toPeriod > Math.floor(cursor.slot / spec.periodSlots)) {
      let periodKey = cursor.periodKey;
      for (let period = Math.floor(cursor.slot / spec.periodSlots) + 1; period < toPeriod; period++) periodKey = await hkdf(periodKey, NEXT_LABEL);
      cursor = { slot: toPeriod * spec.periodSlots, chainKey: await hkdf(periodKey, PERIOD_LABEL), periodKey: await hkdf(periodKey, NEXT_LABEL) };
    }
  }
  while (cursor.slot < toSlot) cursor = await stepCursor(cursor, spec);
  return cursor;
}

function xorBytes(a, b) {
  return a.map((byte, i) => byte ^ b[i]);
}

async function maskHeld(key, slot, spec, ring, nonce) {
  if (!ring) return key;
  const mask = await ringMask(ring, spec.cls, slot, nonce);
  return mask ? xorBytes(key, mask) : crypto.getRandomValues(new Uint8Array(KEY_BYTES));
}

async function unmaskHeld(stored, slot, spec, ring, nonce) {
  if (!ring) return stored;
  const mask = await ringMask(ring, spec.cls, slot, nonce);
  return mask ? xorBytes(stored, mask) : null;
}

async function collectHeld(cursor, endSlot, spec, ring, nonce) {
  const keys = [];
  while (cursor.slot < endSlot) {
    keys.push(await maskHeld(await hkdf(cursor.chainKey, MESSAGE_LABEL), cursor.slot, spec, ring, nonce));
    cursor = await stepCursor(cursor, spec);
  }
  return { cursor, keys };
}

function chainState({ epoch, cursor, first, held, nonce, ringId }, spec) {
  const state = { epoch, chainKey: toBase64(cursor.chainKey) };
  if (spec.periodSlots) state.periodKey = toBase64(cursor.periodKey);
  return { ...state, first, held: toBase64(held), nonce, ringId };
}

function cursorOf(state, spec) {
  return {
    slot: state.epoch + spec.leadSlots,
    chainKey: fromBase64(state.chainKey),
    periodKey: state.periodKey ? fromBase64(state.periodKey) : null,
  };
}

async function cursorAtSeed(root32, toSlot, spec) {
  const chainRoot = await hkdf(root32, CHAIN_LABEL);
  if (!spec.periodSlots) return jumpCursor({ slot: originSlot(spec), chainKey: chainRoot, periodKey: null }, toSlot, spec);
  const period = Math.floor(toSlot / spec.periodSlots);
  let periodKey = chainRoot;
  for (let passed = originSlot(spec) / spec.periodSlots; passed < period; passed++) periodKey = await hkdf(periodKey, NEXT_LABEL);
  const start = { slot: period * spec.periodSlots, chainKey: await hkdf(periodKey, PERIOD_LABEL), periodKey: await hkdf(periodKey, NEXT_LABEL) };
  return jumpCursor(start, toSlot, spec);
}

export async function seedChain(root32, toSlot, spec = CHAIN_SPECS.w, ring = null) {
  assertRoot(root32);
  assertSlot(toSlot, spec);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const { cursor, keys } = await collectHeld(await cursorAtSeed(root32, toSlot, spec), toSlot + spec.leadSlots, spec, ring, nonce);
  return chainState({ epoch: toSlot, cursor, first: toSlot, held: concatBytes(...keys), nonce: toBase64(nonce), ringId: ringIdOf(ring) }, spec);
}

async function convertPastKeys(state, spec, ring) {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const bySlot = new Map(state.pastKeys.map((past) => [past.epoch, past.key]));
  let first = state.epoch;
  while (bySlot.has(first - 1)) first--;
  const past = [];
  for (let slot = first; slot < state.epoch; slot++) past.push(await maskHeld(fromBase64(bySlot.get(slot)), slot, spec, ring, nonce));
  const start = { slot: state.epoch, chainKey: fromBase64(state.chainKey), periodKey: state.periodKey ? fromBase64(state.periodKey) : null };
  const { cursor, keys } = await collectHeld(start, state.epoch + spec.leadSlots, spec, ring, nonce);
  return chainState({ epoch: state.epoch, cursor, first, held: concatBytes(...past, ...keys), nonce: toBase64(nonce), ringId: ringIdOf(ring) }, spec);
}

export async function advanceChain(state, toSlot, spec = CHAIN_SPECS.w, ring = null) {
  if (!Number.isSafeInteger(toSlot)) throw new RangeError(`chain: invalid epoch ${toSlot}`);
  const current = state.pastKeys ? await convertPastKeys(state, spec, ring) : state;
  const ringId = ringIdOf(ring);
  const sameRing = current.ringId === ringId;
  if (toSlot <= current.epoch && sameRing) return current;
  const epoch = Math.max(toSlot, current.epoch);
  const end = current.epoch + spec.leadSlots;
  const oldest = epoch - spec.graceSlots;
  const held = fromBase64(current.held);
  const heldEnds = current.first + held.length / KEY_BYTES === end;
  const keptFrom = Math.max(current.first, oldest);
  const keep = sameRing && heldEnds && keptFrom < end;
  const first = keep ? keptFrom : Math.max(end, oldest);
  const kept = keep ? held.subarray((keptFrom - current.first) * KEY_BYTES) : new Uint8Array(0);
  const start = await jumpCursor(cursorOf(current, spec), Math.max(end, oldest), spec);
  const { cursor, keys } = await collectHeld(start, epoch + spec.leadSlots, spec, ring, fromBase64(current.nonce));
  return chainState({ epoch, cursor, first, held: concatBytes(kept, ...keys), nonce: current.nonce, ringId }, spec);
}

export async function messageKeyFor(state, slot, spec = CHAIN_SPECS.w, ring = null) {
  if (!Number.isSafeInteger(slot) || typeof state.held !== 'string') return null;
  if (state.ringId !== ringIdOf(ring)) return null;
  const held = fromBase64(state.held);
  const offset = (slot - state.first) * KEY_BYTES;
  if (offset < 0 || offset >= held.length) return null;
  return unmaskHeld(held.slice(offset, offset + KEY_BYTES), slot, spec, ring, fromBase64(state.nonce));
}

export async function seedClassChains(root32, nowSeconds, ring = null) {
  assertRoot(root32);
  const chains = {};
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const classRoot = await hkdf(root32, utf8Bytes(CLASS_LABEL_PREFIX + cls));
    chains[cls] = await seedChain(classRoot, slotAt(nowSeconds, spec), spec, ring);
  }
  return chains;
}

export async function seedReceiveChains(root32, nowSeconds, ring = null) {
  if (ring) return seedClassChains(root32, nowSeconds, ring);
  assertRoot(root32);
  const chains = {};
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const slot = slotAt(nowSeconds, spec);
    assertSlot(slot, spec);
    const oldestLive = Math.max(slot - spec.graceSlots, originSlot(spec));
    const classRoot = await hkdf(root32, utf8Bytes(CLASS_LABEL_PREFIX + cls));
    chains[cls] = await advanceChain(await seedChain(classRoot, oldestLive, spec), slot, spec);
  }
  return chains;
}

export async function advanceClassChains(chains, nowSeconds, ring = null) {
  const advanced = {};
  let moved = false;
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    advanced[cls] = await advanceChain(chains[cls], slotAt(nowSeconds, spec), spec, ring);
    if (advanced[cls] !== chains[cls]) moved = true;
  }
  return moved ? { chains: advanced, moved } : { chains, moved };
}

async function rebindChain(state, spec, fromRing, toRing) {
  if (state.pastKeys) return state;
  const nonce = fromBase64(state.nonce);
  const held = fromBase64(state.held);
  const opened = [];
  for (let index = 0; index < held.length / KEY_BYTES; index++) {
    const slot = state.first + index;
    const stored = held.slice(index * KEY_BYTES, (index + 1) * KEY_BYTES);
    opened.push(state.ringId === ringIdOf(fromRing) ? await unmaskHeld(stored, slot, spec, fromRing, nonce) : null);
  }
  let best = { from: 0, length: 0 };
  for (let from = 0; from < opened.length;) {
    if (!opened[from]) { from++; continue; }
    let to = from;
    while (to < opened.length && opened[to]) to++;
    if (to - from >= best.length) best = { from, length: to - from };
    from = to;
  }
  const keys = [];
  for (let index = best.from; index < best.from + best.length; index++) keys.push(await maskHeld(opened[index], state.first + index, spec, toRing, nonce));
  const first = best.length ? state.first + best.from : state.epoch + spec.leadSlots;
  return { ...state, first, held: toBase64(concatBytes(...keys)), ringId: ringIdOf(toRing) };
}

export async function rebindClassChains(chains, fromRing, toRing) {
  const rebound = {};
  for (const cls of CLASSES) rebound[cls] = await rebindChain(chains[cls], CHAIN_SPECS[cls], fromRing, toRing);
  return rebound;
}

export function chainsStranded(chains, nowSeconds) {
  if (!chains || !Number.isFinite(nowSeconds)) return false;
  return CLASSES.some((cls) => {
    const state = chains[cls];
    if (!state) return false;
    const { epoch, first = epoch } = state;
    return slotAt(nowSeconds, CHAIN_SPECS[cls]) < first;
  });
}

export function trialOrder(chains, lastClass = 'd') {
  assertClass(lastClass);
  const order = [];
  for (const cls of [lastClass, ...TRIAL_CLASS_ORDER.filter(other => other !== lastClass)]) {
    const { graceSlots, aheadSlots } = CHAIN_SPECS[cls];
    const { epoch, first = epoch } = chains[cls];
    const lowest = Math.max(first, epoch - graceSlots);
    for (let slot = epoch + aheadSlots; slot >= lowest; slot--) order.push({ class: cls, slot });
  }
  return order;
}

export const SEALED_CHAIN_VERSION = 2;
export const HELD_DEAD = 0;
export const HELD_SEALED = 1;
export const HELD_LEGACY = 2;
export const HELD_ENTRY_BYTES = 49;
export const MESSAGE_KEY_DEAD = 'dead';
export const MESSAGE_KEY_UNVERIFIED = 'unverified';

const SEAL_LABEL = utf8Bytes(CHAIN_HKDF_LABELS.held);
const SEAL_IV = new Uint8Array(12);
const SEALED_BYTES = HELD_ENTRY_BYTES - 1;

export function heldTableSlots(spec = CHAIN_SPECS.w) {
  return spec.graceSlots + spec.leadSlots;
}

function deadEntry() {
  const entry = crypto.getRandomValues(new Uint8Array(HELD_ENTRY_BYTES));
  entry[0] = HELD_DEAD;
  return entry;
}

async function heldSealKey(deadlineKey, nonce, slot, usage) {
  const raw = await hkdf(deadlineKey, concatBytes(SEAL_LABEL, nonce, slotBytes(slot)));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);
}

function heldAad(state, cls) {
  return concatBytes(Uint8Array.of(state), utf8Bytes(cls));
}

async function sealHeld(messageKey, deadlineKey, nonce, slot, spec, state) {
  const key = await heldSealKey(deadlineKey, nonce, slot, 'encrypt');
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: SEAL_IV, additionalData: heldAad(state, spec.cls) }, key, messageKey));
  return concatBytes(Uint8Array.of(state), sealed);
}

async function openHeld(entry, deadlineKey, nonce, slot, spec) {
  try {
    const key = await heldSealKey(deadlineKey, nonce, slot, 'decrypt');
    const opened = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: SEAL_IV, additionalData: heldAad(entry[0], spec.cls) }, key, entry.subarray(1));
    return new Uint8Array(opened);
  } catch {
    return null;
  }
}

function slotBytes(slot) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(slot));
  return bytes;
}

function windowStart(epoch, spec) {
  return epoch - spec.graceSlots;
}

function rowsOf(state, spec) {
  const held = fromBase64(state.held);
  const rows = [];
  for (let index = 0; index < heldTableSlots(spec); index++) rows.push(held.slice(index * HELD_ENTRY_BYTES, (index + 1) * HELD_ENTRY_BYTES));
  return rows;
}

function sealedState({ epoch, cursor, nonce, rows }, spec) {
  const state = { v: SEALED_CHAIN_VERSION, epoch, first: windowStart(epoch, spec), cursor: cursor.slot, chainKey: toBase64(cursor.chainKey) };
  if (spec.periodSlots) state.periodKey = toBase64(cursor.periodKey);
  return { ...state, nonce: toBase64(nonce), held: toBase64(concatBytes(...rows)) };
}

function sealedCursorOf(state) {
  return {
    slot: state.cursor,
    chainKey: fromBase64(state.chainKey),
    periodKey: state.periodKey ? fromBase64(state.periodKey) : null,
  };
}

function firstLiveSlot(spec, effectiveSeconds) {
  return Math.floor(effectiveSeconds / spec.slotSeconds) - spec.graceSlots;
}

function slotExpired(slot, spec, effectiveSeconds) {
  return keyDeletionTime(slot, spec) <= effectiveSeconds;
}

export function isSealedChain(state, spec = CHAIN_SPECS.w) {
  if (!state || typeof state !== 'object' || state.v !== SEALED_CHAIN_VERSION) return false;
  if (!Number.isSafeInteger(state.epoch) || !Number.isSafeInteger(state.cursor) || state.first !== windowStart(state.epoch, spec)) return false;
  if (typeof state.held !== 'string' || typeof state.nonce !== 'string' || typeof state.chainKey !== 'string') return false;
  try {
    return fromBase64(state.held).length === heldTableSlots(spec) * HELD_ENTRY_BYTES && fromBase64(state.nonce).length === NONCE_BYTES;
  } catch {
    return false;
  }
}

export async function expireSealedChain(state, effectiveSeconds, spec = CHAIN_SPECS.w) {
  if (!Number.isFinite(effectiveSeconds)) throw new RangeError('chain: invalid time');
  const start = windowStart(state.epoch, spec);
  let changed = false;
  const rows = rowsOf(state, spec).map((row, index) => {
    if (row[0] === HELD_DEAD || !slotExpired(start + index, spec, effectiveSeconds)) return row;
    changed = true;
    return deadEntry();
  });
  let cursor = sealedCursorOf(state);
  const live = firstLiveSlot(spec, effectiveSeconds);
  if (cursor.slot < live) {
    cursor = await jumpCursor(cursor, live, spec);
    changed = true;
  }
  if (!changed) return state;
  return sealedState({ epoch: state.epoch, cursor, nonce: fromBase64(state.nonce), rows }, spec);
}

export function tombstoneSealedChain(state, effectiveSeconds, spec = CHAIN_SPECS.w) {
  if (!Number.isFinite(effectiveSeconds)) throw new RangeError('chain: invalid time');
  const start = windowStart(state.epoch, spec);
  const rows = rowsOf(state, spec).map((row, index) => {
    const dead = deadEntry();
    return row[0] === HELD_DEAD || !slotExpired(start + index, spec, effectiveSeconds) ? row : dead;
  });
  return sealedState({ epoch: state.epoch, cursor: sealedCursorOf(state), nonce: fromBase64(state.nonce), rows }, spec);
}

async function askAll(keys, cls, slots) {
  const answers = new Map();
  for (const slot of slots) answers.set(slot, await askDeadlineKey(keys, cls, slot));
  const ready = [...answers.values()].every((answer) => answer.status !== DEADLINE_NOT_NOW);
  return { answers, ready };
}

async function fillRows({ cursor, rows, start, from, end, answers, nonce, spec }) {
  if (cursor.slot < from) cursor = await jumpCursor(cursor, from, spec);
  while (cursor.slot < end) {
    const answer = answers.get(cursor.slot);
    const messageKey = await hkdf(cursor.chainKey, MESSAGE_LABEL);
    rows[cursor.slot - start] = answer?.status === DEADLINE_KEY
      ? await sealHeld(messageKey, answer.key, nonce, cursor.slot, spec, HELD_SEALED)
      : deadEntry();
    messageKey.fill(0);
    cursor = await stepCursor(cursor, spec);
  }
  return cursor;
}

function liveSlots(from, end, spec, effectiveSeconds) {
  const slots = [];
  for (let slot = from; slot < end; slot++) if (!slotExpired(slot, spec, effectiveSeconds)) slots.push(slot);
  return slots;
}

function graceStart(slot, spec) {
  return Math.max(windowStart(slot, spec), originSlot(spec));
}

async function seedSealedWindow(root32, toSlot, heldFrom, spec, keys, effectiveSeconds) {
  assertRoot(root32);
  assertSlot(toSlot, spec);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const start = windowStart(toSlot, spec);
  const end = toSlot + spec.leadSlots;
  const from = Math.max(heldFrom, firstLiveSlot(spec, effectiveSeconds));
  const { answers, ready } = await askAll(keys, spec.cls, liveSlots(from, end, spec, effectiveSeconds));
  if (!ready) throw new RingNotReadyError(null);
  const rows = Array.from({ length: heldTableSlots(spec) }, deadEntry);
  const seedCursor = await cursorAtSeed(root32, Math.min(from, toSlot), spec);
  const cursor = await fillRows({ cursor: seedCursor, rows, start, from, end, answers, nonce, spec });
  return sealedState({ epoch: toSlot, cursor, nonce, rows }, spec);
}

export async function seedSealedChain(root32, toSlot, spec, keys, effectiveSeconds) {
  return seedSealedWindow(root32, toSlot, toSlot, spec, keys, effectiveSeconds);
}

export async function advanceSealedChain(state, toSlot, spec, keys, effectiveSeconds) {
  if (!Number.isSafeInteger(toSlot)) throw new RangeError(`chain: invalid epoch ${toSlot}`);
  const expired = await expireSealedChain(state, effectiveSeconds, spec);
  if (toSlot <= expired.epoch) return expired;
  const start = windowStart(toSlot, spec);
  const end = toSlot + spec.leadSlots;
  const from = Math.max(expired.cursor, start);
  const { answers, ready } = await askAll(keys, spec.cls, liveSlots(from, end, spec, effectiveSeconds));
  if (!ready) throw new RingNotReadyError(expired);
  const oldStart = windowStart(expired.epoch, spec);
  const oldRows = rowsOf(expired, spec);
  const rows = Array.from({ length: heldTableSlots(spec) }, (_, index) => {
    const slot = start + index;
    return slot >= oldStart && slot < expired.cursor && slot - oldStart < oldRows.length ? oldRows[slot - oldStart] : deadEntry();
  });
  const nonce = fromBase64(expired.nonce);
  const cursor = await fillRows({ cursor: sealedCursorOf(expired), rows, start, from, end, answers, nonce, spec });
  return sealedState({ epoch: toSlot, cursor, nonce, rows }, spec);
}

export async function sealedMessageKey(state, slot, spec, keys) {
  const index = slot - windowStart(state.epoch, spec);
  if (!Number.isSafeInteger(slot) || index < 0 || index >= heldTableSlots(spec)) return { status: MESSAGE_KEY_DEAD };
  const entry = rowsOf(state, spec)[index];
  if (entry[0] !== HELD_SEALED && entry[0] !== HELD_LEGACY) return { status: MESSAGE_KEY_DEAD };
  const answer = await askDeadlineKey(keys, spec.cls, slot);
  if (answer.status !== DEADLINE_KEY) return { status: answer.status };
  const key = await openHeld(entry, answer.key, fromBase64(state.nonce), slot, spec);
  if (!key) return { status: DEADLINE_GONE };
  return { status: DEADLINE_KEY, key, unverified: entry[0] === HELD_LEGACY };
}

export async function sealedSendKey(state, slot, spec, keys) {
  const result = await sealedMessageKey(state, slot, spec, keys);
  if (result.status !== DEADLINE_KEY || !result.unverified) return result;
  result.key.fill(0);
  return { status: MESSAGE_KEY_UNVERIFIED };
}

async function seedSealedClasses(root32, atSeconds, keys, effectiveSeconds, heldFromOf) {
  assertRoot(root32);
  const chains = {};
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const classRoot = await hkdf(root32, utf8Bytes(CLASS_LABEL_PREFIX + cls));
    const slot = slotAt(atSeconds, spec);
    try {
      const seeded = await seedSealedWindow(classRoot, slot, heldFromOf(slot, spec), spec, keys, effectiveSeconds);
      chains[cls] = await advanceSealedChain(seeded, slotAt(effectiveSeconds, spec), spec, keys, effectiveSeconds);
    } catch (error) {
      if (error?.code === RING_NOT_READY) throw new RingNotReadyError(null);
      throw error;
    }
  }
  return chains;
}

export async function seedSealedClassChains(root32, atSeconds, keys, effectiveSeconds = atSeconds) {
  return seedSealedClasses(root32, atSeconds, keys, effectiveSeconds, (slot) => slot);
}

export async function seedSealedReceiveChains(root32, atSeconds, keys, effectiveSeconds = atSeconds) {
  return seedSealedClasses(root32, atSeconds, keys, effectiveSeconds, graceStart);
}

export async function advanceSealedClassChains(chains, effectiveSeconds, keys) {
  const expired = {};
  for (const cls of CLASSES) expired[cls] = await expireSealedChain(chains[cls], effectiveSeconds, CHAIN_SPECS[cls]);
  const advanced = {};
  for (const cls of CLASSES) {
    try {
      advanced[cls] = await advanceSealedChain(expired[cls], slotAt(effectiveSeconds, CHAIN_SPECS[cls]), CHAIN_SPECS[cls], keys, effectiveSeconds);
    } catch (error) {
      if (error?.code === RING_NOT_READY) throw new RingNotReadyError(expired);
      throw error;
    }
  }
  const moved = CLASSES.some((cls) => advanced[cls] !== chains[cls]);
  return moved ? { chains: advanced, moved } : { chains, moved };
}

function legacyCandidates(state, spec) {
  if (state.pastKeys) {
    const candidates = new Map(state.pastKeys.map((past) => [past.epoch, { key: fromBase64(past.key), held: HELD_SEALED }]));
    return { candidates, cursor: { slot: state.epoch, chainKey: fromBase64(state.chainKey), periodKey: state.periodKey ? fromBase64(state.periodKey) : null } };
  }
  return { candidates: null, cursor: cursorOf(state, spec) };
}

async function unmaskLegacy(state, spec, oldRing) {
  const candidates = new Map();
  if ((state.ringId ?? null) !== ringIdOf(oldRing)) return candidates;
  const held = fromBase64(state.held);
  const nonce = fromBase64(state.nonce);
  for (let index = 0; index < held.length / KEY_BYTES; index++) {
    const slot = state.first + index;
    const stored = held.slice(index * KEY_BYTES, (index + 1) * KEY_BYTES);
    if (!oldRing) {
      candidates.set(slot, { key: stored, held: HELD_SEALED });
      continue;
    }
    const opened = await unmaskHeld(stored, slot, spec, oldRing, nonce);
    if (opened) candidates.set(slot, { key: opened, held: HELD_LEGACY });
  }
  return candidates;
}

export async function convertLegacyChain(state, spec, oldRing, keys, effectiveSeconds) {
  if (state.v === SEALED_CHAIN_VERSION) return state;
  const legacy = legacyCandidates(state, spec);
  const candidates = legacy.candidates ?? await unmaskLegacy(state, spec, oldRing);
  const start = windowStart(state.epoch, spec);
  const end = state.epoch + spec.leadSlots;
  const from = Math.max(legacy.cursor.slot, start);
  const kept = [...candidates.keys()].filter((slot) => slot >= start && slot < from && !slotExpired(slot, spec, effectiveSeconds));
  const { answers, ready } = await askAll(keys, spec.cls, [...kept, ...liveSlots(from, end, spec, effectiveSeconds)]);
  if (!ready) throw new RingNotReadyError(null);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const rows = Array.from({ length: heldTableSlots(spec) }, deadEntry);
  for (const slot of kept) {
    const answer = answers.get(slot);
    if (answer.status !== DEADLINE_KEY) continue;
    const { key, held } = candidates.get(slot);
    rows[slot - start] = await sealHeld(key, answer.key, nonce, slot, spec, held);
  }
  const cursor = await fillRows({ cursor: legacy.cursor, rows, start, from, end, answers, nonce, spec });
  return expireSealedChain(sealedState({ epoch: state.epoch, cursor, nonce, rows }, spec), effectiveSeconds, spec);
}

export async function convertLegacyClassChains(chains, oldRing, keys, effectiveSeconds) {
  const converted = {};
  for (const cls of CLASSES) converted[cls] = await convertLegacyChain(chains[cls], CHAIN_SPECS[cls], oldRing, keys, effectiveSeconds);
  return converted;
}

export async function rebindSealedChain(state, spec, fromKeys, toKeys) {
  const start = windowStart(state.epoch, spec);
  const rows = rowsOf(state, spec);
  const nonce = fromBase64(state.nonce);
  const live = rows.map((row, index) => ({ row, slot: start + index })).filter(({ row }) => row[0] === HELD_SEALED || row[0] === HELD_LEGACY);
  const answers = [];
  for (const { slot } of live) answers.push({ from: await askDeadlineKey(fromKeys, spec.cls, slot), to: await askDeadlineKey(toKeys, spec.cls, slot) });
  if (answers.some(({ from, to }) => from.status === DEADLINE_NOT_NOW || to.status === DEADLINE_NOT_NOW)) throw new RingNotReadyError(null);
  for (const [index, { row, slot }] of live.entries()) {
    const { from, to } = answers[index];
    const opened = from.status === DEADLINE_KEY ? await openHeld(row, from.key, nonce, slot, spec) : null;
    rows[slot - start] = opened && to.status === DEADLINE_KEY ? await sealHeld(opened, to.key, nonce, slot, spec, row[0]) : deadEntry();
  }
  return { ...state, held: toBase64(concatBytes(...rows)) };
}

export async function rebindSealedClassChains(chains, fromKeys, toKeys) {
  const rebound = {};
  for (const cls of CLASSES) rebound[cls] = await rebindSealedChain(chains[cls], CHAIN_SPECS[cls], fromKeys, toKeys);
  return rebound;
}

export function pendingSeedOverdue(atSeconds, nowSeconds, limitSeconds) {
  if (![atSeconds, nowSeconds, limitSeconds].every(Number.isFinite) || limitSeconds <= 0) throw new RangeError('chain: invalid pending seed time');
  return nowSeconds - atSeconds >= limitSeconds;
}

export const CHAIN_FORMAT = 'CHAIN_FORMAT';

export class ChainFormatError extends Error {
  constructor() {
    super('chain: the keys are held in another format');
    this.code = CHAIN_FORMAT;
  }
}

export function chainsAreSealed(chains) {
  const sealed = CLASSES.map((cls) => isSealedChain(chains?.[cls], CHAIN_SPECS[cls]));
  if (sealed.every(Boolean)) return true;
  if (!sealed.some(Boolean)) return false;
  throw new ChainFormatError();
}

export function assertChainMode(chains, sealed) {
  if (chainsAreSealed(chains) !== sealed) throw new ChainFormatError();
}

export function chainMode({ ring = null, keys = null } = {}) {
  if (ring && keys) throw new TypeError('chain: give a ring or deadline keys, not both');
  return keys !== null;
}

export async function unsealChain(state, spec, keys, { legacy = false } = {}) {
  const start = windowStart(state.epoch, spec);
  if (state.cursor !== state.epoch + spec.leadSlots) throw new RangeError('chain: advance the chain before unsealing it');
  const rows = rowsOf(state, spec);
  const opens = (row) => row[0] === HELD_SEALED || (legacy && row[0] === HELD_LEGACY);
  const slots = rows.flatMap((row, index) => (opens(row) ? [start + index] : []));
  const { answers, ready } = await askAll(keys, spec.cls, slots);
  if (!ready) throw new RingNotReadyError(null);
  const nonce = fromBase64(state.nonce);
  const opened = [];
  for (const [index, row] of rows.entries()) {
    const answer = answers.get(start + index);
    opened.push(opens(row) && answer.status === DEADLINE_KEY ? await openHeld(row, answer.key, nonce, start + index, spec) : null);
  }
  let best = { from: 0, length: 0 };
  for (let from = 0; from < opened.length;) {
    if (!opened[from]) { from++; continue; }
    let to = from;
    while (to < opened.length && opened[to]) to++;
    if (to - from >= best.length) best = { from, length: to - from };
    from = to;
  }
  const held = concatBytes(...opened.slice(best.from, best.from + best.length));
  const first = best.length ? start + best.from : state.epoch + spec.leadSlots;
  const raw = { epoch: state.epoch, chainKey: state.chainKey };
  if (spec.periodSlots) raw.periodKey = state.periodKey;
  return { ...raw, first, held: toBase64(held), nonce: state.nonce, ringId: null };
}

export async function unsealClassChains(chains, keys, options = {}) {
  const raw = {};
  for (const cls of CLASSES) raw[cls] = await unsealChain(chains[cls], CHAIN_SPECS[cls], keys, options);
  return raw;
}
