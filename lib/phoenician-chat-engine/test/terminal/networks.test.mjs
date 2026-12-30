import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { DRIVER_SWITCHES_FILE, readDriverSwitches } from '../../src/session/switches.js';
import { createController } from '../../terminal/controller.js';
import { terminalCapabilities, EXIT } from '../../terminal/run.js';
import { DELIVERY_WORDS, NEXT_UNLOCK_WORDS } from '../../desktop/renderer/words.js';
import { makeUser, settle } from '../engine/helpers.mjs';
import { withCapabilities } from '../desktop/helpers.mjs';
import { tempDir } from '../helpers.mjs';
import { STELE_MARK } from '../fixtures/marks.mjs';
import { NETWORK_TERMS } from '../../src/text/networkTerms.js';
import { runTerminal } from '../fast-kdf.mjs';

function twoNets() {
  const tox = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  const simplex = createFakeDriverNetwork({
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
  });
  const both = {
    get wire() { return { length: tox.wire.length + simplex.wire.length }; },
    settle: async () => {
      await tox.settle();
      await simplex.settle();
    },
  };
  const drivers = [
    withCapabilities(tox.driver, { address: false, history: false, retention: false }),
    withCapabilities(simplex.driver, { addById: false, reactions: false }),
  ];
  return { both, drivers };
}

const NETWORKS = [
  { id: 'tox', label: 'Taw', delivery: 'direct' },
  { id: 'simplex', label: 'Relays', delivery: 'relays' },
];

function attach(engine, running, { networks = NETWORKS, saved = { tox: true, simplex: true } } = {}) {
  const out = [];
  const calls = [];
  const writes = [];
  let stored = { ...saved };
  const recorded = new Proxy(engine, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (!['addFriend', 'createInvitation', 'addContact'].includes(property)) return value.bind(target);
      return (...args) => {
        calls.push([property, args.at(-1)]);
        return value.apply(target, args);
      };
    },
  });
  const controller = createController({
    engine: recorded,
    capabilities: terminalCapabilities(running),
    write: (line) => out.push(line),
    confirm: async () => 'yes',
    networks,
    startedOn: saved,
    driverSwitches: {
      read: async () => Object.freeze({ ...stored }),
      write: async (next) => {
        writes.push(next);
        stored = { ...next };
      },
    },
  });
  const lines = async (line) => {
    const before = out.length;
    await controller.handleLine(line);
    await controller.flush();
    return out.slice(before);
  };
  return {
    controller, lines, calls, writes, out,
  };
}

const shownAfter = (lines, prefix) => lines.find((l) => l.startsWith(`  ${prefix}`)).trim();

async function linkedTwice(t, options) {
  const nets = twoNets();
  const alice = await makeUser(t, nets.both, { drivers: nets.drivers });
  const bob = await makeUser(t, nets.both, { drivers: nets.drivers });
  const a = attach(alice.engine, nets.drivers, options);
  const b = attach(bob.engine, nets.drivers, options);
  const quiet = async () => {
    for (let i = 0; i < 2; i += 1) await settle(nets.both, [alice.engine, bob.engine]);
    await a.controller.flush();
    await b.controller.flush();
  };
  await a.lines(`/add ${shownAfter(await b.lines('/id'), 'tox:')} Bob`);
  await quiet();
  assert.ok((await b.lines('/requests')).some((l) => l.startsWith('  #1 [Taw]  ')));
  await b.lines('/accept 1 Alice');
  await b.lines('/use Relays');
  const link = shownAfter(await b.lines('/invite Relay Alice'), 'simplex-invite:');
  await a.lines('/use simplex');
  await a.lines(`/connect ${link} Relay Bob`);
  await quiet();
  return {
    nets, alice, bob, a, b, quiet,
  };
}

