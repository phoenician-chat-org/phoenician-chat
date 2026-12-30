import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DRIVER_SWITCHES_FILE, writeDriverSwitches, readDriverSwitches } from '../../src/session/switches.js';
import { NO_NETWORK, ONE_NETWORK } from '../../desktop/host.js';
import { tempDir } from '../helpers.mjs';
import { MODES, makeHost, withCapabilities } from './helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const twoDrivers = () => [MODES['tox-like']().driver, MODES['simplex-like']().driver];
const switchesFile = (dataDir) => path.join(dataDir, DRIVER_SWITCHES_FILE);
const BRAND = { drivers: [{ id: 'tox' }, { id: 'simplex' }], defaultDrivers: { tox: false, simplex: true } };

test('profile:create writes every driver\'s switch, on and off', async (t) => {
  const { value, dataDir } = await makeHost(t, null, { drivers: twoDrivers(), switches: { tox: false, simplex: true } });
  assert.equal(await value('profile:create', { pin: 'first-pin-1', confirm: 'first-pin-1' }), true);
  assert.deepEqual(await readDriverSwitches(dataDir, BRAND), { tox: false, simplex: true });
  assert.deepEqual(JSON.parse(await fs.readFile(switchesFile(dataDir), 'utf8')), { v: 1, drivers: { simplex: true, tox: false } });
});

