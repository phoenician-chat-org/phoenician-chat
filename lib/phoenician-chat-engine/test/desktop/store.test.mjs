import test from 'node:test';
import assert from 'node:assert/strict';
import { png } from './helpers.mjs';
import {
  STORE_ADD_MAX_BYTES, STORE_FILE_MAX_BYTES, STORE_READ_STEP_BYTES, STORE_TITLE_MAX, STORE_TYPES, StoreRefusal,
  checkStoreFile, checkStoreFileSize, storeRefusalOf, storeTypeOf,
} from '../../desktop/renderer/store.js';
import { STORE_FILE_MAX_BYTES as HOST_FILE_MAX_BYTES, STORE_READ_MAX_BYTES } from '../../desktop/host.js';
import { STORE_TITLE_MAX as ENGINE_TITLE_MAX } from '../../src/engine/engine.js';
import {
  VAULT_BODY_KIND, VAULT_MIME_TYPES, chunkedBodyBytes, chunkedVaultHeader, newChunkedFile,
} from '../../lib/phoenician-core/js/lib/vault.js';
import { HISTORY_KEY_BYTES } from '../../lib/phoenician-core/js/lib/crypto.js';

const pdf = (text) => new TextEncoder().encode(`%PDF-1.7\n${text}`);
const codeOf = (fn) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof StoreRefusal, String(err));
    return err.code;
  }
  return null;
};

test('the renderer store limits match the host and engine ones', () => {
  assert.equal(STORE_FILE_MAX_BYTES, HOST_FILE_MAX_BYTES);
  assert.equal(STORE_READ_STEP_BYTES, STORE_READ_MAX_BYTES);
  assert.equal(STORE_TITLE_MAX, ENGINE_TITLE_MAX);
  assert.deepEqual(STORE_TYPES.map((type) => type.mime).sort(), [...VAULT_MIME_TYPES].sort());
});

test('a file of the largest size added still seals within the host limit', async () => {
  const { fileId, fileKey } = newChunkedFile();
  const header = await chunkedVaultHeader({
    historyKey: new Uint8Array(HISTORY_KEY_BYTES).fill(7), fileId, fileKey, bodyKind: VAULT_BODY_KIND.chunkedV2,
  });
  for (const mime of VAULT_MIME_TYPES) {
    assert.ok(header.length + chunkedBodyBytes({ mime, size: STORE_ADD_MAX_BYTES }) <= STORE_FILE_MAX_BYTES, mime);
  }
});

test('the type comes from the bytes, and a file outside the limits is refused by code', () => {
  assert.equal(storeTypeOf(pdf('x')), 'application/pdf');
  assert.equal(storeTypeOf(png(2_000)), 'image/png');
  assert.equal(storeTypeOf(new TextEncoder().encode('<html>')), null);
  assert.equal(checkStoreFile(pdf('x')), 'application/pdf');
  assert.equal(checkStoreFile(png(2_000, { w: 4_000, h: 3_000 })), 'image/png');
  assert.equal(codeOf(() => checkStoreFileSize(0)), 'EMPTY');
  assert.equal(codeOf(() => checkStoreFileSize(STORE_ADD_MAX_BYTES)), null);
  assert.equal(codeOf(() => checkStoreFileSize(STORE_ADD_MAX_BYTES + 1)), 'TOO_LARGE');
  assert.equal(codeOf(() => checkStoreFile(new Uint8Array(0))), 'EMPTY');
  assert.equal(codeOf(() => checkStoreFile(new TextEncoder().encode('<html>'))), 'BAD_TYPE');
  assert.equal(codeOf(() => checkStoreFile(png(2_000, { w: 20_000, h: 100 }))), 'IMAGE_TOO_LARGE');
  assert.equal(codeOf(() => checkStoreFile(png(2_000, { w: 10_000, h: 10_000 }))), 'IMAGE_TOO_LARGE');
  assert.equal(codeOf(() => checkStoreFile(png(2_000).slice(0, 12))), 'CORRUPT');
});

test('host refusal codes become store refusals, and other messages stay as they are', () => {
  for (const [hostCode, code] of [
    ['TOO_LARGE', 'TOO_LARGE'], ['EXPIRING', 'EXPIRING'], ['EXPIRED', 'EXPIRING'], ['WRONG_VAULT', 'WRONG_VAULT'],
    ['WRONG_RECIPIENT', 'WRONG_VAULT'], ['CORRUPT', 'CORRUPT'], ['CONTAINER_FULL', 'FULL'], ['QUARANTINE_FULL', 'QUARANTINE_FULL'],
  ]) {
    const refusal = storeRefusalOf(hostCode);
    assert.ok(refusal instanceof StoreRefusal, hostCode);
    assert.equal(refusal.code, code);
    assert.notEqual(refusal.message, hostCode);
  }
  assert.equal(storeRefusalOf('locked'), null);
});
