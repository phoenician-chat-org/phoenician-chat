import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as room from '../../js/lib/room.js';
import * as checks from '../helpers/roomChecks.mjs';
import { WRONG_VARIANTS } from '../helpers/roomVariants.mjs';

const REQUIREMENT = {
  cursorWriteSparesTheCountingCell: 'a cursor write goes to the cell that does not count',
  failedTagCallIsNotInvalid: 'a failed tag call reaches the caller',
  cellKeyFollowsTheStep: 'the cell key follows the step',
  trialOpenDoesEqualWork: 'a trial open opens every record',
  duressCommitLeavesTheRealRecordDead: 'a commit without keepOther leaves the other record dead',
  decodeDoesEqualWork: 'decoding a room state reads every section',
  contentDecodeDoesEqualWork: 'decoding the room content reads every record',
};

for (const [name, { rule, impl }] of Object.entries(WRONG_VARIANTS)) {
  test(`the check "${REQUIREMENT[rule]}" fails on the wrong variant: ${name}`, async () => {
    await assert.doesNotReject(async () => checks[rule](room));
    await assert.rejects(async () => checks[rule](impl), assert.AssertionError);
  });
}

test('every wrong variant names a rule that has a check', () => {
  for (const { rule } of Object.values(WRONG_VARIANTS)) assert.equal(typeof checks[rule], 'function');
  assert.equal(Object.keys(WRONG_VARIANTS).length, 10);
});
