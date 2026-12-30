import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync } from 'node:crypto';
import * as room from '../../js/lib/room.js';
import { bytesFrom } from '../helpers/roomReference.mjs';
import { pairWorld, soleWorld, otherSlot } from '../helpers/roomWorld.mjs';

const ZERO_SALT = new Uint8Array(32);
const ZERO_NONCE = new Uint8Array(12);

const nodeBackend = Object.freeze({
  hmacSha256: (key, data) => createHmac('sha256', key).update(data).digest(),
  hkdfSha256: async (ikm, info, length) => Buffer.from(hkdfSync('sha256', ikm, ZERO_SALT, info, length)),
  sha256: (data) => createHash('sha256').update(data).digest(),
  aesGcmSeal: async (key, plain, nonce = ZERO_NONCE) => {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  },
  aesGcmOpen: (key, sealed, nonce = ZERO_NONCE) => {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    try {
      return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
    } catch {
      return null;
    }
  },
});

const refuses = (code) => (error) => error instanceof room.RoomError && error.code === code;

const TALLY_OF_METHOD = Object.freeze({
  hkdfSha256: 'hkdf', hmacSha256: 'hmac', sha256: 'sha256', aesGcmSeal: 'aes', aesGcmOpen: 'aes',
});
const BACKEND_TALLIES = new Set(Object.values(TALLY_OF_METHOD));

function recording(backend, record) {
  return Object.fromEntries(Object.entries(backend).map(([name, method]) => [name, (...args) => {
    record(TALLY_OF_METHOD[name]);
    return method(...args);
  }]));
}

async function onBothBackends(run) {
  const runs = [];
  for (const backend of [undefined, nodeBackend]) {
    const calls = [];
    const backendCalls = [];
    const crypto = backend && recording(backend, (kind) => backendCalls.push(kind));
    const opts = { count: (kind) => calls.push(kind), ...(crypto ? { crypto } : {}) };
    runs.push({ result: await run(opts), calls, backendCalls });
  }
  const [web, node] = runs;
  assert.deepStrictEqual(node.result, web.result);
  assert.deepStrictEqual(node.calls, web.calls);
  assert.ok(node.backendCalls.length > 0);
  assert.deepStrictEqual(node.backendCalls, node.calls.filter((kind) => BACKEND_TALLIES.has(kind)));
  return web;
}

test('the room crypto method list names the five backend methods and is frozen', () => {
  assert.ok(Object.isFrozen(room.ROOM_CRYPTO_METHODS));
  assert.deepEqual([...room.ROOM_CRYPTO_METHODS].sort(), Object.keys(nodeBackend).sort());
});

test('a backend that flips a byte of every seal changes the sealed output', async () => {
  const flipping = {
    ...nodeBackend,
    aesGcmSeal: async (...args) => {
      const sealed = await nodeBackend.aesGcmSeal(...args);
      sealed[0] ^= 1;
      return sealed;
    },
  };
  const fields = { room: bytesFrom('flip room', 32), index: 1, payload: bytesFrom('flip payload', 1000), salt: bytesFrom('flip salt', 16) };
  const honest = await room.sealStageBlock(fields, { crypto: nodeBackend });
  const flipped = await room.sealStageBlock(fields, { crypto: flipping });
  assert.notDeepStrictEqual(flipped, honest);
  assert.deepStrictEqual(await room.sealStageBlock(fields), honest);
});

test('a backend missing a room crypto method is refused', async () => {
  const { sha256, ...partial } = nodeBackend;
  await assert.rejects(room.roomKey(bytesFrom('M', 32), { crypto: partial }), refuses('BAD_INPUT'));
});

test('draws, pin keys, room key, salt and alias are byte-identical and equally tallied on both backends', async () => {
  const D = bytesFrom('draw D', 32);
  const { result, calls } = await onBothBackends(async (opts) => ({
    pinKeys: await room.pinKeys(bytesFrom('A', 32), opts),
    drawValue: await room.drawValue(D, room.ROOM_DRAW_LABELS.ownS, 256, opts),
    drawIndexedValue: await room.drawIndexedValue(D, room.ROOM_DRAW_LABELS.cellKey, 5, 32, opts),
    drawSeedLinux: await room.drawSeed({ D0: bytesFrom('D0', 64), A: bytesFrom('A', 32) }, opts),
    drawSeedDevice: await room.drawSeed({
      D0: bytesFrom('D0', 64), A: bytesFrom('A', 32), nonces: bytesFrom('nonces', 48), deviceTag: bytesFrom('tag', 32),
    }, opts),
    drawCellKeys: await room.drawCellKeys(D, opts),
    roomKey: await room.roomKey(bytesFrom('M', 32), opts),
    linuxSalt: await room.linuxSalt({ r: bytesFrom('r', 32), machineId: '0123456789abcdef0123456789abcdef', id: 'p1', clockNs: 77n }, opts),
    historyAliasName: await room.historyAliasName(bytesFrom('alias seed', 32), opts),
    recordNonce: await room.recordNonce(D, room.ROOM_DRAW_LABELS.ownNonce, bytesFrom('payload', room.ROOM_PAYLOAD_BYTES), opts),
  }));
  assert.equal(result.drawCellKeys.length, room.ROOM_CELL_COUNT);
  assert.ok(calls.length > room.ROOM_CELL_COUNT);
});

