import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkCommitOrder, checkCursorNeverOverCounting, checkEqualWork, checkPassLength, checkRegionSyncsBeforeCursor,
  checkSessionStopsAfterFailedSync, checkStartSyncsRoomsFirst, checkTmpOrder,
} from '../helpers/roomChecks.mjs';
import { VARIANTS, variantStore } from '../helpers/roomVariants.mjs';

const TEETH = [
  ['headBeforeOweCell', 'the commit order check', (s) => checkCommitOrder(s)],
  ['phasesFromOweCell', 'the pass length check', (s) => checkPassLength(s)],
  ['cursorOverCounting', 'the counting cell check', (s) => checkCursorNeverOverCounting(s)],
  ['oneRegionSynced', 'the region sync check', (s) => checkRegionSyncsBeforeCursor(s)],
  ['goesOnAfterFailedSync', 'the failed sync check', (s) => checkSessionStopsAfterFailedSync(s)],
  ['markerBeforeTree', 'the .tmp order check', (s) => checkTmpOrder(s)],
  ['listsBeforeSync', 'the start sync check', (s) => checkStartSyncsRoomsFirst(s)],
  ['skipsUnopenableBlocks', 'the core operations check', (s) => checkEqualWork(s)],
];

for (const [name, id, check] of TEETH) {
  test(`${id} fails on a store where ${VARIANTS[name].rule} is broken (${name})`, async () => {
    await assert.rejects(check(await variantStore(name)), assert.AssertionError);
  });
}
