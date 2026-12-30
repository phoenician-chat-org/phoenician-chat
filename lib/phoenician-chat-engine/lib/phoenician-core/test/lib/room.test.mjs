import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as room from '../../js/lib/room.js';
import { cat, sha, mac, kdf, expand, gcmSeal, gcmOpen, u32, u64, bytesFrom, counter } from '../helpers/roomReference.mjs';
import { pairWorld, soleWorld, otherSlot, keysFor } from '../helpers/roomWorld.mjs';
import * as checks from '../helpers/roomChecks.mjs';

const refuses = (code) => (error) => error instanceof room.RoomError && error.code === code;
const hex = (bytes) => Buffer.from(bytes).toString('hex');

function headFields(seed, overrides = {}) {
  return {
    salt: bytesFrom(`${seed} salt`, 32), sid: bytesFrom(`${seed} sid`, 16), pred: bytesFrom(`${seed} pred`, 16), stg: 1,
    fsid: bytesFrom(`${seed} fsid`, 16), env: bytesFrom(`${seed} env`, 84), body: bytesFrom(`${seed} body`, 1104),
    bindingId: 7, ...overrides,
  };
}

const linuxTag = (covered) => room.linuxHeadTag(covered);
const headFill = (seed) => bytesFrom(`${seed} fill`, 4096 - 1312);

test('a head slot is 4,096 bytes with every field at its offset', async () => {
  const fields = headFields('layout');
  const slot = await room.encodeHeadSlot(fields, { tag: linuxTag, fill: headFill('layout') });
  assert.equal(slot.length, room.ROOM_HEAD_SLOT_BYTES);
  assert.equal(Buffer.from(slot.subarray(0, 8)).toString(), 'PHV1HEAD');
  assert.equal(slot[8], 1);
  assert.equal(slot[9], 0);
  assert.deepEqual(slot.subarray(10, 42), fields.salt);
  assert.deepEqual(slot.subarray(42, 58), fields.sid);
  assert.deepEqual(slot.subarray(58, 74), fields.pred);
  assert.equal(slot[74], 1);
  assert.deepEqual(slot.subarray(75, 91), fields.fsid);
  assert.deepEqual(slot.subarray(91, 175), fields.env);
  assert.deepEqual(slot.subarray(175, 1279), fields.body);
  assert.equal(slot[1279], 7);
  assert.deepEqual(slot.subarray(1312), headFill('layout'));
  const parsed = room.parseHeadSlot(slot);
  assert.equal(parsed.hasMagic, true);
  for (const name of ['salt', 'sid', 'pred', 'fsid', 'env', 'body']) assert.deepEqual(parsed[name], fields[name], name);
  assert.equal(parsed.stg, 1);
  assert.equal(parsed.bindingId, 7);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.kdfTable, 0);
});

test('a head slot refuses fields of the wrong size', async () => {
  for (const bad of [{ salt: new Uint8Array(31) }, { stg: 2 }, { bindingId: 256 }, { body: new Uint8Array(1088) }]) {
    await assert.rejects(room.encodeHeadSlot(headFields('bad', bad), { tag: linuxTag, fill: headFill('bad') }), refuses('BAD_INPUT'));
  }
  await assert.rejects(room.encodeHeadSlot(headFields('bad'), { tag: async () => new Uint8Array(31), fill: headFill('bad') }), refuses('BAD_INPUT'));
  assert.throws(() => room.parseHeadSlot(new Uint8Array(4095)), refuses('BAD_INPUT'));
});

test('the Linux tear check is SHA-256 of 0x01, "v1 head" and the first 1,280 bytes, binding id included', async () => {
  const slot = await room.encodeHeadSlot(headFields('tag'), { tag: linuxTag, fill: headFill('tag') });
  assert.deepEqual(slot.subarray(1280, 1312), sha(0x01, 'v1 head', slot.subarray(0, 1280)));
  const other = await room.encodeHeadSlot(headFields('tag', { bindingId: 8 }), { tag: linuxTag, fill: headFill('tag') });
  assert.notDeepEqual(other.subarray(1280, 1312), slot.subarray(1280, 1312));
});

test('the Android tear check is the supplied HMAC over the same input', async () => {
  const kh = bytesFrom('kh', 32);
  const tag = room.deviceHeadTag(async (input) => mac(kh, input));
  const slot = await room.encodeHeadSlot(headFields('android'), { tag, fill: headFill('android') });
  assert.deepEqual(slot.subarray(1280, 1312), mac(kh, 0x01, 'v1 head', slot.subarray(0, 1280)));
  assert.equal(await room.checkHeadSlot(slot, tag), true);
});

test('a slot is valid with magic and a matching tag, invalid without either', async () => {
  const slot = await room.encodeHeadSlot(headFields('valid'), { tag: linuxTag, fill: headFill('valid') });
  assert.equal(await room.checkHeadSlot(slot, linuxTag), true);
  const torn = slot.slice();
  torn[500] ^= 1;
  assert.equal(await room.checkHeadSlot(torn, linuxTag), false);
  const noMagic = slot.slice();
  noMagic[0] ^= 1;
  assert.equal(await room.checkHeadSlot(noMagic, async (covered) => sha(0x01, 'v1 head', covered)), false);
  assert.equal(await room.checkHeadSlot(bytesFrom('scrubbed', 4096), linuxTag), false);
  assert.equal(await room.checkHeadSlot(slot, async () => bytesFrom('other tag', 32)), false);
});

test('a failed tag call is not an invalid slot: the error reaches the caller', async () => {
  await checks.failedTagCallIsNotInvalid(room);
});

test('the tag is computed for every slot read, valid or not, with one compare', async () => {
  for (const slot of [bytesFrom('random slot', 4096), await room.encodeHeadSlot(headFields('w'), { tag: linuxTag, fill: headFill('w') })]) {
    const { count, counts } = counter();
    let calls = 0;
    await room.checkHeadSlot(slot, async (covered) => { calls += 1; return room.linuxHeadTag(covered, { count }); }, { count });
    assert.equal(calls, 1);
    assert.deepEqual(counts, { sha256: 1, compare: 1 });
  }
});

test('one valid slot is current; none is -1', () => {
  const a = { valid: true, sid: bytesFrom('a', 16), pred: bytesFrom('z', 16) };
  assert.equal(room.currentHeadSlot([a, { valid: false }]), 0);
  assert.equal(room.currentHeadSlot([null, a]), 1);
  assert.equal(room.currentHeadSlot([{ valid: false }, null]), -1);
});

