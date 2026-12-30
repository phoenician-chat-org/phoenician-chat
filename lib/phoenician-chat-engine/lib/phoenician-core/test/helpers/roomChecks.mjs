import assert from 'node:assert/strict';
import { bytesFrom, counter } from './roomReference.mjs';
import { pairWorld, otherSlot } from './roomWorld.mjs';

const cell = (seed, { owe, pred = bytesFrom(`${seed} pred`, 16), phase = 2, next = 0, direction = 0 }) => ({
  valid: true, cid: bytesFrom(`${seed} cid`, 16), pred, owe, phase, next, direction,
});

export function cursorWriteSparesTheCountingCell(impl) {
  const fsid = bytesFrom('fsid', 16);
  const counting = cell('counting', { owe: fsid });
  const orphan = cell('orphan', { owe: bytesFrom('unnamed sid', 16), pred: counting.cid, phase: 0 });
  for (const cells of [[counting, orphan], [orphan, counting]]) {
    const index = impl.countingCell(cells, fsid);
    assert.equal(cells[index], counting);
    const { target, pred } = impl.cursorWriteTarget(cells, index);
    assert.notEqual(target, index);
    assert.deepEqual(pred, counting.cid);
  }
}

export async function failedTagCallIsNotInvalid(impl) {
  const slot = bytesFrom('a head slot', impl.ROOM_HEAD_SLOT_BYTES);
  const failing = async () => { throw new Error('keystore call failed'); };
  await assert.rejects(impl.checkHeadSlot(slot, failing), /keystore call failed/);
}

export function cellKeyFollowsTheStep(impl) {
  const layout = impl.regionLayout({ stateBlocks: 2, cellCount: 3, cellBlocks: 1, spares: 2, cursorEvery: 2 });
  const cursor = { phase: impl.ROOM_PHASE.finish, direction: impl.ROOM_DIRECTION.up, next: 2 };
  const expected = Array.from({ length: layout.blocks }, (_, index) => (layout.blocks - 1 - index < cursor.next ? 'next' : 'current'));
  const chosen = Array.from({ length: layout.blocks }, (_, index) => impl.cellKeyForBlock(cursor, layout, index));
  assert.deepEqual(chosen, expected);
}

export async function trialOpenDoesEqualWork(impl) {
  const world = await pairWorld('equal work');
  const slots = [{ sid: world.sid, pred: world.pred, records: world.records }, otherSlot('equal work')];
  const runs = {};
  for (const [name, keys] of Object.entries({ real: world.real, duress: world.duress, wrong: await impl.pinKeys(bytesFrom('wrong A', 32)) })) {
    const { count, counts } = counter();
    const result = await impl.trialOpenRecords({ keys, slots, current: 0 }, { count });
    runs[name] = { counts, matched: result.matched };
  }
  assert.equal(runs.real.matched, 1);
  assert.equal(runs.duress.matched, 1);
  assert.equal(runs.wrong.matched, 0);
  assert.deepEqual(runs.real.counts, runs.wrong.counts);
  assert.deepEqual(runs.duress.counts, runs.wrong.counts);
}

export async function duressCommitLeavesTheRealRecordDead(impl) {
  const world = await pairWorld('destroy');
  const slots = [{ sid: world.sid, pred: world.pred, records: world.records }, otherSlot('destroy')];
  const opened = await impl.trialOpenRecords({ keys: world.duress, slots, current: 0 });
  assert.equal(opened.fields.mode, impl.ROOM_MODE.freshAtOpen);
  const sid = bytesFrom('destroy next sid', 16);
  const { records, own } = await impl.commitRecords({
    keys: world.duress, D: bytesFrom('destroy D', 32), position: opened.position, keepOther: 0,
    rho: opened.fields.rho, S: opened.fields.S, sid, pred: world.sid,
    previousOther: world.records[1 - opened.position],
  });
  const fromOwnS = impl.duressKeysOf(own.S);
  for (const record of records) {
    assert.equal((await impl.openRecord(world.real, record)).ok, 0);
    assert.equal((await impl.openRecord(fromOwnS, record)).ok, 0);
    assert.notDeepEqual(record, world.records[1 - opened.position]);
  }
}

export function decodeDoesEqualWork(impl) {
  const capacity = impl.roomStateCapacity();
  const full = Object.fromEntries(impl.ROOM_STATE_SECTIONS.map(({ name, bytes }) => [name, bytesFrom(`full ${name}`, bytes - 4)]));
  const inputs = {
    full: impl.encodeRoomState(full),
    empty: impl.encodeRoomState({}),
    partial: impl.encodeRoomState({ cells: bytesFrom('partial', 100), history: bytesFrom('history', 1000) }),
    dummy: bytesFrom('dummy', capacity),
    damagedPadding: impl.encodeRoomState({}).map((b, i) => (i === 10 ? 1 : b)),
  };
  const counts = Object.fromEntries(Object.entries(inputs).map(([name, bytes]) => {
    const { count, counts: c } = counter();
    impl.decodeRoomState(bytes, undefined, { count });
    return [name, c];
  }));
  assert.equal(counts.full.bytes, capacity - impl.ROOM_STATE_SECTIONS.length * 4);
  for (const name of ['empty', 'partial', 'dummy', 'damagedPadding']) assert.deepEqual(counts[name], counts.full, name);
}

export function contentDecodeDoesEqualWork(impl) {
  const capacity = impl.roomStateCapacity();
  const fullTables = Object.fromEntries(Object.entries(impl.ROOM_RECORD_TABLES).map(([name, { count, bytes }]) => [
    name, Array.from({ length: count }, (_, r) => bytesFrom(`full ${name} ${r}`, bytes - 2)),
  ]));
  const inputs = {
    full: impl.encodeRoomContent({ ...fullTables, flags: bytesFrom('flags', 60) }),
    empty: impl.encodeRoomContent({}),
    firstRecordsOnly: impl.encodeRoomContent({ contacts: [bytesFrom('one contact', 900)], history: [bytesFrom('one line', 40), new Uint8Array(0), bytesFrom('third', 5)] }),
    dummy: bytesFrom('dummy content', capacity),
    damagedRecordPad: impl.encodeRoomContent({ history: [bytesFrom('short', 3)] }),
  };
  const historyAt = impl.ROOM_STATE_SECTIONS.slice(0, impl.ROOM_STATE_SECTIONS.findIndex((s) => s.name === 'history')).reduce((sum, s) => sum + s.bytes, 0);
  inputs.damagedRecordPad[historyAt + 4 + 2 + 10] = 1;
  const counts = Object.fromEntries(Object.entries(inputs).map(([name, bytes]) => {
    const { count, counts: c } = counter();
    impl.decodeRoomContent(bytes, undefined, { count });
    return [name, c];
  }));
  const tableRecords = Object.values(impl.ROOM_RECORD_TABLES).reduce((sum, { count }) => sum + count, 0);
  assert.equal(counts.full.record, tableRecords);
  for (const name of ['empty', 'firstRecordsOnly', 'dummy', 'damagedRecordPad']) assert.deepEqual(counts[name], counts.full, name);
  assert.equal(impl.decodeRoomContent(inputs.damagedRecordPad).ok, false);
  assert.equal(impl.decodeRoomContent(inputs.firstRecordsOnly).ok, true);
}
