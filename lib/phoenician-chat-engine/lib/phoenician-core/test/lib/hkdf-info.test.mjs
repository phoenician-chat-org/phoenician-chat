import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHAIN_HKDF_LABELS, CHAIN_SPECS, CLASSES, FS_EPOCH_SECONDS, HELD_ENTRY_BYTES, seedSealedChain, sealedMessageKey, slotAt,
} from '../../js/lib/chain.js';
import { CONTAINER_HKDF_LABELS, sealBlock } from '../../js/lib/container.js';
import { KDF_HKDF_LABELS } from '../../js/lib/kdf.js';
import { SEALED_RING_HKDF_LABELS } from '../../js/lib/sealedRing.js';
import { VAULT_HKDF_LABELS, VAULT_NONCE_BYTES } from '../../js/lib/vault.js';
import { RING_ID_BYTES } from '../../js/lib/ring.js';
import { DEADLINE_KEY } from '../../js/lib/deadline.js';
import { utf8Bytes, concatBytes, fromBase64, toHex, equalBytes } from '../../js/lib/bytes.js';
import { fakeDeadlineKeys } from '../helpers/deadlineKeys.mjs';

const SLOT_BYTES = 8;
const FILE_ID_BYTES = 16;
const VAULT_AAD_BYTES = 4 + 1 + 1 + 1 + 8 + 4 + FILE_ID_BYTES + VAULT_NONCE_BYTES;
const CHUNK_SIZE_BYTES = 4;
const CHAIN_NONCE_BYTES = 16;
const BLOCK_SALT_BYTES = 16;
const BLOCK_INDEX_BYTES = 8;
const CLASS_BYTES = 1;

const layout = (where, label, fields = []) => ({ where, label: utf8Bytes(label), fields });

const INFO_LAYOUTS_BY_INPUT_KEY = Object.freeze({
  'chain root, class root, chain key and period key': [
    layout('chain.js chain', CHAIN_HKDF_LABELS.chain),
    layout('chain.js next', CHAIN_HKDF_LABELS.next),
    layout('chain.js message', CHAIN_HKDF_LABELS.message),
    layout('chain.js period', CHAIN_HKDF_LABELS.period),
    ...CLASSES.map((cls) => layout(`chain.js class ${cls}`, CHAIN_HKDF_LABELS.classPrefix + cls)),
  ],
  'deadline key': [
    layout('chain.js held seal', CHAIN_HKDF_LABELS.held, [CHAIN_NONCE_BYTES, SLOT_BYTES]),
    layout('sealedRing.js cell', SEALED_RING_HKDF_LABELS.cell, [RING_ID_BYTES, CLASS_BYTES, SLOT_BYTES]),
    layout('vault.js file mask', VAULT_HKDF_LABELS.fileMask, [VAULT_NONCE_BYTES, SLOT_BYTES]),
  ],
  'container root': [
    layout('container.js block', CONTAINER_HKDF_LABELS.block, [BLOCK_SALT_BYTES, BLOCK_INDEX_BYTES]),
  ],
  'unlock credential secret': [
    layout('kdf.js verifier', KDF_HKDF_LABELS.verifier),
    layout('kdf.js vault key', KDF_HKDF_LABELS.vaultKey),
  ],
  'history key': [
    layout('vault.js wrap', VAULT_HKDF_LABELS.wrap, [FILE_ID_BYTES]),
  ],
  'vault file key': [
    layout('vault.js recipient body', VAULT_HKDF_LABELS.recipientBody, [VAULT_AAD_BYTES]),
    layout('vault.js chunked body', VAULT_HKDF_LABELS.chunked, [FILE_ID_BYTES, CHUNK_SIZE_BYTES]),
  ],
});

const startsWith = (bytes, prefix) => prefix.length <= bytes.length && equalBytes(bytes.subarray(0, prefix.length), prefix);

function infoOf({ label, fields }, fill) {
  return concatBytes(label, ...fields.map((length) => new Uint8Array(length).fill(fill)));
}

async function hkdfSha256(ikm, info) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info }, key, 256));
}

async function aesGcmOpen(raw, iv, sealed, additionalData = new Uint8Array(0)) {
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, sealed));
}

for (const [inputKey, layouts] of Object.entries(INFO_LAYOUTS_BY_INPUT_KEY)) {
  test(`HKDF info is injective for the ${inputKey}: no label is a prefix of another and every field after it has a fixed length`, () => {
    for (const a of layouts) {
      assert.ok(a.fields.every((length) => Number.isSafeInteger(length) && length > 0), a.where);
      for (const b of layouts) {
        if (a !== b) assert.ok(!startsWith(b.label, a.label), `${a.where} is a prefix of ${b.where}`);
      }
    }
    const infos = layouts.flatMap((item) => (item.fields.length ? [0, 1, 0xff] : [0]).map((fill) => toHex(infoOf(item, fill))));
    assert.equal(new Set(infos).size, infos.length);
  });
}

test('every class name is one byte in the sealed ring cell info', () => {
  for (const cls of CLASSES) assert.equal(utf8Bytes(cls).length, CLASS_BYTES, cls);
});

test('a held row opens under HKDF(deadline key, held label, chain nonce, slot), so the held info layout is the one the code uses', async () => {
  const now = 20800 * FS_EPOCH_SECONDS + 3600;
  const spec = CHAIN_SPECS.d;
  const store = fakeDeadlineKeys({ nowSeconds: now });
  store.makeAround(now);
  const slot = slotAt(now, spec);
  const state = await seedSealedChain(Uint8Array.from({ length: 32 }, (_, i) => i), slot, spec, store.keys, now);
  const nonce = fromBase64(state.nonce);
  assert.equal(nonce.length, CHAIN_NONCE_BYTES);
  const row = fromBase64(state.held).subarray((slot - state.first) * HELD_ENTRY_BYTES, (slot - state.first + 1) * HELD_ENTRY_BYTES);
  const slotBytes = new Uint8Array(SLOT_BYTES);
  new DataView(slotBytes.buffer).setBigUint64(0, BigInt(slot));
  const answer = await store.keys(spec.cls, slot);
  assert.equal(answer.status, DEADLINE_KEY);
  const raw = await hkdfSha256(answer.key, concatBytes(utf8Bytes(CHAIN_HKDF_LABELS.held), nonce, slotBytes));
  const opened = await aesGcmOpen(raw, new Uint8Array(12), row.subarray(1), concatBytes(Uint8Array.of(row[0]), utf8Bytes(spec.cls)));
  assert.equal(toHex(opened), toHex((await sealedMessageKey(state, slot, spec, store.keys)).key));
});

test('a container block opens under HKDF(root, block label, salt, index), so the block info layout is the one the code uses', async () => {
  const root = crypto.getRandomValues(new Uint8Array(32));
  const payload = utf8Bytes('block');
  const block = await sealBlock(root, 9, payload);
  const indexBytes = new Uint8Array(BLOCK_INDEX_BYTES);
  new DataView(indexBytes.buffer).setBigUint64(0, 9n);
  const raw = await hkdfSha256(root, concatBytes(utf8Bytes(CONTAINER_HKDF_LABELS.block), block.subarray(0, BLOCK_SALT_BYTES), indexBytes));
  const opened = await aesGcmOpen(raw, new Uint8Array(12), block.subarray(BLOCK_SALT_BYTES));
  assert.ok(equalBytes(opened.subarray(0, payload.length), payload));
});
