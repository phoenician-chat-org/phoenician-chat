import test from 'node:test';
import assert from 'node:assert/strict';
import * as room from '../../js/lib/room.js';
const { scanRooms, roomPinTaken } = room;
import { bytesFrom, counter } from '../helpers/roomReference.mjs';
import { pairWorld, soleWorld, otherSlot } from '../helpers/roomWorld.mjs';

const refuses = (code) => (error) => error instanceof room.RoomError && error.code === code;

async function pairContainer(id) {
  const world = await pairWorld(id);
  return {
    id, readable: 1, current: 0, seed: id, world,
    slots: [{ sid: world.sid, pred: world.pred, records: world.records }, otherSlot(id)],
  };
}

async function soleContainer(id) {
  const world = await soleWorld(id);
  return {
    id, readable: 1, current: 1, seed: id, world,
    slots: [otherSlot(id), { sid: world.sid, pred: world.pred, records: world.records }],
  };
}

function unreadable(id) {
  return { id, readable: 0, current: 0, seed: id, slots: [otherSlot(`${id} a`), otherSlot(`${id} b`)] };
}

function typed(roles) {
  const calls = [];
  const derive = (container) => {
    calls.push(container.id);
    const role = roles[container.id] ?? 'nobody';
    return bytesFrom(`A ${container.seed} ${role}`, 32);
  };
  return { derive, calls };
}

async function run(containers, roles) {
  const { derive, calls } = typed(roles);
  const { count, counts } = counter();
  const result = await scanRooms({ containers, derive }, { count });
  return { result, counts, calls };
}

async function layouts() {
  return [
    [await pairContainer('a')],
    [await pairContainer('a'), await soleContainer('b')],
    [await soleContainer('a'), unreadable('b'), await pairContainer('c')],
  ];
}

test('the scan derives once per container, in id order, and does not stop at a match', async () => {
  for (const containers of await layouts()) {
    const runs = [await run(containers, {})];
    for (const container of containers.filter((c) => c.readable)) {
      const roles = container.world.real ? ['real', 'duress'] : ['sole'];
      for (const role of roles) runs.push(await run(containers, { [container.id]: role }));
    }
    assert.equal(runs[0].result.matched, 0);
    for (const { result } of runs.slice(1)) assert.equal(result.matched, 1);
    for (const { counts, calls } of runs) {
      assert.deepEqual(counts, runs[0].counts);
      assert.deepEqual(calls, containers.map((c) => c.id));
    }
    assert.equal(runs[0].counts.derive, containers.length);
  }
});

test('the scan opens the matching container\'s own record and hands back its keys', async () => {
  const containers = [await soleContainer('a'), unreadable('b'), await pairContainer('c')];
  const real = (await run(containers, { c: 'real' })).result;
  assert.equal(real.index, 2);
  assert.equal(real.position, 1);
  assert.deepEqual(real.keys, containers[2].world.real);
  assert.equal(room.decodePayload(real.payload).mode, room.ROOM_MODE.room);
  const duress = (await run(containers, { c: 'duress' })).result;
  assert.equal(duress.index, 2);
  assert.equal(duress.position, 0);
  assert.deepEqual(duress.keys, containers[2].world.duress);
  assert.equal(room.decodePayload(duress.payload).mode, room.ROOM_MODE.freshAtOpen);
  const sole = (await run(containers, { a: 'sole' })).result;
  assert.equal(sole.index, 0);
  assert.deepEqual(sole.keys, containers[0].world.sole);
});

test('an unreadable container never matches, even when its records would open', async () => {
  const container = await pairContainer('a');
  const { result } = await run([{ ...container, readable: 0 }], { a: 'real' });
  assert.equal(result.matched, 0);
});

test('a legacy collision prefers a record that is not fresh-at-open, then the lowest id', async () => {
  const containers = [await pairContainer('a'), await pairContainer('b'), await soleContainer('c')];
  assert.equal((await run(containers, { a: 'duress', b: 'real' })).result.index, 1);
  assert.equal((await run(containers, { a: 'real', b: 'duress' })).result.index, 0);
  assert.equal((await run(containers, { a: 'duress', b: 'duress' })).result.index, 0);
  assert.equal((await run(containers, { a: 'duress', b: 'duress', c: 'sole' })).result.index, 2);
  assert.equal((await run(containers, { b: 'real', c: 'sole' })).result.index, 1);
  const quiet = await run(containers, {});
  for (const roles of [{ a: 'duress', b: 'real' }, { a: 'real', b: 'real', c: 'sole' }]) {
    assert.deepEqual((await run(containers, roles)).counts, quiet.counts);
  }
});

test('roomPinTaken reports a PIN that opens a record of any container as taken, and no other PIN', async () => {
  const containers = [await pairContainer('a'), await soleContainer('b')];
  const taken = async (roles) => {
    const { derive } = typed(roles);
    const { count, counts } = counter();
    return { taken: await roomPinTaken({ containers, derive }, { count }), counts };
  };
  const free = await taken({});
  assert.equal(free.taken, 0);
  for (const roles of [{ a: 'real' }, { a: 'duress' }, { b: 'sole' }, { a: 'real', b: 'sole' }]) {
    const result = await taken(roles);
    assert.equal(result.taken, 1);
    assert.deepEqual(result.counts, free.counts);
  }
});

test('roomPinTaken also reports a PIN that matches an old-format hash, and derives once for every old-format profile', async () => {
  const containers = [await soleContainer('a')];
  const oldSlots = [
    { salt: 'x', hashes: [bytesFrom('x normal', 32), bytesFrom('x duress', 32)] },
    { salt: 'y', hashes: [bytesFrom('y normal', 32)] },
  ];
  const check = async (pin) => {
    const { count, counts } = counter();
    const deriveOld = (slot) => bytesFrom(`${slot.salt} ${pin}`, 32);
    const taken = await roomPinTaken({ containers, derive: typed({}).derive, oldSlots, deriveOld }, { count });
    return { taken, counts };
  };
  const miss = await check('other');
  assert.equal(miss.taken, 0);
  for (const pin of ['normal', 'duress']) {
    const hit = await check(pin);
    assert.equal(hit.taken, 1);
    assert.deepEqual(hit.counts, miss.counts);
  }
  assert.equal(miss.counts.deriveOld, 2);
});

test('the scan refuses unordered ids, a missing derivation and a wrong-sized key', async () => {
  const a = await soleContainer('a');
  const b = await soleContainer('b');
  const { derive } = typed({});
  await assert.rejects(scanRooms({ containers: [b, a], derive }), refuses('BAD_ORDER'));
  await assert.rejects(scanRooms({ containers: [a, a], derive }), refuses('BAD_ORDER'));
  await assert.rejects(scanRooms({ containers: [a] }), refuses('BAD_INPUT'));
  await assert.rejects(scanRooms({ containers: [], derive }), refuses('BAD_INPUT'));
  await assert.rejects(scanRooms({ containers: [{ ...a, readable: 2 }], derive }), refuses('BAD_INPUT'));
  await assert.rejects(scanRooms({ containers: [a], derive: () => new Uint8Array(31) }), refuses('BAD_INPUT'));
  await assert.rejects(roomPinTaken({ containers: [a], derive, oldSlots: [{ hashes: [] }] }), refuses('BAD_INPUT'));
});
