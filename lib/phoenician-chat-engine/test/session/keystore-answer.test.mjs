import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createEnvelope } from '../../src/session/envelope.js';
import { openRing, RING_FILE } from '../../src/session/ring.js';
import { REKEY_JOURNAL_FILE } from '../../src/session/rekey.js';
import { RoomUnlockError } from '../../src/session/roomProfiles.js';
import { deriveUnlockVaultKey } from '../../lib/phoenician-core/js/core/security.js';
import { encryptVault } from '../../lib/phoenician-core/js/lib/crypto.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { readSlot, writeSlot } from '../../lib/phoenician-core/node/slots.js';
import { tempDir, slotPath } from '../helpers.mjs';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import { bindingAliasOf, fakeKeystoreBridge } from '../helpers/roomKeys.mjs';
import { manualTimers } from '../helpers/roomSessionWorld.mjs';
import { seeded } from '../helpers/roomDriver.mjs';
import { openProfiles } from '../fast-kdf.mjs';
import {
  DURESS, NORMAL, OTHER, builds, bytesOf, listing, oldProfileIn,
} from '../helpers/roomMigrateWorld.mjs';

const NEW_NORMAL = '5151';
const NEW_DURESS = '5252';
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const HOUR_MS = 60 * 60 * 1000;

function answeringUnless(store) {
  const state = { silentAt: Infinity, asked: 0 };
  const silentFrom = (nth) => { state.asked = 0; state.silentAt = nth; };
  return {
    silentFrom,
    store: {
      ...store,
      unwrap(blob) {
        const answer = store.unwrap(blob);
        state.asked += 1;
        if (state.asked !== state.silentAt) return answer;
        state.silentAt = Infinity;
        return null;
      },
    },
  };
}

function flakyDevice() {
  const fake = createFakeHardware();
  fake.prepare();
  const history = answeringUnless(fake);
  const ring = answeringUnless(fake.ring);
  const keystore = fakeKeystoreBridge(null, {
    seed: 'keystore answer', device: [[bindingAliasOf(0, false), { key: new Uint8Array(32).fill(9) }]], shared: fake.keys,
  });
  return {
    fake, keystore, history, ring, hardware: { ...history.store, ring: ring.store },
  };
}

const roomsFor = () => ({
  bootId: async () => new Uint8Array(16).fill(3), minFree: 0, timers: manualTimers(),
  random: seeded('answer unlock'), storeRandom: seeded('answer store'), sessionRandom: seeded('answer session'),
});

const openOn = (dataDir, device, moves) => openProfiles(dataDir, {
  drivers: builds(), hardware: device.hardware, ...(moves ? { keystore: device.keystore, rooms: roomsFor() } : { rooms: false }),
});

async function filesOf(dataDir) {
  const out = {};
  for (const name of await listing(dataDir)) {
    const file = path.join(dataDir, name);
    if ((await fs.stat(file)).isFile() && name !== 'lock') out[name] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
  }
  return out;
}

const keysOf = (device) => [...device.fake.keys.keys()].sort();

function forgetCalls(device) {
  device.fake.ops.length = 0;
  device.fake.ringOps.length = 0;
  device.keystore.calls.length = 0;
}

const callsOf = (device) => ({
  history: [...device.fake.ops], ring: [...device.fake.ringOps], keystore: device.keystore.calls.map(([op]) => op),
});

const tryAgain = (err) => err instanceof RoomUnlockError && err.code === 'UNLOCK_ERROR';

async function contentOf({ session }) {
  const content = {
    contacts: (await session.store.getContacts()).length,
    messages: session.history.messages.length,
    vault: (await session.vault.list()).length,
  };
  await session.lock();
  return content;
}

const FULL = { contacts: 2, messages: 2, vault: 1 };

async function refusedUnlock(dataDir, device, profiles, pin, silentAt = 1) {
  const before = { files: await filesOf(dataDir), keys: keysOf(device) };
  forgetCalls(device);
  device.history.silentFrom(silentAt);
  await assert.rejects(profiles.unlock(bytesOf(pin)), tryAgain);
  const calls = callsOf(device);
  assert.deepEqual({ files: await filesOf(dataDir), keys: keysOf(device) }, before, `${pin}: nothing is written or deleted`);
  return calls;
}

