import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sealVaultFileFor, openVaultFileWith, readVaultHeader, chunkedDeviceHeader, openChunkedHeaderWith, VaultError,
  VAULT_SLOT_KIND, VAULT_BODY_KIND, VAULT_DEVICE_FILE_MAX_BYTES,
} from '../../js/lib/vault.js';
import {
  createSealIdentity, sealIdentityOffer, parseSealRecipient, encodeDeviceCard, parseDeviceCard, readSealHeader, SealError,
} from '../../js/lib/seal.js';
import { fromBase64 } from '../../js/lib/bytes.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const V1 = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/seal-v1.json'), 'utf8'));
const KEY_SLOT_AT = 53;
const VIEWER = ['phoenician-view', '--image', '{PHV_FILE}'];

const u16 = (n) => [(n >> 8) & 0xff, n & 0xff];
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
function jpeg() {
  const app0 = [0xff, 0xe0, ...u16(16), ...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
  const sof = [0xff, 0xc0, ...u16(17), 8, ...u16(48), ...u16(64), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  const sos = [0xff, 0xda, ...u16(12), 3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof, ...sos, 0x12, 0xff, 0x00, 0x34, 0xff, 0xd9]);
}

const vaultCode = (c) => (error) => error instanceof VaultError && error.code === c;
const sealCode = (c) => (error) => error instanceof SealError && error.code === c;
const keySlotOf = (file) => file.slice(KEY_SLOT_AT, KEY_SLOT_AT + ((file[51] << 8) | file[52]));

let identity;
let card;

before(async () => {
  identity = await createSealIdentity();
  const offer = parseSealRecipient(await sealIdentityOffer(identity));
  card = parseDeviceCard(encodeDeviceCard({ offer, label: 'PHV_FILE', purpose: VIEWER }));
});

test('the v1 PHV1 file made by the v1 code still opens with its v1 identity', async () => {
  const file = fromBase64(V1.vaultFile);
  const header = readVaultHeader(file);
  assert.deepEqual([header.slotKind, header.label, header.purpose], [VAULT_SLOT_KIND.recipient, 'RELEASE_KEY', V1.argv]);
  assert.equal(readSealHeader(keySlotOf(file)).version, 1);
  const opened = await openVaultFileWith({ identity: V1.identity, file, argv: V1.argv });
  assert.deepEqual([opened.mime, opened.bytes], ['image/jpeg', fromBase64(V1.vaultImage)]);
  await assert.rejects(openVaultFileWith({ identity, file, argv: V1.argv }), vaultCode('WRONG_RECIPIENT'));
});

test('a new device file has the v2 recipient slot kind and a seal v2 key slot, and opens', async () => {
  const image = jpeg();
  const file = await sealVaultFileFor({ card, mime: 'image/jpeg', bytes: image });
  assert.ok(file.length <= VAULT_DEVICE_FILE_MAX_BYTES);
  assert.equal(VAULT_SLOT_KIND.recipientV2, 3);
  assert.equal(readVaultHeader(file).slotKind, VAULT_SLOT_KIND.recipientV2);
  const slot = keySlotOf(file);
  assert.equal(readSealHeader(slot).version, 2);
  const labelAndPattern = 'PHV_FILE'.length + JSON.stringify(VIEWER).length;
  assert.equal(slot.length, 10 + labelAndPattern + 97 + 8 + 1568 + 28 + 32);
  const opened = await openVaultFileWith({ identity, file, argv: VIEWER });
  assert.deepEqual([opened.mime, opened.bytes, opened.label], ['image/jpeg', image, 'PHV_FILE']);
  await assert.rejects(openVaultFileWith({ identity: V1.identity, file, argv: VIEWER }), vaultCode('WRONG_RECIPIENT'));
});

test('a slot kind that does not match its seal version is CORRUPT, both ways', async () => {
  const v2File = await sealVaultFileFor({ card, mime: 'image/jpeg', bytes: jpeg() });
  const asV1 = v2File.slice();
  asV1[4] = VAULT_SLOT_KIND.recipient;
  assert.throws(() => readVaultHeader(asV1), vaultCode('CORRUPT'));
  await assert.rejects(openVaultFileWith({ identity, file: asV1, argv: VIEWER }), vaultCode('CORRUPT'));
  const v1File = fromBase64(V1.vaultFile);
  const asV2 = v1File.slice();
  asV2[4] = VAULT_SLOT_KIND.recipientV2;
  assert.throws(() => readVaultHeader(asV2), vaultCode('CORRUPT'));
  await assert.rejects(openVaultFileWith({ identity: V1.identity, file: asV2, argv: V1.argv }), vaultCode('CORRUPT'));
});

test('nothing is sealed for a v1 device card: a media file and a chunked header both refuse it', async () => {
  const v1Card = parseDeviceCard(V1.card);
  await assert.rejects(sealVaultFileFor({ card: V1.card, mime: 'image/jpeg', bytes: jpeg() }), sealCode('OLDER_VERSION'));
  const fileKey = crypto.getRandomValues(new Uint8Array(32));
  const fileId = crypto.getRandomValues(new Uint8Array(16));
  await assert.rejects(chunkedDeviceHeader({ card: v1Card, fileId, fileKey, bodyKind: VAULT_BODY_KIND.chunkedV2 }), sealCode('OLDER_VERSION'));
});

test('a chunked device header is a v2 slot and opens to its file key', async () => {
  const fileKey = crypto.getRandomValues(new Uint8Array(32));
  const fileId = crypto.getRandomValues(new Uint8Array(16));
  const header = await chunkedDeviceHeader({ card, fileId, fileKey, bodyKind: VAULT_BODY_KIND.chunkedV2 });
  assert.equal(header[4], VAULT_SLOT_KIND.recipientV2);
  const opened = await openChunkedHeaderWith({ identity, header, argv: VIEWER });
  assert.deepEqual([opened.fileId, opened.fileKey, opened.label], [fileId, fileKey, 'PHV_FILE']);
});
