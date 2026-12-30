import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MODES } from '../engine/helpers.mjs';
import { holdSlotFiles, settlesWithin } from '../helpers/slotHolds.mjs';
import {
  befriend, makeHost, png, withSendGate,
} from './helpers.mjs';

const UNORDERED_REACH_MS = 1000;

test('the lock reply comes after a store call the engine left in flight', async (t) => {
  const net = MODES['simplex-like']();
  const { gate, driver } = withSendGate(net.driver);
  const a = await makeHost(t, net, { drivers: [driver], rooms: false });
  const b = await makeHost(t, net, { rooms: false });
  await a.value('profile:create', { pin: 'alice-pin-1', confirm: 'alice-pin-1' });
  await b.value('profile:create', { pin: 'bob-pin-1', confirm: 'bob-pin-1' });
  const { aId } = await befriend(net, a, b);
  const [slotId] = await fs.readdir(path.join(a.dataDir, 'slots'));
  const holds = holdSlotFiles(t, a.dataDir);
  gate.held = true;
  await a.value('image:send', { contactId: aId, bytes: png(8000) });
  const contactRead = holds.hold('readFile', holds.slotFile(slotId));
  gate.release();
  await contactRead.reached;
  const order = [];
  const finished = contactRead.finished.then(() => order.push('store call'));
  const lock = a.call('session:lock').then((reply) => {
    order.push('lock reply');
    return reply;
  });
  await settlesWithin(lock, UNORDERED_REACH_MS);
  contactRead.release();
  await finished;
  assert.equal((await lock).ok, true);
  assert.deepEqual(order, ['store call', 'lock reply']);
});
