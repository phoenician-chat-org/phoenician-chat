import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTAINER_BLOCK_BYTES, CONTAINER_PAYLOAD_BYTES, CONTAINER_SIZES, CONTAINER_RECORD_BYTES, CONTAINER_CURSOR_BYTES,
  CONTAINER_SPARE_BLOCKS, CONTAINER_CURSOR_EVERY, ContainerError, sparePositions,
  newContainerRecord, sealContainerRecord, openContainerRecord, sealBlock, openBlock, rewriteBlock,
  encodeCursor, decodeCursor, blockPositions, encodeIndex, decodeIndex,
} from '../../js/lib/container.js';
import { utf8Bytes, equalBytes, toBase64 } from '../../js/lib/bytes.js';

const K = CONTAINER_CURSOR_EVERY;
const PAGE_HEADER_BYTES = 8;
const PAGE_BYTES = CONTAINER_PAYLOAD_BYTES - PAGE_HEADER_BYTES;
const LAST_PAGE = 0xffffffff;
const GIB = 1024 ** 3;

const random = (bytes) => crypto.getRandomValues(new Uint8Array(bytes));
const newRoot = () => random(32);
const filledPayload = (byte) => new Uint8Array(CONTAINER_PAYLOAD_BYTES).fill(byte);
const refuses = (code, extra = {}) => (error) => error instanceof ContainerError && error.code === code
  && Object.entries(extra).every(([key, value]) => error[key] === value);

function fileEntry(i, blocks = [i]) {
  return {
    id: toBase64(Uint8Array.from({ length: 16 }, (_, j) => (i + j) & 0xff)),
    mime: 'application/pdf',
    n: 1000 + i,
    h: toBase64(new Uint8Array(32).fill(i & 0xff)),
    k: toBase64(new Uint8Array(32).fill((i + 1) & 0xff)),
    title: `Document ${i} é中`,
    at: 1790000000 + i,
    blocks,
  };
}

const indexOf = (count) => ({ v: 1, files: Array.from({ length: count }, (_, i) => fileEntry(i)), quarantine: [], transfers: [] });

function page(next, used, fill = 0x20) {
  const payload = new Uint8Array(CONTAINER_PAYLOAD_BYTES);
  const view = new DataView(payload.buffer);
  view.setUint32(0, next);
  view.setUint32(4, used);
  payload.fill(fill, PAGE_HEADER_BYTES, PAGE_HEADER_BYTES + Math.min(used, PAGE_BYTES));
  return payload;
}

function followChain(pages, head) {
  const stored = new Map(pages.map(({ at, payload }) => [at, payload]));
  const payloads = [];
  const readFrom = [];
  let at = head;
  for (;;) {
    payloads.push(stored.get(at) ?? null);
    readFrom.push(at);
    try {
      return { index: decodeIndex(payloads, readFrom), read: payloads.length };
    } catch (error) {
      if (!(error instanceof ContainerError) || error.code !== 'INDEX_MORE') throw error;
      at = error.next;
    }
  }
}

test('the sizes of the format', () => {
  assert.equal(CONTAINER_BLOCK_BYTES, 65536);
  assert.equal(CONTAINER_PAYLOAD_BYTES, 65504);
  assert.equal(CONTAINER_CURSOR_BYTES, 16);
  assert.deepEqual([...CONTAINER_SIZES], [GIB, 4 * GIB, 16 * GIB]);
  assert.ok(Object.isFrozen(CONTAINER_SIZES));
});

test('a block round-trips, and a short payload comes back padded with zero bytes', async () => {
  const root = newRoot();
  const payload = random(CONTAINER_PAYLOAD_BYTES);
  assert.deepEqual(await openBlock(root, 7, await sealBlock(root, 7, payload)), payload);
  const short = utf8Bytes('a short page');
  const opened = await openBlock(root, 0, await sealBlock(root, 0, short));
  assert.equal(opened.length, CONTAINER_PAYLOAD_BYTES);
  assert.deepEqual(opened.subarray(0, short.length), short);
  assert.ok(opened.subarray(short.length).every((byte) => byte === 0));
});

test('another root, another index or a changed byte gives null', async () => {
  const root = newRoot();
  const block = await sealBlock(root, 3, filledPayload(9));
  assert.equal(await openBlock(newRoot(), 3, block), null);
  assert.equal(await openBlock(root, 4, block), null);
  assert.equal(await openBlock(root, 3, random(CONTAINER_BLOCK_BYTES)), null);
  for (const at of [0, 15, 16, 40000, CONTAINER_BLOCK_BYTES - 16, CONTAINER_BLOCK_BYTES - 1]) {
    const changed = block.slice();
    changed[at] ^= 1;
    assert.equal(await openBlock(root, 3, changed), null, `byte ${at}`);
  }
  assert.deepEqual(await openBlock(root, 3, block), filledPayload(9));
});

test('two seals of one payload differ in every part of the block', async () => {
  const root = newRoot();
  const first = await sealBlock(root, 1, filledPayload(1));
  const second = await sealBlock(root, 1, filledPayload(1));
  assert.ok(!equalBytes(first.subarray(0, 16), second.subarray(0, 16)));
  assert.ok(!equalBytes(first.subarray(16, 48), second.subarray(16, 48)));
  assert.ok(!equalBytes(first.subarray(CONTAINER_BLOCK_BYTES - 16), second.subarray(CONTAINER_BLOCK_BYTES - 16)));
});

