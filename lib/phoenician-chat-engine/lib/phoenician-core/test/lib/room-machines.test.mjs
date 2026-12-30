import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as room from '../../js/lib/room.js';
import { HEAD_EVENTS, CURSOR_EVENTS, sequences, headRun, cursorRun } from '../helpers/roomMachines.mjs';

const reference = JSON.parse(readFileSync(new URL('../fixtures/room-reference-answers.json', import.meta.url), 'utf8'));
const key = (events) => events.join(' > ');

test('every sequence of up to three commits and stops over two head slots leaves the last landed slot current', () => {
  let cases = 0;
  for (const events of sequences(HEAD_EVENTS)) {
    for (const step of headRun(events)) {
      assert.equal(room.currentHeadSlot(step.slots), step.expected, `${key(events)} at ${step.event}`);
    }
    cases += 1;
  }
  assert.equal(cases, 5 + 25 + 125);
});

test('every sequence of up to three commits, pass writes and stops over two cursor cells keeps a counting cell with the last landed write', () => {
  let cases = 0;
  for (const events of sequences(CURSOR_EVENTS)) {
    for (const step of cursorRun(events)) {
      const counting = room.countingCell(step.cells, step.fsid);
      assert.equal(counting, step.expected, `${key(events)} at ${step.event}`);
      assert.notEqual(room.cursorWriteTarget(step.cells, counting).target, counting);
    }
    cases += 1;
  }
  assert.equal(cases, 7 + 49 + 343);
});

test('slot currency agrees with an independent reading of the same rule on every machine case', () => {
  for (const events of sequences(HEAD_EVENTS)) {
    const answers = headRun(events).map((step) => room.currentHeadSlot(step.slots));
    assert.deepEqual(answers, reference.head[key(events)], key(events));
  }
});

test('the counting cell agrees with an independent reading of the same rule on every machine case', () => {
  for (const events of sequences(CURSOR_EVENTS)) {
    const answers = cursorRun(events).map((step) => room.countingCell(step.cells, step.fsid));
    assert.deepEqual(answers, reference.cursor[key(events)], key(events));
  }
});

test('block positions agree with an independent reading of the shift scheme over two regions', () => {
  const layout = room.regionLayout({ stateBlocks: 2, cellCount: 3, cellBlocks: 1, spares: 2, cursorEvery: 2 });
  for (const { direction, owed, next, index, position } of reference.positions) {
    assert.equal(room.blockPosition({ direction, next, owed }, layout, index), position, JSON.stringify({ direction, owed, next, index }));
  }
});
