import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRoomStore, RoomStoreError } from '../../src/session/roomStore.js';
import { KEY_OPS, KEY_STATUS, ENVELOPE_BYTES } from '../../src/session/deviceKeys.js';
import { RING_CELL_BYTES, RING_FILE, RING_MARK_FILE } from '../../src/session/deadlineKeys.js';
import { CHAIN_SPECS, CLASSES, slotAt } from '../../lib/phoenician-core/js/lib/chain.js';
import { decodeRingMark } from '../../lib/phoenician-core/js/lib/deadline.js';
import { FakeDisk, Stop, fakeRoomFiles } from './roomFakeFs.mjs';
import { fakeKeystoreBridge } from './roomKeys.mjs';
import { World } from './roomDriver.mjs';
import { branchWorlds } from './roomChecks.mjs';
import { ID, SOLE } from './roomCrash.mjs';

export const ALIAS = 'history-0123456789abcdef';
export const bytes = (n, v = 7) => new Uint8Array(n).fill(v);
export const forcing = (op, status) => (asked) => (asked === op ? status : undefined);

export async function checkUnwrapTyped(dk) {
  const bridge = fakeKeystoreBridge(null, { seed: 'unwrap' });
  const keys = dk.androidRoomKeys(bridge);
  const env = await keys.wrap(ALIAS, bytes(32, 9));
  const torn = env.slice();
  torn[50] ^= 1;
  assert.equal(await keys.unwrap(torn), null);
  assert.equal(await keys.unwrap(bytes(ENVELOPE_BYTES)), null);
  await keys.deleteAlias(ALIAS);
  assert.equal(await keys.unwrap(env), null);
  const failing = dk.androidRoomKeys(fakeKeystoreBridge(null, { force: forcing(KEY_OPS.unwrap, KEY_STATUS.failed) }));
  await assert.rejects(failing.unwrap(env), { code: 'KEY_FAILED' });
  assert.equal(bridge.calls.filter(([op]) => op === KEY_OPS.unwrap).length, 3, 'one Keystore call per unwrap, real or decoy');
}

export async function checkOneDeletePerCall(dk) {
  const bridge = fakeKeystoreBridge(null, { seed: 'deletes' });
  const keys = dk.androidRoomKeys(bridge);
  const env = await keys.wrap(ALIAS, bytes(32));
  const other = 'history-fedcba9876543210';
  await keys.wrap(other, bytes(32));
  const deletes = () => bridge.calls.filter(([op]) => op === KEY_OPS.deleteHistory).length;
  await keys.deleteEnvAlias(env, { except: ALIAS });
  assert.equal(deletes(), 1);
  assert.ok(bridge.aliases.has(ALIAS), 'the commit\'s own alias is kept');
  await keys.deleteEnvAlias(bytes(ENVELOPE_BYTES));
  assert.equal(deletes(), 2);
  assert.equal(bridge.aliases.size, 2, 'a random envelope deletes nothing real');
  await keys.deleteEnvAlias(env);
  assert.equal(deletes(), 3);
  assert.deepEqual([...bridge.aliases.keys()], [other]);
}

export async function checkFailureEndsAttempt(dk) {
  for (const [op, status] of [[KEY_OPS.khHmac, KEY_STATUS.absent], [KEY_OPS.khHmac, KEY_STATUS.failed], [KEY_OPS.unwrap, KEY_STATUS.failed]]) {
    const w = new World({ platform: 'android', seed: `ends ${op} ${status}`, keysLayer: dk.androidRoomKeys });
    await w.create(ID, SOLE);
    const before = w.disk.opCount;
    w.keys.keystore.force = forcing(op, status);
    await assert.rejects(w.start().then(() => w.store.read(ID)), (err) => err instanceof RoomStoreError && err.code === 'KEYS', `${op} ${status}`);
    w.keys.keystore.force = null;
    const writes = w.disk.trace.slice(before).filter((e) => ['write', 'sync', 'create', 'unlink', 'rename'].includes(e.op) && !e.path.startsWith('fail-mark') && e.path !== 'rooms');
    assert.deepEqual(writes, [], `${op} ${status}: no write`);
  }
}

export async function unlockCalls(w, pin) {
  const from = w.keys.keystore.calls.length;
  const out = await w.unlock(pin);
  return { calls: w.keys.keystore.calls.slice(from).map(([op]) => op), screen: out.screen ?? 'opened' };
}

