import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  readDriverSwitches, writeDriverSwitches, defaultDriverSwitches, driverSwitchesText, switchedOn, DRIVER_SWITCHES_FILE,
} from '../../src/session/switches.js';
import { tempDir, toxLikeDriver, simplexLikeDriver } from '../helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const NORMAL = 'correct horse 1';
const DURESS = 'duress horse 2';

const brandOf = (ids, defaultDrivers) => ({
  drivers: ids.map((id) => ({ id, create: () => null })),
  ...(defaultDrivers === undefined ? {} : { defaultDrivers }),
});

const TWO = brandOf(['tox', 'simplex'], { tox: false, simplex: true });
const switchesFile = (dataDir) => path.join(dataDir, DRIVER_SWITCHES_FILE);

function recordRenames(t) {
  const targets = [];
  const realRename = fs.rename;
  fs.rename = async function recordedRename(from, to) {
    targets.push(String(to));
    return realRename.call(this, from, to);
  };
  const stop = () => { fs.rename = realRename; };
  t.after(stop);
  return { targets, stop };
}

test('a data dir without drivers.json takes the brand defaults, in brand order', async () => {
  const dataDir = await tempDir();
  assert.deepEqual(await readDriverSwitches(dataDir, TWO), { tox: false, simplex: true });
  assert.deepEqual(Object.keys(await readDriverSwitches(dataDir, TWO)), ['tox', 'simplex']);
});

test('a driver the brand gives no default for is on', async () => {
  const dataDir = await tempDir();
  assert.deepEqual(await readDriverSwitches(dataDir, brandOf(['tox'])), { tox: true });
  assert.deepEqual(defaultDriverSwitches(brandOf(['tox', 'simplex'], { simplex: false })), { tox: true, simplex: false });
});

test('switches round-trip through drivers.json', async () => {
  const dataDir = await tempDir();
  for (const switches of [{ tox: true, simplex: false }, { tox: false, simplex: false }, { tox: true, simplex: true }]) {
    await writeDriverSwitches(dataDir, switches);
    assert.deepEqual(await readDriverSwitches(dataDir, TWO), switches);
  }
});

test('the write creates the data dir and leaves no temp file behind', async () => {
  const dataDir = path.join(await tempDir(), 'fresh');
  await writeDriverSwitches(dataDir, { tox: true, simplex: false });
  assert.deepEqual(await fs.readdir(dataDir), [DRIVER_SWITCHES_FILE]);
});

test('the write is atomic: one rename onto drivers.json', async (t) => {
  const dataDir = await tempDir();
  const { targets } = recordRenames(t);
  await writeDriverSwitches(dataDir, { tox: true, simplex: false });
  assert.deepEqual(targets, [switchesFile(dataDir)]);
});

test('every on/off combination writes the same number of bytes in the same shape', async () => {
  const dataDir = await tempDir();
  const combos = [[true, true], [true, false], [false, true], [false, false]];
  const files = [];
  for (const [tox, simplex] of combos) {
    await writeDriverSwitches(dataDir, { tox, simplex });
    files.push(await fs.readFile(switchesFile(dataDir)));
  }
  assert.equal(new Set(files.map((bytes) => bytes.length)).size, 1);
  const shape = (bytes) => bytes.toString('utf8').replace(/ true|false/g, 'VALUE');
  assert.equal(new Set(files.map(shape)).size, 1);
});

test('the written text does not depend on the order the switches were given in', () => {
  assert.equal(driverSwitchesText({ tox: true, simplex: false }), driverSwitchesText({ simplex: false, tox: true }));
});

test('a value that is not a boolean, a bad id or no switches at all is refused before anything is written', async () => {
  const dataDir = await tempDir();
  for (const bad of [{ tox: 1 }, { Tox: true }, {}, null, [true]]) {
    await assert.rejects(writeDriverSwitches(dataDir, bad), TypeError);
  }
  assert.deepEqual(await fs.readdir(dataDir), []);
});

test('unknown driver ids in the file are ignored and a missing id takes the default', async () => {
  const dataDir = await tempDir();
  await fs.writeFile(switchesFile(dataDir), JSON.stringify({ v: 1, drivers: { mail: true, tox: true } }));
  assert.deepEqual(await readDriverSwitches(dataDir, TWO), { tox: true, simplex: true });
});