test('of two valid slots, the one whose pred names the other is current', () => {
  const a = { valid: true, sid: bytesFrom('a', 16), pred: bytesFrom('z', 16) };
  const b = { valid: true, sid: bytesFrom('b', 16), pred: a.sid };
  assert.equal(room.currentHeadSlot([a, b]), 1);
  assert.equal(room.currentHeadSlot([b, a]), 0);
});

test('two valid slots with no link, or linked both ways, have no current slot', () => {
  const a = { valid: true, sid: bytesFrom('a', 16), pred: bytesFrom('z', 16) };
  const c = { valid: true, sid: bytesFrom('c', 16), pred: bytesFrom('y', 16) };
  assert.equal(room.currentHeadSlot([a, c]), -1);
  const x = { valid: true, sid: bytesFrom('x', 16), pred: bytesFrom('w', 16) };
  const y = { valid: true, sid: x.pred, pred: x.sid };
  assert.equal(room.currentHeadSlot([x, y]), -1);
  assert.throws(() => room.currentHeadSlot([a]), refuses('BAD_INPUT'));
});

test('the current stage slot is the head\'s stg and a commit stages into the other', () => {
  assert.deepEqual(room.currentStageSlot({ stg: 0 }), { current: 0, next: 1 });
  assert.deepEqual(room.currentStageSlot({ stg: 1 }), { current: 1, next: 0 });
  assert.throws(() => room.currentStageSlot({ stg: 2 }), refuses('BAD_HEAD'));
});

test('the history alias is named from the first 8 bytes of HKDF(seed, "v1 alias")', async () => {
  const sid = bytesFrom('alias sid', 16);
  assert.equal(await room.historyAliasName(sid), `history-${hex(kdf(sid, 'v1 alias', 8))}`);
  const nonce = bytesFrom('tmp nonce', 8);
  assert.equal(await room.historyAliasName(nonce), `history-${hex(kdf(nonce, 'v1 alias', 8))}`);
});

test('a PIN\'s keys are HKDF(A, "v1 kek") and HKDF(A, "v1 tag")', async () => {
  const A = bytesFrom('A', 32);
  const keys = await room.pinKeys(A);
  assert.deepEqual(keys.KEK, kdf(A, 'v1 kek'));
  assert.deepEqual(keys.KC, kdf(A, 'v1 tag'));
  await assert.rejects(room.pinKeys(new Uint8Array(16)), refuses('BAD_INPUT'));
});

function payloadFields(seed) {
  return {
    M: bytesFrom(`${seed} M`, 32), Y: bytesFrom(`${seed} Y`, 32), mode: 0, keepOther: 1, rho: 1, slotP: 0,
    vP: bytesFrom(`${seed} vP`, 32), sid: bytesFrom(`${seed} sid`, 16), pred: bytesFrom(`${seed} pred`, 16),
    S: bytesFrom(`${seed} S`, 256), Z: bytesFrom(`${seed} Z`, 64), fill: bytesFrom(`${seed} fill`, 4),
  };
}

test('the payload is 456 bytes in the table\'s order', () => {
  const fields = payloadFields('payload');
  const bytes = room.encodePayload(fields);
  assert.equal(bytes.length, 456);
  assert.deepEqual(bytes, cat(fields.M, fields.Y, 0, 1, 1, 0, fields.vP, fields.sid, fields.pred, fields.S, fields.Z, fields.fill));
  assert.deepEqual(room.decodePayload(bytes), fields);
  assert.throws(() => room.encodePayload({ ...fields, mode: 300 }), refuses('BAD_INPUT'));
});

test('the real room\'s S holds the duress record\'s keys, M, region and mode', () => {
  const parts = { KEK: bytesFrom('kek', 32), KC: bytesFrom('kc', 32), M: bytesFrom('m', 32), rho: 1, fill: bytesFrom('f', 158) };
  const S = room.duressS(parts);
  assert.deepEqual(S, cat(parts.KEK, parts.KC, parts.M, 1, 1, parts.fill));
  assert.deepEqual(room.duressKeysOf(S), { KEK: parts.KEK, KC: parts.KC, M: parts.M, rho: 1 });
});

test('a record is n, e = P xor HKDF-Expand(KEK, "v1 enc" | n), t = HMAC(KC, "v1 tag" | n | e)', async () => {
  const keys = await keysFor('vector');
  const payload = room.encodePayload(payloadFields('vector'));
  const D = bytesFrom('vector D', 32);
  const n = await room.recordNonce(D, 'v1 nonce own', payload);
  assert.deepEqual(n, kdf(D, cat('v1 nonce own', sha(payload)), 24));
  const record = await room.sealRecord(keys, payload, n);
  const e = expand(keys.KEK, cat('v1 enc', n), 456).map((b, i) => b ^ payload[i]);
  assert.deepEqual(record, cat(n, e, mac(keys.KC, 'v1 tag', n, e)));
});

test('a record opens under its own keys only', async () => {
  const keys = await keysFor('own');
  const payload = room.encodePayload(payloadFields('own'));
  const record = await room.sealRecord(keys, payload, bytesFrom('n', 24));
  const opened = await room.openRecord(keys, record);
  assert.equal(opened.ok, 1);
  assert.deepEqual(opened.payload, payload);
  assert.equal((await room.openRecord(await keysFor('stranger'), record)).ok, 0);
  const flipped = record.slice();
  flipped[100] ^= 1;
  assert.equal((await room.openRecord(keys, flipped)).ok, 0);
});

test('a record whose sealed sid or pred differ from its slot\'s does not match', async () => {
  const world = await pairWorld('bind');
  const slot = { sid: world.sid, pred: world.pred, records: world.records };
  for (const moved of [{ ...slot, sid: bytesFrom('another sid', 16) }, { ...slot, pred: bytesFrom('another pred', 16) }]) {
    const result = await room.trialOpenRecords({ keys: world.real, slots: [moved, otherSlot('bind')], current: 0 });
    assert.equal(result.matched, 0);
  }
});

