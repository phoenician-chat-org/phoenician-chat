import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RING_CELL_BYTES, RING_FILE, RING_FILE_BYTES, RING_MARK_FILE, encodeRingCell, ringCellCounts, ringCellIndex,
} from '../../src/session/deadlineKeys.js';
import { CHAIN_SPECS, CLASSES } from '../../lib/phoenician-core/js/lib/chain.js';
import { decodeRingMark } from '../../lib/phoenician-core/js/lib/deadline.js';
import {
  DEADLINE_PLATFORMS, DeadlineDevice, T0, checkLostIsGone, checkMarkBeforeKey, checkResetKeepsTimeOnFailedDelete, checkResetKeepsTimeOnFalseDelete, checkStopsInReset, checkStopsInTend, currentSlot,
  deviceAfterClockJump, markOf,
} from '../helpers/deviceChecks.mjs';
import { MARK_DAMAGE, damageMark } from '../helpers/ringMarkDamage.mjs';
import * as dl from '../../src/session/deadlineKeys.js';

const DAY = 86400;
const PLATFORMS = DEADLINE_PLATFORMS;
const Device = class extends DeadlineDevice {
  constructor(platform, opts = {}) {
    super(platform, { ...opts, dl });
  }
};

test('a first tend makes each class\'s live slots, and asks give core\'s four results', async () => {
  for (const platform of PLATFORMS) {
    const d = new Device(platform, { seed: `first ${platform}` });
    const out = await d.keys.tend();
    assert.equal(out.branch, 'fresh');
    const counts = ringCellCounts();
    assert.equal(out.made, CLASSES.reduce((n, cls) => n + counts[cls], 0), platform);
    const h = currentSlot('h');
    const first = await d.keys.ask('h', h);
    assert.equal(first.status, 'key');
    const firstKey = Uint8Array.from(first.key);
    assert.equal(firstKey.length, 32);
    d.keys.clear();
    assert.deepEqual(first.key, new Uint8Array(32), 'clearing the cache wipes the exported key');
    assert.deepEqual((await d.keys.ask('h', h)).key, firstKey, 'the device gives the same key after the cache is cleared');
    assert.equal((await d.keys.ask('h', h - 7)).status, 'expired');
    assert.equal((await d.keys.ask('h', h + 73)).status, 'not-now');
    const mark = decodeRingMark(d.disk.read(RING_MARK_FILE));
    assert.equal(mark.made.h, h + CHAIN_SPECS.h.leadSlots);
  }
});

test('a lost key is gone, never another key; a Keystore or file error is not now', () => checkLostIsGone(dl));

test('expired keys are removed at the tend, and keys of an older reset with them', async () => {
  for (const platform of PLATFORMS) {
    const d = new Device(platform, { seed: `expire ${platform}` });
    await d.keys.tend();
    const h = currentSlot('h');
    const before = await d.keys.ask('h', h);
    d.clock += 2 * DAY;
    d.process();
    const out = await d.keys.tend();
    assert.ok(out.removed > 0, platform);
    assert.equal((await d.keys.ask('h', h)).status, 'expired');
    if (platform === 'android') assert.ok(!d.names().includes(`rk-0-h-${h}`));
    else assert.equal((await d.keys.ask('h', currentSlot('h', d.clock))).status, 'key');
    assert.equal(before.status, 'key');
  }
});

test('setting the clock back doesn\'t bring an expired slot back', async () => {
  for (const platform of PLATFORMS) {
    const d = new Device(platform, { seed: `clock ${platform}` });
    await d.keys.tend();
    d.clock += 2 * DAY;
    await d.keys.tend();
    d.clock -= 2 * DAY;
    d.process();
    await d.keys.tend();
    assert.equal((await d.keys.ask('h', currentSlot('h'))).status, 'expired', platform);
  }
});