test('two networks: contacts, chats and requests carry the network label, and /use picks the network for new contacts', async (t) => {
  const { a, b } = await linkedTwice(t);
  assert.deepEqual(b.calls, [['createInvitation', 'simplex']]);
  assert.deepEqual(a.calls, [['addFriend', 'tox'], ['addContact', 'simplex']]);

  const rows = await a.lines('/contacts');
  assert.ok(rows.some((r) => / [●○] Bob \[Taw\] - /.test(r)), rows.join('\n'));
  assert.ok(rows.some((r) => / [●○] Relay Bob \[Relays\] - /.test(r)), rows.join('\n'));
  assert.equal((await a.lines('/chat Bob'))[0], '— Bob [Taw] (kept 1 day) —');
  assert.match((await a.lines('/chat Relay Bob'))[0], /^— Relay Bob \[Relays\] \(/);

  assert.deepEqual(await b.lines('/add tox:abc Someone'), ['Error: This network cannot add a contact by address.']);
  assert.deepEqual(await b.lines('/use taw'), ['/add, /invite and /connect now use Taw.']);
  assert.deepEqual(await b.lines('/use nowhere'), ['Error: No network called "nowhere". See /networks.']);
  await b.lines('/invite Direct Alice');
  assert.deepEqual(b.calls.at(-1), ['createInvitation', 'tox']);

  const help = (await a.lines('/help')).join('\n');
  for (const command of ['/networks', '/network <name> on|off', '/use <name>']) assert.ok(help.includes(`  ${command}`), command);
});

test('two networks: /networks says what each does and /network writes every network\'s switch, from the next unlock', async (t) => {
  const { a } = await linkedTwice(t);
  const listed = await a.lines('/networks');
  assert.equal(listed[0], `Networks on this device. ${NEXT_UNLOCK_WORDS}`);
  assert.ok(listed.includes('  Taw (tox) - On.'), listed.join('\n'));
  assert.ok(listed.includes(`    ${DELIVERY_WORDS.direct}`));
  assert.ok(listed.includes(`    ${DELIVERY_WORDS.relays}`));

  assert.deepEqual(await a.lines('/network relays off'), [`Relays is switched off on this device. ${NEXT_UNLOCK_WORDS}`]);
  assert.deepEqual(a.writes, [{ tox: true, simplex: false }]);
  assert.ok((await a.lines('/networks')).includes('  Relays (simplex) - Stops the next time you unlock. New contacts go here.'));
  for (const bad of ['/network', '/network tox', '/network tox maybe', '/network tox constructor', '/network tox on now']) {
    assert.deepEqual(await a.lines(bad), ['Error: Usage: /network <name> on|off'], bad);
  }
  assert.deepEqual(await a.lines('/network elsewhere on'), ['Error: No network called "elsewhere". See /networks.']);
  assert.equal(a.writes.length, 1);
});

test('two networks: a two-route contact\'s message lines name the route each took, a one-route contact\'s lines none', async (t) => {
  const nets = twoNets();
  const users = [];
  for (let i = 0; i < 3; i += 1) users.push(await makeUser(t, nets.both, { drivers: nets.drivers }));
  const [alice, bob, carol] = users;
  const [a, b, c] = users.map((u) => attach(u.engine, nets.drivers));
  const quiet = async () => {
    for (let i = 0; i < 2; i += 1) await settle(nets.both, users.map((u) => u.engine));
    for (const end of [a, b, c]) await end.controller.flush();
  };
  await b.lines('/use Relays');
  const link = shownAfter(await b.lines('/invite Alice'), 'simplex-invite:');
  await a.lines('/use simplex');
  await a.lines(`/connect ${link} Bob`);
  await c.lines(`/add ${shownAfter(await a.lines('/id'), 'tox:')} Alice`);
  await quiet();
  await a.lines('/accept 1 Carol');
  await quiet();
  const idOf = async (user, name) => (await user.engine.contacts()).find((x) => x.name === name).id;
  const [bobId, aliceId, carolAlice] = [await idOf(alice, 'Bob'), await idOf(bob, 'Alice'), await idOf(carol, 'Alice')];
  await alice.engine.offerRoute(bobId, 'tox');
  await quiet();
  await bob.engine.acceptRouteOffer(aliceId);
  await quiet();

  await bob.engine.setRoutePolicy(aliceId, 'tox');
  await bob.engine.send(aliceId, 'direct');
  await quiet();
  await bob.engine.setRoutePolicy(aliceId, 'simplex');
  await bob.engine.send(aliceId, 'relayed');
  await carol.engine.send(carolAlice, 'one route');
  await quiet();
  const shown = (out, text) => out.find((l) => l.endsWith(`: ${text}`));
  assert.match(shown(a.out, 'direct'), /^\[\d\d:\d\d\] Bob \[Taw\]: direct$/);
  assert.match(shown(a.out, 'relayed'), /^\[\d\d:\d\d\] Bob \[Relays\]: relayed$/);
  assert.match(shown(a.out, 'one route'), /^\[\d\d:\d\d\] Carol: one route$/);

  const again = attach(alice.engine, nets.drivers);
  const kept = await again.lines('/chat Bob');
  assert.match(shown(kept, 'direct'), /^\[\d\d:\d\d\] Bob \[Taw\]: direct$/);
  assert.match(shown(kept, 'relayed'), /^\[\d\d:\d\d\] Bob \[Relays\]: relayed$/);
  await alice.engine.setRoutePolicy(bobId, 'simplex');
  assert.match(shown(await again.lines('hello there'), 'hello there'), /^\[\d\d:\d\d\] #\d+ → Bob \[Relays\]: hello there$/);
  assert.doesNotMatch([...a.out, ...kept].join('\n'), /faster|safer|better|recommended/i);
});

test('two networks: /group new takes the network first, and the group is made on it', async (t) => {
  const nets = twoNets();
  const alice = await makeUser(t, nets.both, { drivers: nets.drivers });
  const a = attach(alice.engine, nets.drivers);
  assert.deepEqual(await a.lines('/groups'), ['No groups. Make one with /group new <network> <name>.']);
  assert.deepEqual(await a.lines('/group new'), ['Error: Usage: /group new <network> <name>']);
  assert.deepEqual(await a.lines('/group new Crew'), ['Error: Usage: /group new <network> <name>']);
  assert.deepEqual(await a.lines('/group new nowhere Crew'), ['Error: No network called "nowhere". See /networks.']);
  assert.deepEqual(await a.lines('/group new Relays Relay crew'), ['Created the Relays group "Relay crew". Invite contacts with /group invite Relay crew <contact>.']);
  assert.deepEqual(await a.lines('/group new taw Tox crew'), ['Created the Taw group "Tox crew". Invite contacts with /group invite Tox crew <contact>.']);
  const groups = await alice.engine.groups();
  assert.deepEqual(groups.map((g) => [g.name, g.transport]).sort(), [['Relay crew', 'simplex'], ['Tox crew', 'tox']]);
  const help = (await a.lines('/help')).join('\n');
  assert.ok(help.includes('  /group new <network> <name>  make a group on one network'), help);
});

test('one network: /group new <name> makes the group on the one network, and /help says so', async (t) => {
  const net = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096 });
  const user = await makeUser(t, net, { drivers: [net.driver] });
  const one = attach(user.engine, [net.driver], { networks: [] });
  assert.deepEqual(await one.lines('/groups'), ['No groups. Make one with /group new <name>.']);
  assert.deepEqual(await one.lines('/group new'), ['Error: Usage: /group new <name>']);
  assert.deepEqual(await one.lines('/group new Crew'), ['Created the group "Crew". Invite contacts with /group invite Crew <contact>.']);
  assert.equal((await user.engine.groups())[0].transport, 'tox');
  const help = (await one.lines('/help')).join('\n');
  assert.ok(help.includes('  /group new <name>            make a group'), help);
  assert.doesNotMatch(help, /<network> <name>/);
});

