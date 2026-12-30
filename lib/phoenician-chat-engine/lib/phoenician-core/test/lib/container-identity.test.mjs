import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTAINER_SIZES, CONTAINER_RECORD_BYTES, ContainerError, newContainerRecord, sealContainerRecord, openContainerRecord, upgradeIdentity,
} from '../../js/lib/container.js';
import {
  SEAL_VERSION, SEAL_VERSION_V1, SealError, sealIdentityOffer, parseSealRecipient, sealSecret, openSecret, decodeSealText, SEAL_SCOPE,
} from '../../js/lib/seal.js';
import { toBase64, utf8Bytes } from '../../js/lib/bytes.js';
import { importExchangePrivateKeyV6, importExchangePrivateKey } from '../../js/lib/crypto.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const V1 = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/seal-v1.json'), 'utf8'));
const LARGEST = CONTAINER_SIZES.at(-1);
const SECRET = utf8Bytes('sealed after the upgrade');
const refuses = (code) => (error) => error instanceof ContainerError && error.code === code;
const padded = (value) => JSON.stringify(value).padEnd(CONTAINER_RECORD_BYTES, ' ');
const storedOf = (text) => JSON.parse(text);
const usedBytes = (text) => utf8Bytes(text.trimEnd()).length;

function preUpdateText({ bytes = LARGEST, head = null } = {}) {
  const rewrite = bytes / 65536 - 256;
  const rootBytes = crypto.getRandomValues(new Uint8Array(32));
  return padded({ v: 1, bytes, rewrite, root: toBase64(rootBytes), head, identity: V1.identity });
}

async function sealTo(identity) {
  const offer = parseSealRecipient(await sealIdentityOffer(identity));
  return sealSecret({ offer, secret: SECRET, label: 'TOKEN', scope: SEAL_SCOPE.recipient });
}

test('unlock passes a pre-update full-form v1 record through byte-identical', () => {
  for (const head of [null, 0, 261887]) {
    const text = preUpdateText({ head });
    const record = openContainerRecord(text);
    assert.equal(record.identity.version, SEAL_VERSION_V1);
    assert.equal(record.priorIdentity, null);
    assert.equal(sealContainerRecord(record), text);
  }
});

test('a pre-update full-form v1 record still opens its v1 seals', async () => {
  const record = openContainerRecord(preUpdateText());
  const opened = await openSecret({ identity: record.identity, record: decodeSealText(V1.sealText), argv: V1.argv });
  assert.equal(new TextDecoder().decode(opened.secret), V1.secret);
});

test('a new record stores its v2 identity compact and reads back full JWKs with the same keys', async () => {
  const record = await newContainerRecord({ bytes: LARGEST });
  assert.equal(record.identity.version, SEAL_VERSION);
  const text = sealContainerRecord(record);
  const stored = storedOf(text).identity;
  assert.deepEqual(Object.keys(stored), ['version', 'publicKey', 'd', 'kemSeed']);
  assert.deepEqual(Object.keys(stored.publicKey), ['kty', 'crv', 'x', 'y']);
  const reread = openContainerRecord(text);
  assert.deepEqual(reread, record);
  await importExchangePrivateKeyV6(reread.identity.privateKey);
  assert.deepEqual((await openSecret({ identity: reread.identity, record: await sealTo(record.identity) })).secret, SECRET);
  assert.equal(sealContainerRecord(reread), text);
});

test('the upgrade keeps the v1 identity beside a new v2 one, both compact, and v2 seals open', async () => {
  const record = openContainerRecord(preUpdateText());
  const upgraded = await upgradeIdentity(record);
  assert.equal(upgraded.identity.version, SEAL_VERSION);
  assert.deepEqual(upgraded.priorIdentity, V1.identity);
  assert.equal(upgraded.root, record.root);
  const text = sealContainerRecord(upgraded);
  const stored = storedOf(text);
  for (const identity of [stored.identity, stored.priorIdentity]) assert.deepEqual(Object.keys(identity), ['version', 'publicKey', 'd', 'kemSeed']);
  const reread = openContainerRecord(text);
  assert.deepEqual(reread, upgraded);
  await importExchangePrivateKey(reread.priorIdentity.privateKey);

  const identities = [reread.identity, reread.priorIdentity];
  const sealed = await sealTo(reread.identity);
  assert.deepEqual((await openSecret({ identity: identities, record: sealed })).secret, SECRET);
  const oldSeal = await openSecret({ identity: identities, record: decodeSealText(V1.sealText), argv: V1.argv });
  assert.equal(new TextDecoder().decode(oldSeal.secret), V1.secret);
  await assert.rejects(openSecret({ identity: reread.identity, record: decodeSealText(V1.sealText), argv: V1.argv }), (e) => e.code === 'WRONG_RECIPIENT');
});

