import {
  CHAIN_SPECS, CLASSES, HELD_ENTRY_BYTES, SEALED_CHAIN_VERSION, convertLegacyChain, heldTableSlots, isSealedChain, keyDeletionTime,
} from '../../lib/phoenician-core/js/lib/chain.js';
import { concatBytes, equalBytes, fromBase64, toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { RING_ID_BYTES } from '../../lib/phoenician-core/js/lib/ring.js';

export const ROOM_CHAIN_FLAGS = Object.freeze({ absent: 0, sealed: 1, carried: 2 });
export const ROOM_ROW_MASKED = 3;
export const CARRIED_SEED = Object.freeze({ carried: true });
export const CARRIED_DIRECTIONS = Object.freeze(['fsSend', 'fsReceive']);

const KEY_BYTES = 32;
const NONCE_BYTES = 16;
const ROW_RING_ID_AT = 1 + KEY_BYTES;

export const isCarriedContact = (contact) => contact?.pendingSeed?.carried === true;

export class CarriedChainError extends Error {
  constructor(detail) {
    super(`carried chain: ${detail}`);
    this.name = 'CarriedChainError';
    this.code = 'ROOM_BAD_CHAIN';
  }
}

function exactBytes(value, length, what) {
  let bytes;
  try {
    bytes = fromBase64(value);
  } catch {
    throw new CarriedChainError(what);
  }
  if (bytes.length !== length) throw new CarriedChainError(what);
  return bytes;
}

function maskedKeysOf(chain, ring) {
  if (!ring || chain.ringId !== ring.id || typeof chain.held !== 'string') return new Uint8Array(0);
  const held = fromBase64(chain.held);
  if (held.length % KEY_BYTES !== 0 || !Number.isSafeInteger(chain.first)) throw new CarriedChainError('held keys');
  return held;
}

function carriedChain(chain, cls, ring, effectiveSeconds) {
  const spec = CHAIN_SPECS[cls];
  if (isSealedChain(chain, spec)) return { flag: ROOM_CHAIN_FLAGS.sealed, chain };
  if (!chain || typeof chain !== 'object' || !Number.isSafeInteger(chain.epoch)) throw new CarriedChainError(cls);
  const pastShape = Array.isArray(chain.pastKeys);
  exactBytes(chain.chainKey, KEY_BYTES, 'chain key');
  if (spec.periodSlots) exactBytes(chain.periodKey, KEY_BYTES, 'period key');
  const nonce = pastShape ? new Uint8Array(NONCE_BYTES) : exactBytes(chain.nonce, NONCE_BYTES, 'nonce');
  const masked = pastShape ? new Uint8Array(0) : maskedKeysOf(chain, ring);
  const start = chain.epoch - spec.graceSlots;
  const rows = new Uint8Array(heldTableSlots(spec) * HELD_ENTRY_BYTES);
  const ringId = masked.length > 0 ? fromBase64(ring.id) : null;
  for (let i = 0; i < masked.length / KEY_BYTES; i += 1) {
    const slot = chain.first + i;
    const index = slot - start;
    if (index < 0 || index >= heldTableSlots(spec) || keyDeletionTime(slot, spec) <= effectiveSeconds) continue;
    rows[index * HELD_ENTRY_BYTES] = ROOM_ROW_MASKED;
    rows.set(masked.subarray(i * KEY_BYTES, (i + 1) * KEY_BYTES), index * HELD_ENTRY_BYTES + 1);
    rows.set(ringId, index * HELD_ENTRY_BYTES + ROW_RING_ID_AT);
  }
  const carried = {
    v: SEALED_CHAIN_VERSION,
    epoch: chain.epoch,
    first: start,
    cursor: pastShape ? chain.epoch : chain.epoch + spec.leadSlots,
    chainKey: chain.chainKey,
  };
  if (spec.periodSlots) carried.periodKey = chain.periodKey;
  return { flag: ROOM_CHAIN_FLAGS.carried, chain: { ...carried, nonce: toBase64(nonce), held: toBase64(rows) } };
}

export function carriedClassChains(chains, ring, effectiveSeconds) {
  if (!chains || typeof chains !== 'object') throw new CarriedChainError('chains');
  return Object.fromEntries(CLASSES.map((cls) => [cls, carriedChain(chains[cls], cls, ring, effectiveSeconds)]));
}

export const allSealed = (sets) => CARRIED_DIRECTIONS.every((d) => CLASSES.every((cls) => sets[d][cls].flag === ROOM_CHAIN_FLAGS.sealed));

const rowRingId = (held, index) => held.subarray(index * HELD_ENTRY_BYTES + ROW_RING_ID_AT, index * HELD_ENTRY_BYTES + ROW_RING_ID_AT + RING_ID_BYTES);
const isMaskedRow = (held, index) => held[index * HELD_ENTRY_BYTES] === ROOM_ROW_MASKED;

function maskingRing(held, table, rings) {
  if (!isMaskedRow(held, table - 1)) return null;
  const id = rowRingId(held, table - 1);
  return rings.find((ring) => equalBytes(fromBase64(ring.id), id)) ?? null;
}

function legacyOf(chain, spec, rings) {
  const raw = { epoch: chain.epoch, chainKey: chain.chainKey };
  if (spec.periodSlots) raw.periodKey = chain.periodKey;
  if (chain.cursor === chain.epoch) return { legacy: { ...raw, pastKeys: [] }, ring: null };
  if (chain.cursor !== chain.epoch + spec.leadSlots) throw new CarriedChainError('cursor');
  const held = fromBase64(chain.held);
  const table = heldTableSlots(spec);
  const ring = maskingRing(held, table, rings);
  const id = ring ? fromBase64(ring.id) : null;
  let from = table;
  while (ring && from > 0 && isMaskedRow(held, from - 1) && equalBytes(rowRingId(held, from - 1), id)) from -= 1;
  const keys = [];
  for (let index = from; index < table; index += 1) keys.push(held.subarray(index * HELD_ENTRY_BYTES + 1, index * HELD_ENTRY_BYTES + 1 + KEY_BYTES));
  return {
    legacy: {
      ...raw, first: chain.first + from, held: toBase64(concatBytes(...keys)), nonce: chain.nonce, ringId: ring ? ring.id : null,
    },
    ring,
  };
}

export async function convertCarriedChains(sets, {
  ring = null, rings = ring ? [ring] : [], keys, effectiveSeconds,
}) {
  const out = {};
  for (const direction of CARRIED_DIRECTIONS) {
    out[direction] = {};
    for (const cls of CLASSES) {
      const { flag, chain } = sets[direction][cls];
      const spec = CHAIN_SPECS[cls];
      if (flag === ROOM_CHAIN_FLAGS.sealed) out[direction][cls] = chain;
      else if (flag === ROOM_CHAIN_FLAGS.carried) {
        const { legacy, ring: masking } = legacyOf(chain, spec, rings);
        out[direction][cls] = await convertLegacyChain(legacy, spec, masking, keys, effectiveSeconds);
      }
      else throw new CarriedChainError(`no ${cls} chain`);
    }
  }
  return out;
}