test('only the current slot\'s records count', async () => {
  const world = await pairWorld('current');
  const live = { sid: world.sid, pred: world.pred, records: world.records };
  const asCurrent = await room.trialOpenRecords({ keys: world.real, slots: [otherSlot('current'), live], current: 1 });
  assert.equal(asCurrent.matched, 1);
  assert.equal(asCurrent.position, 1);
  assert.equal(asCurrent.fields.keepOther, 1);
  const asOther = await room.trialOpenRecords({ keys: world.real, slots: [otherSlot('current'), live], current: 0 });
  assert.equal(asOther.matched, 0);
  const duress = await room.trialOpenRecords({ keys: world.duress, slots: [live, otherSlot('current')], current: 0 });
  assert.equal(duress.matched, 1);
  assert.equal(duress.position, 0);
  assert.equal(duress.fields.mode, room.ROOM_MODE.freshAtOpen);
  await assert.rejects(room.trialOpenRecords({ keys: world.real, slots: [live, live], current: -1 }), refuses('BAD_INPUT'));
  await assert.rejects(room.trialOpenRecords({ keys: world.real, slots: [{ ...live, records: [live.records[0]] }, live], current: 0 }), refuses('BAD_INPUT'));
});

test('a trial open opens all four records of both slots and does not stop at a match', async () => {
  await checks.trialOpenDoesEqualWork(room);
});

test('the work of a trial open is fixed, whatever the current slot and the position that matches', async () => {
  const world = await pairWorld('positions');
  const live = { sid: world.sid, pred: world.pred, records: world.records };
  const seen = [];
  for (const current of [0, 1]) {
    for (const keys of [world.real, world.duress]) {
      const slots = current === 0 ? [live, otherSlot('p')] : [otherSlot('p'), live];
      const { count, counts } = counter();
      await room.trialOpenRecords({ keys, slots, current }, { count });
      seen.push(counts);
    }
  }
  for (const counts of seen) assert.deepEqual(counts, seen[0]);
});

async function commitCounts(world, keys, keepOther, S) {
  const { count, counts } = counter();
  const result = await room.commitRecords({
    keys, D: bytesFrom('commit D', 32), position: 0, keepOther, rho: 0, S, sid: bytesFrom('n sid', 16), pred: world.sid,
  }, { count });
  return { counts, result };
}

test('a real commit rewrites the duress record under the duress keys, keeping M_d and the region', async () => {
  const world = await pairWorld('real commit');
  const { result } = await commitCounts(world, world.real, 1, world.S);
  const sid = bytesFrom('n sid', 16);
  const slots = [{ sid, pred: world.sid, records: result.records }, otherSlot('rc')];
  const real = await room.trialOpenRecords({ keys: world.real, slots, current: 0 });
  assert.equal(real.matched, 1);
  assert.equal(real.position, 0);
  assert.equal(real.fields.mode, room.ROOM_MODE.room);
  assert.equal(real.fields.keepOther, 1);
  assert.deepEqual(real.fields.S, world.S);
  const duress = await room.trialOpenRecords({ keys: world.duress, slots, current: 0 });
  assert.equal(duress.matched, 1);
  assert.equal(duress.position, 1);
  assert.equal(duress.fields.mode, room.ROOM_MODE.freshAtOpen);
  assert.deepEqual(duress.fields.M, room.duressKeysOf(world.S).M);
  assert.equal(duress.fields.rho, 1);
  assert.notDeepEqual(result.records[1].subarray(0, 24), world.records[1].subarray(0, 24));
});

test('a sole or duress commit makes the other record dead: it opens under no kept key', async () => {
  await checks.duressCommitLeavesTheRealRecordDead(room);
  const world = await soleWorld('sole commit');
  const { result } = await commitCounts(world, world.sole, 0, bytesFrom('sole S', 256));
  assert.equal((await room.openRecord(world.sole, result.records[1])).ok, 0);
  assert.equal((await room.openRecord(room.duressKeysOf(result.own.S), result.records[1])).ok, 0);
  assert.equal((await room.openRecord(world.sole, result.records[0])).ok, 1);
});

test('the own record takes fresh M, Y, vP and slotP, mode 0, the given region, sid and pred', async () => {
  const world = await soleWorld('fields');
  const D = bytesFrom('fields D', 32);
  const sid = bytesFrom('fields sid', 16);
  const { own, records } = await room.commitRecords({ keys: world.sole, D, position: 1, keepOther: 0, rho: 1, S: bytesFrom('S', 256), sid, pred: world.sid });
  assert.deepEqual(own.M, kdf(D, 'v1 own M'));
  assert.deepEqual(own.vP, kdf(D, 'v1 own vP'));
  assert.equal(own.slotP, kdf(D, 'v1 own slotP', 1)[0] & 1);
  assert.equal(own.mode, 0);
  assert.equal(own.rho, 1);
  assert.deepEqual(own.S, kdf(D, 'v1 own S', 256));
  const opened = await room.openRecord(world.sole, records[1]);
  assert.deepEqual(room.decodePayload(opened.payload), own);
  const session = await room.commitRecords({
    keys: world.sole, D, position: 1, keepOther: 0, rho: 1, S: bytesFrom('S', 256), sid, pred: world.sid,
    M: bytesFrom('kept M', 32), slotP: 1, vP: bytesFrom('given vP', 32),
  });
  assert.deepEqual(session.own.M, bytesFrom('kept M', 32));
  assert.equal(session.own.slotP, 1);
});

test('a commit always makes both candidates for the other record, whatever keepOther is', async () => {
  const pair = await pairWorld('parity');
  const sole = await soleWorld('parity');
  const real = await commitCounts(pair, pair.real, 1, pair.S);
  const duress = await commitCounts(pair, pair.duress, 0, bytesFrom('duress S', 256));
  const soleRun = await commitCounts(sole, sole.sole, 0, bytesFrom('sole S', 256));
  assert.deepEqual(duress.counts, real.counts);
  assert.deepEqual(soleRun.counts, real.counts);
  await assert.rejects(room.commitRecords({ keys: pair.real, D: bytesFrom('D', 32), position: 2, keepOther: 0, rho: 0, S: pair.S, sid: pair.sid, pred: pair.pred }), refuses('BAD_INPUT'));
});

test('ctSelect returns the first input for 1 and the second for 0', () => {
  const a = bytesFrom('a', 40);
  const b = bytesFrom('b', 40);
  assert.deepEqual(room.ctSelect(1, a, b), a);
  assert.deepEqual(room.ctSelect(0, a, b), b);
  assert.throws(() => room.ctSelect(1, a, new Uint8Array(3)), refuses('BAD_INPUT'));
});