export async function checkEqualKeystoreCalls(dk, variant = '') {
  const worlds = await branchWorlds(createRoomStore, 'android', variant, dk.androidRoomKeys);
  const seen = {};
  for (const [name, [w, pin]] of Object.entries(worlds)) seen[name] = await unlockCalls(w, pin);
  assert.ok(seen.real.calls.length > 10);
  assert.deepEqual(seen.real.calls, seen.sole.calls, 'real and sole');
  assert.deepEqual(seen.duress.calls, seen.real.calls, 'duress and real');
}

async function createJudgement(dk, { kh, binding, rooms = false, oldSlotsBound = false, bindingId = 1 }) {
  const disk = new FakeDisk();
  const bridge = fakeKeystoreBridge(null, { seed: 'judge', kh: kh ? undefined : null });
  const keys = dk.androidRoomKeys(bridge);
  if (binding) await keys.makeBindingKey(bindingId);
  if (rooms) {
    disk.mkdir('rooms');
    disk.mkdir('rooms/x');
  }
  const from = bridge.calls.length;
  let error = null;
  try {
    await dk.judgeCreateKeys({ files: fakeRoomFiles(disk), keys, bindingId, oldSlotsBound });
  } catch (err) {
    error = err.code;
  }
  const made = bridge.calls.slice(from).filter(([op]) => op === KEY_OPS.khMake || op === KEY_OPS.bindMake).map(([op]) => op);
  return { error, made };
}

export async function checkCreateJudgement(dk) {
  assert.deepEqual(await createJudgement(dk, { kh: false, binding: false }), { error: null, made: [KEY_OPS.khMake, KEY_OPS.bindMake] });
  assert.deepEqual(await createJudgement(dk, { kh: true, binding: true, rooms: true }), { error: null, made: [] });
  assert.deepEqual(await createJudgement(dk, { kh: false, binding: true, rooms: true }), { error: 'DEVICE_KEY_MISSING', made: [] });
  assert.deepEqual(await createJudgement(dk, { kh: true, binding: false, rooms: true }), { error: 'DEVICE_KEY_MISSING', made: [] });
  assert.deepEqual(await createJudgement(dk, { kh: false, binding: false, rooms: true }), { error: 'DEVICE_KEY_MISSING', made: [] });
  assert.deepEqual(await createJudgement(dk, { kh: true, binding: false, oldSlotsBound: true, bindingId: 0 }), { error: 'DEVICE_KEY_MISSING', made: [] });
  assert.deepEqual(await createJudgement(dk, { kh: true, binding: false, oldSlotsBound: true, bindingId: 1 }), { error: null, made: [KEY_OPS.bindMake] });
  const failing = dk.androidRoomKeys(fakeKeystoreBridge(null, { force: forcing(KEY_OPS.khPresent, KEY_STATUS.failed) }));
  await assert.rejects(dk.judgeCreateKeys({ files: fakeRoomFiles(new FakeDisk()), keys: failing, bindingId: 1 }), { code: 'KEY_FAILED' });
}

const DAY = 86400;
export const T0 = (20775 + 10) * DAY + 3 * 3600;
export const DEADLINE_PLATFORMS = Object.freeze(['android', 'linux']);
export const currentSlot = (cls, t = T0) => slotAt(t, CHAIN_SPECS[cls]);

function seeded(seed) {
  let n = 0;
  return (length) => {
    const out = new Uint8Array(length);
    for (let at = 0; at < length; at += 32) out.set(createHash('sha256').update(`${seed}:${n++}`).digest().subarray(0, Math.min(32, length - at)), at);
    return out;
  };
}

export class DeadlineDevice {
  constructor(platform, { seed = 'dk', disk = new FakeDisk(), bridge = null, dl, wrapDevice = null, wrapFiles = null, seenFloor = undefined } = {}) {
    this.platform = platform;
    this.dl = dl;
    this.wrapDevice = wrapDevice;
    this.wrapFiles = wrapFiles;
    this.seenFloor = seenFloor;
    this.disk = disk;
    this.bridge = bridge ?? (platform === 'android' ? fakeKeystoreBridge(disk, { seed: `${seed} ks` }) : null);
    this.clock = T0;
    this.tick = 0;
    this.random = seeded(`${seed} os`);
    this.process();
  }