for (const moves of [false, true]) {
  const what = moves ? 'a move into a room' : 'a slot unlock';

  test(`${what} whose key store doesn't answer refuses alike for both PINs, writes nothing, and the next one opens the whole profile`, async () => {
    const calls = {};
    for (const pin of [NORMAL, DURESS]) {
      const dataDir = await tempDir();
      const device = flakyDevice();
      await oldProfileIn(dataDir, { hardware: device.hardware });
      const profiles = await openOn(dataDir, device, moves);
      calls[pin] = await refusedUnlock(dataDir, device, profiles, pin);
      assert.deepEqual(await contentOf(await profiles.unlock(bytesOf(NORMAL))), FULL, pin);
      await profiles.close();
    }
    assert.deepEqual(calls[NORMAL].history, ['unwrap']);
    assert.deepEqual(calls[DURESS], calls[NORMAL]);
  });

  test(`${what}: the Wipe PIN still wipes after a refusal, and a wrong PIN asks the envelope's key store nothing`, async () => {
    const dataDir = await tempDir();
    const device = flakyDevice();
    await oldProfileIn(dataDir, { hardware: device.hardware });
    const profiles = await openOn(dataDir, device, moves);
    forgetCalls(device);
    device.history.silentFrom(1);
    assert.deepEqual(await profiles.unlock(bytesOf(OTHER)), { outcome: 'reject' });
    assert.deepEqual(callsOf(device).history, []);
    await assert.rejects(profiles.unlock(bytesOf(DURESS)), tryAgain);
    const { contacts, messages, vault } = await contentOf(await profiles.unlock(bytesOf(DURESS)));
    assert.deepEqual([contacts, messages, vault], [0, 0, 0]);
    await profiles.close();
  });

  test(`${what} of a history record with its own key refuses alike when that key's unwrap isn't answered`, async () => {
    const calls = {};
    for (const pin of [NORMAL, DURESS]) {
      const dataDir = await tempDir();
      const device = flakyDevice();
      const slotId = await oldProfileIn(dataDir, { image: false, vault: false });
      await sealHistoryUnderItsOwnKey(dataDir, slotId, device);
      const profiles = await openOn(dataDir, device, moves);
      calls[pin] = await refusedUnlock(dataDir, device, profiles, pin, 2);
      const { contacts, messages } = await contentOf(await profiles.unlock(bytesOf(NORMAL)));
      assert.deepEqual([contacts, messages], [2, 1], pin);
      await profiles.close();
    }
    assert.deepEqual(calls[NORMAL].history, ['unwrap', 'unwrap']);
    assert.deepEqual(calls[DURESS], calls[NORMAL]);
  });

  test(`${what} whose blob names no key opens empty as before`, async () => {
    for (const pin of [NORMAL, DURESS]) {
      const dataDir = await tempDir();
      const device = flakyDevice();
      await oldProfileIn(dataDir, { hardware: device.hardware });
      for (const alias of device.fake.historyAliases()) device.fake.keys.delete(alias);
      const profiles = await openOn(dataDir, device, moves);
      const { contacts, messages, vault } = await contentOf(await profiles.unlock(bytesOf(pin)));
      assert.deepEqual([contacts, messages, vault], [0, 0, 0], pin);
      await profiles.close();
    }
  });
}

async function sealHistoryUnderItsOwnKey(dataDir, slotId, device) {
  const doc = await readSlot(dataDir, slotId);
  const { vaultKey } = await deriveUnlockVaultKey(bytesOf(NORMAL), doc.security);
  const dataKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const at = Math.floor(Date.now() / 1000);
  const history = { v: 1, messages: [{ c: 'c0', d: 'in', w: 'sealed text', x: at + 86_400, at }] };
  const key = await crypto.subtle.importKey('raw', dataKey, 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(history))));
  await writeSlot(dataDir, slotId, {
    ...doc,
    history: {
      phoenician: 1, type: doc.history.type, hw: 1, hk: await encryptVault(vaultKey, toBase64(device.fake.wrap(dataKey))), iv: toBase64(iv), ciphertext: toBase64(ciphertext),
    },
  });
}

async function slotFieldsOf(dataDir, slotId) {
  const { seq, ...fields } = JSON.parse(await fs.readFile(slotPath(dataDir, slotId), 'utf8'));
  return fields;
}

