import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deleteProfile, listProfileIds } from '../../node/profiles.js';
import { createProfile } from '../helpers/fast-profiles.mjs';

const bytes = (str) => new TextEncoder().encode(str);
const slotFile = (dataDir, slotId) => path.join(dataDir, 'slots', slotId);
const exists = (file) => access(file).then(() => true, () => false);

async function withDataDir(fn) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'phoenician-delete-profile-'));
  try {
    await fn(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

test('the normal PIN deletes its profile', () => withDataDir(async (dataDir) => {
  const { slotId } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  const result = await deleteProfile(dataDir, { slotId, pin: bytes('1234') });
  assert.equal(result.outcome, 'deleted');
  assert.deepEqual(await listProfileIds(dataDir), []);
}));

test('the duress PIN deletes its profile too', () => withDataDir(async (dataDir) => {
  const { slotId } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  const result = await deleteProfile(dataDir, { slotId, pin: bytes('9999') });
  assert.equal(result.outcome, 'deleted');
  assert.deepEqual(await listProfileIds(dataDir), []);
}));

test('a wrong PIN deletes nothing', () => withDataDir(async (dataDir) => {
  const { slotId } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  const result = await deleteProfile(dataDir, { slotId, pin: bytes('0000') });
  assert.equal(result.outcome, 'reject');
  assert.deepEqual(await listProfileIds(dataDir), [slotId]);
}));

test('another profile\'s PIN deletes neither profile', () => withDataDir(async (dataDir) => {
  const first = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  const second = await createProfile(dataDir, { normalPin: bytes('5678'), duressPin: bytes('8888') });
  for (const pin of ['5678', '8888']) {
    const result = await deleteProfile(dataDir, { slotId: first.slotId, pin: bytes(pin) });
    assert.equal(result.outcome, 'reject');
  }
  assert.deepEqual((await listProfileIds(dataDir)).sort(), [first.slotId, second.slotId].sort());
}));

test('deleting one profile leaves the others', () => withDataDir(async (dataDir) => {
  const first = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: bytes('9999') });
  const second = await createProfile(dataDir, { normalPin: bytes('5678'), duressPin: null });
  await deleteProfile(dataDir, { slotId: first.slotId, pin: bytes('1234') });
  assert.deepEqual(await listProfileIds(dataDir), [second.slotId]);
}));

test('a missing profile is a reject', () => withDataDir(async (dataDir) => {
  const { slotId } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: null });
  await deleteProfile(dataDir, { slotId, pin: bytes('1234') });
  const again = await deleteProfile(dataDir, { slotId, pin: bytes('1234') });
  assert.equal(again.outcome, 'reject');
}));

test('beforeDelete runs once on a match, while the profile still exists', () => withDataDir(async (dataDir) => {
  const { slotId } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: null });
  const seen = [];
  await deleteProfile(dataDir, {
    slotId,
    pin: bytes('1234'),
    beforeDelete: async () => { seen.push(await exists(slotFile(dataDir, slotId))); },
  });
  assert.deepEqual(seen, [true]);
}));

test('beforeDelete does not run on a wrong PIN', () => withDataDir(async (dataDir) => {
  const { slotId } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: null });
  let calls = 0;
  await deleteProfile(dataDir, { slotId, pin: bytes('0000'), beforeDelete: async () => { calls += 1; } });
  assert.equal(calls, 0);
}));

test('a failing beforeDelete keeps the profile', () => withDataDir(async (dataDir) => {
  const { slotId } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin: null });
  await assert.rejects(deleteProfile(dataDir, {
    slotId,
    pin: bytes('1234'),
    beforeDelete: async () => { throw new Error('driver files busy'); },
  }));
  assert.deepEqual(await listProfileIds(dataDir), [slotId]);
}));