  process() {
    const plain = fakeRoomFiles(this.disk);
    const files = this.wrapFiles ? this.wrapFiles(plain) : plain;
    const raw = this.platform === 'android' ? this.dl.androidDeadlineDevice(this.bridge) : this.dl.linuxDeadlineDevice(files, { random: (n) => this.random(n) });
    const device = this.wrapDevice ? this.wrapDevice(raw) : raw;
    this.keys = this.dl.createDeadlineKeys({
      device, files, now: () => this.clock, monotonic: () => this.tick, seenFloor: this.seenFloor,
    });
    return this.keys;
  }

  clone(seed) {
    const disk = this.disk.clone();
    const bridge = this.bridge?.cloneFor(disk, `${seed} ks`) ?? null;
    const copy = new DeadlineDevice(this.platform, { seed, disk, bridge, dl: this.dl });
    copy.clock = this.clock;
    return copy;
  }

  names() {
    return [...this.bridge.device.keys()].filter((n) => n.startsWith('rk-')).sort();
  }
}

export async function checkLostIsGone(dl) {
  for (const platform of DEADLINE_PLATFORMS) {
    const d = new DeadlineDevice(platform, { seed: `lost ${platform}`, dl });
    await d.keys.tend();
    const h = currentSlot('h');
    if (platform === 'android') d.bridge.device.delete(`rk-0-h-${h}`);
    else d.disk.write(RING_FILE, dl.ringCellIndex('h', h) * RING_CELL_BYTES, new Uint8Array(RING_CELL_BYTES));
    d.keys.clear();
    assert.equal((await d.keys.ask('h', h)).status, 'gone', platform);
    await d.keys.tend();
    d.keys.clear();
    assert.equal((await d.keys.ask('h', h)).status, 'gone', `${platform}: a slot already made is never made again`);
    if (platform === 'android') d.bridge.force = (op) => (op === KEY_OPS.deadlineKey ? KEY_STATUS.failed : undefined);
    else d.disk.control = { failAt: [...Array(50).keys()].map((i) => d.disk.opCount + i) };
    assert.equal((await d.keys.ask('h', h + 1)).status, 'not-now', platform);
    if (d.bridge) d.bridge.force = null;
    d.disk.control = null;
  }
}

export async function checkMarkBeforeKey(dl) {
  for (const platform of DEADLINE_PLATFORMS) {
    let made = 0;
    const d = new DeadlineDevice(platform, {
      seed: `order ${platform}`,
      dl,
      wrapDevice: (device) => ({
        ...device,
        async make(g, cls, slot, effective) {
          const view = d.disk.clone();
          view.crash('lost');
          const mark = view.exists(RING_MARK_FILE) ? decodeRingMark(view.read(RING_MARK_FILE)) : null;
          assert.ok(mark && mark.made[cls] !== null && mark.made[cls] >= slot, `${platform}: the durable mark covers ${cls} ${slot} before its key is made`);
          made++;
          return device.make(g, cls, slot, effective);
        },
      }),
    });
    await d.keys.tend();
    assert.ok(made > 100, platform);
  }
}

async function judgeAfterStop(base, { stopAt, mode }) {
  const d = base.clone(`stop ${stopAt} ${mode}`);
  d.clock += 3600;
  d.disk.control = { stopAt: d.disk.opCount + stopAt };
  let stopped = false;
  try {
    d.process();
    await d.keys.tend();
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    stopped = true;
  }
  d.disk.control = null;
  if (!stopped) return { done: true };
  d.disk.crash(mode, stopAt);
  if (d.disk.exists(RING_MARK_FILE) && !decodeRingMark(d.disk.read(RING_MARK_FILE))) return { problem: 'a stop left the mark unreadable' };
  const files = fakeRoomFiles(d.disk);
  const device = d.platform === 'android' ? d.dl.androidDeadlineDevice(d.bridge) : d.dl.linuxDeadlineDevice(files, { random: d.random });
  d.seen = new Map();
  for (const cls of CLASSES) {
    const now = currentSlot(cls, d.clock);
    for (let slot = now - CHAIN_SPECS[cls].graceSlots; slot <= now + CHAIN_SPECS[cls].leadSlots; slot++) {
      const held = await device.key(0, cls, slot);
      if (held.answer === 'key') d.seen.set(`${cls}-${slot}`, Uint8Array.from(held.key));
    }
  }
  d.process();
  const after = await d.keys.tend();
  if (after.branch === 'not-now') return { problem: 'a stop left the tend at not now' };
  for (const cls of CLASSES) {
    const now = currentSlot(cls, d.clock);
    for (let slot = now - CHAIN_SPECS[cls].graceSlots; slot <= now + CHAIN_SPECS[cls].leadSlots; slot++) {
      const answer = await d.keys.ask(cls, slot);
      const earlier = d.seen.get(`${cls}-${slot}`) ?? base.known.get(`${cls}-${slot}`);
      if (answer.status === 'not-now') return { problem: `${cls} ${slot} not now after a clean tend` };
      if (answer.status === 'gone' && d.seen.has(`${cls}-${slot}`)) return { problem: `${cls} ${slot} was on the disk after the stop and answers gone` };
      if (answer.status === 'key' && earlier && Buffer.compare(Buffer.from(earlier), Buffer.from(answer.key)) !== 0) {
        return { problem: `${cls} ${slot} answers a second key` };
      }
    }
  }
  return { stopped: true };
}

