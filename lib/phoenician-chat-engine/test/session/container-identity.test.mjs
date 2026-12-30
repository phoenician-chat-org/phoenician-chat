import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CONTAINER_SIZES, newContainerRecord } from '../../lib/phoenician-core/js/lib/container.js';
import { openSecret, decodeSealText } from '../../lib/phoenician-core/js/lib/seal.js';
import { createContainer, openContainer } from '../../src/session/container.js';
import { tempDir } from '../helpers.mjs';
import { TEST_BLOCKS } from '../helpers/containerFiles.mjs';

const V1 = JSON.parse(fs.readFileSync(new URL('../../lib/phoenician-core/test/fixtures/seal-v1.json', import.meta.url), 'utf8'));

async function storeWith(t, identity) {
  const dataDir = await tempDir(t);
  await createContainer(dataDir, 'slot', CONTAINER_SIZES[0], { blocks: TEST_BLOCKS });
  const container = await openContainer(dataDir, 'slot', { blocks: TEST_BLOCKS });
  t.after(() => container.close());
  const record = { ...(await newContainerRecord({ bytes: CONTAINER_SIZES[0] })), ...(identity ? { identity } : {}) };
  const saved = [];
  const store = container.store({ record, now: () => Date.now(), saveRecord: async (next) => { saved.push(next); } });
  return { store, saved };
}

test('a v1 store identity upgrades to v2 beside it: the record is written once, and the v1 seals still open', async (t) => {
  const { store, saved } = await storeWith(t, V1.identity);
  assert.deepEqual((await store.openingIdentities()).map((i) => i.version), [1]);
  assert.equal(await store.upgradeIdentity(), 2);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].identity.version, 2);
  assert.deepEqual(saved[0].priorIdentity, V1.identity);
  const opening = await store.openingIdentities();
  assert.deepEqual(opening.map((i) => i.version), [2, 1]);
  const opened = await openSecret({ identity: opening[1], record: decodeSealText(V1.sealText), argv: V1.argv });
  assert.equal(new TextDecoder().decode(opened.secret), V1.secret);
});

test('an upgrade of a v2 store identity keeps it and still writes the record', async (t) => {
  const { store, saved } = await storeWith(t, null);
  const before = await store.identity();
  assert.equal(await store.upgradeIdentity(), 2);
  assert.equal(saved.length, 1);
  assert.deepEqual(await store.identity(), before);
  assert.deepEqual((await store.openingIdentities()).map((i) => i.version), [2]);
});
