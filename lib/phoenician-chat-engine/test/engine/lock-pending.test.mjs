import test from 'node:test';
import assert from 'node:assert/strict';
import { MODES, pair, holdTimers, advance } from './helpers.mjs';
import { HISTORY_SAVE_DELAY_MS } from '../../src/engine/engine.js';
import { png, withSendGate } from '../desktop/helpers.mjs';

function unhandledRejections(t) {
  const seen = [];
  const note = (reason) => seen.push(reason);
  process.on('unhandledRejection', note);
  t.after(() => process.off('unhandledRejection', note));
  return seen;
}

test('a lock with a history save and an outbox send pending leaves no unhandled rejection', async (t) => {
  const seen = unhandledRejections(t);
  const net = MODES['simplex-like']();
  const { gate, driver } = withSendGate(net.driver);
  const { alice, aId } = await pair(t, net, 'request', { drivers: [driver] });
  holdTimers(t);
  gate.held = true;
  await alice.engine.sendImage(aId, png(8000));
  await alice.session.lock();
  gate.release();
  await advance(t, HISTORY_SAVE_DELAY_MS, alice);
  await alice.engine.stop().catch(() => {});
  await new Promise(setImmediate);
  assert.deepEqual(seen, []);
});
