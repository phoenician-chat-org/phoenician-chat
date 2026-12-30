import test from 'node:test';
import assert from 'node:assert/strict';
import {
  modesFor, makeUser, restart, connect, settle,
  changeOf,
} from './helpers.mjs';
import { EXPIRY_INTERVAL_MS } from '../../src/engine/engine.js';

const DAY = 24 * 60 * 60 * 1000;

async function pairAt(t, net, clock) {
  const now = () => clock.t;
  const alice = await makeUser(t, net, { now });
  const bob = await makeUser(t, net, { now });
  const { aId, bId } = await connect(net, alice, bob);
  return {
    alice, bob, aId, bId, now,
  };
}

async function runPassAt(t, net, user, now, others) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const again = await restart(t, net, user, user.pin, { now });
  t.mock.timers.tick(EXPIRY_INTERVAL_MS);
  await again.engine.idle();
  t.mock.timers.reset();
  await settle(net, [again.engine, ...others.map((o) => o.engine)]);
  return again;
}

const viewOf = async (user, id) => (await user.engine.contacts()).find((c) => c.id === id);

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: a clock 30 days ahead while unlocked strands the contact once it is set back; sends are refused with nothing queued, and a ring reset plus a new key recover`, async (t) => {
    const net = makeNet();
    const clock = { t: Date.UTC(2027, 0, 10) };
    const p = await pairAt(t, net, clock);
    const realTime = clock.t;
    clock.t = realTime + 30 * DAY;
    let alice = await runPassAt(t, net, p.alice, p.now, [p.bob]);
    clock.t = realTime;
    alice = await restart(t, net, alice, alice.pin, { now: p.now });
    await settle(net, [alice.engine, p.bob.engine]);

    assert.deepEqual([(await viewOf(alice, p.aId)).stranded, (await viewOf(alice, p.aId)).strandedRing], [true, true]);
    assert.equal((await viewOf(p.bob, p.bId)).stranded, false, 'the side whose clock never jumped is not stranded');
    await assert.rejects(alice.engine.send(p.aId, 'from the future'), { code: 'STRANDED' });
    assert.equal((await viewOf(alice, p.aId)).queued, 0);
    assert.equal((await alice.engine.history(p.aId)).some((l) => l.text === 'from the future'), false);
    await p.bob.engine.send(p.bId, 'to a stranded side');
    await settle(net, [alice.engine, p.bob.engine]);
    assert.equal((alice.events.message ?? []).some((m) => m.text === 'to a stranded side'), false, 'nothing new is read');

    await alice.engine.resetExpiringKeys();
    assert.deepEqual([(await viewOf(alice, p.aId)).stranded, (await viewOf(alice, p.aId)).strandedRing], [true, false], 'the reset alone does not move the chains back');
    await alice.engine.rotateKey(p.aId);
    await settle(net, [alice.engine, p.bob.engine]);
    await p.bob.engine.acceptKeyChange(p.bId, await changeOf(p.bob, p.bId));
    await settle(net, [alice.engine, p.bob.engine]);
    assert.equal((await viewOf(alice, p.aId)).stranded, false);
    await alice.engine.send(p.aId, 'back again');
    await p.bob.engine.send(p.bId, 'and to you');
    await settle(net, [alice.engine, p.bob.engine]);
    assert.ok(p.bob.events.message.some((m) => m.text === 'back again'));
    assert.ok(alice.events.message.some((m) => m.text === 'and to you'));
  });

  test(`${mode}: a jump smaller than the grace strands nothing`, async (t) => {
    const net = makeNet();
    const clock = { t: Date.UTC(2027, 0, 10) };
    const p = await pairAt(t, net, clock);
    const realTime = clock.t;
    clock.t = realTime + 30 * 60 * 1000;
    let alice = await runPassAt(t, net, p.alice, p.now, [p.bob]);
    clock.t = realTime;
    alice = await restart(t, net, alice, alice.pin, { now: p.now });
    await settle(net, [alice.engine, p.bob.engine]);
    assert.equal((await viewOf(alice, p.aId)).stranded, false);
    await alice.engine.send(p.aId, 'fine');
    await settle(net, [alice.engine, p.bob.engine]);
    assert.ok(p.bob.events.message.some((m) => m.text === 'fine'));
  });
}