test('two seals of different payloads at one index take different salts and share no keystream', async () => {
  const root = newRoot();
  const payloads = [filledPayload(1), filledPayload(2)];
  const [first, second] = [await sealBlock(root, 7, payloads[0]), await sealBlock(root, 7, payloads[1])];
  assert.ok(!equalBytes(first.subarray(0, 16), second.subarray(0, 16)));
  assert.ok(!equalBytes(first, second));
  const keystreamOf = (block, payload) => block.subarray(16, CONTAINER_BLOCK_BYTES - 16).map((byte, i) => byte ^ payload[i]);
  assert.ok(!equalBytes(keystreamOf(first, payloads[0]), keystreamOf(second, payloads[1])));
  assert.ok(equalBytes(await openBlock(root, 7, first), payloads[0]));
  assert.ok(equalBytes(await openBlock(root, 7, second), payloads[1]));
});

test('a sealed block and a rewritten used, unused and foreign block are all one size', async () => {
  const root = newRoot();
  const used = await sealBlock(root, 5, filledPayload(7));
  const unused = await sealBlock(root, 5, random(CONTAINER_PAYLOAD_BYTES));
  const foreign = {
    random: random(CONTAINER_BLOCK_BYTES),
    'another root': await sealBlock(newRoot(), 5, filledPayload(7)),
    'another index': await sealBlock(root, 6, filledPayload(7)),
  };
  assert.equal(used.length, CONTAINER_BLOCK_BYTES);
  assert.equal((await sealBlock(root, 5, new Uint8Array(0))).length, CONTAINER_BLOCK_BYTES);
  assert.equal((await rewriteBlock(root, 5, used)).length, CONTAINER_BLOCK_BYTES);
  assert.equal((await rewriteBlock(root, 5, unused)).length, CONTAINER_BLOCK_BYTES);
  for (const [name, block] of Object.entries(foreign)) {
    assert.equal((await rewriteBlock(root, 5, block)).length, CONTAINER_BLOCK_BYTES, name);
  }
});

test('rewriteBlock keeps the payload of a block that opens, under a new salt', async () => {
  const root = newRoot();
  const payload = random(CONTAINER_PAYLOAD_BYTES);
  const block = await sealBlock(root, 12, payload);
  const rewritten = await rewriteBlock(root, 12, block);
  assert.ok(!equalBytes(rewritten.subarray(0, 16), block.subarray(0, 16)));
  assert.ok(!equalBytes(rewritten, block));
  assert.deepEqual(await openBlock(root, 12, rewritten), payload);
  assert.deepEqual(await openBlock(root, 12, await rewriteBlock(root, 12, rewritten)), payload);
});

test('rewriteBlock on a foreign block returns new bytes that open under neither root', async () => {
  const root = newRoot();
  const otherRoot = newRoot();
  const foreign = {
    random: random(CONTAINER_BLOCK_BYTES),
    'another root': await sealBlock(otherRoot, 2, filledPayload(3)),
    'another index': await sealBlock(root, 9, filledPayload(3)),
  };
  for (const [name, block] of Object.entries(foreign)) {
    const rewritten = await rewriteBlock(root, 2, block);
    assert.ok(!equalBytes(rewritten, block), name);
    assert.equal(await openBlock(root, 2, rewritten), null, name);
    assert.equal(await openBlock(otherRoot, 2, rewritten), null, name);
    assert.equal(await openBlock(root, 9, rewritten), null, name);
  }
});

test('blocks rewritten under another root open under neither that root nor the one that sealed them', async () => {
  const root = newRoot();
  const duressRoot = newRoot();
  const blocks = await Promise.all([0, 1, 2].map((index) => sealBlock(root, index, filledPayload(index + 1))));
  for (const [index, block] of blocks.entries()) {
    const rewritten = await rewriteBlock(duressRoot, index, block);
    assert.equal(await openBlock(root, index, rewritten), null);
    assert.equal(await openBlock(duressRoot, index, rewritten), null);
  }
});

test('block calls refuse a root, an index, a payload or a block of the wrong shape', async () => {
  const root = newRoot();
  const block = await sealBlock(root, 0, filledPayload(1));
  await assert.rejects(sealBlock(new Uint8Array(31), 0, filledPayload(1)), refuses('BAD_ROOT'));
  await assert.rejects(sealBlock('root', 0, filledPayload(1)), refuses('BAD_ROOT'));
  await assert.rejects(sealBlock(root, 0, new Uint8Array(CONTAINER_PAYLOAD_BYTES + 1)), refuses('BAD_BLOCK'));
  await assert.rejects(sealBlock(root, 0, 'payload'), refuses('BAD_BLOCK'));
  for (const index of [-1, 1.5, LAST_PAGE, 2 ** 32, '1', null]) {
    await assert.rejects(sealBlock(root, index, filledPayload(1)), refuses('BAD_BLOCK'), String(index));
    await assert.rejects(openBlock(root, index, block), refuses('BAD_BLOCK'), String(index));
  }
  await assert.rejects(openBlock(root, 0, block.subarray(1)), refuses('BAD_BLOCK'));
  await assert.rejects(rewriteBlock(root, 0, new Uint8Array(CONTAINER_BLOCK_BYTES + 1)), refuses('BAD_BLOCK'));
  await assert.rejects(openBlock(new Uint8Array(33), 0, block), refuses('BAD_ROOT'));
});

