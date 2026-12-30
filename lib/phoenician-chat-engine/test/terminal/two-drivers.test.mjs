import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { startEngine } from '../../src/engine/engine.js';
import { imageMaxBytes } from '../../src/engine/media.js';
import { createController, requestRef } from '../../terminal/controller.js';
import { terminalCapabilities, terminalImageMaxBytes } from '../../terminal/run.js';
import { makeUser, settle } from '../engine/helpers.mjs';
import { withCapabilities } from '../desktop/helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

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
    withCapabilities(tox.driver, {
      invite: false, address: false, history: false, retention: false,
    }),
    withCapabilities(simplex.driver, { addById: false, reactions: false }),
  ];
  return { both, drivers };
}

const RECORDED = new Set(['addFriend', 'createInvitation', 'addContact', 'acceptRequest', 'declineRequest', 'myAddress']);

function attach(engine, running) {
  const out = [];
  const calls = [];
  const recorded = new Proxy(engine, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (!RECORDED.has(property)) return value.bind(target);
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
    imageMaxBytes: terminalImageMaxBytes(running),
    transportImageMaxBytes: Object.fromEntries(running.map((d) => [d.id, imageMaxBytes(d)])),
  });
  const lines = async (line) => {
    const before = out.length;
    await controller.handleLine(line);
    await controller.flush();
    return out.slice(before);
  };
  return {
    controller, out, lines, calls,
  };
}

const shownAfter = (lines, prefix) => lines.find((l) => l.startsWith(`  ${prefix}`)).trim();

async function linkedTwice(t) {
  const nets = twoNets();
  const alice = await makeUser(t, nets.both, { drivers: nets.drivers });
  const bob = await makeUser(t, nets.both, { drivers: nets.drivers });
  const a = attach(alice.engine, nets.drivers);
  const b = attach(bob.engine, nets.drivers);
  const quiet = async () => {
    for (let i = 0; i < 2; i += 1) await settle(nets.both, [alice.engine, bob.engine]);
    await a.controller.flush();
    await b.controller.flush();
  };

  const bobId = shownAfter(await b.lines('/id'), 'tox:');
  assert.ok(shownAfter(await b.lines('/address'), 'simplex:'));
  await a.lines(`/add ${bobId} Bob`);
  await quiet();
  assert.equal(bob.engine.pendingRequests()[0].transport, 'tox');
  assert.match((await b.lines('/accept 1 Alice')).join('\n'), /Accepted\. Alice is now a contact/);
  const link = shownAfter(await a.lines('/invite Relay Bob'), 'simplex-invite:');
  await b.lines(`/connect ${link} Relay Alice`);
  await quiet();
  return {
    nets, alice, bob, a, b, quiet,
  };
}

test('terminalCapabilities is the one driver\'s with one, and the union of the switched-on ones with two', () => {
  const { drivers } = twoNets();
  assert.equal(terminalCapabilities([drivers[0]]), drivers[0].capabilities);
  const union = terminalCapabilities(drivers);
  for (const name of ['addById', 'invite', 'address', 'history', 'retention', 'presence', 'storeAndForward']) assert.equal(union[name], true, name);
  assert.equal(union.media, drivers[0].capabilities.media);
  assert.equal(terminalImageMaxBytes(drivers), Math.max(imageMaxBytes(drivers[0]), imageMaxBytes(drivers[1])));
  assert.equal(terminalImageMaxBytes([drivers[1]]), imageMaxBytes(drivers[1]));
});

test('requestRef never takes the network a request arrived on for its ref', () => {
  assert.equal(requestRef({ transport: 'tox', receivedAt: 1 }), null);
  assert.equal(requestRef({ requestId: 3, receivedAt: 1, transport: 'simplex' }), 3);
});

test('two drivers: /add, /invite and /connect go to the network with the capability, and /accept to the request\'s', async (t) => {
  const {
    alice, bob, a, b,
  } = await linkedTwice(t);
  assert.deepEqual(a.calls, [['addFriend', 'tox'], ['createInvitation', 'simplex']]);
  assert.deepEqual(b.calls, [['myAddress', 'tox'], ['myAddress', 'simplex'], ['acceptRequest', 'tox'], ['addContact', 'simplex']]);
  const byName = async (user) => Object.fromEntries((await user.engine.contacts()).map((c) => [c.name, c.transport]));
  assert.deepEqual(await byName(alice), { Bob: 'tox', 'Relay Bob': 'simplex' });
  assert.deepEqual(await byName(bob), { Alice: 'tox', 'Relay Alice': 'simplex' });

  const help = (await a.lines('/help')).join('\n');
  for (const command of ['/id ', '/add ', '/address ', '/invite ', '/connect ', '/keep ', '/clear ', '/clear-all ']) {
    assert.ok(help.includes(`  ${command}`), `/help lists ${command}`);
  }
});

test('two drivers: /keep, /clear and kept history follow each contact\'s network', async (t) => {
  const {
    nets, alice, a, b, quiet,
  } = await linkedTwice(t);
  assert.deepEqual(await a.lines('/keep Bob 1h'), ['Error: This network keeps no messages.']);
  assert.deepEqual(await a.lines('/clear Bob'), ['Error: This network keeps no messages.']);
  assert.match((await a.lines('/keep Relay 1h'))[0], /Messages with Relay Bob are now kept 1 hour/);

  await b.lines('/chat Relay Alice');
  await b.lines('kept over relays');
  await quiet();
  a.controller.detach();
  const again = attach(alice.engine, nets.drivers);
  assert.ok((await again.lines('/chat Relay Bob')).some((l) => /^\[\d\d:\d\d\] Relay Bob: kept over relays$/.test(l)));
  const onTox = await again.lines('/chat Bob');
  assert.deepEqual(onTox.slice(0, 1), ['— Bob (kept 1 day) —']);
  assert.ok(!onTox.some((l) => l.includes('kept over relays')));
});

test('two drivers: a contact whose network is switched off is listed and refused, the other network goes on', async (t) => {
  const {
    nets, alice, bob, quiet,
  } = await linkedTwice(t);
  await quiet();
  await alice.shutdown();
  const profiles = await openSlotProfiles(alice.dataDir, { drivers: nets.drivers });
  const { session } = await profiles.unlock(alice.pin);
  const engine = await startEngine({ session, drivers: [nets.drivers[0]], switchedOff: [nets.drivers[1]] });
  t.after(async () => {
    await engine.stop().catch(() => {});
    session.lock();
    await profiles.close();
  });
  const a = attach(engine, [nets.drivers[0]]);
  await settle(nets.both, [engine, bob.engine]);

  const rows = await a.lines('/contacts');
  assert.ok(rows.some((r) => r.includes('Relay Bob') && r.endsWith('its network is not running')), rows.join('\n'));
  assert.ok(rows.some((r) => r.includes(' Bob - ') && !r.includes('not running')), rows.join('\n'));
  const opened = await a.lines('/chat Relay Bob');
  assert.ok(opened.includes('(That contact\'s network is not running. Nothing can be sent or received until it is.)'), opened.join('\n'));
  assert.match((await a.lines('/keep 1h'))[0], /^Error: /);
  assert.match((await a.lines('/chat Bob'))[0], /^— Bob /);
  assert.match((await a.lines('still here'))[0], /→ Bob: still here$/);
});
