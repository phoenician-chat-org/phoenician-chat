import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  DeviceKeyError, ENVELOPE_BYTES, KEY_OPS, KEY_STATUS, MACHINE_ID_UNREADABLE, androidRoomKeys, envelopeAliasName,
  linuxDeviceKeys, parseBootId, readBootId,
} from '../../src/session/deviceKeys.js';
import { createRoomStore } from '../../src/session/roomStore.js';
import {
  ROOM_CURSOR_FIELDS_BYTES, ROOM_HEAD_COVERED_BYTES, drawDeviceInput, headTagInput, cursorCheckInput, saltDeviceInput,
} from '../../lib/phoenician-core/js/lib/room.js';
import { bindingAliasOf, fakeAndroidKeys, fakeKeystoreBridge } from '../helpers/roomKeys.mjs';
import { fakeRoomFiles } from '../helpers/roomFakeFs.mjs';
import { World } from '../helpers/roomDriver.mjs';
import { pairWorldWith, soleWorldWith } from '../helpers/roomChecks.mjs';
import {
  ALIAS, bytes, checkCreateJudgement, checkEqualKeystoreCalls, checkFailureEndsAttempt, checkOneDeletePerCall, checkUnwrapTyped,
  forcing, unlockCalls,
} from '../helpers/deviceChecks.mjs';
import * as dk from '../../src/session/deviceKeys.js';
import { DURESS, ID, REAL, SOLE } from '../helpers/roomCrash.mjs';

const keysForcing = (op, status, opts = {}) => androidRoomKeys(fakeKeystoreBridge(null, { force: forcing(op, status), ...opts }));
const codeOf = { [KEY_STATUS.absent]: 'KEY_ABSENT', [KEY_STATUS.invalidated]: 'KEY_INVALIDATED', [KEY_STATUS.failed]: 'KEY_FAILED' };
const FAILURES = [KEY_STATUS.absent, KEY_STATUS.invalidated, KEY_STATUS.failed];

const CALL_SITES = [
  ['headTag', KEY_OPS.khHmac, (k) => k.headTag(bytes(ROOM_HEAD_COVERED_BYTES))],
  ['cursorCheck', KEY_OPS.khHmac, (k) => k.cursorCheck(bytes(ROOM_CURSOR_FIELDS_BYTES))],
  ['drawTag', KEY_OPS.khHmac, (k) => k.drawTag(bytes(64))],
  ['saltTag', KEY_OPS.khHmac, (k) => k.saltTag(bytes(32), ID)],
  ['wrap', KEY_OPS.wrap, (k) => k.wrap(ALIAS, bytes(32))],
  ['unwrap', KEY_OPS.unwrap, (k) => k.unwrap(bytes(ENVELOPE_BYTES))],
  ['deleteEnvAlias', KEY_OPS.deleteHistory, (k) => k.deleteEnvAlias(bytes(ENVELOPE_BYTES))],
  ['deleteAlias', KEY_OPS.deleteHistory, (k) => k.deleteAlias(ALIAS)],
  ['khPresent', KEY_OPS.khPresent, (k) => k.khPresent()],
  ['makeKh', KEY_OPS.khMake, (k) => k.makeKh()],
  ['bindingKeyPresent', KEY_OPS.bindPresent, (k) => k.bindingKeyPresent(1)],
  ['makeBindingKey', KEY_OPS.bindMake, (k) => k.makeBindingKey(1)],
  ['deleteBindingKey', KEY_OPS.bindDelete, (k) => k.deleteBindingKey(1)],
  ['deleteEveryAlias', KEY_OPS.deleteEvery, (k) => k.deleteEveryAlias()],
  ['deleteRingAliases', KEY_OPS.deleteRing, (k) => k.deleteRingAliases()],
];

test('every failing Keystore answer at every call site is a coded error, never a value', async () => {
  for (const [name, op, call] of CALL_SITES) {
    for (const status of FAILURES) {
      await assert.rejects(call(keysForcing(op, status)), (err) => err instanceof DeviceKeyError && err.code === codeOf[status], `${name} ${status}`);
    }
  }
});

test('a malformed bridge answer is a failure', async () => {
  for (const out of [null, new Uint8Array(0), Uint8Array.of(9, 1, 2)]) {
    const keys = androidRoomKeys({ hwKey: async () => out });
    await assert.rejects(keys.headTag(bytes(ROOM_HEAD_COVERED_BYTES)), { code: 'KEY_FAILED' });
  }
  const short = androidRoomKeys({ hwKey: async () => Uint8Array.of(0, 1, 2) });
  await assert.rejects(short.headTag(bytes(ROOM_HEAD_COVERED_BYTES)), { code: 'KEY_FAILED' });
  await assert.rejects(short.unwrap(bytes(ENVELOPE_BYTES)), { code: 'KEY_FAILED' });
});