test('one network: no label, no /networks, /network or /use, and /help is as before', async (t) => {
  const net = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096 });
  const user = await makeUser(t, net, { drivers: [net.driver] });
  const one = attach(user.engine, [net.driver], { networks: [] });
  for (const command of ['/networks', '/network tox off', '/use tox']) assert.deepEqual(await one.lines(command), ['Error: This app has one network.'], command);
  assert.doesNotMatch((await one.lines('/help')).join('\n'), /\/networks|\/use/);
  assert.equal(one.writes.length, 0);
});

function scriptedIo(pins) {
  const queue = [...pins];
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
        if (queue.length === 0) throw new Error('no more PINs scripted');
        return new TextEncoder().encode(queue.shift());
      },
      ask: async () => 'n',
    },
    out: () => out,
    err: () => err,
  };
}

test('runTerminal labels networks from the brand marks and writes drivers.json from /network', async () => {
  const { drivers } = twoNets();
  const brand = {
    id: 'test-phoenician',
    dataDirName: 'test-phoenician',
    legalNotice: 'Test notice',
    drivers: drivers.map((driver) => ({ id: driver.id, create: () => driver })),
    defaultDrivers: { tox: false, simplex: true },
    networkMarks: { tox: STELE_MARK, simplex: 'Relays' },
    carrier: 'the fake network',
    bridgeName: 'testPhoenician',
  };
  const dataDir = await tempDir();
  const run = scriptedIo(['first-pin-1', 'first-pin-1']);
  const done = runTerminal({ brand, argv: ['--data-dir', dataDir, '--idle-lock', '0'], io: run.io });
  const deadline = Date.now() + 30_000;
  while (!run.out().includes('Unlocked.') && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 5); });
  run.io.input.write('/networks\n');
  run.io.input.write('/network taw on\n');
  run.io.input.write('/quit\n');
  assert.equal(await done, EXIT.OK);
  assert.match(run.out(), /Taw \(tox\) - Off\./);
  assert.match(run.out(), /Relays \(simplex\) - On\./);
  assert.match(run.out(), /Taw is switched on on this device\./);
  assert.deepEqual(await readDriverSwitches(dataDir, brand), { tox: true, simplex: true });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, DRIVER_SWITCHES_FILE), 'utf8')), { v: 1, drivers: { simplex: true, tox: true } });
});

