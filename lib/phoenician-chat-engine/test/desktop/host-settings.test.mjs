import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  POLICY_FILE, readPolicyOverrides, resolvePolicy,
} from '../../src/policy/policy.js';
import { MODES, makeHost } from './helpers.mjs';

const PIN = 'first-pin-1';
const USER_SETTINGS = ['verificationProminent', 'retentionDefault'];
const BRAND = {
  drivers: [{ id: 'tox' }],
  policy: { retentionDefault: '1h' },
  userSettings: USER_SETTINGS,
};

async function unlockedHost(t, options = {}) {
  const h = await makeHost(t, MODES['tox-like'](), {
    policy: resolvePolicy(BRAND), userSettings: USER_SETTINGS, ...options,
  });
  await h.value('profile:create', { pin: PIN, confirm: PIN });
  return h;
}

const exists = (file) => fs.stat(file).then(() => true, () => false);

test('the settings channels answer only while unlocked', async (t) => {
  const { value, failure } = await unlockedHost(t);
  await value('session:lock');
  assert.equal(await failure('settings:read'), 'locked');
  assert.equal(await failure('settings:write', { settings: { retentionDefault: '1d' } }), 'locked');
});

test('settings:read lists exactly the brand\'s user settings, in its order, with the value in force and the choices', async (t) => {
  const { value } = await unlockedHost(t);
  assert.deepEqual(await value('settings:read'), {
    settings: [
      { key: 'verificationProminent', value: true, values: [true, false] },
      { key: 'retentionDefault', value: '1h', values: ['off', '1h', '1d', '1w', 'forever'] },
    ],
  });
});

test('a brand with no user settings has an empty settings list', async (t) => {
  const { value } = await unlockedHost(t, { policy: undefined, userSettings: [] });
  assert.deepEqual(await value('settings:read'), { settings: [] });
});

test('settings:write saves settings.json only when called, shows the saved value, and the overview keeps the policy until the next start', async (t) => {
  const { value, dataDir } = await unlockedHost(t);
  const file = path.join(dataDir, POLICY_FILE);
  assert.equal(await exists(file), false, 'creating a profile writes no settings');
  await value('session:lock');
  await value('profile:unlock', { pin: PIN });
  assert.equal(await exists(file), false, 'an unlock writes no settings');

  assert.equal(await value('settings:write', { settings: { verificationProminent: false } }), true);
  assert.deepEqual(await readPolicyOverrides(dataDir, BRAND), { verificationProminent: false });
  assert.equal(await value('settings:write', { settings: { retentionDefault: 'forever' } }), true);
  assert.deepEqual(await readPolicyOverrides(dataDir, BRAND), { verificationProminent: false, retentionDefault: 'forever' });
  assert.deepEqual((await value('settings:read')).settings.map(({ key, value: v }) => [key, v]), [
    ['verificationProminent', false], ['retentionDefault', 'forever'],
  ]);
  const { policy } = await value('chat:overview');
  assert.equal(policy.verificationProminent, true);
  assert.equal(policy.retentionDefault, '1h');
});

test('settings:write refuses a key the brand keeps, an unknown key or a value outside the list, and writes nothing', async (t) => {
  const { failure, dataDir } = await unlockedHost(t);
  for (const settings of [
    undefined, null, [], 'x', {},
    { suggestTor: true },
    { typingIndicator: true },
    { retentionDefault: 'week' },
    { verificationProminent: 'yes' },
    { verificationProminent: true, constructor: true },
  ]) assert.equal(await failure('settings:write', { settings }), 'invalid settings', JSON.stringify(settings));
  assert.equal(await exists(path.join(dataDir, POLICY_FILE)), false);
});