test('kh calls are HMACs of core\'s prefixed inputs', async () => {
  const bridge = fakeKeystoreBridge(null, { seed: 'prefixes' });
  const keys = androidRoomKeys(bridge);
  const kh = bridge.device.get('kh').key;
  const mac = (data) => new Uint8Array(createHmac('sha256', kh).update(data).digest());
  const covered = bytes(ROOM_HEAD_COVERED_BYTES, 3);
  const fields = bytes(ROOM_CURSOR_FIELDS_BYTES, 4);
  assert.deepEqual(await keys.headTag(covered), mac(headTagInput(covered)));
  assert.deepEqual(await keys.cursorCheck(fields), mac(cursorCheckInput(fields)));
  assert.deepEqual(await keys.drawTag(bytes(64, 5)), mac(drawDeviceInput(bytes(64, 5))));
  assert.deepEqual(await keys.saltTag(bytes(32, 6), ID), mac(saltDeviceInput(bytes(32, 6), ID)));
});

test('wrap names its alias, replaces a key of that name, and unwrap opens it', async () => {
  const bridge = fakeKeystoreBridge(null, { seed: 'wrap' });
  const keys = androidRoomKeys(bridge);
  const first = await keys.wrap(ALIAS, bytes(32, 1));
  assert.equal(envelopeAliasName(first), ALIAS);
  const second = await keys.wrap(ALIAS, bytes(32, 2));
  assert.deepEqual(await keys.unwrap(second), bytes(32, 2));
  assert.equal(await keys.unwrap(first), null, 'the replaced key no longer opens the old envelope');
  assert.equal(bridge.aliases.size, 1);
});

test('unwrap answers nothing for a missing alias or a failed tag, and fails on any other error', () => checkUnwrapTyped(dk));

test('every alias delete is one Keystore delete, of the named alias or a decoy', async () => {
  await checkOneDeletePerCall(dk);
  await assert.rejects(androidRoomKeys(fakeKeystoreBridge(null)).deleteAlias('kh'), TypeError, 'only history- names are deleted by name');
});

test('through the store, a Keystore failure ends the attempt instead of failing a slot', () => checkFailureEndsAttempt(dk));

test('the order of the Keystore calls of an unlock', async () => {
  for (const variant of ['', ' b']) await checkEqualKeystoreCalls(dk, variant);
});

test('with the current head\'s alias missing, every PIN makes the same Keystore calls and opens nothing', async () => {
  const sole = await soleWorldWith(createRoomStore, 'android', ' missing');
  const pair = await pairWorldWith(createRoomStore, 'android', ' missing');
  const seen = {};
  for (const [name, base, pin] of [['sole', sole, SOLE], ['real', pair, REAL], ['duress', pair, DURESS]]) {
    const w = base.clone(`missing ${name}`);
    w.keys.aliases.clear();
    seen[name] = await unlockCalls(w, pin);
    assert.equal(seen[name].screen, 'wrong');
  }
  assert.deepEqual(seen.real.calls, seen.sole.calls);
  assert.deepEqual(seen.duress.calls, seen.real.calls);
});

test('an invalidated binding key gives the same calls and the same results for every PIN', async () => {
  const bridge = fakeKeystoreBridge(null, { seed: 'bind' });
  const keys = androidRoomKeys(bridge);
  await keys.makeBindingKey(1);
  await keys.makeBindingKey(2, { perUseAuth: true });
  bridge.invalidate(bindingAliasOf(2));
  const runs = [SOLE, REAL, DURESS].map((pin) => {
    const from = bridge.calls.length;
    const results = [1, 2].map((id) => bridge.bindPin(id, false, new TextEncoder().encode(pin)).status);
    return { calls: bridge.calls.slice(from), results };
  });
  for (const run of runs) {
    assert.deepEqual(run.calls, runs[0].calls);
    assert.deepEqual(run.results, [KEY_STATUS.ok, KEY_STATUS.invalidated]);
  }
  assert.equal(bindingAliasOf(0, false), 'pin-binding');
  assert.equal(bindingAliasOf(0, true), 'pin-binding-auth');
});

test('a device key is made only when nothing on disk uses it, and an absent key in use fails the create', () => checkCreateJudgement(dk));

test('the fresh-install call deletes every alias', async () => {
  const keys = fakeAndroidKeys(null, { seed: 'fresh' });
  await keys.wrap(ALIAS, bytes(32));
  await keys.makeBindingKey(1);
  await keys.deleteEveryAlias();
  assert.equal(keys.keystore.aliases.size + keys.keystore.device.size, 0);
  assert.equal(await keys.khPresent(), false);
});

