import test from 'node:test';
import assert from 'node:assert/strict';
import { modesFor, settle, changeOf } from './helpers.mjs';
import { makeRoomUser, restartRoomUser, roomClock } from '../helpers/roomEngine.mjs';

const DAY = 86400;
const strandedOf = async (user) => {
  const [contact] = await user.engine.contacts();
  return [contact.stranded, contact.strandedRing];
};
const textsOf = async (user, id) => (await user.engine.history(id)).filter((line) => !line.notNow).map((line) => line.text);

for (const [index, [mode, makeNet]] of modesFor('storeAndForward').entries()) {
  for (const days of index === 0 ? [30, 400] : [30]) {
    test(`${mode}: a room whose clock ran ${days} days ahead recovers with a ring reset and a new key`, async (t) => {
      const net = makeNet();
      const clock = roomClock();
      const bobClock = roomClock();
      let alice = await makeRoomUser(t, net, `ahead alice ${days} ${mode}`, clock);
      const bob = await makeRoomUser(t, net, `ahead bob ${days} ${mode}`, bobClock);
      const run = () => settle(net, [alice.engine, bob.engine]);
      const { id: aId } = await alice.engine.addFriend(await bob.engine.myAddress(), 'Bob');
      await run();
      const { id: bId } = await bob.engine.acceptRequest(bob.engine.pendingRequests()[0].requester, 'Alice');
      await run();
      for (const [retention, text] of [['1h', 'expires'], ['forever', 'stays']]) {
        await alice.engine.setRetention(aId, retention);
        await bob.engine.setRetention(bId, retention);
        await bob.engine.send(bId, text);
        await run();
      }
      assert.deepEqual(await textsOf(alice, aId), ['expires', 'stays']);

      const real = clock.s;
      clock.s = real + days * DAY;
      await alice.engine.tendDeadlines();
      for (const c of [clock, bobClock]) Object.assign(c, { s: real + 60, mono: 60 });
      alice = await restartRoomUser(t, net, alice);
      await alice.engine.tendDeadlines();
      await run();
      assert.deepEqual(await strandedOf(alice), [true, true]);
      assert.deepEqual(await textsOf(alice, aId), ['stays'], 'a clock set back without a reset revives nothing');
      await assert.rejects(alice.engine.send(aId, 'too early'), { code: 'STRANDED' });

      await alice.engine.resetExpiringKeys();
      assert.deepEqual(await strandedOf(alice), [true, false], 'the reset is done and New key is next');
      assert.deepEqual(await textsOf(alice, aId), ['stays']);
      await alice.engine.rotateKey(aId);
      await run();
      await bob.engine.acceptKeyChange(bId, await changeOf(bob, bId));
      await run();
      assert.deepEqual(await strandedOf(alice), [false, false]);
      await alice.engine.send(aId, 'back again');
      await bob.engine.send(bId, 'and to you');
      await run();
      assert.ok((await textsOf(bob, bId)).includes('back again'));
      assert.ok((await textsOf(alice, aId)).includes('and to you'));

      alice = await restartRoomUser(t, net, alice);
      await run();
      assert.deepEqual(await strandedOf(alice), [false, false]);
      assert.deepEqual((await alice.engine.history(aId)).map((line) => line.text), ['back again', 'and to you'], 'the new key cleared the older history');
    });
  }
}