export async function checkStopsInTend(dl, { platforms = DEADLINE_PLATFORMS, modes = ['lost', 'landed', 'torn'] } = {}) {
  const counts = {};
  for (const platform of platforms) {
    const base = new DeadlineDevice(platform, { seed: `crash ${platform}`, dl });
    await base.keys.tend();
    base.known = new Map();
    const probe = base.clone('probe');
    probe.clock += 3600;
    probe.process();
    await probe.keys.tend();
    for (const cls of CLASSES) {
      const now = currentSlot(cls, probe.clock);
      for (let slot = now - CHAIN_SPECS[cls].graceSlots; slot <= now + CHAIN_SPECS[cls].leadSlots; slot++) {
        const answer = await base.keys.ask(cls, slot);
        if (answer.status === 'key') base.known.set(`${cls}-${slot}`, Uint8Array.from(answer.key));
      }
    }
    counts[platform] = 0;
    for (const mode of modes) {
      for (let stopAt = 0; ; stopAt++) {
        const out = await judgeAfterStop(base, { stopAt, mode });
        if (out.done) break;
        assert.equal(out.problem, undefined, `${platform} ${mode} stop ${stopAt}: ${out.problem}`);
        counts[platform]++;
      }
    }
    assert.ok(counts[platform] > 20, `${platform}: ${counts[platform]} stops`);
  }
  return counts;
}

const RESET_DAYS_AHEAD = 30;

function refuseDeletes(d, refuses) {
  d.wrapDevice = (device) => ({
    ...device,
    async remove(g, cls, slot) {
      if (refuses({ g, cls, slot })) throw Object.assign(new Error('delete refused'), { code: 'KEY_FAILED' });
      return device.remove(g, cls, slot);
    },
  });
  d.process();
}

function pretendDeletes(d, keeps) {
  d.wrapDevice = (device) => ({
    ...device,
    remove: async (g, cls, slot) => (keeps({ g, cls, slot }) ? undefined : device.remove(g, cls, slot)),
  });
  d.process();
}

const rawDevice = (d) => (d.platform === 'android'
  ? d.dl.androidDeadlineDevice(d.bridge)
  : d.dl.linuxDeadlineDevice(fakeRoomFiles(d.disk), { random: d.random }));

export const markOf = (d) => decodeRingMark(d.disk.read(RING_MARK_FILE));

export async function deviceAfterClockJump(dl, platform, { days = RESET_DAYS_AHEAD, seed = 'jump', refuses = () => true } = {}) {
  const d = new DeadlineDevice(platform, { seed: `${seed} ${platform}`, dl });
  await d.keys.tend();
  refuseDeletes(d, refuses);
  d.clock = T0 + days * DAY;
  await d.keys.tend();
  d.wrapDevice = null;
  d.clock = T0 + 60;
  d.process();
  d.oldKeys = new Map();
  const device = rawDevice(d);
  for (const { g, cls, slot } of await device.present()) {
    d.oldKeys.set(`${cls}-${slot}`, Uint8Array.from((await device.key(g, cls, slot)).key));
  }
  return d;
}

async function olderKeyAnswered(d, oldKeys) {
  for (const [name, old] of oldKeys) {
    const [cls, slot] = name.split('-');
    if (!CLASSES.includes(cls)) continue;
    const answer = await d.keys.ask(cls, Number(slot));
    if (answer.status === 'key' && Buffer.compare(Buffer.from(answer.key), Buffer.from(old)) === 0) return name;
  }
  return null;
}