test('the upgrade is idempotent on a v2 record, and still mints', async () => {
  const fresh = await newContainerRecord({ bytes: LARGEST });
  const again = await upgradeIdentity(fresh);
  assert.deepEqual(again, fresh);
  const upgraded = await upgradeIdentity(openContainerRecord(preUpdateText()));
  assert.deepEqual(await upgradeIdentity(upgraded), upgraded);
});

test('the worst-case record with both identities fits the 1,024-byte record', async () => {
  const text = preUpdateText({ bytes: LARGEST, head: LARGEST / 65536 - 257 });
  const upgraded = await upgradeIdentity(openContainerRecord(text));
  const sealed = sealContainerRecord(upgraded);
  assert.equal(utf8Bytes(sealed).length, CONTAINER_RECORD_BYTES);
  assert.ok(usedBytes(sealed) <= CONTAINER_RECORD_BYTES);
  assert.equal(usedBytes(JSON.stringify(storedOf(sealed).identity)), 366);
  assert.equal(usedBytes(JSON.stringify(storedOf(sealed).priorIdentity)), 303);
});

test('a kept identity is only a v1 one beside a v2 one', async () => {
  const upgraded = await upgradeIdentity(openContainerRecord(preUpdateText()));
  const v1Record = openContainerRecord(preUpdateText());
  for (const bad of [
    { ...upgraded, priorIdentity: upgraded.identity },
    { ...v1Record, priorIdentity: V1.identity },
    { ...upgraded, priorIdentity: { version: 1 } },
  ]) assert.throws(() => sealContainerRecord(bad), refuses('BAD_RECORD'));
  await assert.rejects(upgradeIdentity(null), refuses('BAD_RECORD'));
});

test('sealing to a v1 recipient says the recipient must upgrade their identity', async () => {
  const offer = parseSealRecipient(await sealIdentityOffer(V1.identity));
  await assert.rejects(
    sealSecret({ offer, secret: SECRET, label: 'TOKEN', scope: SEAL_SCOPE.recipient }),
    (error) => error instanceof SealError && error.code === 'OLDER_VERSION' && /must upgrade their identity/.test(error.message),
  );
});

test('a compact identity with an unknown version or a short field is refused at read', async () => {
  const text = sealContainerRecord(await upgradeIdentity(openContainerRecord(preUpdateText())));
  const stored = storedOf(text);
  const shortened = (value) => value.slice(0, -2);
  for (const [field, change] of [
    ['identity', (identity) => ({ ...identity, version: 3 })],
    ['identity', (identity) => ({ ...identity, version: '2' })],
    ['identity', (identity) => ({ ...identity, d: shortened(identity.d) })],
    ['identity', (identity) => ({ ...identity, publicKey: { ...identity.publicKey, x: shortened(identity.publicKey.x) } })],
    ['identity', (identity) => ({ ...identity, publicKey: { ...identity.publicKey, crv: 'P-256' } })],
    ['priorIdentity', (identity) => ({ ...identity, d: shortened(identity.d) })],
    ['priorIdentity', (identity) => ({ ...identity, publicKey: { ...identity.publicKey, y: `${identity.publicKey.y}A` } })],
  ]) {
    const bad = padded({ ...stored, [field]: change(stored[field]) });
    assert.throws(() => openContainerRecord(bad), refuses('BAD_RECORD'));
  }
});

test('opening refuses an identity of an unknown version instead of taking it for v2', async () => {
  const record = await newContainerRecord({ bytes: LARGEST });
  const sealed = await sealTo(record.identity);
  for (const version of [3, 0, '2']) {
    await assert.rejects(
      openSecret({ identity: { ...record.identity, version }, record: sealed }),
      (error) => error instanceof SealError && error.code === 'NEWER_VERSION',
    );
  }
});