test('the draw is HKDF(D0 | A | n0 | n1 | H_dev, "v1 draw") and every value HKDF(D, label)', async () => {
  const D0 = bytesFrom('D0', 64);
  const A = bytesFrom('A', 32);
  const nonces = bytesFrom('nonces', 48);
  const deviceTag = bytesFrom('H_dev', 32);
  assert.deepEqual(room.drawDeviceInput(D0), cat(0x00, 'v1 draw', D0));
  const D = await room.drawSeed({ D0, A, nonces, deviceTag });
  assert.deepEqual(D, kdf(cat(D0, A, nonces, deviceTag), 'v1 draw'));
  assert.deepEqual(await room.drawSeed({ D0, A }), kdf(cat(D0, A, new Uint8Array(48)), 'v1 draw'));
  assert.deepEqual(await room.drawValue(D, room.ROOM_DRAW_LABELS.X, 64), kdf(D, 'v1 X', 64));
  const cells = await room.drawCellKeys(D);
  assert.equal(cells.length, 64);
  assert.deepEqual(cells[5], kdf(D, 'v1 cell key 5'));
  const cids = await Promise.all([0, 1, 2].map((k) => room.drawIndexedValue(D, room.ROOM_DRAW_LABELS.cursorCid, k, 16)));
  assert.deepEqual(cids[2], kdf(D, 'v1 cursor cid 2', 16));
  assert.equal(new Set(cids.map(hex)).size, 3);
  await assert.rejects(room.drawIndexedValue(D, 'v1 scrub', -1), refuses('BAD_INPUT'));
  await assert.rejects(room.drawSeed({ D0, A, deviceTag: new Uint8Array(16) }), refuses('BAD_INPUT'));
  await assert.rejects(room.drawSeed({ D0: new Uint8Array(32), A }), refuses('BAD_INPUT'));
});

test('every draw label is distinct', () => {
  const labels = Object.values(room.ROOM_DRAW_LABELS);
  assert.equal(new Set(labels).size, labels.length);
});

test('the hedged salt: Android HMAC input, Linux SHA-256 of r, machine id, profile id and clock', async () => {
  const r = bytesFrom('r', 32);
  assert.deepEqual(room.saltDeviceInput(r, 'a1b2'), cat(0x04, 'v1 salt', r, 'a1b2'));
  const machineId = '0123456789abcdef0123456789abcdef';
  const salt = await room.linuxSalt({ r, machineId, id: 'a1b2', clockNs: 1234567890123n });
  assert.deepEqual(salt, sha('v1 salt', r, machineId, 'a1b2', u64(1234567890123n)));
  await assert.rejects(room.linuxSalt({ r, machineId: 'not hex', id: 'a1b2', clockNs: 1 }), refuses('BAD_INPUT'));
});

test('the head body: records and X, sealed under the data key on Android, with a 16-byte tail on Linux', async () => {
  const records = [bytesFrom('r0', 512), bytesFrom('r1', 512)];
  const X = bytesFrom('X', 64);
  const plain = room.headPlain(records, X);
  assert.deepEqual(room.splitHeadPlain(plain), { records, X });
  const dataKey = bytesFrom('data key', 32);
  const nonce = bytesFrom('nonce', 12);
  const body = await room.sealHeadBody({ plain, dataKey, nonce });
  assert.equal(body.length, room.ROOM_HEAD_BODY_BYTES);
  assert.deepEqual(gcmOpen(dataKey, body, nonce), plain);
  assert.deepEqual(await room.openHeadBody({ body, dataKey, nonce }), plain);
  assert.equal(await room.openHeadBody({ body, dataKey: bytesFrom('wrong', 32), nonce }), null);
  const linux = room.linuxHeadBody(plain, bytesFrom('tail', 16));
  assert.equal(linux.length, room.ROOM_HEAD_BODY_BYTES);
  assert.deepEqual(room.linuxHeadPlain(linux), plain);
  assert.throws(() => room.headPlain([records[0]], X), refuses('BAD_INPUT'));
});

test('a P block is AES-GCM under HKDF(room key, "v1 block" | part | vP | index | salt) and opens under nothing else', async () => {
  const M = bytesFrom('M', 32);
  const roomKey = await room.roomKey(M);
  assert.deepEqual(roomKey, kdf(M, 'v1 room'));
  const vP = bytesFrom('vP', 32);
  const salt = bytesFrom('salt', 16);
  const payload = bytesFrom('state', 1000);
  const block = await room.sealStateBlock({ room: roomKey, part: 1, vP, index: 33, payload, salt });
  assert.equal(block.length, room.ROOM_BLOCK_BYTES);
  const key = kdf(roomKey, cat('v1 block', 1, vP, u32(33), salt));
  const padded = new Uint8Array(room.ROOM_BLOCK_PAYLOAD_BYTES);
  padded.set(payload);
  assert.deepEqual(block, cat(salt, gcmSeal(key, padded)));
  assert.deepEqual(await room.openStateBlock({ room: roomKey, part: 1, vP, index: 33, block }), padded);
  for (const other of [{ part: 0 }, { index: 34 }, { vP: bytesFrom('vP2', 32) }, { room: bytesFrom('other room', 32) }]) {
    assert.equal(await room.openStateBlock({ room: roomKey, part: 1, vP, index: 33, block, ...other }), null);
  }
  await assert.rejects(room.sealStateBlock({ room: roomKey, part: 2, vP, index: 0, payload, salt }), refuses('BAD_INPUT'));
  await assert.rejects(room.sealStateBlock({ room: roomKey, part: 0, vP, index: 0, payload: new Uint8Array(65505), salt }), refuses('BAD_INPUT'));
});

test('a stage block is under HKDF(room key, "v1 stage" | index | salt)', async () => {
  const roomKey = bytesFrom('stage room', 32);
  const salt = bytesFrom('stage salt', 16);
  const block = await room.sealStageBlock({ room: roomKey, index: 3, payload: bytesFrom('p', 10), salt });
  const key = kdf(roomKey, cat('v1 stage', u32(3), salt));
  assert.deepEqual(gcmOpen(key, block.subarray(16)).subarray(0, 10), bytesFrom('p', 10));
  assert.notEqual(await room.openStageBlock({ room: roomKey, index: 3, block }), null);
  assert.equal(await room.openStageBlock({ room: roomKey, index: 4, block }), null);
});

