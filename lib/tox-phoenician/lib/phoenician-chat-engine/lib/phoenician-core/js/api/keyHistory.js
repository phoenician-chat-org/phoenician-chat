import { rawFromPublicJwkV6, sha256Bytes, sha384Bytes } from '../lib/crypto.js';
import { concatBytes, equalBytes, fromBase64, toBase64, toHex } from '../lib/bytes.js';

const REPLACED_BY = Object.freeze({ OWN_NEW_KEY: 0, ACCEPTED_CHANGE: 1, REJECTED_CHANGE: 2 });

export const HISTORY_MATCH = Object.freeze({ REPLACED: 'replaced', REJECTED: 'rejected' });

const MAX_ENTRIES = 8;
const HASH_BYTES = 8;
const CHANGE_ID_BYTES = 16;

export const HISTORY_ENTRY_BYTES = 1 + 2 * HASH_BYTES;

const isRejected = (entry) => entry.by === REPLACED_BY.REJECTED_CHANGE;
const sameKey = (a, b) => equalBytes(a.ec, b.ec) && equalBytes(a.kem, b.kem);
const sharesKeyPart = (a, b) => equalBytes(a.ec, b.ec) || equalBytes(a.kem, b.kem);
const shortHash = async (bytes) => (await sha256Bytes(bytes)).slice(0, HASH_BYTES);

function readEntries(record) {
  if (!record.replacedPeerKeys) return [];
  const packed = fromBase64(record.replacedPeerKeys);
  const entries = [];
  for (let at = 0; at < packed.length; at += HISTORY_ENTRY_BYTES) {
    const ecEnd = at + 1 + HASH_BYTES;
    entries.push({ by: packed[at], ec: packed.slice(at + 1, ecEnd), kem: packed.slice(ecEnd, at + HISTORY_ENTRY_BYTES) });
  }
  return entries;
}

function packEntries(entries) {
  if (entries.length === 0) return null;
  return toBase64(concatBytes(...entries.flatMap(({ by, ec, kem }) => [Uint8Array.of(by), ec, kem])));
}

async function heldKey(record) {
  if (!record.theirPublicKey) return null;
  return { ec: await shortHash(rawFromPublicJwkV6(record.theirPublicKey)), kem: await shortHash(fromBase64(record.theirKemKeyHash)) };
}

async function offeredKey(offer) {
  return { ec: await shortHash(rawFromPublicJwkV6(offer.publicKey)), kem: await shortHash(await sha384Bytes(offer.kemPublicKey)) };
}

function withRoomForOne(entries) {
  if (entries.length < MAX_ENTRIES) return entries;
  const oldestRejected = entries.findIndex(isRejected);
  return entries.toSpliced(Math.max(oldestRejected, 0), 1);
}

function withKey(entries, by, key) {
  if (key === null || entries.some((entry) => isRejected(entry) === isRejected({ by }) && sameKey(entry, key))) return entries;
  return [...withRoomForOne(entries), { by, ...key }];
}

export async function historyAfterAccept(record) {
  return packEntries(withKey(readEntries(record), REPLACED_BY.ACCEPTED_CHANGE, await heldKey(record)));
}

export async function historyAfterReject(record, offer) {
  return packEntries(withKey(readEntries(record), REPLACED_BY.REJECTED_CHANGE, await offeredKey(offer)));
}

export async function historyAfterNewKeys(record) {
  const withoutRejected = readEntries(record).filter((entry) => !isRejected(entry));
  return packEntries(withKey(withoutRejected, REPLACED_BY.OWN_NEW_KEY, await heldKey(record)));
}

export async function historyMatch(record, offer) {
  const offered = await offeredKey(offer);
  const held = await heldKey(record);
  if (held !== null && sameKey(held, offered)) return null;
  const entries = readEntries(record);
  if (entries.some((entry) => isRejected(entry) && sameKey(entry, offered))) return HISTORY_MATCH.REJECTED;
  return entries.some((entry) => !isRejected(entry) && sharesKeyPart(entry, offered)) ? HISTORY_MATCH.REPLACED : null;
}

export async function changeIdOf(offer) {
  const digest = await sha256Bytes(concatBytes(rawFromPublicJwkV6(offer.publicKey), offer.kemPublicKey));
  return toHex(digest.slice(0, CHANGE_ID_BYTES));
}