test('a damaged mark is rebuilt from the keys present, and an unreadable one is left alone', async () => {
  for (const platform of PLATFORMS) {
    for (const damage of ['oneByte', 'undecodable', 'missing']) {
      const d = new Device(platform, { seed: `damaged ${platform} ${damage}` });
      await d.keys.tend();
      const h = currentSlot('h');
      const before = Uint8Array.from((await d.keys.ask('h', h)).key);
      damageMark(d.disk, damage);
      d.process();
      const out = await d.keys.tend();
      const where = `${platform} ${damage}`;
      assert.deepEqual([out.branch, out.made, out.removed], ['rebuilt', 0, 0], where);
      assert.equal(decodeRingMark(d.disk.read(RING_MARK_FILE)).made.h, h + CHAIN_SPECS.h.leadSlots, where);
      assert.deepEqual((await d.keys.ask('h', h)).key, before, where);
      assert.equal((await d.keys.tend()).branch, 'read', where);
      damageMark(d.disk, damage);
      d.clock += 2 * DAY;
      d.process();
      assert.ok((await d.keys.tend()).removed > 0, where);
      assert.equal((await d.keys.ask('h', h)).status, 'expired', where);
      assert.equal((await d.keys.ask('h', currentSlot('h', d.clock))).status, 'key', where);
    }
    const d = new Device(platform, { seed: `unreadable ${platform}` });
    await d.keys.tend();
    const stored = d.disk.read(RING_MARK_FILE);
    d.wrapFiles = MARK_DAMAGE.unreadable.files;
    d.clock += 2 * DAY + 0.5;
    d.process();
    const out = await d.keys.tend();
    assert.deepEqual([out.branch, out.made], ['not-now', 0], platform);
    assert.ok(out.removed > 0, platform);
    assert.equal((await d.keys.ask('h', currentSlot('h', d.clock))).status, 'not-now', platform);
    assert.equal(await d.keys.effective(), T0 + 2 * DAY, platform);
    assert.deepEqual(d.disk.read(RING_MARK_FILE), stored, platform);
    d.wrapFiles = null;
    d.process();
    assert.equal((await d.keys.tend()).branch, 'read', platform);
  }
});

test('setting the clock back after the mark was damaged doesn\'t bring an expired slot back', async () => {
  for (const platform of PLATFORMS) {
    for (const damage of Object.keys(MARK_DAMAGE)) {
      const where = `${platform} ${damage}`;
      const d = new Device(platform, { seed: `clock ${where}` });
      await d.keys.tend();
      d.clock += 2 * DAY;
      await d.keys.tend();
      const seen = d.clock;
      damageMark(d.disk, damage);
      d.wrapFiles = MARK_DAMAGE[damage].files;
      d.clock -= 2 * DAY;
      d.process();
      await d.keys.tend();
      const usable = d.wrapFiles === null;
      assert.equal((await d.keys.ask('h', currentSlot('h'))).status, usable ? 'expired' : 'not-now', where);
      if (usable) assert.ok(await d.keys.effective() > seen - CHAIN_SPECS.h.slotSeconds, where);
    }
  }
});

test('with no mark the clock is a whole number', async () => {
  for (const platform of PLATFORMS) {
    const d = new Device(platform, { seed: `whole ${platform}` });
    d.clock = T0 + 0.75;
    assert.equal(await d.keys.effective(), T0, platform);
  }
});

test('a rebuilt mark starts at no less than the old ring\'s highest time', async () => {
  for (const platform of PLATFORMS) {
    for (const damage of ['oneByte', 'undecodable', 'missing']) {
      const floor = T0 + 3 * DAY;
      const d = new Device(platform, { seed: `floor ${platform} ${damage}`, seenFloor: async () => floor });
      await d.keys.tend();
      damageMark(d.disk, damage);
      d.process();
      assert.equal((await d.keys.tend()).branch, 'rebuilt');
      assert.equal(decodeRingMark(d.disk.read(RING_MARK_FILE)).seen, floor, `${platform} ${damage}`);
    }
  }
});

test('a ring cell far in the future doesn\'t stop the tend, and a time past the whole-number range is dropped', async () => {
  const spec = CHAIN_SPECS.h;
  const farthest = Math.floor(Number.MAX_SAFE_INTEGER / spec.slotSeconds);
  for (const [slot, expected] of [
    [Number.MAX_SAFE_INTEGER, T0],
    [farthest, (farthest - spec.leadSlots) * spec.slotSeconds],
  ]) {
    const d = new Device('linux', { seed: `far ${slot}` });
    await d.keys.tend();
    const cell = encodeRingCell({ g: 0, cls: 'h', slot, key: new Uint8Array(32).fill(5) }, new Uint8Array(RING_CELL_BYTES));
    d.disk.write(RING_FILE, ringCellIndex('h', slot) * RING_CELL_BYTES, cell);
    damageMark(d.disk, 'missing');
    d.process();
    assert.equal((await d.keys.tend()).branch, 'rebuilt');
    assert.equal(decodeRingMark(d.disk.read(RING_MARK_FILE)).seen, expected);
    assert.equal(await d.keys.effective(), expected);
  }
});