test('a cell block is under HKDF(k_cell, "v1 cell" | id | index | salt)', async () => {
  const cellKey = bytesFrom('k cell', 32);
  const id = bytesFrom('cell id', 16);
  const salt = bytesFrom('cell salt', 16);
  const block = await room.sealCellBlock({ cellKey, id, index: 70, payload: bytesFrom('img', 20), salt });
  const key = kdf(cellKey, cat('v1 cell', id, u32(70), salt));
  assert.deepEqual(gcmOpen(key, block.subarray(16)).subarray(0, 20), bytesFrom('img', 20));
  assert.notEqual(await room.openCellBlock({ cellKey, id, index: 70, block }), null);
  assert.equal(await room.openCellBlock({ cellKey, id: bytesFrom('other id', 16), index: 70, block }), null);
  assert.equal(await room.openCellBlock({ cellKey: bytesFrom('k cell next', 32), id, index: 70, block }), null);
});

test('a filler block is sealed the way a cell block is, under a discarded key', async () => {
  const salt = bytesFrom('filler salt', 16);
  const filler = counter();
  const block = await room.sealFillerBlock({ key: bytesFrom('discard', 32), payload: bytesFrom('rand', 65504), salt }, { count: filler.count });
  assert.equal(block.length, room.ROOM_BLOCK_BYTES);
  const cell = counter();
  await room.sealCellBlock({ cellKey: bytesFrom('k', 32), id: bytesFrom('i', 16), index: 0, payload: bytesFrom('rand', 65504), salt }, { count: cell.count });
  assert.deepEqual(filler.counts, cell.counts);
});

function table(seed) {
  return Array.from({ length: 64 }, (_, i) => ({
    id: bytesFrom(`${seed} id ${i}`, 16), current: bytesFrom(`${seed} k ${i}`, 32), next: bytesFrom(`${seed} k2 ${i}`, 32),
    state: i % 3,
  }));
}

test('the cell-key table is 64 entries of id, k_cell, k_cell\' and state', () => {
  const entries = table('t');
  const bytes = room.encodeCellKeyTable(entries);
  assert.equal(bytes.length, 64 * 81);
  assert.deepEqual(bytes.subarray(81, 162), cat(entries[1].id, entries[1].current, entries[1].next, 1));
  assert.deepEqual(room.decodeCellKeyTable(bytes), entries);
  assert.throws(() => room.encodeCellKeyTable(entries.slice(1)), refuses('BAD_INPUT'));
  assert.throws(() => room.encodeCellKeyTable([{ ...entries[0], state: 9 }, ...entries.slice(1)]), refuses('BAD_INPUT'));
});

test('in finish a cell block opens under k_cell\' below the cursor\'s step and k_cell elsewhere; in d17 always k_cell\'; at rest k_cell', () => {
  assert.equal(room.cellKeyForStep({ phase: room.ROOM_PHASE.finish, next: 32, step: 31 }), 'next');
  assert.equal(room.cellKeyForStep({ phase: room.ROOM_PHASE.finish, next: 32, step: 32 }), 'current');
  assert.equal(room.cellKeyForStep({ phase: room.ROOM_PHASE.d17, next: 0, step: 100 }), 'next');
  assert.equal(room.cellKeyForStep({ phase: room.ROOM_PHASE.done, next: 0, step: 0 }), 'current');
  assert.throws(() => room.cellKeyForStep({ phase: 7, next: 0, step: 0 }), refuses('BAD_INPUT'));
});

test('the cell key follows the step, not the block index, in both directions', () => {
  checks.cellKeyFollowsTheStep(room);
  const layout = room.regionLayout({ stateBlocks: 2, cellCount: 3, cellBlocks: 1, spares: 2, cursorEvery: 2 });
  const down = Array.from({ length: layout.blocks }, (_, i) => room.cellKeyForBlock({ phase: 0, direction: 1, next: 2 }, layout, i));
  assert.deepEqual(down, ['next', 'next', 'current', 'current', 'current', 'current', 'current']);
});

test('a full commit with no pass owed takes the 64 drawn keys as k_cell\'; with a pass owed it keeps the staged ones', () => {
  const entries = table('commit');
  const drawn = Array.from({ length: 64 }, (_, i) => bytesFrom(`drawn ${i}`, 32));
  const fresh = room.nextCellKeys({ table: entries, drawn, passOwed: false });
  const kept = room.nextCellKeys({ table: entries, drawn, passOwed: true });
  fresh.forEach((entry, i) => {
    assert.deepEqual(entry.next, drawn[i]);
    assert.deepEqual(entry.current, entries[i].current);
  });
  kept.forEach((entry, i) => assert.deepEqual(entry.next, entries[i].next));
  assert.throws(() => room.nextCellKeys({ table: entries, drawn: drawn.slice(2), passOwed: false }), refuses('BAD_INPUT'));
});

test('the move: k_cell takes k_cell\', and k_cell\' takes a fresh value', () => {
  const entries = table('move');
  const fresh = Array.from({ length: 64 }, (_, i) => bytesFrom(`fresh ${i}`, 32));
  room.moveCellKeys(entries, fresh).forEach((entry, i) => {
    assert.deepEqual(entry.current, entries[i].next);
    assert.deepEqual(entry.next, fresh[i]);
    assert.deepEqual(entry.id, entries[i].id);
  });
  assert.throws(() => room.moveCellKeys(entries, []), refuses('BAD_INPUT'));
});

const cursorFields = (seed, overrides = {}) => ({
  cid: bytesFrom(`${seed} cid`, 16), pred: bytesFrom(`${seed} pred`, 16), direction: 1, next: 48,
  owe: bytesFrom(`${seed} owe`, 16), phase: room.ROOM_PHASE.d17, ...overrides,
});
const cursorFill = (seed) => bytesFrom(`${seed} cfill`, 4096 - 97);
const linuxCheck = (fields) => room.linuxCursorCheck(fields);

test('a cursor cell is cid, pred, the 16-byte cursor, owe, phase and a 32-byte check, filled to 4,096', async () => {
  const fields = cursorFields('cell');
  const bytes = await room.encodeCursorCell(fields, { check: linuxCheck, fill: cursorFill('cell') });
  assert.equal(bytes.length, 4096);
  const head = cat(fields.cid, fields.pred, 1, u64(48), new Uint8Array(7), fields.owe, 1);
  assert.deepEqual(bytes.subarray(0, 65), head);
  assert.deepEqual(bytes.subarray(65, 97), sha(head));
  const parsed = await room.parseCursorCell(bytes, linuxCheck);
  assert.equal(parsed.valid, true);
  for (const name of ['cid', 'pred', 'owe']) assert.deepEqual(parsed[name], fields[name]);
  assert.equal(parsed.direction, 1);
  assert.equal(parsed.next, 48);
  assert.equal(parsed.phase, 1);
  assert.throws(() => room.cursorCellFields(cursorFields('bad', { phase: 3 })), refuses('BAD_INPUT'));
  assert.throws(() => room.cursorCellFields(cursorFields('bad', { next: -1 })), refuses('BAD_INPUT'));
});