test('a new record: a fresh root and identity, no index, every block rewritten per unlock', async () => {
  for (const bytes of CONTAINER_SIZES) {
    const record = await newContainerRecord({ bytes });
    assert.equal(record.bytes, bytes);
    assert.equal(record.blocks, bytes / CONTAINER_BLOCK_BYTES - CONTAINER_SPARE_BLOCKS);
    assert.equal(record.rewrite, record.blocks);
    assert.equal(record.head, null);
    assert.equal(record.root.length, 32);
    assert.ok(record.identity.publicKey && record.identity.privateKey && record.identity.kemSeed);
  }
  const [a, b] = await Promise.all([newContainerRecord({ bytes: GIB }), newContainerRecord({ bytes: GIB })]);
  assert.ok(!equalBytes(a.root, b.root));
  assert.notDeepEqual(a.identity, b.identity);
});

test('a size outside CONTAINER_SIZES is refused', async () => {
  for (const bytes of [0, GIB - 1, 2 * GIB, 32 * GIB, '1073741824', undefined]) {
    await assert.rejects(newContainerRecord({ bytes }), refuses('BAD_SIZE'), String(bytes));
  }
  await assert.rejects(newContainerRecord(), refuses('BAD_SIZE'));
});

test('the record is CONTAINER_RECORD_BYTES whatever it holds, and round-trips', async () => {
  for (const bytes of CONTAINER_SIZES) {
    const fresh = await newContainerRecord({ bytes });
    for (const head of [null, 0, 7, fresh.blocks - 1]) {
      const record = { ...fresh, head };
      const text = sealContainerRecord(record);
      assert.equal(typeof text, 'string');
      assert.equal(text.length, CONTAINER_RECORD_BYTES);
      assert.equal(utf8Bytes(text).length, CONTAINER_RECORD_BYTES);
      assert.deepEqual(openContainerRecord(text), record);
    }
  }
});

test('the root of an opened record opens the blocks the record sealed', async () => {
  const record = await newContainerRecord({ bytes: GIB });
  const block = await sealBlock(record.root, 1, filledPayload(4));
  const opened = openContainerRecord(sealContainerRecord(record));
  assert.deepEqual(await openBlock(opened.root, 1, block), filledPayload(4));
});

test('a record that cannot be kept in its size, or is not a record, is refused', async () => {
  const record = await newContainerRecord({ bytes: GIB });
  const refusedToSeal = [
    { ...record, head: record.blocks },
    { ...record, head: -1 },
    { ...record, head: 1.5 },
    { ...record, bytes: 2 * GIB },
    { ...record, blocks: record.blocks + 1 },
    { ...record, root: new Uint8Array(16) },
    { ...record, identity: null },
    { ...record, identity: { ...record.identity, kemSeed: 'A'.repeat(CONTAINER_RECORD_BYTES) } },
    { ...record, v: 0 },
    null,
  ];
  for (const [i, bad] of refusedToSeal.entries()) assert.throws(() => sealContainerRecord(bad), refuses('BAD_RECORD'), `case ${i}`);
  assert.throws(() => sealContainerRecord({ ...record, v: 2 }), refuses('NEWER_VERSION'));
  assert.throws(() => sealContainerRecord({ ...record, rewrite: 256 }), refuses('NEWER_VERSION'));

  const text = sealContainerRecord(record);
  const stored = JSON.parse(text);
  const padded = (value) => JSON.stringify(value).padEnd(CONTAINER_RECORD_BYTES, ' ');
  const refusedToOpen = [
    text.slice(1),
    `${text} `,
    'x'.repeat(CONTAINER_RECORD_BYTES),
    padded([]),
    padded({ ...stored, root: 'AAAA' }),
    padded({ ...stored, root: '*'.repeat(44) }),
    padded({ ...stored, bytes: 12345 }),
    padded({ ...stored, head: 'first' }),
    padded({ ...stored, identity: 'none' }),
    undefined,
  ];
  for (const [i, bad] of refusedToOpen.entries()) assert.throws(() => openContainerRecord(bad), refuses('BAD_RECORD'), `case ${i}`);
  assert.throws(() => openContainerRecord(padded({ ...stored, v: 2 })), refuses('NEWER_VERSION'));
  assert.throws(() => openContainerRecord(padded({ ...stored, rewrite: 1 })), refuses('NEWER_VERSION'));
});

test('the cursor is 16 bytes and round-trips in both directions', () => {
  for (const direction of ['up', 'down']) {
    for (const next of [0, 256, 512, 261888, 2 ** 40]) {
      const bytes = encodeCursor({ direction, next });
      assert.equal(bytes.length, CONTAINER_CURSOR_BYTES);
      assert.deepEqual(decodeCursor(bytes), { direction, next });
    }
  }
  assert.ok(!equalBytes(encodeCursor({ direction: 'up', next: 0 }), encodeCursor({ direction: 'down', next: 0 })));
});