test('records seal, open and trial-open byte-identically with equal tallies on both backends', async () => {
  const world = await pairWorld('backend records');
  const payload = bytesFrom('record payload', room.ROOM_PAYLOAD_BYTES);
  const n = bytesFrom('record n', 24);
  const slots = [{ sid: world.sid, pred: world.pred, records: world.records }, otherSlot('backend records')];
  const { result } = await onBothBackends(async (opts) => {
    const sealed = await room.sealRecord(world.real, payload, n, opts);
    return {
      sealed,
      opened: await room.openRecord(world.real, sealed, opts),
      wrongKeys: await room.openRecord(world.duress, sealed, opts),
      real: await room.trialOpenRecords({ keys: world.real, slots, current: 0 }, opts),
      duress: await room.trialOpenRecords({ keys: world.duress, slots, current: 0 }, opts),
    };
  });
  assert.equal(result.opened.ok, 1);
  assert.equal(result.wrongKeys.ok, 0);
  assert.equal(result.real.matched, 1);
  assert.equal(result.duress.matched, 1);
});

test('a commit writes byte-identical records on both backends, with a fixed set of backend calls', async () => {
  const pair = await pairWorld('backend commit');
  const sole = await soleWorld('backend commit');
  const commit = (keys, keepOther, S, pred) => (opts) => room.commitRecords({
    keys, D: bytesFrom('backend commit D', 32), position: 0, keepOther, rho: 0, S, sid: bytesFrom('backend sid', 16), pred,
  }, opts);
  const real = await onBothBackends(commit(pair.real, 1, pair.S, pair.sid));
  const duress = await onBothBackends(commit(pair.duress, 0, bytesFrom('duress S', 256), pair.sid));
  const soleRun = await onBothBackends(commit(sole.sole, 0, bytesFrom('sole S', 256), sole.sid));
  assert.deepEqual(duress.calls, real.calls);
  assert.deepEqual(soleRun.calls, real.calls);
});

test('the scan across containers matches byte for byte and call for call on both backends', async () => {
  const world = await pairWorld('backend scan');
  const containers = [
    { id: 'a', readable: 1, current: 0, slots: [{ sid: world.sid, pred: world.pred, records: world.records }, otherSlot('scan a')] },
    { id: 'b', readable: 1, current: 1, slots: [otherSlot('scan b0'), otherSlot('scan b1')] },
  ];
  const derive = (container) => (container.id === 'a' ? bytesFrom('A backend scan duress', 32) : bytesFrom('A nobody', 32));
  const { result } = await onBothBackends((opts) => room.scanRooms({ containers, derive }, opts));
  assert.equal(result.matched, 1);
  assert.equal(result.index, 0);
});

test('the head body and head tag are byte-identical on both backends, and a bad tag opens to null on both', async () => {
  const dataKey = bytesFrom('head data key', 32);
  const nonce = bytesFrom('head nonce', 12);
  const plain = room.headPlain([bytesFrom('h r0', 512), bytesFrom('h r1', 512)], bytesFrom('h X', 64));
  const { result } = await onBothBackends(async (opts) => {
    const body = await room.sealHeadBody({ plain, dataKey, nonce }, opts);
    const tampered = body.slice();
    tampered[tampered.length - 1] ^= 1;
    const fields = {
      salt: bytesFrom('hs', 32), sid: bytesFrom('hsid', 16), pred: bytesFrom('hpred', 16), stg: 0,
      fsid: bytesFrom('hfsid', 16), env: bytesFrom('henv', 84), body, bindingId: 0,
    };
    const tag = (covered) => room.linuxHeadTag(covered, opts);
    const slot = await room.encodeHeadSlot(fields, { tag, fill: bytesFrom('hfill', 4096 - 1312) });
    return {
      body,
      opened: await room.openHeadBody({ body, dataKey, nonce }, opts),
      tampered: await room.openHeadBody({ body: tampered, dataKey, nonce }, opts),
      slot,
      slotOk: await room.checkHeadSlot(slot, tag, opts),
    };
  });
  assert.equal(result.body.length, room.ROOM_HEAD_BODY_BYTES);
  assert.deepEqual(result.opened, plain);
  assert.equal(result.tampered, null);
  assert.equal(result.slotOk, true);
});

test('the cursor cell and its check are byte-identical on both backends', async () => {
  const cell = {
    cid: bytesFrom('c cid', 16), pred: bytesFrom('c pred', 16), direction: 0, next: 9,
    owe: bytesFrom('c owe', 16), phase: room.ROOM_PHASE.finish,
  };
  const { result } = await onBothBackends(async (opts) => {
    const check = (fields) => room.linuxCursorCheck(fields, opts);
    const bytes = await room.encodeCursorCell(cell, { check, fill: bytesFrom('c fill', 4096 - 97) });
    return { bytes, parsed: await room.parseCursorCell(bytes, check, opts) };
  });
  assert.equal(result.parsed.valid, true);
});

