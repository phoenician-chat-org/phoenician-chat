import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_TOR_SETTINGS, TOR_SETTINGS_FILE, checkTorSettings, readTorSettings, writeTorSettings,
} from '../../src/session/torSettings.js';
import { tempDir } from '../helpers.mjs';

const CHOSEN = Object.freeze({ provider: 'external', bridge: 'snowflake', keepState: false });

test('with no file the settings are the defaults: bundled, no bridge, state kept', async () => {
  assert.deepEqual(await readTorSettings(await tempDir()), { provider: 'bundled', bridge: 'none', keepState: true });
  assert.deepEqual(DEFAULT_TOR_SETTINGS, { provider: 'bundled', bridge: 'none', keepState: true });
});

test('written settings read back, and a second write replaces the first', async () => {
  const dataDir = await tempDir();
  await writeTorSettings(dataDir, CHOSEN);
  assert.deepEqual(await readTorSettings(dataDir), CHOSEN);
  await writeTorSettings(dataDir, { ...CHOSEN, bridge: 'obfs4' });
  assert.deepEqual(await readTorSettings(dataDir), { ...CHOSEN, bridge: 'obfs4' });
  assert.deepEqual((await fs.readdir(dataDir)).sort(), [TOR_SETTINGS_FILE]);
});

test('a malformed, oversized or half-valid file reads as the defaults', async () => {
  const dataDir = await tempDir();
  const file = path.join(dataDir, TOR_SETTINGS_FILE);
  for (const text of ['', '{', 'null', '{"tor":[]}', '{"tor":{"provider":"bundled","bridge":"meek","keepState":true}}',
    '{"tor":{"provider":"bundled","bridge":"none","keepState":"yes"}}', `{"tor":${JSON.stringify(CHOSEN)},"pad":"${'x'.repeat(5000)}"}`]) {
    await fs.writeFile(file, text);
    assert.deepEqual(await readTorSettings(dataDir), DEFAULT_TOR_SETTINGS, text.slice(0, 40));
  }
});

test('unknown values and unknown keys are refused before anything is written', async () => {
  const dataDir = await tempDir();
  for (const bad of [null, [], {}, { ...CHOSEN, provider: 'system' }, { ...CHOSEN, bridge: 'webtunnel' }, { ...CHOSEN, keepState: 1 },
    { ...CHOSEN, bridgeLine: 'obfs4 192.0.2.1:443' }]) {
    assert.throws(() => checkTorSettings(bad), TypeError);
    await assert.rejects(writeTorSettings(dataDir, bad), TypeError);
  }
  assert.deepEqual(await fs.readdir(dataDir), []);
});