for (const [name, text] of Object.entries({
  'not JSON': '{"v":1,"drivers":{"tox":tr',
  'an array': '[true, false]',
  'drivers not an object': '{"v":1,"drivers":[true]}',
  'a value that is not a boolean': '{"v":1,"drivers":{"tox":"yes","simplex":0}}',
  empty: '',
})) {
  test(`a drivers.json that is ${name} falls back to the brand defaults`, async () => {
    const dataDir = await tempDir();
    await fs.writeFile(switchesFile(dataDir), text);
    assert.deepEqual(await readDriverSwitches(dataDir, TWO), { tox: false, simplex: true });
  });
}

test('an unreadable drivers.json falls back to the brand defaults', async () => {
  const dataDir = await tempDir();
  await fs.mkdir(switchesFile(dataDir));
  assert.deepEqual(await readDriverSwitches(dataDir, TWO), { tox: false, simplex: true });
});

test('switchedOn keeps the drivers whose switch is on, in build order', () => {
  const drivers = [toxLikeDriver(), simplexLikeDriver()];
  assert.deepEqual(switchedOn(drivers, { tox: false, simplex: true }).map((d) => d.id), ['simplex']);
  assert.deepEqual(switchedOn(drivers, { tox: false, simplex: false }), []);
  assert.deepEqual(switchedOn(drivers, null).map((d) => d.id), ['tox', 'simplex']);
});

async function profileWithSwitches(t, fileText) {
  const dataDir = await tempDir();
  const drivers = [toxLikeDriver(), simplexLikeDriver()];
  const profiles = await openSlotProfiles(dataDir, { drivers });
  (await profiles.create({ normalPin: NORMAL, duressPin: DURESS, name: 'Work' })).lock();
  await profiles.close();
  if (fileText === undefined) await writeDriverSwitches(dataDir, { tox: false, simplex: true });
  else await fs.writeFile(switchesFile(dataDir), fileText);
  return dataDir;
}

async function unlockWatchingSwitches(t, dataDir, pin) {
  const before = await fs.stat(switchesFile(dataDir));
  const bytes = await fs.readFile(switchesFile(dataDir));
  const profiles = await openSlotProfiles(dataDir, { drivers: [toxLikeDriver(), simplexLikeDriver()] });
  try {
    const { targets: renames, stop } = recordRenames(t);
    const { outcome, session } = await profiles.unlock(pin);
    stop();
    session.lock();
    const after = await fs.stat(switchesFile(dataDir));
    return {
      outcome,
      renamedOntoSwitches: renames.filter((to) => path.basename(to) === DRIVER_SWITCHES_FILE).length,
      unchanged: (await fs.readFile(switchesFile(dataDir))).equals(bytes) && after.mtimeMs === before.mtimeMs && after.size === before.size,
      renames: renames.map((to) => path.basename(path.dirname(to))),
    };
  } finally {
    await profiles.close();
  }
}

for (const [fileName, fileText] of Object.entries({ 'a written': undefined, 'a malformed': '{"drivers":' })) {
  test(`${fileName} drivers.json is never written by an unlock`, async (t) => {
    const dataDir = await profileWithSwitches(t, fileText);
    const normal = await unlockWatchingSwitches(t, dataDir, NORMAL);
    const duress = await unlockWatchingSwitches(t, dataDir, DURESS);
    assert.deepEqual([normal.outcome, duress.outcome], ['normal', 'duress']);
    for (const result of [normal, duress]) {
      assert.equal(result.renamedOntoSwitches, 0);
      assert.equal(result.unchanged, true);
      assert.ok(result.renames.every((dir) => dir === 'slots'), 'an unlock writes only slots');
    }
    assert.deepEqual(duress.renames, normal.renames);
  });
}

test('an unlock with every driver switched off still opens the profile and writes every record', async (t) => {
  const dataDir = await tempDir();
  const drivers = [toxLikeDriver(), simplexLikeDriver()];
  const profiles = await openSlotProfiles(dataDir, { drivers });
  (await profiles.create({ normalPin: NORMAL, duressPin: DURESS })).lock();
  await writeDriverSwitches(dataDir, { tox: false, simplex: false });
  const switches = await readDriverSwitches(dataDir, TWO);
  assert.deepEqual(switchedOn(drivers, switches), []);
  for (const pin of [NORMAL, DURESS]) {
    const { outcome, session } = await profiles.unlock(pin);
    assert.notEqual(outcome, 'reject');
    for (const driver of drivers) assert.ok(session.identity(driver.id));
    session.lock();
  }
  await profiles.close();

});
