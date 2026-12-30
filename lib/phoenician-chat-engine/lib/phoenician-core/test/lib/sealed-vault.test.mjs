import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sealVaultFile, openVaultFile, readVaultHeader, maskKey, deadlineMaskKey, remaskKey, VaultError, VAULT_NONCE_BYTES,
} from '../../js/lib/vault.js';
import { createRing, tendRing } from '../../js/lib/ring.js';
import { CHAIN_SPECS, CLASSES, FS_EPOCH_SECONDS, FS_ORIGIN_EPOCH, slotAt } from '../../js/lib/chain.js';
import {
  RING_NOT_READY, DEADLINE_KEY, DEADLINE_NOT_NOW, DEADLINE_GONE, DEADLINE_EXPIRED,
} from '../../js/lib/deadline.js';
import { generateHistoryKey } from '../../js/lib/crypto.js';
import { generateMediaKey } from '../../js/core/media.js';
import { equalBytes, fromBase64 } from '../../js/lib/bytes.js';
import { fakeDeadlineKeys } from '../helpers/deadlineKeys.mjs';

const u16 = (n) => [(n >> 8) & 0xff, n & 0xff];
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

function jpeg({ width = 64, height = 48 } = {}) {
  const app0 = [0xff, 0xe0, ...u16(16), ...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
  const sof = [0xff, 0xc0, ...u16(17), 8, ...u16(height), ...u16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  const sos = [0xff, 0xda, ...u16(12), 3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof, ...sos, 0x12, 0xff, 0x00, 0x34, 0xff, 0xd9]);
}

const NOW_SECONDS = FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS + 20 * 86400 + 7 * 3600 + 1234;
const NOW_MS = NOW_SECONDS * 1000;
const KEY_SLOT_LENGTH_AT = 51;
const LIFETIME = { h: 3600, d: 86400, w: 604800 };
const historyKey = generateHistoryKey();
const vaultCode = (c) => (error) => error instanceof VaultError && error.code === c;
const notNow = (error) => error?.code === RING_NOT_READY;
const nonce = () => crypto.getRandomValues(new Uint8Array(VAULT_NONCE_BYTES));

function device() {
  const keys = fakeDeadlineKeys({ nowSeconds: NOW_SECONDS });
  keys.makeAround(NOW_SECONDS);
  return keys;
}

function place(cls) {
  return { cls, slot: slotAt(NOW_SECONDS, CHAIN_SPECS[cls]), expiresAt: NOW_SECONDS + LIFETIME[cls] };
}

const sealUnder = (keys, cls, bytes = jpeg()) => sealVaultFile({
  historyKey, keys: keys.keys, mime: 'image/jpeg', bytes, ...place(cls),
});
const openUnder = (keys, file) => openVaultFile({ historyKey, keys: keys.keys, file, now: NOW_MS });

test('a key masked under a deadline key unmasks to itself, bound to its nonce and slot', async () => {
  const keys = device();
  for (const cls of CLASSES) {
    const { slot } = place(cls);
    const key = generateMediaKey();
    const n = nonce();
    const masked = await deadlineMaskKey(keys.keys, cls, slot, n, key);
    assert.equal(masked.status, DEADLINE_KEY);
    assert.ok(!equalBytes(masked.key, key));
    const back = await deadlineMaskKey(keys.keys, cls, slot, n, masked.key);
    assert.ok(equalBytes(back.key, key));
    const otherNonce = await deadlineMaskKey(keys.keys, cls, slot, nonce(), masked.key);
    assert.ok(!equalBytes(otherNonce.key, key));
  }
  const sameKey = new Uint8Array(32).fill(7);
  const always = async () => ({ status: DEADLINE_KEY, key: sameKey.slice() });
  const key = generateMediaKey();
  const n = nonce();
  const one = await deadlineMaskKey(always, 'h', 100, n, key);
  const two = await deadlineMaskKey(always, 'h', 101, n, key);
  assert.ok(!equalBytes(one.key, two.key));
});

test('deadline masking gives every answer but a key without a key', async () => {
  const key = generateMediaKey();
  for (const status of [DEADLINE_NOT_NOW, DEADLINE_GONE, DEADLINE_EXPIRED]) {
    const result = await deadlineMaskKey(async () => ({ status }), 'd', 5, nonce(), key);
    assert.deepEqual(result, { status });
  }
  const thrown = await deadlineMaskKey(async () => { throw new Error('keystore'); }, 'd', 5, nonce(), key);
  assert.deepEqual(thrown, { status: DEADLINE_NOT_NOW });
  await assert.rejects(deadlineMaskKey(async () => ({ status: DEADLINE_KEY, key: new Uint8Array(32) }), 'd', 5, nonce(), new Uint8Array(16)), TypeError);
});

test('an expiring sealed file round-trips per class under deadline keys, in the same format', async () => {
  const keys = device();
  const ring = tendRing(createRing(), NOW_SECONDS).ring;
  for (const cls of CLASSES) {
    const bytes = jpeg({ width: 100 + cls.charCodeAt(0) });
    const file = await sealUnder(keys, cls, bytes);
    const opened = await openUnder(keys, file);
    assert.ok(equalBytes(opened.bytes, bytes));
    assert.equal(opened.cls, cls);
    assert.equal(opened.expiresAt, place(cls).expiresAt);
    const ringed = await sealVaultFile({ historyKey, ring, mime: 'image/jpeg', bytes, ...place(cls) });
    assert.deepEqual(file.subarray(KEY_SLOT_LENGTH_AT, KEY_SLOT_LENGTH_AT + 2), ringed.subarray(KEY_SLOT_LENGTH_AT, KEY_SLOT_LENGTH_AT + 2));
    assert.deepEqual(readVaultHeader(file), { ...readVaultHeader(ringed), fileId: readVaultHeader(file).fileId });
  }
  const plain = await sealVaultFile({ historyKey, keys: keys.keys, mime: 'image/jpeg', bytes: jpeg() });
  assert.equal((await openUnder(keys, plain)).cls, null);
});

test('"not now" refuses the seal and the open with RING_NOT_READY, and the file opens later', async () => {
  const keys = device();
  const { slot } = place('h');
  keys.block('h', slot);
  await assert.rejects(sealUnder(keys, 'h'), notNow);
  keys.unblock();
  const file = await sealUnder(keys, 'h');
  keys.block('h', slot);
  await assert.rejects(openUnder(keys, file), notNow);
  keys.unblock();
  assert.equal((await openUnder(keys, file)).cls, 'h');
});

test('a gone or expired deadline key refuses as expired, on seal and on open', async () => {
  const keys = device();
  const { slot } = place('d');
  const file = await sealUnder(keys, 'd');
  keys.lose('d', slot);
  await assert.rejects(openUnder(keys, file), vaultCode('EXPIRED'));
  await assert.rejects(sealUnder(keys, 'd'), vaultCode('EXPIRED'));
  const later = device();
  const kept = await sealUnder(later, 'h');
  later.now = NOW_SECONDS + 30 * 86400;
  await assert.rejects(openUnder(later, kept), vaultCode('EXPIRED'));
  await assert.rejects(sealUnder(later, 'h'), vaultCode('EXPIRED'));
});

test('another device\'s deadline keys open nothing', async () => {
  const file = await sealUnder(device(), 'w');
  await assert.rejects(openUnder(device(), file), (error) => error instanceof VaultError);
});

test('a ring and deadline keys together are refused', async () => {
  const keys = device();
  const ring = tendRing(createRing(), NOW_SECONDS).ring;
  const file = await sealUnder(keys, 'h');
  await assert.rejects(sealVaultFile({ historyKey, ring, keys: keys.keys, mime: 'image/jpeg', bytes: jpeg(), ...place('h') }), TypeError);
  await assert.rejects(openVaultFile({ historyKey, ring, keys: keys.keys, file, now: NOW_MS }), TypeError);
});

test('a ring-sealed file does not open under deadline keys, nor a deadline-sealed one under a ring', async () => {
  const keys = device();
  const ring = tendRing(createRing(), NOW_SECONDS).ring;
  const ringed = await sealVaultFile({ historyKey, ring, mime: 'image/jpeg', bytes: jpeg(), ...place('h') });
  await assert.rejects(openUnder(keys, ringed), (error) => error instanceof VaultError);
  const sealed = await sealUnder(keys, 'h');
  await assert.rejects(openVaultFile({ historyKey, ring, file: sealed, now: NOW_MS }), (error) => error instanceof VaultError);
});

test('a ring-masked key moves to the deadline key of its slot and opens only there', async () => {
  const keys = device();
  const ring = tendRing(createRing(), NOW_SECONDS).ring;
  for (const cls of CLASSES) {
    const { slot } = place(cls);
    const key = generateMediaKey();
    const n = nonce();
    const ringMasked = await maskKey(ring, cls, slot, n, key);
    const moved = await remaskKey(ring, keys.keys, cls, slot, n, ringMasked);
    assert.equal(moved.status, DEADLINE_KEY);
    assert.ok(!equalBytes(moved.key, key));
    assert.ok(!equalBytes(moved.key, ringMasked));
    const opened = await deadlineMaskKey(keys.keys, cls, slot, n, moved.key);
    assert.ok(equalBytes(opened.key, key));
    assert.ok(!equalBytes(await maskKey(ring, cls, slot, n, moved.key), key));
  }
});

test('a move gives no key when the ring has none for the slot or the deadline key is not there', async () => {
  const keys = device();
  const ring = tendRing(createRing(), NOW_SECONDS).ring;
  const { slot } = place('h');
  const key = generateMediaKey();
  const n = nonce();
  const ringMasked = await maskKey(ring, 'h', slot, n, key);
  assert.deepEqual(await remaskKey(createRing(), keys.keys, 'h', slot, n, ringMasked), { status: DEADLINE_GONE });
  assert.deepEqual(await remaskKey(null, keys.keys, 'h', slot, n, ringMasked), { status: DEADLINE_GONE });
  keys.block('h', slot);
  assert.deepEqual(await remaskKey(ring, keys.keys, 'h', slot, n, ringMasked), { status: DEADLINE_NOT_NOW });
  keys.unblock();
  keys.lose('h', slot);
  assert.deepEqual(await remaskKey(ring, keys.keys, 'h', slot, n, ringMasked), { status: DEADLINE_GONE });
});

test('the deadline key a caller lends is left as it was, so a cached key keeps giving the same mask', async () => {
  const cached = crypto.getRandomValues(new Uint8Array(32));
  const before = cached.slice();
  const lending = async () => ({ status: DEADLINE_KEY, key: cached });
  const key = generateMediaKey();
  const n = nonce();
  const first = await deadlineMaskKey(lending, 'h', 100, n, key);
  assert.ok(equalBytes(cached, before));
  const second = await deadlineMaskKey(lending, 'h', 100, n, key);
  assert.ok(equalBytes(first.key, second.key));
});

test('the file mask is not the ring mask, even from the same key bytes', async () => {
  const ring = tendRing(createRing(), NOW_SECONDS).ring;
  const { slot } = place('h');
  const ringKey = fromBase64(ring.keys.h[String(slot)]);
  const same = async () => ({ status: DEADLINE_KEY, key: ringKey.slice() });
  const key = generateMediaKey();
  const n = nonce();
  const byRing = await maskKey(ring, 'h', slot, n, key);
  const byDeadline = await deadlineMaskKey(same, 'h', slot, n, key);
  assert.ok(!equalBytes(byRing, byDeadline.key));
});

test('a ring and deadline keys together are refused for a non-expiring file too', async () => {
  const keys = device();
  const ring = tendRing(createRing(), NOW_SECONDS).ring;
  const file = await sealVaultFile({ historyKey, keys: keys.keys, mime: 'image/jpeg', bytes: jpeg() });
  await assert.rejects(sealVaultFile({ historyKey, ring, keys: keys.keys, mime: 'image/jpeg', bytes: jpeg() }), TypeError);
  await assert.rejects(openVaultFile({ historyKey, ring, keys: keys.keys, file, now: NOW_MS }), TypeError);
});