test('a malformed cursor is refused', () => {
  const good = encodeCursor({ direction: 'down', next: 512 });
  const changed = (at, value) => { const bytes = good.slice(); bytes[at] = value; return bytes; };
  for (const bad of [good.subarray(1), new Uint8Array(17), changed(0, 2), changed(15, 1), changed(9, 1), changed(1, 0xff), changed(8, 1), changed(8, 255), 'cursor', null]) {
    assert.throws(() => decodeCursor(bad), refuses('BAD_CURSOR'));
  }
  for (const bad of [{ direction: 'sideways', next: 0 }, { direction: 'up', next: -1 }, { direction: 'up', next: 0.5 }, { direction: 'up', next: 1 }, { direction: 'up', next: 257 }, { direction: 'up' }, null]) {
    assert.throws(() => encodeCursor(bad), refuses('BAD_CURSOR'));
  }
});

const otherDirection = (direction) => (direction === 'up' ? 'down' : 'up');
const stepIndex = (blocks, direction, step) => (direction === 'up' ? blocks - 1 - step : step);
const restPosition = (blocks, direction, index) => blockPositions(blocks, { direction, next: 0 }, index)[0];

class PowerLoss extends Error {}

function* passEvents(blocks, start) {
  const { direction } = start;
  const finished = { direction, next: blocks };
  let cursor = start;
  for (let from = start.next; from < blocks; from += K) {
    const to = Math.min(from + K, blocks);
    for (let step = from; step < to; step += 1) {
      const index = stepIndex(blocks, direction, step);
      yield { index, read: blockPositions(blocks, cursor, index)[0], written: blockPositions(blocks, finished, index)[0] };
    }
    yield { sync: true };
    cursor = to === blocks ? { direction: otherDirection(direction), next: 0 } : { direction, next: to };
    yield { cursor };
  }
  for (const written of sparePositions(blocks, cursor)) yield { written };
  yield { sync: true };
}