test('a rekey whose key store doesn\'t answer fails alike for both PINs, keeps every field, key and the setting, and the next one works', async () => {
  const calls = {};
  for (const pin of [NORMAL, DURESS]) {
    const dataDir = await tempDir();
    const device = flakyDevice();
    const slotId = await oldProfileIn(dataDir, { hardware: device.hardware });
    const profiles = await openOn(dataDir, device, false);
    const opened = await contentOf(await profiles.unlock(bytesOf(pin)));
    const before = { fields: await slotFieldsOf(dataDir, slotId), keys: keysOf(device) };
    const entries = () => [{ currentPin: bytesOf(pin), normalPin: bytesOf(NEW_NORMAL), duressPin: bytesOf(NEW_DURESS) }];
    forgetCalls(device);
    device.history.silentFrom(1);
    await assert.rejects(profiles.rekey(entries(), { screenLock: true }), tryAgain);
    calls[pin] = callsOf(device);
    assert.deepEqual({ fields: await slotFieldsOf(dataDir, slotId), keys: keysOf(device) }, before, pin);
    assert.equal(await profiles.screenLockAtUnlock(), false);
    await assert.rejects(fs.access(path.join(dataDir, REKEY_JOURNAL_FILE)));

    assert.equal(await profiles.rekey(entries(), { screenLock: true }), true);
    assert.deepEqual(await contentOf(await profiles.unlock(bytesOf(NEW_NORMAL))), opened, pin);
    if (pin === NORMAL) assert.deepEqual(opened, FULL);
    await profiles.close();
  }
  assert.deepEqual(calls[NORMAL].history, ['unwrap']);
  assert.deepEqual(calls[DURESS], calls[NORMAL]);
});

test('an envelope asks again after an unanswered unwrap, and a document without a blob needs no answer', async () => {
  const { store, silentFrom } = answeringUnless(createFakeHardware());
  const { doc } = await createEnvelope(store).seal({ v: 1, note: 'kept' });
  const envelope = createEnvelope(store);
  silentFrom(1);
  await assert.rejects(envelope.open(doc), { code: 'KEY_STORE_NO_ANSWER' });
  assert.equal((await envelope.open(doc)).note, 'kept');
  silentFrom(1);
  assert.deepEqual(await createEnvelope(store).open({ v: 1, note: 'plain' }), { v: 1, note: 'plain' });
});

test('a ring tend whose key store doesn\'t answer writes and deletes nothing, and a later one goes on with the same ring', async () => {
  const dataDir = await tempDir();
  const device = flakyDevice();
  const file = path.join(dataDir, RING_FILE);
  const first = await openRing(dataDir, device.hardware);
  await first.tend(NOW);
  const { id } = first.get();
  const before = { text: await fs.readFile(file, 'utf8'), keys: keysOf(device) };

  device.ring.silentFrom(1);
  assert.equal(await first.tend(NOW + 2 * HOUR_MS), false);
  assert.equal(first.get().id, id);
  first.close();

  device.ring.silentFrom(1);
  const second = await openRing(dataDir, device.hardware);
  assert.equal(second.answered, false);
  device.ring.silentFrom(1);
  assert.equal(await second.tend(NOW + 2 * HOUR_MS), false);
  assert.equal(second.answered, false);
  assert.deepEqual({ text: await fs.readFile(file, 'utf8'), keys: keysOf(device) }, before);

  assert.equal(await second.tend(NOW + 2 * HOUR_MS), true);
  assert.equal(second.answered, true);
  assert.equal(second.get().id, id);
  second.close();
});

test('a move waits for the old ring: while its key isn\'t answered both PINs are refused alike and nothing is written', async () => {
  const calls = {};
  for (const pin of [NORMAL, DURESS]) {
    const dataDir = await tempDir();
    const device = flakyDevice();
    await oldProfileIn(dataDir, { hardware: device.hardware });
    const { unwrap } = device.hardware.ring;
    device.hardware.ring.unwrap = (blob) => { unwrap(blob); return null; };
    const profiles = await openOn(dataDir, device, true);
    const before = { files: await filesOf(dataDir), keys: keysOf(device) };
    forgetCalls(device);
    await assert.rejects(profiles.unlock(bytesOf(pin)), tryAgain);
    calls[pin] = callsOf(device);
    assert.deepEqual({ files: await filesOf(dataDir), keys: keysOf(device) }, before, pin);
    await profiles.close();

    device.hardware.ring.unwrap = unwrap;
    const again = await openOn(dataDir, device, true);
    assert.deepEqual(await contentOf(await again.unlock(bytesOf(NORMAL))), FULL, pin);
    await again.close();
  }
  assert.deepEqual(calls[DURESS], calls[NORMAL]);
});
