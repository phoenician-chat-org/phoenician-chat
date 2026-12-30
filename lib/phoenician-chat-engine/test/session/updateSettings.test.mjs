import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  UPDATE_SETTINGS_FILE, DEFAULT_UPDATE_SETTINGS, NO_SEQ_FLOOR, MAX_SEQ_AHEAD_SECONDS, checkUpdateSettings, raiseSeqFloor,
  readSeqFloor, readUpdateSettings, writeUpdateSettings,
} from '../../src/session/updateSettings.js';
import { tempDir } from '../helpers.mjs';

test('without a file, or with a damaged one, the update settings are the defaults', async () => {
  const dataDir = await tempDir();
  assert.deepEqual(await readUpdateSettings(dataDir), DEFAULT_UPDATE_SETTINGS);
  for (const text of ['not json', '{"v":1,"updates":{"asked":true}}', `{"v":1,"updates":${JSON.stringify({ asked: 1, on: true, testBuilds: false })}}`, ' '.repeat(5000)]) {
    await fs.writeFile(path.join(dataDir, UPDATE_SETTINGS_FILE), text);
    assert.deepEqual(await readUpdateSettings(dataDir), DEFAULT_UPDATE_SETTINGS, text.slice(0, 40));
  }
});

test('written settings read back and leave no temporary file', async () => {
  const dataDir = await tempDir();
  const settings = { asked: true, on: true, testBuilds: true };
  await writeUpdateSettings(dataDir, settings);
  assert.deepEqual(await readUpdateSettings(dataDir), settings);
  assert.deepEqual(await fs.readdir(dataDir), [UPDATE_SETTINGS_FILE]);
});

test('checkUpdateSettings refuses a missing, extra or non-boolean field', () => {
  for (const bad of [null, [], { asked: true, on: true }, { ...DEFAULT_UPDATE_SETTINGS, extra: false }, { ...DEFAULT_UPDATE_SETTINGS, on: 'true' }]) {
    assert.throws(() => checkUpdateSettings(bad), TypeError);
  }
});

test('without a file, or with a damaged floor, the seq floor is 0 per channel', async () => {
  const dataDir = await tempDir();
  assert.deepEqual(await readSeqFloor(dataDir), NO_SEQ_FLOOR);
  for (const highestSeq of [null, 'x', [5, 6], { release: -1, rc: 1.5 }, { release: '7', rc: 2 ** 60 }]) {
    await fs.writeFile(path.join(dataDir, UPDATE_SETTINGS_FILE), JSON.stringify({ v: 1, updates: DEFAULT_UPDATE_SETTINGS, highestSeq }));
    assert.deepEqual(await readSeqFloor(dataDir), NO_SEQ_FLOOR, JSON.stringify(highestSeq));
  }
  await fs.writeFile(path.join(dataDir, UPDATE_SETTINGS_FILE), JSON.stringify({ v: 1, highestSeq: { release: 4 } }));
  assert.deepEqual(await readSeqFloor(dataDir), { release: 4, rc: 0 });
});

test('a stored floor more than MAX_SEQ_AHEAD_SECONDS past now, or 2^53-1, reads as 0', async () => {
  const dataDir = await tempDir();
  const nowMs = Date.UTC(2026, 11, 26);
  const nowSeconds = nowMs / 1000;
  const write = (highestSeq) => fs.writeFile(path.join(dataDir, UPDATE_SETTINGS_FILE), JSON.stringify({ v: 1, updates: DEFAULT_UPDATE_SETTINGS, highestSeq }));
  await write({ release: Number.MAX_SAFE_INTEGER, rc: nowSeconds + MAX_SEQ_AHEAD_SECONDS + 1 });
  assert.deepEqual(await readSeqFloor(dataDir, nowMs), NO_SEQ_FLOOR);
  await write({ release: nowSeconds + MAX_SEQ_AHEAD_SECONDS, rc: nowSeconds });
  assert.deepEqual(await readSeqFloor(dataDir, nowMs), { release: nowSeconds + MAX_SEQ_AHEAD_SECONDS, rc: nowSeconds });
});

test('raiseSeqFloor refuses a seq more than MAX_SEQ_AHEAD_SECONDS past now and writes nothing', async () => {
  const dataDir = await tempDir();
  const tooFar = Math.floor(Date.now() / 1000) + MAX_SEQ_AHEAD_SECONDS + 60;
  await assert.rejects(raiseSeqFloor(dataDir, 'release', tooFar), RangeError);
  await assert.rejects(raiseSeqFloor(dataDir, 'release', Number.MAX_SAFE_INTEGER), RangeError);
  assert.deepEqual(await fs.readdir(dataDir), []);
});

test('raiseSeqFloor only raises, per channel, and keeps the settings', async () => {
  const dataDir = await tempDir();
  const settings = { asked: true, on: true, testBuilds: true };
  await writeUpdateSettings(dataDir, settings);
  assert.deepEqual(await raiseSeqFloor(dataDir, 'release', 10), { release: 10, rc: 0 });
  assert.deepEqual(await raiseSeqFloor(dataDir, 'release', 9), { release: 10, rc: 0 });
  assert.deepEqual(await raiseSeqFloor(dataDir, 'rc', 3), { release: 10, rc: 3 });
  assert.deepEqual(await readSeqFloor(dataDir), { release: 10, rc: 3 });
  assert.deepEqual(await readUpdateSettings(dataDir), settings);
  assert.deepEqual(await fs.readdir(dataDir), [UPDATE_SETTINGS_FILE]);
});

test('an equal or lower seq leaves the file untouched', async () => {
  const dataDir = await tempDir();
  await raiseSeqFloor(dataDir, 'release', 10);
  const file = path.join(dataDir, UPDATE_SETTINGS_FILE);
  const before = await fs.stat(file);
  await raiseSeqFloor(dataDir, 'release', 10);
  await raiseSeqFloor(dataDir, 'release', 1);
  assert.equal((await fs.stat(file)).mtimeMs, before.mtimeMs);
  assert.deepEqual(await readUpdateSettings(dataDir), DEFAULT_UPDATE_SETTINGS);
});

test('raiseSeqFloor refuses another channel or a seq that is not a positive integer', async () => {
  const dataDir = await tempDir();
  for (const [channel, seq] of [['beta', 1], ['release', 0], ['release', 1.5], ['release', '2']]) {
    await assert.rejects(raiseSeqFloor(dataDir, channel, seq), TypeError);
  }
  assert.deepEqual(await fs.readdir(dataDir), []);
});

test('settings and floor writes made at once both land', async () => {
  const dataDir = await tempDir();
  const settings = { asked: true, on: true, testBuilds: false };
  await Promise.all([
    raiseSeqFloor(dataDir, 'release', 5),
    writeUpdateSettings(dataDir, settings),
    raiseSeqFloor(dataDir, 'rc', 6),
  ]);
  assert.deepEqual(await readSeqFloor(dataDir), { release: 5, rc: 6 });
  assert.deepEqual(await readUpdateSettings(dataDir), settings);
});