test('the Android check is the supplied HMAC over 0x02, "v1 cur" and the 65 bytes', async () => {
  const kh = bytesFrom('kh', 32);
  const check = room.deviceCursorCheck(async (input) => mac(kh, input));
  const bytes = await room.encodeCursorCell(cursorFields('android'), { check, fill: cursorFill('a') });
  assert.deepEqual(bytes.subarray(65, 97), mac(kh, 0x02, 'v1 cur', bytes.subarray(0, 65)));
  assert.equal((await room.parseCursorCell(bytes, check)).valid, true);
});

test('a torn or random cell is invalid; a failed check call reaches the caller', async () => {
  const bytes = await room.encodeCursorCell(cursorFields('torn'), { check: linuxCheck, fill: cursorFill('torn') });
  const torn = bytes.slice();
  torn[20] ^= 1;
  assert.equal((await room.parseCursorCell(torn, linuxCheck)).valid, false);
  assert.equal((await room.parseCursorCell(bytesFrom('random cell', 4096), linuxCheck)).valid, false);
  const forged = bytes.slice();
  forged[64] = 9;
  forged.set(sha(forged.subarray(0, 65)), 65);
  assert.equal((await room.parseCursorCell(forged, linuxCheck)).valid, false);
  await assert.rejects(room.parseCursorCell(bytes, async () => { throw new Error('keystore'); }), /keystore/);
});

test('the cell that counts is the valid cell whose owe is the head\'s fsid, by pred when both are', () => {
  const fsid = bytesFrom('fsid', 16);
  const a = { valid: true, cid: bytesFrom('a', 16), pred: bytesFrom('z', 16), owe: fsid };
  const b = { valid: true, cid: bytesFrom('b', 16), pred: a.cid, owe: fsid };
  const elsewhere = { ...b, owe: bytesFrom('other', 16) };
  assert.equal(room.countingCell([a, elsewhere], fsid), 0);
  assert.equal(room.countingCell([elsewhere, a], fsid), 1);
  assert.equal(room.countingCell([a, b], fsid), 1);
  assert.equal(room.countingCell([b, a], fsid), 0);
  assert.equal(room.countingCell([{ ...a, valid: false }, elsewhere], fsid), -1);
  assert.equal(room.countingCell([a, { ...b, pred: bytesFrom('nothing', 16) }], fsid), -1);
});

test('a cursor write goes to the cell that does not count, with pred naming the counting cell', () => {
  checks.cursorWriteSparesTheCountingCell(room);
  assert.throws(() => room.cursorWriteTarget([null, null], -1), refuses('NO_COUNTING_CELL'));
});

test('a pass is owed when the counting cell\'s phase is not done; the owe cell copies or starts it', () => {
  const sid = bytesFrom('new sid', 16);
  const done = { phase: room.ROOM_PHASE.done, direction: 1, next: 0 };
  const owed = { phase: room.ROOM_PHASE.d17, direction: 0, next: 32 };
  assert.equal(room.passOwed(done), false);
  assert.equal(room.passOwed(owed), true);
  assert.equal(room.passOwed({ phase: room.ROOM_PHASE.finish }), true);
  assert.deepEqual(room.oweCellFields(done, sid), { owe: sid, phase: room.ROOM_PHASE.finish, direction: 1, next: 0 });
  assert.deepEqual(room.oweCellFields(owed, sid), { owe: sid, phase: room.ROOM_PHASE.d17, direction: 0, next: 32 });
});

test('a region is P_a, P_b and the cells, plus K spare positions', () => {
  const layout = room.regionLayout();
  assert.equal(layout.blocks, 2 * 32 + 64 * 5);
  assert.equal(layout.positions, layout.blocks + 16);
  assert.equal(room.stateBlockIndex(layout, 0, 0), 0);
  assert.equal(room.stateBlockIndex(layout, 1, 31), 63);
  assert.equal(room.cellBlockIndex(layout, 0, 0), 64);
  assert.equal(room.cellBlockIndex(layout, 63, 4), layout.blocks - 1);
  assert.throws(() => room.regionLayout({ spares: 8, cursorEvery: 16 }), refuses('BAD_INPUT'));
  assert.throws(() => room.stateBlockIndex(layout, 2, 0), refuses('BAD_INPUT'));
  assert.throws(() => room.stateBlockIndex(layout, 0, 32), refuses('BAD_INPUT'));
  assert.throws(() => room.cellBlockIndex(layout, 64, 0), refuses('BAD_INPUT'));
  assert.throws(() => room.cellBlockIndex(layout, 0, 5), refuses('BAD_INPUT'));
});

test('positions: an upward pass moves block i from i to i + K, a downward one back', () => {
  const layout = room.regionLayout({ stateBlocks: 2, cellCount: 3, cellBlocks: 1, spares: 2, cursorEvery: 2 });
  assert.deepEqual(room.passPositions(0, layout, 0), { index: 6, read: 6, write: 8 });
  assert.deepEqual(room.passPositions(1, layout, 0), { index: 0, read: 2, write: 0 });
  assert.equal(room.blockPosition({ direction: 0, next: 0, owed: false }, layout, 3), 3);
  assert.equal(room.blockPosition({ direction: 1, next: 0, owed: false }, layout, 3), 5);
  assert.equal(room.blockPosition({ direction: 0, next: 2, owed: true }, layout, 6), 8);
  assert.equal(room.blockPosition({ direction: 0, next: 2, owed: true }, layout, 4), 4);
  assert.equal(room.blockPosition({ direction: 1, next: 2, owed: true }, layout, 1), 1);
  assert.equal(room.blockPosition({ direction: 1, next: 2, owed: true }, layout, 2), 4);
  assert.deepEqual(room.sparePositions({ direction: 0, next: 0 }, layout), [7, 8]);
  assert.deepEqual(room.sparePositions({ direction: 0, next: 2 }, layout), [5, 6]);
  assert.deepEqual(room.sparePositions({ direction: 1, next: 0 }, layout), [0, 1]);
  assert.throws(() => room.blockPosition({ direction: 0, next: 0, owed: false }, layout, 7), refuses('BAD_INPUT'));
  assert.throws(() => room.stepIndex(0, layout, 7), refuses('BAD_INPUT'));
  for (const next of [1, 7, 8, -2]) {
    assert.throws(() => room.blockPosition({ direction: 0, next, owed: true }, layout, 0), refuses('BAD_INPUT'));
    assert.throws(() => room.sparePositions({ direction: 1, next }, layout), refuses('BAD_INPUT'));
  }
});

