import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeadlineKeys, linuxDeadlineDevice } from '../../src/session/deadlineKeys.js';
import { deadlinePassed } from '../../lib/phoenician-core/js/lib/deadline.js';
import { CHAIN_SPECS, keyDeletionTime } from '../../lib/phoenician-core/js/lib/chain.js';
import { CLOCK } from '../helpers/roomUnlockWorld.mjs';
import { freshWorld, profilesOver } from '../helpers/roomProfilesWorld.mjs';

const ROOM_PIN = new TextEncoder().encode('4411');
const keyName = ({ g, cls, slot }) => `${g}/${cls}/${slot}`;

function clockedDeadlines(w, clock) {
  return createDeadlineKeys({
    device: linuxDeadlineDevice(w.files), files: w.files, now: () => clock.now, monotonic: () => 0,
  });
}

test('the rooms tend removes every due deadline key while the profile is locked, before any PIN, and keeps the live ones', async () => {
  const clock = { now: CLOCK };
  const w = freshWorld('locked-deadline-tend');
  const first = await profilesOver(w, { deadlines: clockedDeadlines(w, clock) });
  const session = await first.profiles.create({ normalPin: Uint8Array.from(ROOM_PIN), name: 'Room', room: true });
  await session.lock();
  await first.profiles.close();

  w.newProcess();
  const again = await profilesOver(w, { dataDir: first.dataDir, deadlines: clockedDeadlines(w, clock) });
  const device = linuxDeadlineDevice(w.files);
  const before = await device.present();
  const earliest = Math.min(...before.filter(({ cls }) => cls === 'h').map(({ cls, slot }) => keyDeletionTime(slot, CHAIN_SPECS[cls])));
  clock.now = earliest + 1;
  const due = before.filter(({ cls, slot }) => deadlinePassed(cls, slot, clock.now));
  const live = before.filter(({ cls, slot }) => !deadlinePassed(cls, slot, clock.now));
  assert.ok(due.length > 0, 'a deadline key is due');
  assert.ok(live.length > 0, 'a deadline key is still live');

  await again.profiles.rooms.tend();

  const after = new Set((await device.present()).map(keyName));
  assert.deepEqual(due.filter((k) => after.has(keyName(k))), []);
  assert.deepEqual(live.filter((k) => !after.has(keyName(k))), []);
  await again.profiles.close();
});