test('runTerminal shows SimpleX\'s conditions of use at create while SimpleX is on, and again when /network turns it on', async () => {
  const { drivers } = twoNets();
  const brand = {
    id: 'test-phoenician',
    dataDirName: 'test-phoenician',
    legalNotice: 'Test notice',
    drivers: drivers.map((driver) => ({ id: driver.id, create: () => driver })),
    defaultDrivers: { tox: false, simplex: true },
    networkMarks: { tox: 'Taw', simplex: 'Relays' },
    carrier: 'the fake network',
    bridgeName: 'testPhoenician',
  };
  const address = NETWORK_TERMS.simplex.address;
  const dataDir = await tempDir();
  const run = scriptedIo(['first-pin-1', 'first-pin-1']);
  const done = runTerminal({ brand, argv: ['--data-dir', dataDir, '--idle-lock', '0'], io: run.io });
  const deadline = Date.now() + 30_000;
  while (!run.out().includes('Unlocked.') && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 5); });
  const atCreate = run.err().split('\n');
  assert.ok(atCreate.some((line) => line.endsWith(address)), 'the address is printed at create');
  assert.ok(atCreate.findIndex((line) => line.endsWith(address)) < atCreate.findIndex((line) => line.startsWith('Choose a passphrase')));
  run.io.input.write('/network taw on\n');
  run.io.input.write('/network relays off\n');
  run.io.input.write('/network relays on\n');
  run.io.input.write('/quit\n');
  assert.equal(await done, EXIT.OK);
  const lines = run.out().split('\n');
  const at = (prefix) => lines.findIndex((line) => line.includes(prefix));
  const shownAt = lines.flatMap((line, i) => (line.endsWith(address) ? [i] : []));
  assert.equal(shownAt.length, 1, 'once, after the switch is turned on');
  assert.ok(shownAt[0] > at('Relays is switched on'));
  assert.ok(at('Relays is switched off') < at('Relays is switched on'));
});

test('runTerminal starts a network switched on with /network the next time you unlock', async () => {
  const { drivers } = twoNets();
  const brand = {
    id: 'test-phoenician',
    dataDirName: 'test-phoenician',
    legalNotice: 'Test notice',
    drivers: drivers.map((driver) => ({ id: driver.id, create: () => driver })),
    defaultDrivers: { tox: false, simplex: true },
    networkMarks: { tox: 'Taw', simplex: 'Relays' },
    carrier: 'the fake network',
    bridgeName: 'testPhoenician',
  };
  const dataDir = await tempDir();
  const run = scriptedIo(['first-pin-1', 'first-pin-1', 'first-pin-1']);
  const done = runTerminal({ brand, argv: ['--data-dir', dataDir, '--idle-lock', '0'], io: run.io });
  const unlockedTimes = async (n) => {
    const deadline = Date.now() + 30_000;
    while (run.out().split('Unlocked.').length - 1 < n && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 5); });
  };
  await unlockedTimes(1);
  run.io.input.write('/network taw on\n');
  run.io.input.write('/networks\n');
  run.io.input.write('/lock\n');
  await unlockedTimes(2);
  const beforeSecondList = run.out().length;
  run.io.input.write('/networks\n');
  run.io.input.write('/quit\n');
  assert.equal(await done, EXIT.OK);
  assert.match(run.out().slice(0, beforeSecondList), /Taw \(tox\) - Starts the next time you unlock\./);
  assert.match(run.out().slice(beforeSecondList), /Taw \(tox\) - On\./);
  assert.match(run.out().slice(beforeSecondList), /Relays \(simplex\) - On\./);
});