test('every interval of a pass writes only positions that hold no block', () => {
  const layout = room.regionLayout({ stateBlocks: 2, cellCount: 3, cellBlocks: 1, spares: 2, cursorEvery: 2 });
  for (const direction of [0, 1]) {
    for (let next = 0; next < layout.blocks; next += layout.cursorEvery) {
      const free = room.sparePositions({ direction, next }, layout);
      const occupied = Array.from({ length: layout.blocks }, (_, i) => room.blockPosition({ direction, next, owed: true }, layout, i));
      assert.equal(new Set([...free, ...occupied]).size, layout.positions);
      for (let step = next; step < Math.min(next + layout.cursorEvery, layout.blocks); step += 1) {
        assert.ok(free.includes(room.passPositions(direction, layout, step).write));
      }
    }
  }
});

test('no pass owed: one finish pass from 0 whose last cursor write flips and sets done', () => {
  const layout = room.regionLayout({ stateBlocks: 2, cellCount: 3, cellBlocks: 1, spares: 2, cursorEvery: 2 });
  const phases = room.passPhases({ phase: room.ROOM_PHASE.done, direction: 0, next: 0 });
  assert.deepEqual(phases, [{ phase: 0, direction: 0, from: 0, last: 2 }]);
  assert.deepEqual(room.passCursorWrites(phases[0], layout), [
    { phase: 0, direction: 0, next: 2 }, { phase: 0, direction: 0, next: 4 }, { phase: 0, direction: 0, next: 6 },
    { phase: 2, direction: 1, next: 0 },
  ]);
});

test('a pass owed: the owed pass finishes and sets d17, then a full d17 pass sets done', () => {
  const layout = room.regionLayout({ stateBlocks: 2, cellCount: 3, cellBlocks: 1, spares: 2, cursorEvery: 2 });
  for (const phase of [room.ROOM_PHASE.finish, room.ROOM_PHASE.d17]) {
    const phases = room.passPhases({ phase, direction: 1, next: 4 });
    assert.deepEqual(phases, [{ phase, direction: 1, from: 4, last: 1 }, { phase: 1, direction: 0, from: 0, last: 2 }]);
    assert.deepEqual(room.passCursorWrites(phases[0], layout), [{ phase, direction: 1, next: 6 }, { phase: 1, direction: 0, next: 0 }]);
    assert.equal(room.passCursorWrites(phases[1], layout).at(-1).phase, room.ROOM_PHASE.done);
  }
  assert.throws(() => room.passCursorWrites({ phase: 0, direction: 0, from: 3, last: 2 }, layout), refuses('BAD_INPUT'));
});

test('the room state is fixed sections of used length, bytes and zero padding', () => {
  const capacity = room.roomStateCapacity();
  assert.equal(capacity, 32 * 65504);
  const cells = room.encodeCellKeyTable(table('state'));
  const bytes = room.encodeRoomState({ cells, history: bytesFrom('h', 300) });
  assert.equal(bytes.length, capacity);
  assert.deepEqual(bytes.subarray(0, 4), u32(cells.length));
  const { ok, sections } = room.decodeRoomState(bytes);
  assert.equal(ok, true);
  assert.deepEqual(sections.cells, cells);
  assert.deepEqual(sections.history, bytesFrom('h', 300));
  assert.equal(sections.contacts.length, 0);
  assert.throws(() => room.encodeRoomState({ flags: new Uint8Array(61) }), refuses('BAD_INPUT'));
  assert.throws(() => room.encodeRoomState({}, { sections: [{ name: 'huge', bytes: capacity + 1 }] }), refuses('BAD_INPUT'));
});

test('dummy bytes, a length past its section and non-zero padding decode as not ok', () => {
  assert.equal(room.decodeRoomState(bytesFrom('dummy', room.roomStateCapacity())).ok, false);
  const long = room.encodeRoomState({});
  long.set(u32(9000), 0);
  assert.equal(room.decodeRoomState(long).ok, false);
  const dirty = room.encodeRoomState({ flags: Uint8Array.of(1) });
  dirty[8192 + 4 + 5] = 1;
  assert.equal(room.decodeRoomState(dirty).ok, false);
  const tail = room.encodeRoomState({});
  tail[tail.length - 1] = 1;
  assert.equal(room.decodeRoomState(tail).ok, false);
});

test('decoding a room state reads every section in full, whatever it holds', () => {
  checks.decodeDoesEqualWork(room);
});

test('each record table fits its section: contacts 64 x 21,503, history 255 x 1,024, vault index 63 x 512, groups 8 x 8,190, identities 4 x 16,382, devices 4 x 4,095, profile 1 x 4,092', () => {
  const tables = room.ROOM_RECORD_TABLES;
  assert.deepEqual(Object.fromEntries(Object.entries(tables).map(([name, { count, bytes }]) => [name, [count, bytes]])), {
    contacts: [64, 21503], history: [255, 1024], vaultIndex: [63, 512], groups: [8, 8190], identities: [4, 16382], devices: [4, 4095], profile: [1, 4092],
  });
  for (const [name, table] of Object.entries(tables)) {
    const section = room.ROOM_STATE_SECTIONS.find((s) => s.name === name);
    assert.ok(room.recordTableBytes(table) <= section.bytes - 4, name);
  }
});