function seededChance(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function writeBackCache(store, garbage) {
  const pending = new Map();
  return {
    read: (position) => (pending.has(position) ? pending.get(position) : store.disk[position]),
    write(position, block) {
      pending.set(position, block);
      store.writes.push(position);
    },
    sync() {
      for (const [position, block] of pending) store.disk[position] = block;
      pending.clear();
    },
    losePower(seed, inFlight) {
      const chance = seededChance(seed);
      if (inFlight !== undefined) pending.set(inFlight, garbage());
      for (const [position, block] of pending) {
        const fate = chance();
        if (fate < 1 / 3) store.disk[position] = block;
        else if (fate < 2 / 3) store.disk[position] = garbage();
      }
      throw new PowerLoss();
    },
  };
}

function unlockModel(store, stop = null) {
  const cache = writeBackCache(store, modelOps.garbage);
  let events = 0;
  for (const event of passEvents(store.blocks, store.cursor)) {
    if (stop !== null && events === stop.at) cache.losePower(stop.seed, event.written);
    if (event.sync) cache.sync();
    else if (event.cursor) store.cursor = event.cursor;
    else cache.write(event.written, event.index === undefined ? modelOps.garbage() : modelOps.rewrite(event.index, cache.read(event.read)));
    events += 1;
  }
}

const randomBlock = () => random(CONTAINER_BLOCK_BYTES);

async function unlockSealed(store, root, stop = null) {
  const cache = writeBackCache(store, randomBlock);
  let events = 0;
  for (const event of passEvents(store.blocks, store.cursor)) {
    if (stop !== null && events === stop.at) cache.losePower(stop.seed, event.written);
    if (event.sync) cache.sync();
    else if (event.cursor) store.cursor = event.cursor;
    else cache.write(event.written, event.index === undefined ? randomBlock() : await rewriteBlock(root, event.index, cache.read(event.read)));
    events += 1;
  }
}

function unlockModelThroughStops(store, stops) {
  for (const stop of stops) assert.throws(() => unlockModel(store, stop), PowerLoss);
  unlockModel(store);
}

const modelOps = {
  garbage: () => ({ index: null }),
  rewrite: (index, cell) => (cell.index === index ? { index, payload: cell.payload } : { index: null }),
};

function modelStore(blocks, direction) {
  const disk = Array.from({ length: blocks + K }, () => modelOps.garbage());
  for (let index = 0; index < blocks; index += 1) disk[restPosition(blocks, direction, index)] = { index, payload: `first ${index}` };
  return { blocks, disk, cursor: { direction, next: 0 }, writes: [] };
}

function wrongBlock(store, payloadOf = (index) => `first ${index}`) {
  const { blocks, disk, cursor } = store;
  const held = new Set();
  for (let index = 0; index < blocks; index += 1) {
    const [position] = blockPositions(blocks, cursor, index);
    const cell = disk[position];
    if (held.has(position) || cell.index !== index || cell.payload !== payloadOf(index)) return { index, position, cell };
    held.add(position);
  }
  return null;
}

const eventsBeforeTheClosingWrites = (blocks) => blocks + 2 * Math.ceil(blocks / K);
const eventsOfAPass = (blocks) => eventsBeforeTheClosingWrites(blocks) + K + 1;

test('the spare count and the cursor interval: the interval is no longer than the spares', () => {
  assert.equal(CONTAINER_SPARE_BLOCKS, 256);
  assert.equal(CONTAINER_CURSOR_EVERY, 256);
  assert.ok(CONTAINER_CURSOR_EVERY <= CONTAINER_SPARE_BLOCKS);
});

test('for every cursor value, upward and downward, each index has one position no other index holds, and the spares are the rest', () => {
  for (const blocks of [1, 2, 100, K - 1, K, K + 1, 600]) {
    for (const direction of ['up', 'down']) {
      for (let next = 0; next <= blocks; next += 1) {
        const cursor = { direction, next };
        const held = new Set();
        for (let index = 0; index < blocks; index += 1) {
          const positions = blockPositions(blocks, cursor, index);
          assert.equal(positions.length, 1);
          held.add(positions[0]);
        }
        const spares = sparePositions(blocks, cursor);
        const all = new Set([...held, ...spares]);
        const label = `${direction}, ${blocks} blocks, cursor ${next}`;
        assert.equal(held.size, blocks, label);
        assert.equal(spares.length, CONTAINER_SPARE_BLOCKS, label);
        assert.equal(all.size, blocks + CONTAINER_SPARE_BLOCKS, label);
        assert.equal(Math.min(...all), 0, label);
        assert.equal(Math.max(...all), blocks + CONTAINER_SPARE_BLOCKS - 1, label);
      }
    }
  }
});

test('blockPositions: a block is 256 positions up once its step is behind the cursor of an upward pass, and back down on the next', () => {
  const blocks = 1000;
  const up = { direction: 'up', next: 256 };
  assert.deepEqual(blockPositions(blocks, up, 999), [1255]);
  assert.deepEqual(blockPositions(blocks, up, 744), [1000]);
  assert.deepEqual(blockPositions(blocks, up, 743), [743]);
  assert.deepEqual(blockPositions(blocks, up, 0), [0]);
  const down = { direction: 'down', next: 256 };
  assert.deepEqual(blockPositions(blocks, down, 0), [0]);
  assert.deepEqual(blockPositions(blocks, down, 255), [255]);
  assert.deepEqual(blockPositions(blocks, down, 256), [512]);
  assert.deepEqual(blockPositions(blocks, down, 999), [1255]);
  assert.deepEqual(sparePositions(blocks, { direction: 'up', next: 0 }), Array.from({ length: 256 }, (_, i) => 1000 + i));
  assert.deepEqual(sparePositions(blocks, up), Array.from({ length: 256 }, (_, i) => 744 + i));
  assert.deepEqual(sparePositions(blocks, { direction: 'down', next: 0 }), Array.from({ length: 256 }, (_, i) => i));
  assert.deepEqual(sparePositions(blocks, down), Array.from({ length: 256 }, (_, i) => 256 + i));
});

test('a finished pass and the start of the opposite one agree on where every block is', () => {
  for (const blocks of [1, 300, 600]) {
    for (const [finished, starting] of [['up', 'down'], ['down', 'up']]) {
      for (let index = 0; index < blocks; index += 1) {
        assert.deepEqual(blockPositions(blocks, { direction: starting, next: 0 }, index), blockPositions(blocks, { direction: finished, next: blocks }, index));
      }
    }
  }
});

test('blockPositions and sparePositions refuse a count, a cursor or an index outside the container', () => {
  const cursor = { direction: 'up', next: 0 };
  for (const positions of [blockPositions, sparePositions]) {
    assert.throws(() => positions(0, cursor, 0), refuses('BAD_CURSOR'));
    assert.throws(() => positions(1.5, cursor, 0), refuses('BAD_CURSOR'));
    assert.throws(() => positions(10, { direction: 'up', next: 11 }, 0), refuses('BAD_CURSOR'));
    assert.throws(() => positions(10, { direction: 'left', next: 0 }, 0), refuses('BAD_CURSOR'));
    assert.throws(() => positions(10, null, 0), refuses('BAD_CURSOR'));
  }
  assert.throws(() => blockPositions(10, cursor, 10), refuses('BAD_BLOCK'));
  assert.throws(() => blockPositions(10, cursor, -1), refuses('BAD_BLOCK'));
});

test('every write of an interval lands on a position that holds no block, and the pass ends with new bytes in every position', () => {
  for (const blocks of [1, 100, K, 600]) {
    for (const direction of ['up', 'down']) {
      const store = modelStore(blocks, direction);
      const before = store.disk.slice();
      const { disk } = store;
      let spares = new Set(sparePositions(blocks, store.cursor));
      let cursor = store.cursor;
      const watched = new Proxy(disk, {
        set(target, position, value) {
          if (store.cursor !== cursor) {
            cursor = store.cursor;
            spares = new Set(sparePositions(blocks, cursor));
          }
          assert.ok(spares.has(Number(position)), `${direction}, ${blocks} blocks: a write to position ${position} that is not spare`);
          target[position] = value;
          return true;
        },
      });
      unlockModel({ ...store, disk: watched, get cursor() { return store.cursor; }, set cursor(value) { store.cursor = value; } });
      assert.deepEqual(store.cursor, { direction: otherDirection(direction), next: 0 });
      assert.equal(wrongBlock(store), null);
      assert.ok(disk.every((cell, position) => cell !== before[position]));
      assert.equal(new Set(store.writes).size, blocks + K);
      assert.equal(store.writes.length, blocks + K);
    }
  }
});

test('a stop at any write, sync, cursor write or closing write of a pass, with unsynced writes landed, torn or lost at random, then a resume, keeps every block; so does the unlock after', () => {
  for (const blocks of [1, 100, 600]) {
    for (const direction of ['up', 'down']) {
      for (let at = 0; at < eventsOfAPass(blocks); at += 1) {
        for (const seed of [at, at + 7919]) {
          const store = modelStore(blocks, direction);
          unlockModelThroughStops(store, [{ at, seed }]);
          const label = `${direction}, ${blocks} blocks, stop at ${at}, seed ${seed}`;
          const passFinishedBeforeTheStop = at >= eventsBeforeTheClosingWrites(blocks);
          const after = passFinishedBeforeTheStop ? direction : otherDirection(direction);
          assert.deepEqual(store.cursor, { direction: after, next: 0 }, label);
          assert.equal(wrongBlock(store), null, label);
          unlockModel(store);
          assert.deepEqual(store.cursor, { direction: otherDirection(after), next: 0 }, label);
          assert.equal(wrongBlock(store), null, label);
        }
      }
    }
  }
});

test('a second and a third stop during the resumes still keep every block', () => {
  const blocks = 600;
  const first = Array.from({ length: Math.ceil(eventsOfAPass(blocks) / 61) }, (_, i) => i * 61).concat([K - 1, K, K + 1, blocks + 2, blocks + 3, eventsOfAPass(blocks) - 1]);
  const later = [0, 1, 87, 88, 89, K, K + 1, 344];
  for (const direction of ['up', 'down']) {
    for (const at of first) {
      for (const second of later) {
        for (const third of later) {
          const store = modelStore(blocks, direction);
          unlockModelThroughStops(store, [{ at, seed: at }, { at: second, seed: at + second }, { at: third, seed: at + second + third }]);
          const label = `${direction}, stops at ${at}, ${second}, ${third}`;
          assert.equal(wrongBlock(store), null, label);
          unlockModel(store);
          assert.equal(wrongBlock(store), null, label);
        }
      }
    }
  }
});

test('a resumed pass writes the positions an uninterrupted one writes from the cursor on, whatever the blocks hold', () => {
  const blocks = 600;
  for (const direction of ['up', 'down']) {
    for (const at of [0, 5, K, K + 7, 2 * K + 40]) {
      const owner = modelStore(blocks, direction);
      const stranger = modelStore(blocks, direction);
      stranger.disk.fill(modelOps.garbage());
      for (const store of [owner, stranger]) {
        assert.throws(() => unlockModel(store, { at, seed: at }), PowerLoss);
        store.writes.length = 0;
        unlockModel(store);
      }
      assert.deepEqual(owner.writes, stranger.writes);
      assert.deepEqual(owner.cursor, stranger.cursor);
    }
  }
});

async function sealedStore(root, blocks, direction, payloadOf) {
  const disk = Array.from({ length: blocks + K }, randomBlock);
  for (let index = 0; index < blocks; index += 1) disk[restPosition(blocks, direction, index)] = await sealBlock(root, index, payloadOf(index));
  return { blocks, disk, cursor: { direction, next: 0 }, writes: [] };
}

async function unopenedIndex(root, store, payloadOf) {
  for (let index = 0; index < store.blocks; index += 1) {
    const opened = await openBlock(root, index, store.disk[blockPositions(store.blocks, store.cursor, index)[0]]);
    if (opened === null || !equalBytes(opened, payloadOf(index))) return index;
  }
  return null;
}

const SEALED_BLOCKS = K + 4;
const payloadOfIndex = (index) => filledPayload((index % 251) + 1);

test('sealed blocks: three stops in one pass, upward and downward, then every block opens with its payload', async () => {
  const root = newRoot();
  for (const direction of ['up', 'down']) {
    const store = await sealedStore(root, SEALED_BLOCKS, direction, payloadOfIndex);
    for (const stop of [{ at: 40, seed: 1 }, { at: K, seed: 2 }, { at: K + 4, seed: 3 }]) {
      await assert.rejects(unlockSealed(store, root, stop), PowerLoss);
    }
    assert.deepEqual(store.cursor, { direction, next: K });
    await unlockSealed(store, root);
    assert.deepEqual(store.cursor, { direction: otherDirection(direction), next: 0 });
    assert.equal(await unopenedIndex(root, store, payloadOfIndex), null, direction);
  }
});

test('a block sealed again during the session reads back new after the next unlock, whatever the spares hold', async () => {
  const root = newRoot();
  const changed = [0, 1, K - 1, K, SEALED_BLOCKS - 1];
  const payloadNow = (index) => (changed.includes(index) ? filledPayload(0xfe) : payloadOfIndex(index));
  for (const [direction, closingWrites] of [['up', false], ['down', true]]) {
    const store = await sealedStore(root, SEALED_BLOCKS, direction, payloadOfIndex);
    if (closingWrites) {
      await unlockSealed(store, root);
    } else {
      await assert.rejects(unlockSealed(store, root, { at: eventsBeforeTheClosingWrites(SEALED_BLOCKS), seed: 5 }), PowerLoss);
      const leftBehind = sparePositions(SEALED_BLOCKS, store.cursor)[1];
      assert.deepEqual(await openBlock(root, 1, store.disk[leftBehind]), payloadOfIndex(1));
    }
    assert.deepEqual(store.cursor, { direction: otherDirection(direction), next: 0 });
    for (const index of changed) {
      store.disk[blockPositions(SEALED_BLOCKS, store.cursor, index)[0]] = await sealBlock(root, index, filledPayload(0xfe));
    }
    await unlockSealed(store, root);
    assert.equal(await unopenedIndex(root, store, payloadNow), null, direction);
  }
});

test('an unlock under another root writes every position in pass order and leaves none the old root opens', async () => {
  const root = newRoot();
  const owner = await sealedStore(root, SEALED_BLOCKS, 'up', payloadOfIndex);
  const duress = { ...owner, disk: owner.disk.slice(), writes: [] };
  await unlockSealed(owner, root);
  await unlockSealed(duress, newRoot());
  assert.deepEqual(duress.writes, owner.writes);
  assert.deepEqual(duress.cursor, owner.cursor);
  assert.equal(new Set(owner.writes).size, SEALED_BLOCKS + K);
  for (let index = 0; index < SEALED_BLOCKS; index += 1) {
    for (const position of [index, index + K]) assert.equal(await openBlock(root, index, duress.disk[position]), null);
  }
  assert.equal(await unopenedIndex(root, owner, payloadOfIndex), null);
});

test('an index of one file round-trips through one page', () => {
  const index = indexOf(1);
  const pages = encodeIndex(index);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].length, CONTAINER_PAYLOAD_BYTES);
  assert.deepEqual(decodeIndex(pages), index);
});