test('with no mark and no keys but a room, every current slot is gone and later slots are made', async () => {
  for (const platform of PLATFORMS) {
    const d = new Device(platform, { seed: `reset ${platform}` });
    const out = await d.keys.tend({ headExists: true });
    assert.equal(out.branch, 'reset');
    assert.equal((await d.keys.ask('h', currentSlot('h'))).status, 'gone', platform);
    d.clock += CHAIN_SPECS.h.leadSlots * CHAIN_SPECS.h.slotSeconds + 600;
    await d.keys.tend({ headExists: true });
    assert.equal((await d.keys.ask('h', currentSlot('h', d.clock))).status, 'key', platform);
  }
});

test('the keys made depend on the clock alone, not on what was asked', async () => {
  const quiet = new Device('android', { seed: 'same' });
  const busy = new Device('android', { seed: 'same' });
  for (let step = 0; step < 6 * 24; step++) {
    for (const d of [quiet, busy]) {
      d.clock = T0 + step * 1800;
      await d.keys.tend();
    }
    for (const cls of CLASSES) await busy.keys.ask(cls, currentSlot(cls, busy.clock));
  }
  assert.deepEqual(busy.names(), quiet.names());
});

test('each key\'s mark is synced before the key is made', () => checkMarkBeforeKey(dl));

test('a stop at every operation of a tend leaves no second key, no unreadable mark and no slot stuck at not now', async () => {
  const counts = await checkStopsInTend(dl);
  assert.ok(counts.android > 20 && counts.linux > 20);
});

test('the Linux ring is one fixed file, made whole before its first key', async () => {
  const d = new Device('linux', { seed: 'ring file' });
  await d.keys.tend();
  assert.equal(d.disk.read(RING_FILE).length, RING_FILE_BYTES);
  const trace = d.disk.trace.map((e) => `${e.op} ${e.path}`);
  assert.ok(trace.indexOf(`rename ${RING_FILE}.tmp -> ${RING_FILE}`) < trace.indexOf(`sync ${RING_FILE}`));
  d.clock += 30 * DAY;
  await d.keys.tend();
  assert.equal(d.disk.read(RING_FILE).length, RING_FILE_BYTES, 'the file never grows');
});

test('a mark write that fails mid-tend keeps the slots already made and makes nothing after', async () => {
  for (const platform of PLATFORMS) {
    const d = new Device(platform, { seed: `mark fails ${platform}` });
    await d.keys.tend();
    d.clock += 3600;
    d.process();
    const renames = [];
    const probe = d.clone('probe');
    probe.process();
    const from = probe.disk.opCount;
    await probe.keys.tend();
    for (const e of probe.disk.trace) if (e.at >= from && e.op === 'rename' && e.path.startsWith(RING_MARK_FILE)) renames.push(e.at - from);
    assert.ok(renames.length >= 3, platform);
    d.disk.control = { failAt: d.disk.opCount + renames[2] };
    const out = await d.keys.tend();
    d.disk.control = null;
    assert.equal(out.stopped, true, platform);
    const mark = decodeRingMark(d.disk.read(RING_MARK_FILE));
    for (const cls of CLASSES) {
      const now = currentSlot(cls, d.clock);
      for (let slot = now; slot <= now + CHAIN_SPECS[cls].leadSlots; slot++) {
        const answer = await d.keys.ask(cls, slot);
        const expected = slot <= mark.made[cls] ? 'key' : 'not-now';
        assert.equal(answer.status, expected, `${platform} ${cls} ${slot}`);
      }
    }
  }
});

test('an ask made while a tend is making that slot\'s key waits for the tend, and is never gone', async () => {
  for (const platform of PLATFORMS) {
    const h = currentSlot('h');
    let asked = null;
    let d = null;
    d = new DeadlineDevice(platform, {
      seed: `race ${platform}`,
      dl,
      wrapDevice: (raw) => ({
        ...raw,
        async make(g, cls, slot, effective) {
          if (cls === 'h' && slot === h && !asked) asked = d.keys.ask('h', h);
          return raw.make(g, cls, slot, effective);
        },
      }),
    });
    await d.keys.tend();
    assert.ok(asked, platform);
    assert.equal((await asked).status, 'key', platform);
  }
});


