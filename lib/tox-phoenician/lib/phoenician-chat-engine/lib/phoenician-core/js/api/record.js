import {
  importExchangePrivateKeyV6, importExchangePublicKeyV6, sha384Bytes, HANDSHAKE_TAG_BYTES_V6, KEM_KEY_HASH_BYTES_V6,
} from '../lib/crypto.js';
import {
  isValidKem1024PublicKey, kem1024PublicKey, KEM_1024_CIPHERTEXT_BYTES, KEM_SEED_BYTES, KEM_SHARED_SECRET_BYTES,
} from '../lib/kem.js';
import { CHAIN_SPECS, CLASSES, chainsAreSealed, FS_EPOCH_SECONDS, FS_ORIGIN_EPOCH, slotAt } from '../lib/chain.js';
import { decodeHandshakePayload } from '../lib/keyExchange.js';
import { equalBytes, fromBase64 } from '../lib/bytes.js';
import { CONTACT_FORMAT, handshakeState, HANDSHAKE_STATES, needsContactIdentity } from '../core/contact.js';
import { fail, PhoenicianError } from './errors.js';
import { HISTORY_ENTRY_BYTES } from './keyHistory.js';

const CHAIN_KEY_BYTES = 32;
const PUBLIC_KEY_PARTS = Object.freeze(['kty', 'crv', 'x', 'y']);

const FIELD_BYTES = Object.freeze({
  myKemSeed: KEM_SEED_BYTES,
  theirKemKeyHash: KEM_KEY_HASH_BYTES_V6,
  myKemCiphertext: KEM_1024_CIPHERTEXT_BYTES,
  myReplyTag: HANDSHAKE_TAG_BYTES_V6,
  myConfirmTag: HANDSHAKE_TAG_BYTES_V6,
  myKemSecret: KEM_SHARED_SECRET_BYTES,
  theirKemSecret: KEM_SHARED_SECRET_BYTES,
  theirKemCiphertextHash: KEM_KEY_HASH_BYTES_V6,
  theirReplyTag: HANDSHAKE_TAG_BYTES_V6,
  expectedConfirmTag: HANDSHAKE_TAG_BYTES_V6,
});

const HANDSHAKE_FIELDS = Object.freeze(['myPrivateKey', 'theirPublicKey', 'fsSend', 'fsReceive', ...Object.keys(FIELD_BYTES)]);