test('an empty index is one page', () => {
  const index = indexOf(0);
  const pages = encodeIndex(index);
  assert.equal(pages.length, 1);
  assert.deepEqual(decodeIndex(pages), index);
});

test('an index of ten thousand files round-trips through its pages, at the blocks it was given', async () => {
  const index = indexOf(10000);
  const count = encodeIndex(index).length;
  assert.ok(count > 1);
  const at = Array.from({ length: count }, (_, i) => 5000 - 7 * i);
  const payloads = encodeIndex(index, at);
  assert.equal(payloads.length, count);
  for (const payload of payloads) assert.equal(payload.length, CONTAINER_PAYLOAD_BYTES);

  const root = newRoot();
  const stored = [];
  for (const [i, payload] of payloads.entries()) {
    const block = await sealBlock(root, at[i], payload);
    assert.equal(block.length, CONTAINER_BLOCK_BYTES);
    stored.push({ at: at[i], payload: await openBlock(root, at[i], block) });
  }
  const { index: decoded, read } = followChain(stored.reverse(), at[0]);
  assert.equal(read, count);
  assert.deepEqual(decoded, index);
});

test('pages given in chain order decode without the blocks they were stored at', () => {
  const index = indexOf(700);
  assert.deepEqual(decodeIndex(encodeIndex(index)), index);
  assert.deepEqual(decodeIndex(encodeIndex(index, [9, 4, 300, 2, 77, 5, 6, 8])), index);
});