test('state, stage, cell and filler blocks seal and open byte-identically, and a bad tag opens to null on both', async () => {
  const roomBytes = bytesFrom('blocks room', 32);
  const vP = bytesFrom('blocks vP', 32);
  const salt = bytesFrom('blocks salt', 16);
  const payload = bytesFrom('blocks payload', 1000);
  const { result } = await onBothBackends(async (opts) => {
    const state = await room.sealStateBlock({ room: roomBytes, part: room.ROOM_PART.stateB, vP, index: 3, payload, salt }, opts);
    const stage = await room.sealStageBlock({ room: roomBytes, index: 1, payload, salt }, opts);
    const cell = await room.sealCellBlock({ cellKey: roomBytes, id: bytesFrom('cell id', 16), index: 2, payload, salt }, opts);
    const filler = await room.sealFillerBlock({ key: roomBytes, payload, salt }, opts);
    const tampered = state.slice();
    tampered[100] ^= 1;
    return {
      state, stage, cell, filler,
      openState: await room.openStateBlock({ room: roomBytes, part: room.ROOM_PART.stateB, vP, index: 3, block: state }, opts),
      openStage: await room.openStageBlock({ room: roomBytes, index: 1, block: stage }, opts),
      openCell: await room.openCellBlock({ cellKey: roomBytes, id: bytesFrom('cell id', 16), index: 2, block: cell }, opts),
      openTampered: await room.openStateBlock({ room: roomBytes, part: room.ROOM_PART.stateB, vP, index: 3, block: tampered }, opts),
      openFillerAsCell: await room.openCellBlock({ cellKey: roomBytes, id: bytesFrom('cell id', 16), index: 2, block: filler }, opts),
    };
  });
  assert.equal(result.state.length, room.ROOM_BLOCK_BYTES);
  assert.deepEqual(result.openState.subarray(0, payload.length), payload);
  assert.equal(result.openTampered, null);
  assert.equal(result.openFillerAsCell, null);
});

test('the backend aesGcmOpen returns null on a bad tag, as WebCrypto does through the room functions', async () => {
  const key = bytesFrom('gcm key', 32);
  const sealed = await nodeBackend.aesGcmSeal(key, bytesFrom('gcm plain', 64));
  sealed[sealed.length - 1] ^= 1;
  assert.equal(nodeBackend.aesGcmOpen(key, sealed), null);
});

test('a whole small region sealed and opened through the exported helpers is byte-identical on both backends', async () => {
  const layout = room.regionLayout({ stateBlocks: 2, cellCount: 2, cellBlocks: 2, spares: 2, cursorEvery: 1 });
  const D = bytesFrom('region D', 32);
  const vP = bytesFrom('region vP', 32);
  const ids = [bytesFrom('region id 0', 16), bytesFrom('region id 1', 16)];
  const { result } = await onBothBackends(async (opts) => {
    const roomBytes = await room.roomKey(await room.drawValue(D, room.ROOM_DRAW_LABELS.ownM, 32, opts), opts);
    const cellKeys = (await room.drawCellKeys(D, opts)).slice(0, layout.cellCount);
    const salt = async (i) => room.drawIndexedValue(D, 'region salt', i, 16, opts);
    const payload = async (i) => room.drawIndexedValue(D, 'region payload', i, 300, opts);
    const blocks = new Array(layout.positions);
    for (const part of [room.ROOM_PART.stateA, room.ROOM_PART.stateB]) {
      for (let b = 0; b < layout.stateBlocks; b += 1) {
        const i = room.stateBlockIndex(layout, part, b);
        blocks[i] = await room.sealStateBlock({ room: roomBytes, part, vP, index: b, payload: await payload(i), salt: await salt(i) }, opts);
      }
    }
    for (let c = 0; c < layout.cellCount; c += 1) {
      for (let b = 0; b < layout.cellBlocks; b += 1) {
        const i = room.cellBlockIndex(layout, c, b);
        blocks[i] = await room.sealCellBlock({ cellKey: cellKeys[c], id: ids[c], index: b, payload: await payload(i), salt: await salt(i) }, opts);
      }
    }
    for (let i = layout.blocks; i < layout.positions; i += 1) {
      blocks[i] = await room.sealFillerBlock({ key: await room.drawIndexedValue(D, 'region filler', i, 32, opts), payload: await payload(i), salt: await salt(i) }, opts);
    }
    const opened = [];
    for (let i = 0; i < layout.positions; i += 1) {
      opened.push(await room.openStateBlock({ room: roomBytes, part: room.ROOM_PART.stateA, vP, index: 0, block: blocks[i] }, opts));
    }
    return { region: blocks, opened };
  });
  assert.equal(result.region.length, layout.positions);
  assert.notEqual(result.opened[0], null);
  assert.equal(result.opened.slice(1).every((value) => value === null), true);
});