async function judgeInterruptedReset(base, { at, mode }) {
  const d = base.clone(`reset ${at} ${mode}`);
  d.process();
  const aheadSeen = markOf(d).seen;
  const from = d.disk.opCount;
  d.disk.control = mode === 'fails' ? { failAt: from + at } : { stopAt: from + at };
  let stopped = false;
  try {
    await d.keys.reset();
  } catch (err) {
    if (err instanceof Stop) stopped = true;
    else if (typeof err.code !== 'string') throw err;
  }
  d.disk.control = null;
  if (stopped) d.disk.crash(mode, at);
  d.process();
  const mark = markOf(d);
  assert.ok(mark, `${at} ${mode}: the mark stays readable`);
  const held = await rawDevice(d).present();
  if (mark.seen < aheadSeen) {
    assert.ok(held.every(({ g }) => g === mark.g), `${at} ${mode}: the time went back while an older key was still held`);
    assert.ok(mark.g > 0, `${at} ${mode}: the time went back without a new generation`);
  }
  await d.keys.tend({ headExists: true });
  if (mark.g > 0) assert.equal(await olderKeyAnswered(d, base.oldKeys), null, `${at} ${mode}: an older key answers`);
  else assert.equal((await d.keys.ask('h', currentSlot('h'))).status, 'expired', `${at} ${mode}`);
  await d.keys.reset();
  assert.equal(markOf(d).seen, d.clock, `${at} ${mode}: a reset after it recovers`);
  assert.equal((await d.keys.ask('h', currentSlot('h', d.clock))).status, 'key', `${at} ${mode}`);
  assert.equal(await olderKeyAnswered(d, base.oldKeys), null, `${at} ${mode}: an older key answers after the next reset`);
}

export async function checkStopsInReset(dl, { platforms = DEADLINE_PLATFORMS, modes = ['lost', 'landed', 'torn', 'fails'], everyStop = false } = {}) {
  const counts = {};
  for (const platform of platforms) {
    const base = await deviceAfterClockJump(dl, platform);
    assert.ok(base.oldKeys.size > 0, platform);
    const probe = base.clone('reset probe');
    probe.process();
    const from = probe.disk.opCount;
    await probe.keys.reset();
    const markSwaps = probe.disk.trace.filter((e) => e.at >= from && e.op === 'rename' && e.path.endsWith(RING_MARK_FILE)).map((e) => e.at - from);
    const total = probe.disk.opCount - from;
    const [, timeMovedBack] = markSwaps;
    const nearAMark = (at) => markSwaps.slice(0, 2).some((swap) => Math.abs(at - swap) <= 8);
    const sampled = (at) => (at < timeMovedBack ? at % 23 === 0 : at % 199 === 0);
    counts[platform] = 0;
    for (const mode of modes) {
      for (let at = 0; at < total; at++) {
        if (!everyStop && !nearAMark(at) && !sampled(at)) continue;
        await judgeInterruptedReset(base, { at, mode });
        counts[platform]++;
      }
    }
  }
  return counts;
}

export const checkResetKeepsTimeOnFalseDelete = (dl) => checkResetKeepsTimeOnFailedDelete(dl, pretendDeletes);

export async function checkResetKeepsTimeOnFailedDelete(dl, keepKeys = refuseDeletes) {
  for (const platform of DEADLINE_PLATFORMS) {
    const d = await deviceAfterClockJump(dl, platform, { seed: 'kept' });
    const aheadSeen = markOf(d).seen;
    keepKeys(d, ({ g, cls }) => g === 0 && cls === 'w');
    await d.keys.reset();
    assert.equal(markOf(d).seen, aheadSeen, `${platform}: the time stays while an older key is held`);
    assert.equal(await olderKeyAnswered(d, d.oldKeys), null, platform);
    d.wrapDevice = null;
    d.process();
    await d.keys.reset();
    assert.equal(markOf(d).seen, d.clock, platform);
    assert.equal((await d.keys.ask('h', currentSlot('h', d.clock))).status, 'key', platform);
    assert.equal(await olderKeyAnswered(d, d.oldKeys), null, platform);
    assert.ok((await rawDevice(d).present()).every(({ g }) => g === markOf(d).g), platform);
  }
}