test('the boot id parses to 16 bytes, and an unreadable one makes the start answer reboot', async () => {
  const id = await readBootId(async () => '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0\n')();
  assert.deepEqual([...id], [0x0f, 0x1e, 0x2d, 0x3c, 0x4b, 0x5a, 0x69, 0x78, 0x87, 0x96, 0xa5, 0xb4, 0xc3, 0xd2, 0xe1, 0xf0]);
  assert.throws(() => parseBootId('not a uuid'), { code: 'EIO' });
  const w = new World({ seed: 'boot' });
  await w.create(ID, SOLE);
  const disk = w.disk;
  const unreadable = readBootId(async () => 'garbage');
  const store = createRoomStore({ files: fakeRoomFiles(disk), keys: w.keys, bootId: unreadable, layout: w.layout, minFree: 0 });
  assert.deepEqual(await store.start(), { status: 'reboot', ids: [] });
});

test('Linux device keys: no device tag, and a hedged salt from the machine id', async () => {
  const keys = linuxDeviceKeys({ machineId: async () => 'ab'.repeat(16), clockNs: () => 5n });
  assert.equal((await keys.drawTag(bytes(64))).length, 0);
  const a = await keys.saltTag(bytes(32, 1), ID);
  assert.equal(a.length, 32);
  assert.notDeepEqual(a, await keys.saltTag(bytes(32, 2), ID));
  const lost = linuxDeviceKeys({ machineId: async () => { throw Object.assign(new Error('no'), { code: 'ENOENT' }); }, clockNs: () => 5n });
  const zeros = linuxDeviceKeys({ machineId: async () => MACHINE_ID_UNREADABLE, clockNs: () => 5n });
  assert.deepEqual(await lost.saltTag(bytes(32, 1), ID), await zeros.saltTag(bytes(32, 1), ID));
  assert.notDeepEqual(await lost.saltTag(bytes(32, 1), ID), a);
});

function keepingBridge() {
  const inner = fakeKeystoreBridge(null, {});
  const seen = [];
  return {
    seen,
    inner,
    async hwKey(op, input) {
      const out = await inner.hwKey(op, input);
      seen.push({ op, input, out });
      return out;
    },
  };
}

test('the Node layer wipes the data key it sends and every answer it reads', async () => {
  const bridge = keepingBridge();
  const keys = androidRoomKeys(bridge);
  const env = await keys.wrap(ALIAS, bytes(32, 9));
  const sent = bridge.seen.find((s) => s.op === KEY_OPS.wrap);
  assert.deepEqual(sent.input, new Uint8Array(sent.input.length), 'the alias and data key sent to wrap are wiped');
  assert.deepEqual(sent.out, new Uint8Array(sent.out.length), 'the wrap answer is wiped once copied');
  const dataKey = await keys.unwrap(env);
  assert.deepEqual(dataKey, bytes(32, 9));
  const opened = bridge.seen.find((s) => s.op === KEY_OPS.unwrap);
  assert.deepEqual(opened.out, new Uint8Array(opened.out.length), 'the unwrap answer holding the data key is wiped once copied');
  await keys.drawTag(bytes(64));
  const tagged = bridge.seen.find((s) => s.op === KEY_OPS.khHmac);
  assert.deepEqual(tagged.out, new Uint8Array(tagged.out.length), 'the kh answer is wiped once copied');
});

test('a presence answer that is not one byte of 0 or 1 is a failure, never "absent"', async () => {
  for (const value of [[], [2], [0, 0]]) {
    const keys = androidRoomKeys({ hwKey: async () => Uint8Array.of(KEY_STATUS.ok, ...value) });
    await assert.rejects(keys.khPresent(), (err) => err.code === 'KEY_FAILED', `kh answer [${value}]`);
    await assert.rejects(keys.bindingKeyPresent(0), (err) => err.code === 'KEY_FAILED', `binding answer [${value}]`);
  }
});

test('making kh or a binding key that already exists keeps the existing key', async () => {
  const bridge = fakeKeystoreBridge(null, {});
  const keys = androidRoomKeys(bridge);
  const tag = await keys.drawTag(bytes(64));
  await keys.makeKh();
  assert.deepEqual(await keys.drawTag(bytes(64)), tag);
  await keys.makeBindingKey(0);
  const bound = bridge.bindPin(0, false, bytes(4)).bound;
  await keys.makeBindingKey(0, { perUseAuth: true });
  assert.deepEqual(bridge.bindPin(0, false, bytes(4)).bound, bound);
});