test('the sections keep their order with profile last, contacts is 21 x 65,536 bytes of one contact per record, and 191,424 bytes stay unassigned', () => {
  assert.deepEqual(room.ROOM_STATE_SECTIONS.map((s) => s.name), [
    'cells', 'flags', 'contacts', 'history', 'vaultIndex', 'groups', 'identities', 'containerRecord', 'deadlines', 'databaseSalts', 'devices', 'profile',
  ]);
  const contacts = room.ROOM_STATE_SECTIONS.find((s) => s.name === 'contacts');
  assert.equal(contacts.bytes, 21 * 65536);
  assert.equal(room.ROOM_RECORD_TABLES.contacts.count, 64);
  const devices = room.ROOM_STATE_SECTIONS.find((s) => s.name === 'devices');
  assert.equal(devices.bytes, 16384);
  const profile = room.ROOM_STATE_SECTIONS.find((s) => s.name === 'profile');
  assert.equal(profile.bytes, 4096);
  assert.equal(room.recordTableBytes(room.ROOM_RECORD_TABLES.profile), profile.bytes - 4);
  const assigned = room.ROOM_STATE_SECTIONS.reduce((sum, s) => sum + s.bytes, 0);
  assert.equal(room.roomStateCapacity() - assigned, 191424);
});

test('a record is a 2-byte big-endian used length, the bytes and zero padding, at a fixed offset by index', () => {
  const table = { count: 3, bytes: 8 };
  const bytes = room.encodeRecordTable([Uint8Array.of(1, 2, 3), new Uint8Array(0), Uint8Array.of(9, 9, 9, 9, 9, 9)], table);
  assert.deepEqual([...bytes], [0, 3, 1, 2, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 6, 9, 9, 9, 9, 9, 9]);
  const { ok, records } = room.decodeRecordTable(bytes, table);
  assert.equal(ok, true);
  assert.deepEqual(records.map((r) => [...r]), [[1, 2, 3], [], [9, 9, 9, 9, 9, 9]]);
  assert.deepEqual(room.decodeRecordTable(room.encodeRecordTable([], table), table).records.map((r) => r.length), [0, 0, 0]);
});

test('a record table refuses too many records, a record past its room and a bad table', () => {
  const table = { count: 2, bytes: 8 };
  assert.throws(() => room.encodeRecordTable([new Uint8Array(1), new Uint8Array(1), new Uint8Array(1)], table), refuses('BAD_INPUT'));
  assert.throws(() => room.encodeRecordTable([new Uint8Array(7)], table), refuses('BAD_INPUT'));
  assert.throws(() => room.encodeRecordTable([], { count: 0, bytes: 8 }), refuses('BAD_INPUT'));
  assert.throws(() => room.encodeRecordTable([], { count: 1, bytes: 0x10002 }), refuses('BAD_INPUT'));
  assert.throws(() => room.decodeRecordTable(new Uint8Array(15), table), refuses('BAD_INPUT'));
});

test('a used length past its record or a non-zero pad byte decodes as not ok', () => {
  const table = { count: 2, bytes: 8 };
  const long = room.encodeRecordTable([], table);
  long[9] = 7;
  assert.equal(room.decodeRecordTable(long, table).ok, false);
  const padded = room.encodeRecordTable([Uint8Array.of(5)], table);
  padded[4] = 1;
  assert.equal(room.decodeRecordTable(padded, table).ok, false);
});

test('the room content puts each table inside its section and decodes every record, empty ones included', () => {
  const contacts = [bytesFrom('alice', 2000), bytesFrom('bob', 21501)];
  const history = [bytesFrom('line', 1022)];
  const flags = bytesFrom('flags', 8);
  const bytes = room.encodeRoomContent({ contacts, history, flags });
  const { ok, sections } = room.decodeRoomContent(bytes);
  assert.equal(ok, true);
  assert.equal(sections.contacts.length, 64);
  assert.deepEqual(sections.contacts.slice(0, 2), contacts);
  assert.equal(sections.devices.length, 4);
  assert.deepEqual(sections.history[0], history[0]);
  assert.equal(sections.identities.length, 4);
  assert.ok(sections.groups.every((record) => record.length === 0));
  assert.deepEqual(sections.flags, flags);
  assert.equal(room.decodeRoomState(bytes).sections.contacts.length, room.recordTableBytes(room.ROOM_RECORD_TABLES.contacts));
});

test('64 contacts of 21,501 bytes and 4 device cards of 4,093 bytes fill their tables and decode unchanged', () => {
  const contacts = Array.from({ length: 64 }, (_, i) => bytesFrom(`contact ${i}`, 21501));
  const devices = Array.from({ length: 4 }, (_, i) => bytesFrom(`device ${i}`, 4093));
  const { ok, sections } = room.decodeRoomContent(room.encodeRoomContent({ contacts, devices }));
  assert.equal(ok, true);
  assert.deepEqual(sections.contacts, contacts);
  assert.deepEqual(sections.devices, devices);
  assert.throws(() => room.encodeRoomContent({ contacts: [bytesFrom('too long', 21502)] }), refuses('BAD_INPUT'));
  assert.throws(() => room.encodeRoomContent({ contacts: [...contacts, new Uint8Array(1)] }), refuses('BAD_INPUT'));
  assert.throws(() => room.encodeRoomContent({ devices: [bytesFrom('too long', 4094)] }), refuses('BAD_INPUT'));
  assert.throws(() => room.encodeRoomContent({ devices: [...devices, new Uint8Array(1)] }), refuses('BAD_INPUT'));
});

test('the profile record holds 4,090 bytes, decodes unchanged and refuses a byte more or a second record', () => {
  const profile = [bytesFrom('profile', 4090)];
  const { ok, sections } = room.decodeRoomContent(room.encodeRoomContent({ profile }));
  assert.equal(ok, true);
  assert.deepEqual(sections.profile, profile);
  assert.deepEqual(room.decodeRoomContent(room.encodeRoomContent({})).sections.profile.map((r) => r.length), [0]);
  assert.throws(() => room.encodeRoomContent({ profile: [bytesFrom('too long', 4091)] }), refuses('BAD_INPUT'));
  assert.throws(() => room.encodeRoomContent({ profile: [...profile, new Uint8Array(1)] }), refuses('BAD_INPUT'));
});

test('dummy bytes and a table section whose used length is not the table size decode as not ok', () => {
  assert.equal(room.decodeRoomContent(bytesFrom('dummy', room.roomStateCapacity())).ok, false);
  const framed = room.encodeRoomState({ contacts: new Uint8Array(10) });
  assert.equal(room.decodeRoomState(framed).ok, true);
  assert.equal(room.decodeRoomContent(framed).ok, false);
});

test('decoding the room content reads every record table in full, whatever it holds', () => {
  checks.contentDecodeDoesEqualWork(room);
});
