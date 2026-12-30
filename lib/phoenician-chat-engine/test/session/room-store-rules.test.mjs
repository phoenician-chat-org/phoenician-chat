import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BRANCH_VARIANTS, checkCommitOrder, checkCursorNeverOverCounting, checkEqualIo, checkEqualIoWithPassOwed, checkEqualWork, checkPassLength, checkRegionSyncsBeforeCursor,
  checkSessionStopsAfterFailedSync, checkStartSyncsRoomsFirst, checkTmpOrder,
} from '../helpers/roomChecks.mjs';

test('a full commit resyncs, stages, writes the owe cell, then the head, then scrubs, before the pass', async () => {
  await checkCommitOrder(undefined, 'linux');
  await checkCommitOrder(undefined, 'android');
});

test('no cursor write goes over the counting cell after step 0, with and without a pass owed', async () => {
  await checkCursorNeverOverCounting();
});

test('both region files are synced, r0 then r1, before every cursor write of the pass', async () => {
  await checkRegionSyncsBeforeCursor();
});

test('a commit runs one pass when none was owed when the room was read, and finishes the owed one first otherwise', async () => {
  await checkPassLength();
});

test('a session commit whose sync fails writes nothing more, and the store remembers the failure', async () => {
  await checkSessionStopsAfterFailedSync();
});

test('the .tmp rule removes the aliases, then the database tree, then the files, the directory and syncs rooms/', async () => {
  await checkTmpOrder(undefined, 'linux');
  await checkTmpOrder(undefined, 'android');
});

test('the start syncs rooms/ before it acts on anything it lists there', async () => {
  await checkStartSyncsRoomsFirst();
});

test('the order of the reads, writes, syncs and key calls of an unlock', async () => {
  const seen = new Set();
  for (const platform of ['linux', 'android']) {
    for (const variant of BRANCH_VARIANTS) {
      const places = await checkEqualIo(undefined, platform, variant);
      for (const place of Object.values(places)) seen.add(place);
    }
  }
  assert.deepEqual([...seen].sort(), ['00', '01', '10', '11'], 'the worlds put the room in every region and slot');
});

test('the order of the reads, writes, syncs and key calls of an unlock with a pass owed', async () => {
  await checkEqualIoWithPassOwed();
});

test('the order of the core operations of an unlock', async () => {
  for (const platform of ['linux', 'android']) {
    for (const variant of BRANCH_VARIANTS) await checkEqualWork(undefined, platform, variant);
  }
});