test('profile:unlock never writes drivers.json and gives one answer, under either PIN', async (t) => {
  const dataDir = await tempDir();
  const drivers = twoDrivers();
  const profiles = await openSlotProfiles(dataDir, { drivers });
  (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
  await profiles.close();
  await writeDriverSwitches(dataDir, { tox: true, simplex: false });
  const bytes = await fs.readFile(switchesFile(dataDir));
  const { mtimeMs } = await fs.stat(switchesFile(dataDir));

  const renamed = [];
  const realRename = fs.rename;
  fs.rename = async function recordedRename(from, to) {
    renamed.push(path.basename(String(to)));
    return realRename.call(this, from, to);
  };
  t.after(() => { fs.rename = realRename; });

  const answers = [];
  for (const pin of ['normal-pin-1', 'duress-pin-1']) {
    const h = await makeHost(t, null, {
      dataDir, drivers: twoDrivers(), switches: { tox: true, simplex: false }, rooms: false,
    });
    answers.push(await h.call('profile:unlock', { pin }));
    await h.value('session:lock');
    await h.host.close();
  }
  assert.deepEqual(answers, [{ ok: true, value: true }, { ok: true, value: true }]);
  assert.ok(!renamed.includes(DRIVER_SWITCHES_FILE));
  assert.ok((await fs.readFile(switchesFile(dataDir))).equals(bytes));
  assert.equal((await fs.stat(switchesFile(dataDir))).mtimeMs, mtimeMs);
});

test('with every driver switched off the host unlocks, says no network is on and refuses the network channels', async (t) => {
  const { value, failure, host } = await makeHost(t, null, { drivers: twoDrivers(), switches: { tox: false, simplex: false } });
  assert.equal(await value('profile:create', { pin: 'first-pin-1', confirm: 'first-pin-1' }), true);
  assert.equal(host.unlocked, true);
  assert.equal((await value('app:state')).unlocked, true);
  const overview = await value('chat:overview');
  assert.equal(overview.noNetwork, true);
  assert.equal(overview.online, false);
  assert.deepEqual([overview.contacts, overview.requests, overview.groups], [[], [], []]);
  assert.ok(Object.values(overview.capabilities).every((on) => on === false));
  assert.equal(await failure('chat:send', { contactId: 'abc', text: 'hi' }), NO_NETWORK);
  assert.equal(await failure('chat:history', { contactId: 'abc' }), NO_NETWORK);
  assert.match(await failure('chat:invite', { name: 'Carol' }), /no invitation links/);
  assert.equal(await value('session:lock'), true);
  assert.equal(host.unlocked, false);
  assert.equal(await failure('chat:overview'), 'locked');
  assert.equal(await value('profile:unlock', { pin: 'first-pin-1' }), true);
  assert.equal((await value('chat:overview')).noNetwork, true);
});

test('the overview lists the switched-off networks with their capabilities, in two-driver builds only', async (t) => {
  const off = (overview) => overview.switchedOff.map(({ id, capabilities }) => [id, capabilities.addById, capabilities.invite]);
  const cases = [
    [{ tox: false, simplex: true }, [['tox', true, true]]],
    [{ tox: true, simplex: true }, []],
    [{ tox: false, simplex: false }, [['tox', true, true], ['simplex', true, true]]],
  ];
  for (const [switches, expected] of cases) {
    const { value } = await makeHost(t, null, { drivers: twoDrivers(), switches });
    await value('profile:create', { pin: 'first-pin-1', confirm: 'first-pin-1' });
    assert.deepEqual(off(await value('chat:overview')), expected, JSON.stringify(switches));
  }
  const { value } = await makeHost(t, MODES['tox-like']());
  await value('profile:create', { pin: 'first-pin-1', confirm: 'first-pin-1' });
  assert.equal((await value('chat:overview')).switchedOff, undefined);
});

test('a switched-on driver among switched-off ones is the one the host runs', async (t) => {
  const [tox, simplex] = twoDrivers();
  for (const [switches, invite] of [[{ tox: false, simplex: true }, true], [{ tox: true, simplex: false }, false]]) {
    const { value } = await makeHost(t, null, { drivers: [withCapabilities(tox, { invite: false }), simplex], switches });
    assert.equal(await value('profile:create', { pin: 'first-pin-1', confirm: 'first-pin-1' }), true);
    const overview = await value('chat:overview');
    assert.equal(overview.noNetwork, undefined);
    assert.equal(overview.capabilities.invite, invite);
  }
});

test('the switches screen answers only after unlock, and only in a build with more than one network', async (t) => {
  const { failure, value } = await makeHost(t, null, { drivers: twoDrivers(), switches: { tox: false, simplex: true } });
  assert.equal(await failure('drivers:read'), 'locked');
  assert.equal(await failure('drivers:write', { switches: { tox: true, simplex: true } }), 'locked');
  assert.equal(await value('profile:create', { pin: 'first-pin-1', confirm: 'first-pin-1' }), true);
  assert.deepEqual(await value('drivers:read'), {
    drivers: [
      { id: 'tox', on: false, startedOn: false, running: false, delivery: 'direct' },
      { id: 'simplex', on: true, startedOn: true, running: true, delivery: 'relays' },
    ],
  });
  await value('session:lock');
  assert.equal(await failure('drivers:read'), 'locked');

  const one = await makeHost(t, null, { drivers: [MODES['tox-like']().driver] });
  await one.value('profile:create', { pin: 'first-pin-1', confirm: 'first-pin-1' });
  assert.equal(await one.failure('drivers:read'), ONE_NETWORK);
  assert.equal(await one.failure('drivers:write', { switches: { tox: true } }), ONE_NETWORK);
});

test('drivers:write takes a boolean for every driver of the build, writes them all, and changes nothing until the next unlock', async (t) => {
  const { failure, value, dataDir } = await makeHost(t, null, { drivers: twoDrivers(), switches: { tox: false, simplex: true } });
  await value('profile:create', { pin: 'first-pin-1', confirm: 'first-pin-1' });
  const created = await fs.readFile(switchesFile(dataDir));
  for (const switches of [
    undefined, null, [], 'tox', { tox: true }, { tox: true, simplex: 'yes' }, { tox: true, simplex: true, other: true },
    { tox: 1, simplex: true }, { __proto__: { tox: true }, simplex: true },
  ]) assert.equal(await failure('drivers:write', { switches }), 'invalid network switches', JSON.stringify(switches));
  assert.ok((await fs.readFile(switchesFile(dataDir))).equals(created));

  assert.equal(await value('drivers:write', { switches: { simplex: false, tox: true } }), true);
  const written = await fs.readFile(switchesFile(dataDir));
  assert.equal(written.length, created.length);
  assert.deepEqual(await readDriverSwitches(dataDir, BRAND), { tox: true, simplex: false });
  assert.deepEqual((await value('drivers:read')).drivers.map(({ id, on, startedOn, running }) => [id, on, startedOn, running]), [
    ['tox', true, false, false], ['simplex', false, true, true],
  ]);
  const overview = await value('chat:overview');
  assert.deepEqual(overview.transports.map(({ id, delivery }) => [id, delivery]), [['simplex', 'relays']]);
});

const FIRST_PIN = { pin: 'first-pin-1', confirm: 'first-pin-1' };

const laneRows = async (value) => (await value('drivers:read')).drivers.map(({ id, on, startedOn, running }) => [id, on, startedOn, running]);

test('a saved change runs at the next unlock: save Tox on, lock, unlock, and both lanes run', async (t) => {
  const toxNet = MODES['tox-like']();
  const simplex = MODES['simplex-like']().driver;
  const peer = await makeHost(t, toxNet);
  await peer.value('profile:create', { pin: 'peer-pin-1', confirm: 'peer-pin-1' });
  const { value, failure, host } = await makeHost(t, null, { drivers: [toxNet.driver, simplex], switches: { tox: false, simplex: true } });
  await value('profile:create', FIRST_PIN);
  assert.deepEqual((await value('chat:overview')).transports.map(({ id }) => id), ['simplex']);
  assert.equal(await value('drivers:write', { switches: { tox: true, simplex: true } }), true);
  assert.deepEqual(await laneRows(value), [['tox', true, false, false], ['simplex', true, true, true]]);
  await value('session:lock');
  assert.equal(await value('profile:unlock', { pin: FIRST_PIN.pin }), true);
  assert.deepEqual(await laneRows(value), [['tox', true, true, true], ['simplex', true, true, true]]);
  const overview = await value('chat:overview');
  assert.deepEqual(overview.transports.map(({ id }) => id), ['tox', 'simplex']);
  assert.equal(overview.capabilities.addById, true);
  assert.equal(host.capabilities.addById, true);
  const added = await value('chat:add', { toxId: await peer.value('chat:address'), name: 'Peer', transport: 'tox' });
  assert.equal(added.transport, 'tox');

  assert.equal(await value('drivers:write', { switches: { tox: true, simplex: false } }), true);
  await value('session:lock');
  assert.equal(await value('profile:unlock', { pin: FIRST_PIN.pin }), true);
  assert.deepEqual(await laneRows(value), [['tox', true, true, true], ['simplex', false, false, false]]);
  assert.deepEqual((await value('chat:overview')).transports.map(({ id }) => id), ['tox']);
  assert.equal(await failure('chat:invite', { name: 'Carol', transport: 'simplex' }), 'invalid network');
});

async function unlockAfterSave(t, dataDir, pin) {
  const h = await makeHost(t, null, {
    dataDir, drivers: twoDrivers(), switches: { tox: false, simplex: true }, rooms: false,
  });
  assert.equal(await h.value('profile:unlock', { pin: 'normal-pin-1' }), true);
  assert.equal(await h.value('drivers:write', { switches: { tox: true, simplex: true } }), true);
  await h.value('session:lock');
  const bytes = await fs.readFile(switchesFile(dataDir));
  const { mtimeMs } = await fs.stat(switchesFile(dataDir));
  const renamed = [];
  const realRename = fs.rename;
  fs.rename = async function recordedRename(from, to) {
    renamed.push(path.basename(String(to)));
    return realRename.call(this, from, to);
  };
  let observed;
  try {
    const answer = await h.call('profile:unlock', { pin });
    const overview = await h.value('chat:overview');
    observed = {
      answer,
      lanes: await laneRows(h.value),
      transports: overview.transports.map(({ id, online, delivery }) => [id, online, delivery]),
      capabilities: overview.capabilities,
      events: h.events.map((e) => e.type),
      renamed: [...renamed],
    };
  } finally {
    fs.rename = realRename;
  }
  observed.switchesUnchanged = (await fs.readFile(switchesFile(dataDir))).equals(bytes) && (await fs.stat(switchesFile(dataDir))).mtimeMs === mtimeMs;
  await h.value('session:lock');
  return observed;
}

test('an unlock after a save starts the saved set and leaves drivers.json as it was, under either PIN', async (t) => {
  const made = await tempDir();
  const profiles = await openSlotProfiles(made, { drivers: twoDrivers() });
  (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
  await profiles.close();
  await writeDriverSwitches(made, { tox: false, simplex: true });
  const observe = async (pin) => {
    const dataDir = await tempDir();
    await fs.cp(made, dataDir, { recursive: true });
    return unlockAfterSave(t, dataDir, pin);
  };
  const normal = await observe('normal-pin-1');
  const duress = await observe('duress-pin-1');
  assert.deepEqual(normal.answer, { ok: true, value: true });
  assert.deepEqual(normal.lanes, [['tox', true, true, true], ['simplex', true, true, true]]);
  assert.ok(!normal.renamed.includes(DRIVER_SWITCHES_FILE));
  assert.equal(normal.switchesUnchanged, true);
  assert.deepEqual(duress, normal);
});

test('a first profile created with switches writes them and starts every chosen network, Tox contacts included', async (t) => {
  const toxNet = MODES['tox-like']();
  const simplex = MODES['simplex-like']().driver;
  const peer = await makeHost(t, toxNet);
  await peer.value('profile:create', { pin: 'peer-pin-1', confirm: 'peer-pin-1' });
  const { value, dataDir, host } = await makeHost(t, null, { drivers: [toxNet.driver, simplex], switches: { tox: false, simplex: true } });
  assert.equal(await value('profile:create', { ...FIRST_PIN, switches: { simplex: true, tox: true } }), true);
  assert.deepEqual(await readDriverSwitches(dataDir, BRAND), { tox: true, simplex: true });
  const overview = await value('chat:overview');
  assert.deepEqual(overview.transports.map(({ id }) => id), ['tox', 'simplex']);
  assert.equal(overview.capabilities.addById, true);
  assert.equal(host.capabilities.addById, true);
  assert.deepEqual((await value('drivers:read')).drivers.map(({ id, on, startedOn, running }) => [id, on, startedOn, running]), [
    ['tox', true, true, true], ['simplex', true, true, true],
  ]);
  const added = await value('chat:add', { toxId: await peer.value('chat:address'), name: 'Peer', transport: 'tox' });
  assert.equal(added.transport, 'tox');
});

test('a first profile created without switches writes the started set, as before', async (t) => {
  const { value, dataDir } = await makeHost(t, null, { drivers: twoDrivers(), switches: { tox: false, simplex: true } });
  assert.equal(await value('profile:create', FIRST_PIN), true);
  assert.deepEqual(await readDriverSwitches(dataDir, BRAND), { tox: false, simplex: true });
  assert.deepEqual((await value('chat:overview')).transports.map(({ id }) => id), ['simplex']);
});

test('switches at creation are refused once a profile exists, and nothing is written or created', async (t) => {
  const { value, failure, dataDir } = await makeHost(t, null, { drivers: twoDrivers(), switches: { tox: false, simplex: true } });
  await value('profile:create', FIRST_PIN);
  await value('session:lock');
  const bytes = await fs.readFile(switchesFile(dataDir));
  const { mtimeMs } = await fs.stat(switchesFile(dataDir));
  const second = { pin: 'second-pin-1', confirm: 'second-pin-1' };
  await failure('profile:create', { ...second, switches: { tox: true, simplex: true } });
  assert.ok((await fs.readFile(switchesFile(dataDir))).equals(bytes));
  assert.equal((await fs.stat(switchesFile(dataDir))).mtimeMs, mtimeMs);
  assert.equal(await value('profile:unlock', { pin: 'second-pin-1' }), false);
});

test('malformed switches at creation are refused before anything is created', async (t) => {
  const { value, failure, dataDir } = await makeHost(t, null, { drivers: twoDrivers(), switches: { tox: false, simplex: true } });
  for (const switches of [
    null, [], 'tox', { tox: true }, { tox: true, simplex: 'yes' }, { tox: true, simplex: true, other: true },
    { tox: 1, simplex: true }, { __proto__: { tox: true }, simplex: true },
  ]) assert.equal(await failure('profile:create', { ...FIRST_PIN, switches }), 'invalid network switches', JSON.stringify(switches));
  await assert.rejects(fs.stat(switchesFile(dataDir)), { code: 'ENOENT' });
  assert.equal((await value('app:state')).hasProfiles, false);
});

test('a first-run choice with every network off unlocks with no network', async (t) => {
  const { value } = await makeHost(t, null, { drivers: twoDrivers(), switches: { tox: false, simplex: true } });
  assert.equal(await value('profile:create', { ...FIRST_PIN, switches: { tox: false, simplex: false } }), true);
  assert.equal((await value('chat:overview')).noNetwork, true);
});

test('drivers.json has the same byte length for every first-run choice', async (t) => {
  const lengths = new Set();
  for (const tox of [false, true]) {
    for (const simplex of [false, true]) {
      const { value, dataDir } = await makeHost(t, null, { drivers: twoDrivers(), switches: { tox: false, simplex: true } });
      await value('profile:create', { ...FIRST_PIN, switches: { tox, simplex } });
      lengths.add((await fs.readFile(switchesFile(dataDir))).length);
    }
  }
  assert.equal(lengths.size, 1);
});

test('app:state lists the networks only before the first profile or under the create permit, and never in a one-driver build', async (t) => {
  const { value } = await makeHost(t, null, { drivers: twoDrivers(), switches: { tox: false, simplex: true } });
  assert.deepEqual((await value('app:state')).networks, [
    { id: 'tox', on: false, delivery: 'direct' },
    { id: 'simplex', on: true, delivery: 'relays' },
  ]);
  await value('profile:create', FIRST_PIN);
  assert.equal('networks' in await value('app:state'), false);
  await value('session:lock');
  assert.equal('networks' in await value('app:state'), false);

  const one = await makeHost(t, null, { drivers: [MODES['tox-like']().driver] });
  assert.equal('networks' in await one.value('app:state'), false);
});
test('after New Identity the create form offers the networks and writes the choice, with other profiles on the device or none', async (t) => {
  for (const others of [false, true]) {
    const dataDir = await tempDir();
    const profiles = await openSlotProfiles(dataDir, { drivers: twoDrivers() });
    (await profiles.create({ normalPin: 'first-pin-1', duressPin: 'first-duress-1' })).lock();
    if (others) (await profiles.create({ normalPin: 'other-pin-1', duressPin: 'other-duress-1' })).lock();
    await profiles.close();
    await writeDriverSwitches(dataDir, { tox: false, simplex: true });
    const { value, failure } = await makeHost(t, null, { dataDir, drivers: twoDrivers(), switches: { tox: false, simplex: true } });
    await value('profile:unlock', { pin: 'first-pin-1' });
    const reply = await value('profile:new-identity', { pin: 'first-pin-1' });
    const shown = [
      { id: 'tox', on: false, delivery: 'direct' },
      { id: 'simplex', on: true, delivery: 'relays' },
    ];
    assert.deepEqual(reply.networks, shown);
    assert.deepEqual((await value('app:state')).networks, shown);
    assert.equal(await value('profile:create', { pin: 'fresh-pin-1', confirm: 'fresh-pin-1', switches: { tox: true, simplex: true } }), true);
    assert.deepEqual(await readDriverSwitches(dataDir, BRAND), { tox: true, simplex: true });
    await value('session:lock');
    assert.equal('networks' in await value('app:state'), false);
    await failure('profile:create', { pin: 'again-pin-1', confirm: 'again-pin-1', switches: { tox: false, simplex: true } });
  }
});