test('a reader keeps top-level fields it does not know', () => {
  const index = { ...indexOf(2), removed: ['a', 'b'], later: { any: 1 } };
  assert.deepEqual(decodeIndex(encodeIndex(index)), index);
});

test('decodeIndex names the next block while the chain goes on', () => {
  const payloads = encodeIndex(indexOf(1500), [40, 41, 90, 12, 13, 14, 15, 16]);
  assert.ok(payloads.length >= 3);
  assert.throws(() => decodeIndex(payloads.slice(0, 1)), refuses('INDEX_MORE', { next: 41 }));
  assert.throws(() => decodeIndex(payloads.slice(0, 2)), refuses('INDEX_MORE', { next: 90 }));
});

test('encodeIndex refuses an index of the wrong shape and too few or unusable blocks', () => {
  for (const bad of [null, [], { v: 1, files: [] }, { ...indexOf(1), v: 2 }, { ...indexOf(1), files: {} }, { ...indexOf(1), files: [1] }, { ...indexOf(1), transfers: null }]) {
    assert.throws(() => encodeIndex(bad), refuses('BAD_INDEX'));
  }
  const index = indexOf(1500);
  const count = encodeIndex(index).length;
  assert.throws(() => encodeIndex(index, Array.from({ length: count - 1 }, (_, i) => i)), refuses('BAD_INDEX'));
  assert.throws(() => encodeIndex(index, Array.from({ length: count }, () => 3)), refuses('BAD_INDEX'));
  assert.throws(() => encodeIndex(index, Array.from({ length: count }, (_, i) => (i === 1 ? LAST_PAGE : i))), refuses('BAD_INDEX'));
  assert.throws(() => encodeIndex(index, Array.from({ length: count }, (_, i) => i - 1)), refuses('BAD_INDEX'));
});