test('a reset moves every key to a new generation: the same slot answers with another key, old keys are removed, and a reset without a mark is not now', async () => {
  for (const platform of PLATFORMS) {
    const d = new Device(platform, { seed: `reset ${platform}` });
    await d.keys.tend();
    const h = currentSlot('h');
    const before = Uint8Array.from((await d.keys.ask('h', h)).key);
    await d.keys.reset();
    const mark = decodeRingMark(d.disk.read(RING_MARK_FILE));
    assert.equal(mark.g, 1, platform);
    const after = await d.keys.ask('h', h);
    assert.equal(after.status, 'key', platform);
    assert.notDeepEqual(Uint8Array.from(after.key), before, platform);
    if (platform === 'android') assert.ok(!d.names().some((name) => name.startsWith('rk-0-')), platform);
    d.process();
    await d.keys.tend();
    assert.deepEqual(Uint8Array.from((await d.keys.ask('h', h)).key), Uint8Array.from(after.key), `${platform}: the new key outlives the process`);
  }
  const lost = new Device('linux', { seed: 'reset unreadable' });
  await lost.keys.tend();
  lost.disk.control = { failAt: [...Array(200).keys()].map((i) => lost.disk.opCount + i) };
  await assert.rejects(lost.keys.reset(), (err) => err.code === 'RING_NOT_READY');
  lost.disk.control = null;
});

test('a reset after the clock ran ahead starts from the present, and no older key answers', async () => {
  for (const platform of PLATFORMS) {
    for (const days of [1, 30, 4000]) {
      const where = `${platform} ${days}`;
      const d = await deviceAfterClockJump(dl, platform, { days, refuses: () => false });
      await d.keys.tend();
      assert.equal((await d.keys.ask('h', currentSlot('h', d.clock))).status, 'expired', where);
      await d.keys.reset();
      assert.deepEqual([markOf(d).g, markOf(d).seen], [1, d.clock], where);
      assert.equal(await d.keys.effective(), d.clock, where);
      for (const cls of CLASSES) {
        const now = currentSlot(cls, d.clock);
        for (let slot = now; slot <= now + CHAIN_SPECS[cls].leadSlots; slot++) {
          assert.equal((await d.keys.ask(cls, slot)).status, 'key', `${where} ${cls} ${slot}`);
        }
      }
    }
  }
});

test('a reset while the clock is still ahead keeps the later time', async () => {
  for (const platform of PLATFORMS) {
    const d = new Device(platform, { seed: `still ahead ${platform}` });
    await d.keys.tend();
    d.clock = T0 + 30 * DAY;
    await d.keys.reset();
    assert.equal(markOf(d).seen, d.clock, platform);
    d.clock = T0;
    d.process();
    await d.keys.tend();
    assert.equal(markOf(d).seen, T0 + 30 * DAY, platform);
    await d.keys.reset();
    assert.equal(markOf(d).seen, T0, platform);
  }
});

test('after a reset, a clock set back again revives nothing', async () => {
  for (const platform of PLATFORMS) {
    const d = await deviceAfterClockJump(dl, platform, { seed: 'again', refuses: () => false });
    await d.keys.reset();
    const h = currentSlot('h', d.clock);
    d.clock += 2 * DAY;
    await d.keys.tend();
    d.clock -= 2 * DAY;
    d.process();
    await d.keys.tend();
    assert.equal((await d.keys.ask('h', h)).status, 'expired', platform);
  }
});

test('a reset stopped or failing around each mark write and among its deletes never moves the time back while an older key is held, and the next reset recovers', async () => {
  const counts = await checkStopsInReset(dl);
  assert.ok(counts.android > 100 && counts.linux > 100, JSON.stringify(counts));
});

test('a reset that can\'t delete an older key keeps the time, and the next reset recovers', () => checkResetKeepsTimeOnFailedDelete(dl));

test('a reset keeps the time when a delete reports success and the key is still listed', () => checkResetKeepsTimeOnFalseDelete(dl));
