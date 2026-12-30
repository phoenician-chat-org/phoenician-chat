import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  POLICY_FILE, resolvePolicy, readPolicyOverrides, writePolicyOverrides,
} from '../../src/policy/policy.js';
import { tempDir } from '../helpers.mjs';
import { MODES, modesFor, makeHost, pair } from './helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const twoDrivers = () => [MODES['tox-like']().driver, MODES['simplex-like']().driver];
const BRAND = {
  drivers: [{ id: 'tox' }, { id: 'simplex' }],
  defaultDrivers: { tox: false, simplex: true },
  policy: { retentionDefault: '1h' },
  userSettings: ['retentionDefault', 'suggestTor'],
};

test('the overview carries the resolved policy and the keys the user may change, also with no network on', async (t) => {
  const policy = resolvePolicy(BRAND, { suggestTor: true });
  for (const switches of [{ tox: false, simplex: true }, { tox: false, simplex: false }]) {
    const { value } = await makeHost(t, null, {
      drivers: twoDrivers(), switches, policy, userSettings: BRAND.userSettings,
    });
    await value('profile:create', { pin: 'first-pin-1', confirm: 'first-pin-1' });
    const overview = await value('chat:overview');
    assert.deepEqual(overview.policy, { ...policy });
    assert.deepEqual(overview.userSettings, ['retentionDefault', 'suggestTor']);
  }
});

test('a host given no policy shows the strict defaults and no user settings', async (t) => {
  const { value } = await makeHost(t, MODES['tox-like']());
  await value('profile:create', { pin: 'first-pin-1', confirm: 'first-pin-1' });
  const overview = await value('chat:overview');
  assert.deepEqual(overview.policy, resolvePolicy({ drivers: [{ id: 'tox' }] }));
  assert.deepEqual(overview.userSettings, []);
});

test('the host refuses a policy with an unknown key or value, or an unknown user setting', async () => {
  const drivers = twoDrivers();
  const make = (options) => makeHost({ after() {} }, null, { drivers, ...options });
  await assert.rejects(make({ policy: { typingIndicator: true } }), /unknown policy key typingIndicator/);
  await assert.rejects(make({ policy: { offerTox: 'always' } }), /offerTox/);
  await assert.rejects(make({ userSettings: ['lastSeen'] }), /unknown policy key lastSeen/);
});

for (const [mode, makeNet] of modesFor()) {
  for (const how of ['request', 'invitation']) {
    test(`${mode}, by ${how}: a new contact keeps messages for the policy's retentionDefault`, async (t) => {
      const policy = resolvePolicy({ drivers: [{ id: makeNet().driver.id }], policy: { retentionDefault: 'forever' } });
      const { a, b } = await pair(t, makeNet, how, { policy });
      assert.equal((await a.value('chat:overview')).contacts[0].retention, 'forever');
      assert.equal((await b.value('chat:overview')).contacts[0].retention, 'forever');
    });
  }
}

test('an unlock never changes settings.json, and gives one answer and one policy under either PIN', async (t) => {
  const dataDir = await tempDir();
  const drivers = twoDrivers();
  const profiles = await openSlotProfiles(dataDir, { drivers });
  (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
  await profiles.close();
  await writePolicyOverrides(dataDir, { retentionDefault: 'forever', suggestTor: true }, BRAND);
  const file = path.join(dataDir, POLICY_FILE);
  const bytes = await fs.readFile(file);
  const { mtimeMs } = await fs.stat(file);

  const touched = [];
  const realRename = fs.rename;
  const realWriteFile = fs.writeFile;
  fs.rename = async function recordedRename(from, to) {
    touched.push(path.basename(String(to)));
    return realRename.call(this, from, to);
  };
  fs.writeFile = async function recordedWriteFile(to, ...rest) {
    touched.push(path.basename(String(to)));
    return realWriteFile.call(this, to, ...rest);
  };
  t.after(() => { fs.rename = realRename; fs.writeFile = realWriteFile; });

  const answers = [];
  for (const pin of ['normal-pin-1', 'duress-pin-1']) {
    const policy = resolvePolicy(BRAND, await readPolicyOverrides(dataDir, BRAND));
    const h = await makeHost(t, null, {
      dataDir, drivers: twoDrivers(), switches: { tox: false, simplex: true }, policy, userSettings: BRAND.userSettings, rooms: false,
    });
    answers.push(await h.call('profile:unlock', { pin }));
    answers.push((await h.value('chat:overview')).policy);
    await h.value('session:lock');
    await h.host.close();
  }
  assert.deepEqual(answers[0], answers[2]);
  assert.deepEqual(answers[1], answers[3]);
  assert.equal(answers[1].retentionDefault, 'forever');
  assert.ok(!touched.includes(POLICY_FILE));
  assert.ok((await fs.readFile(file)).equals(bytes));
  assert.equal((await fs.stat(file)).mtimeMs, mtimeMs);
});