test('a malformed page is refused', () => {
  const [good] = encodeIndex(indexOf(1));
  const used = new DataView(good.buffer).getUint32(4);
  const withHeader = (next, usedBytes) => {
    const payload = good.slice();
    const view = new DataView(payload.buffer);
    view.setUint32(0, next);
    view.setUint32(4, usedBytes);
    return payload;
  };
  const withByte = (at, value) => {
    const payload = good.slice();
    payload[at] = value;
    return payload;
  };
  const notJson = good.slice();
  notJson[PAGE_HEADER_BYTES] = 0x7d;
  const notText = good.slice();
  notText[PAGE_HEADER_BYTES + 5] = 0xff;
  const cases = {
    'a page that did not open': [null],
    'a short payload': [good.subarray(0, CONTAINER_PAYLOAD_BYTES - 1)],
    'a long payload': [new Uint8Array(CONTAINER_PAYLOAD_BYTES + 1)],
    'a block instead of a payload': [new Uint8Array(CONTAINER_BLOCK_BYTES)],
    'used 0': [withHeader(LAST_PAGE, 0)],
    'used over the page': [withHeader(LAST_PAGE, PAGE_BYTES + 1)],
    'a cut document': [withHeader(LAST_PAGE, used - 1)],
    'a byte after the used part': [withByte(PAGE_HEADER_BYTES + used, 1)],
    'a byte at the end of the page': [withByte(CONTAINER_PAYLOAD_BYTES - 1, 0x20)],
    'not JSON': [notJson],
    'not UTF-8': [notText],
    'a JSON array': [page(LAST_PAGE, 2, 0x20).fill(0x5b, 8, 9).fill(0x5d, 9, 10)],
    'no pages': [],
    'not a list': good,
  };
  for (const [name, payloads] of Object.entries(cases)) assert.throws(() => decodeIndex(payloads), refuses('BAD_INDEX'), name);
  assert.deepEqual(decodeIndex([good]), indexOf(1));
});

test('a document of the wrong shape is refused', () => {
  const asPage = (value) => {
    const text = utf8Bytes(JSON.stringify(value));
    const payload = page(LAST_PAGE, text.length);
    payload.set(text, PAGE_HEADER_BYTES);
    return [payload];
  };
  assert.deepEqual(decodeIndex(asPage(indexOf(1))), indexOf(1));
  for (const bad of [{ ...indexOf(1), v: 2 }, { v: 1, files: [] }, { ...indexOf(1), files: 'none' }, { ...indexOf(1), quarantine: {} }, { ...indexOf(1), files: [null] }, 7]) {
    assert.throws(() => decodeIndex(asPage(bad)), refuses('BAD_INDEX'));
  }
});

test('a broken chain is refused', () => {
  const index = indexOf(1500);
  const at = [10, 11, 12, 13, 14, 15, 16, 17];
  const payloads = encodeIndex(index, at);
  const count = payloads.length;
  assert.ok(count >= 3);
  const withNext = (payload, next) => {
    const copy = payload.slice();
    new DataView(copy.buffer).setUint32(0, next);
    return copy;
  };
  const withUsed = (payload, used) => {
    const copy = payload.slice();
    new DataView(copy.buffer).setUint32(4, used);
    return copy;
  };
  const cases = {
    'a page after the last': [...payloads, payloads[count - 1]],
    'the chain ends early': [withNext(payloads[0], LAST_PAGE)],
    'a short page before the last': [withUsed(payloads[0], PAGE_BYTES - 1), ...payloads.slice(1)],
    'a page that did not open in the middle': [payloads[0], null, ...payloads.slice(2)],
    'a loop back to an earlier page': [payloads[0], withNext(payloads[1], at[1]), payloads[1]],
  };
  for (const [name, broken] of Object.entries(cases)) assert.throws(() => decodeIndex(broken), refuses('BAD_INDEX'), name);
  assert.deepEqual(decodeIndex(payloads), index);

  const readFrom = at.slice(0, count);
  const without = (list, i) => [...list.slice(0, i), ...list.slice(i + 1)];
  const swapped = (list) => [list[1], list[0], ...list.slice(2)];
  assert.deepEqual(decodeIndex(payloads, readFrom), index);
  assert.throws(() => decodeIndex(without(payloads, 1), without(readFrom, 1)), refuses('BAD_INDEX'));
  assert.throws(() => decodeIndex(swapped(payloads), swapped(readFrom)), refuses('BAD_INDEX'));
  assert.throws(() => decodeIndex(payloads, readFrom.map((block) => block + 1)), refuses('BAD_INDEX'));
  assert.throws(() => decodeIndex(payloads, readFrom.slice(1)), refuses('BAD_INDEX'));
  assert.throws(() => decodeIndex(payloads, 'blocks'), refuses('BAD_INDEX'));
  assert.throws(() => decodeIndex(payloads.slice(0, 2), readFrom.slice(0, 2)), refuses('INDEX_MORE', { next: readFrom[2] }));
});

test('a chain that loops is refused before it is followed for ever', () => {
  const looping = [{ at: 1, payload: page(2, PAGE_BYTES) }, { at: 2, payload: page(3, PAGE_BYTES) }, { at: 3, payload: page(2, PAGE_BYTES) }];
  assert.throws(() => followChain(looping, 1), refuses('BAD_INDEX'));
});

test('a chain longer than the page limit is refused', () => {
  const endless = Array.from({ length: 1025 }, (_, i) => page(i + 1, PAGE_BYTES));
  assert.throws(() => decodeIndex(endless), refuses('BAD_INDEX'));
});