const FIELDS_HELD_IN = Object.freeze({
  [HANDSHAKE_STATES.NEW]: ['myPrivateKey', 'myKemSeed'],
  [HANDSHAKE_STATES.AWAITING_OFFER]: ['myPrivateKey', 'myKemSeed', 'theirKemSecret', 'theirKemCiphertextHash', 'theirReplyTag'],
  [HANDSHAKE_STATES.OFFERED]: ['myPrivateKey', 'myKemSeed', 'theirPublicKey', 'theirKemKeyHash', 'myKemCiphertext', 'myReplyTag', 'myKemSecret'],
  [HANDSHAKE_STATES.COMPLETE]: [
    'theirPublicKey', 'theirKemKeyHash', 'myKemCiphertext', 'theirKemCiphertextHash', 'myConfirmTag', 'expectedConfirmTag', 'fsSend', 'fsReceive',
  ],
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isHeld = (value) => value !== null && value !== undefined;

function check(condition) {
  if (!condition) fail('BAD_RECORD');
}

function checkedBytes(text, length) {
  check(typeof text === 'string');
  const bytes = fromBase64(text);
  check(length === undefined || bytes.length === length);
  return bytes;
}

function checkFormat({ format, myPublicKey }) {
  if (format === CONTACT_FORMAT) return;
  if (typeof format === 'number' && format > CONTACT_FORMAT) fail('NEWER_VERSION');
  const isOlder = format === undefined ? isObject(myPublicKey) : Number.isInteger(format);
  fail(isOlder ? 'OLDER_VERSION' : 'BAD_RECORD');
}

function isLockedToDevice(chains) {
  return isObject(chains) && (chainsAreSealed(chains) || CLASSES.some((cls) => isHeld(chains[cls]?.ringId)));
}

function checkNotLockedToDevice(record) {
  if (isHeld(record.pendingSeed) || isLockedToDevice(record.fsSend) || isLockedToDevice(record.fsReceive)) fail('OTHER_DEVICE');
}

async function withFaultsApart(cryptoCall) {
  try {
    return await cryptoCall();
  } catch (error) {
    return fail(error?.name === 'DataError' ? 'BAD_RECORD' : 'INTERNAL');
  }
}

function checkKeyParts(key, parts) {
  check(isObject(key) && parts.every((part) => typeof key[part] === 'string'));
}

async function checkPublicKey(key) {
  checkKeyParts(key, PUBLIC_KEY_PARTS);
  await withFaultsApart(() => importExchangePublicKeyV6(key));
}

async function checkPrivateKeys(record, kemKey) {
  checkKeyParts(record.myPrivateKey, [...PUBLIC_KEY_PARTS, 'd']);
  check(PUBLIC_KEY_PARTS.every((part) => record.myPrivateKey[part] === record.myPublicKey[part]));
  await withFaultsApart(() => importExchangePrivateKeyV6(record.myPrivateKey));
  check(equalBytes(kem1024PublicKey(checkedBytes(record.myKemSeed, KEM_SEED_BYTES)), kemKey));
}

async function checkOwnKeys(record) {
  await checkPublicKey(record.myPublicKey);
  const kemKey = checkedBytes(record.myKemPublicKey);
  check(isValidKem1024PublicKey(kemKey));
  check(equalBytes(await withFaultsApart(() => sha384Bytes(kemKey)), checkedBytes(record.myKemKeyHash, KEM_KEY_HASH_BYTES_V6)));
  if (isHeld(record.myPrivateKey)) await checkPrivateKeys(record, kemKey);
}

function checkChain(chain, spec) {
  check(isObject(chain));
  check(Number.isSafeInteger(chain.epoch) && chain.epoch >= slotAt(FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS, spec));
  checkedBytes(chain.chainKey, CHAIN_KEY_BYTES);
  if (spec.periodSlots) checkedBytes(chain.periodKey, CHAIN_KEY_BYTES);
  checkedBytes(chain.nonce);
  const heldKeys = checkedBytes(chain.held).length / CHAIN_KEY_BYTES;
  check(chain.first <= chain.epoch && chain.first + heldKeys === chain.epoch + spec.leadSlots);
}

function checkChains(chains) {
  for (const cls of CLASSES) checkChain(chains[cls], CHAIN_SPECS[cls]);
}

async function checkHandshakeFields(record) {
  const state = handshakeState(record);
  check(HANDSHAKE_FIELDS.every((field) => isHeld(record[field]) === FIELDS_HELD_IN[state].includes(field)));
  for (const [field, length] of Object.entries(FIELD_BYTES)) if (isHeld(record[field])) checkedBytes(record[field], length);
  if (isHeld(record.theirPublicKey)) await checkPublicKey(record.theirPublicKey);
  if (state !== HANDSHAKE_STATES.COMPLETE) return;
  checkChains(record.fsSend);
  checkChains(record.fsReceive);
}

async function checkReplacedPeer(replaced) {
  if (!isHeld(replaced)) return;
  check(isObject(replaced) && 'publicKey' in replaced && 'kemKeyHash' in replaced);
  if (isHeld(replaced.publicKey)) await checkPublicKey(replaced.publicKey);
  if (isHeld(replaced.kemKeyHash)) checkedBytes(replaced.kemKeyHash, KEM_KEY_HASH_BYTES_V6);
}

function checkReplayCache(entries) {
  check(Array.isArray(entries));
  check(entries.every((entry) => typeof entry?.key === 'string' && Number.isFinite(entry.ts)));
}

function checkKeyHistory(packed) {
  if (isHeld(packed)) check(checkedBytes(packed).length % HISTORY_ENTRY_BYTES === 0);
}

async function checkFields(record) {
  if (needsContactIdentity(record)) {
    checkKeyHistory(record.replacedPeerKeys);
    return;
  }
  checkNotLockedToDevice(record);
  await checkOwnKeys(record);
  await checkHandshakeFields(record);
  await checkReplacedPeer(record.regeneratedFrom);
  if (isHeld(record.pendingTheirOffer)) check(pendingOffer(record) !== null);
  checkReplayCache(record.replayCache);
  check(CLASSES.includes(record.lastClassIn));
  checkKeyHistory(record.replacedPeerKeys);
}

export function pendingOffer({ pendingTheirOffer: pending }) {
  if (!isHeld(pending)) return null;
  return decodeHandshakePayload(pending.startsWith('{') ? pending : fromBase64(pending)).offer;
}

function copyOf(savedRecord) {
  try {
    return structuredClone(savedRecord);
  } catch {
    return fail('BAD_RECORD');
  }
}

export async function readRecord(savedRecord) {
  const record = copyOf(savedRecord);
  check(isObject(record) && typeof record.id === 'string' && record.id !== '');
  checkFormat(record);
  if (record.replayCache === undefined) record.replayCache = [];
  try {
    await checkFields(record);
  } catch (error) {
    if (error instanceof PhoenicianError) throw error;
    fail('BAD_RECORD');
  }
  return record;
}
