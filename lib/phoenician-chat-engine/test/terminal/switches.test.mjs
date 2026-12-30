import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { EXIT, NO_NETWORK } from '../../terminal/run.js';
import { DRIVER_SWITCHES_FILE, writeDriverSwitches } from '../../src/session/switches.js';
import { CHANGE_LATER_WORDS, DELIVERY_WORDS } from '../../desktop/renderer/words.js';
import { MODES } from '../engine/helpers.mjs';
import { tempDir } from '../helpers.mjs';
import { runTerminal, openSlotProfiles } from '../fast-kdf.mjs';

function brandOver(drivers, defaultDrivers) {
  return {
    id: 'test-phoenician',
    dataDirName: 'test-phoenician',
    legalNotice: 'Test notice',
    drivers: drivers.map((driver) => ({ id: driver.id, create: () => driver })),
    defaultDrivers,
    carrier: 'the fake network',
    bridgeName: 'testPhoenician',
  };
}

function scriptedIo(pins, answers = []) {
  const queue = [...pins];
  const replies = [...answers];
  const asked = [];
  const secretAsked = [];
  let out = '';
  let err = '';
  const output = new PassThrough();
  const errors = new PassThrough();
  output.on('data', (chunk) => { out += chunk; });
  errors.on('data', (chunk) => { err += chunk; });
  return {
    io: {
      input: new PassThrough(),
      output,
      errors,
      readSecret: async () => {
        secretAsked.push(err.length);
        if (queue.length === 0) throw new Error('no more PINs scripted');
        return new TextEncoder().encode(queue.shift());
      },
      ask: async (question) => {
        asked.push(question);
        return replies.shift() ?? '';
      },
    },
    asked,
    secretAsked,
    out: () => out,
    err: () => err,
  };
}

const twoDrivers = () => [MODES['tox-like']().driver, MODES['simplex-like']().driver];

test('a new profile writes every driver\'s switch from the brand defaults', async () => {
  const dataDir = await tempDir();
  const run = scriptedIo(['first-pin-1', 'first-pin-1', 'first-pin-1']);
  const brand = brandOver(twoDrivers(), { tox: false, simplex: false });
  assert.equal(await runTerminal({ brand, argv: ['--data-dir', dataDir], io: run.io }), EXIT.OK);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, DRIVER_SWITCHES_FILE), 'utf8')), { v: 1, drivers: { simplex: false, tox: false } });
});

test('with every driver switched off an unlock says no network is on and leaves drivers.json as it was, under either PIN', async () => {
  const dataDir = await tempDir();
  const drivers = twoDrivers();
  const profiles = await openSlotProfiles(dataDir, { drivers });
  (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
  await profiles.close();
  await writeDriverSwitches(dataDir, { tox: false, simplex: false });
  const file = path.join(dataDir, DRIVER_SWITCHES_FILE);
  const bytes = await fs.readFile(file);
  const { mtimeMs } = await fs.stat(file);

  const results = [];
  for (const pin of ['normal-pin-1', 'duress-pin-1']) {
    const run = scriptedIo([pin]);
    const code = await runTerminal({
      brand: brandOver(twoDrivers(), { tox: true, simplex: true }), argv: ['--data-dir', dataDir], io: run.io, rooms: false,
    });
    results.push({ code, out: run.out(), err: run.err() });
  }
  assert.deepEqual(results[1], results[0]);
  assert.equal(results[0].code, EXIT.OK);
  assert.equal(results[0].err, `${NO_NETWORK}\n`);
  assert.ok((await fs.readFile(file)).equals(bytes));
  assert.equal((await fs.stat(file)).mtimeMs, mtimeMs);
});

function labelledBrand(defaultDrivers) {
  return {
    ...brandOver(twoDrivers(), defaultDrivers),
    networkMarks: { tox: 'Direct', simplex: 'Relays' },
  };
}

test('first run asks about each network that is off by default, with the network words, and a yes starts both', async () => {
  const dataDir = await tempDir();
  const run = scriptedIo(['first-pin-1', 'first-pin-1', 'first-pin-1'], ['y']);
  run.io.input.end('/networks\n/quit\n');
  assert.equal(await runTerminal({ brand: labelledBrand({ tox: false, simplex: true }), argv: ['--data-dir', dataDir], io: run.io }), EXIT.OK);
  assert.equal(run.asked.length, 1);
  assert.match(run.asked[0], /Direct/);
  for (const words of ['Networks', DELIVERY_WORDS.direct, CHANGE_LATER_WORDS]) assert.ok(run.err().includes(words), words);
  assert.ok(!run.err().includes(DELIVERY_WORDS.relays), 'a network on by default is not asked about');
  assert.ok(run.err().indexOf(CHANGE_LATER_WORDS) + CHANGE_LATER_WORDS.length <= run.secretAsked[0], 'the questions come before the passphrase');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, DRIVER_SWITCHES_FILE), 'utf8')), { v: 1, drivers: { simplex: true, tox: true } });
  assert.equal(run.out().split('\n').filter((l) => / - On\.$/.test(l)).length, 2, run.out());
});

test('first run with no answer keeps the defaults', async () => {
  const dataDir = await tempDir();
  const run = scriptedIo(['first-pin-1', 'first-pin-1', 'first-pin-1'], ['']);
  run.io.input.end('/quit\n');
  assert.equal(await runTerminal({ brand: labelledBrand({ tox: false, simplex: true }), argv: ['--data-dir', dataDir], io: run.io }), EXIT.OK);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, DRIVER_SWITCHES_FILE), 'utf8')), { v: 1, drivers: { simplex: true, tox: false } });
});

test('--new-profile with a profile present asks nothing about networks', async () => {
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers: twoDrivers() });
  (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
  await profiles.close();
  await writeDriverSwitches(dataDir, { tox: false, simplex: true });
  const run = scriptedIo(['other-pin-1', 'other-pin-1', 'other-pin-1'], ['y']);
  run.io.input.end('/quit\n');
  assert.equal(await runTerminal({ brand: labelledBrand({ tox: false, simplex: true }), argv: ['--data-dir', dataDir, '--new-profile'], io: run.io }), EXIT.OK);
  assert.deepEqual(run.asked, []);
  assert.ok(!run.err().includes(CHANGE_LATER_WORDS));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, DRIVER_SWITCHES_FILE), 'utf8')), { v: 1, drivers: { simplex: true, tox: false } });
});

test('a one-driver build asks nothing on first run', async () => {
  const dataDir = await tempDir();
  const run = scriptedIo(['first-pin-1', 'first-pin-1', 'first-pin-1'], ['y']);
  run.io.input.end('/quit\n');
  const brand = brandOver([MODES['tox-like']().driver], { tox: false });
  await runTerminal({ brand, argv: ['--data-dir', dataDir], io: run.io });
  assert.deepEqual(run.asked, []);
});
