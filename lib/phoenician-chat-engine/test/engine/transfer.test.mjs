import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  MODES, makeUser, restart, connect, settle, pubOf,
} from './helpers.mjs';
import { png } from '../desktop/helpers.mjs';
import { TEST_BLOCKS, contentOf, patterned } from '../helpers/containerFiles.mjs';
import { createHash } from 'node:crypto';
import {
  streamIdOf, storeIdOfStream, STREAM_ID_BYTES, createStoreTransfers,
} from '../../src/engine/transfer.js';
import { vault } from './mirror-helpers.mjs';
import { MIRROR_LIST_MAX_BYTES } from '../../lib/phoenician-core/js/core/mirror.js';
import { FAKE_MAX_FILE_BYTES } from '../../src/driver/fake.js';
import { CONTAINER_SIZES, CONTAINER_PAYLOAD_BYTES } from '../../lib/phoenician-core/js/lib/container.js';
import { concatBytes, fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';

const CONTAINER = { containerBytes: CONTAINER_SIZES[0], containerBlocks: TEST_BLOCKS };
const pdf = (length, salt = 0) => concatBytes(new TextEncoder().encode('%PDF-1.7\n'), patterned(length, salt));
const fileOf = (bytes) => ({ size: bytes.length, read: async (position, length) => bytes.slice(position, position + length) });
const containerContent = async (dataDir) => Object.fromEntries(Object.entries(await contentOf(dataDir)).filter(([file]) => file.startsWith('container/')));

function expectations() {
  const wanted = new Map();
  return {
    async expect(user, id) {
      const entry = (await user.session.container.index()).files.find((file) => file.id === id);
      wanted.set(id, { h: entry.h, n: entry.n, key: fromBase64(entry.k) });
      return entry;
    },
    rule: async ({ id, size }) => {
      const want = wanted.get(storeIdOfStream(id));
      return want && want.n === size ? { h: want.h, key: want.key } : null;
    },
  };
}

async function vaults(t, { acceptTransfer } = {}) {
  const net = MODES['tox-like']();
  const wanted = expectations();
  const rule = acceptTransfer === undefined ? wanted.rule : acceptTransfer;
  const alice = await makeUser(t, net, CONTAINER);
  const bob = await makeUser(t, net, { ...CONTAINER, ...(rule ? { acceptTransfer: rule } : {}) });
  const { aId, bId } = await connect(net, alice, bob);
  const run = () => settle(net, [alice.engine, bob.engine]);
  return {
    net, alice, bob, aId, bId, run, wanted, rule,
  };
}

async function stored(user, doc, title = 'Lease') {
  return user.engine.addToStore({ mime: 'application/pdf', title, ...fileOf(doc) });
}

const wireOf = (net, kind, mark = 0) => net.wire.slice(mark).filter((item) => item.kind === kind);

async function sizeBesideSeq(file) {
  const { size } = await fs.stat(file);
  if (path.basename(path.dirname(file)) !== 'slots') return size;
  const { seq } = JSON.parse(await fs.readFile(file, 'utf8'));
  return size - String(seq).length;
}

async function listing(dir, base = dir) {
  const out = {};
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(out, await listing(full, base));
    else out[path.relative(base, full).split(path.sep).join('/')] = await sizeBesideSeq(full);
  }
  return out;
}

async function transfersOf(user) {
  return (await user.session.container.index()).transfers;
}

test('a stored file larger than the fake driver\'s plain file limit crosses and reads back with the same bytes', async (t) => {
  const {
    alice, bob, aId, run, wanted,
  } = await vaults(t);
  const doc = pdf(FAKE_MAX_FILE_BYTES + 150_000);
  const id = await stored(alice, doc);
  await wanted.expect(alice, id);
  await alice.engine.sendStoreFile(aId, id);
  await run();
  assert.deepEqual(await bob.engine.storeFile(id), doc);
  const [listed] = await bob.engine.storeFiles();
  assert.deepEqual([listed.id, listed.mime, listed.at], [id, 'application/pdf', 0]);
  assert.deepEqual(await transfersOf(bob), []);
  assert.deepEqual(bob.events.storeTransfer.map((e) => [e.direction, e.state]), [['in', 'stored']]);
  assert.deepEqual(alice.events.storeTransfer.map((e) => [e.direction, e.state]), [['out', 'sent']]);
  assert.deepEqual(bob.engine.storeTransfers(), []);
});

test('a transfer cut at several offsets continues from the stored offset and never sends earlier bytes again', async (t) => {
  const {
    net, alice, bob, aId, run, wanted,
  } = await vaults(t);
  const doc = pdf(1_000_000, 4);
  const id = await stored(alice, doc);
  await wanted.expect(alice, id);
  const bobPub = pubOf(await bob.engine.myAddress());
  const legs = [];
  for (const offset of [100_000, 400_000, 700_000, null]) {
    const before = (await transfersOf(bob)).find((entry) => entry.id === id)?.got ?? 0;
    const mark = net.wire.length;
    if (offset !== null) net.pauseStreamAt(offset);
    await alice.engine.sendStoreFile(aId, id);
    await run();
    legs.push({ before, resumes: wireOf(net, 'resume', mark), chunks: wireOf(net, 'chunk', mark) });
    if (offset === null) break;
    net.setOnline(bobPub, false);
    await run();
    const [entry] = await transfersOf(bob);
    assert.equal(entry.got % CONTAINER_PAYLOAD_BYTES, 0);
    assert.ok(entry.got <= offset && entry.got > before, `stored ${entry.got} after a cut at ${offset}`);
    net.setOnline(bobPub, true);
    await run();
  }
  for (const leg of legs) {
    assert.deepEqual(leg.resumes.map((r) => r.position), [leg.before]);
    assert.ok(leg.chunks.every((chunk) => chunk.position >= leg.before));
  }
  assert.ok(legs.at(-1).before > 0);
  assert.deepEqual(await bob.engine.storeFile(id), doc);
  assert.deepEqual(await transfersOf(bob), []);
});

test('after a lock and unlock in between, the transfer continues from the saved offset', async (t) => {
  const {
    net, alice, bob, aId, run, wanted, rule,
  } = await vaults(t);
  const doc = pdf(900_000, 5);
  const id = await stored(alice, doc);
  await wanted.expect(alice, id);
  net.pauseStreamAt(500_000);
  await alice.engine.sendStoreFile(aId, id);
  await run();
  const again = await restart(t, net, bob, bob.pin, { containerBlocks: TEST_BLOCKS, acceptTransfer: rule });
  await settle(net, [alice.engine, again.engine]);
  const [saved] = await transfersOf(again);
  assert.equal(saved.got, Math.floor(500_000 / CONTAINER_PAYLOAD_BYTES) * CONTAINER_PAYLOAD_BYTES);
  assert.deepEqual(Object.keys(saved).sort(), ['blocks', 'from', 'got', 'h', 'id', 'n']);
  const mark = net.wire.length;
  await alice.engine.sendStoreFile(aId, id);
  await settle(net, [alice.engine, again.engine]);
  assert.deepEqual(wireOf(net, 'resume', mark).map((r) => r.position), [saved.got]);
  assert.ok(wireOf(net, 'chunk', mark).every((chunk) => chunk.position >= saved.got));
  assert.deepEqual(await again.engine.storeFile(id), doc);
});

async function assertRefused(net, bob, mark, before) {
  assert.deepEqual(wireOf(net, 'resume', mark), []);
  assert.deepEqual(wireOf(net, 'chunk', mark), []);
  assert.deepEqual(await containerContent(bob.dataDir), before);
  assert.deepEqual(await bob.engine.storeFiles(), []);
  assert.deepEqual(bob.engine.storeTransfers(), []);
}

for (const [name, acceptTransfer] of [['no rule', null], ['a rule that returns null', async () => null]]) {
  test(`with ${name} a streamed offer is cancelled and nothing is written`, async (t) => {
    const {
      net, alice, bob, aId, run,
    } = await vaults(t, { acceptTransfer });
    const id = await stored(alice, pdf(200_000));
    const before = await containerContent(bob.dataDir);
    const mark = net.wire.length;
    await alice.engine.sendStoreFile(aId, id);
    await run();
    await assertRefused(net, bob, mark, before);
    assert.deepEqual(alice.events.storeTransfer.map((e) => [e.direction, e.state]), [['out', 'cancelled']]);
  });
}

test('an offer with a wrong size or a wrong id is cancelled and nothing is written', async (t) => {
  const {
    net, alice, bob, run, wanted,
  } = await vaults(t);
  const id = await stored(alice, pdf(200_000));
  const entry = await wanted.expect(alice, id);
  const body = await alice.session.container.body(id);
  const alicePub = pubOf(await alice.engine.myAddress());
  const bobPub = pubOf(await bob.engine.myAddress());
  const before = await containerContent(bob.dataDir);
  const mark = net.wire.length;
  net.injectStream(alicePub, bobPub, { id: streamIdOf(id), bytes: concatBytes(body, new Uint8Array(1)) });
  const otherHalf = streamIdOf(id);
  otherHalf[STREAM_ID_BYTES - 1] = 1;
  net.injectStream(alicePub, bobPub, { id: otherHalf, bytes: body });
  net.injectStream(alicePub, bobPub, { id: streamIdOf(id).subarray(1), bytes: body });
  net.injectStream(alicePub, bobPub, { id: streamIdOf('ab'.repeat(16)), bytes: body });
  await run();
  assert.equal(entry.n, body.length);
  await assertRefused(net, bob, mark, before);
});

test('a changed chunk is not admitted and its blocks are free again', async (t) => {
  const {
    net, alice, bob, aId, run, wanted,
  } = await vaults(t);
  const id = await stored(alice, pdf(300_000, 6));
  await wanted.expect(alice, id);
  await bob.session.container.saveIndex(() => {});
  const free = await bob.session.container.free();
  net.alterStreamAt(150_000);
  await alice.engine.sendStoreFile(aId, id);
  await run();
  assert.deepEqual(await bob.engine.storeFiles(), []);
  assert.deepEqual(await transfersOf(bob), []);
  assert.equal(await bob.session.container.free(), free);
  assert.deepEqual(bob.events.storeTransfer.map((e) => e.state), ['failed']);
});

test('a full store refuses before the first byte', async (t) => {
  const {
    net, alice, bob, aId, run, wanted,
  } = await vaults(t);
  await stored(bob, pdf(8_000_000, 7), 'Mine');
  const id = await stored(alice, pdf(14_000_000, 8));
  await wanted.expect(alice, id);
  const before = await containerContent(bob.dataDir);
  const mark = net.wire.length;
  await alice.engine.sendStoreFile(aId, id);
  await run();
  assert.deepEqual(wireOf(net, 'resume', mark), []);
  assert.deepEqual(wireOf(net, 'chunk', mark), []);
  assert.deepEqual(await containerContent(bob.dataDir), before);
  assert.deepEqual((await bob.engine.storeFiles()).map((f) => f.title), ['Mine']);
});

test('the data directory lists the same paths with the same sizes before, during and after a transfer', async (t) => {
  const {
    net, alice, bob, aId, run, wanted,
  } = await vaults(t);
  const id = await stored(alice, pdf(600_000, 9));
  await wanted.expect(alice, id);
  const bobPub = pubOf(await bob.engine.myAddress());
  const before = await listing(bob.dataDir);
  net.pauseStreamAt(300_000);
  await alice.engine.sendStoreFile(aId, id);
  await run();
  assert.deepEqual(await listing(bob.dataDir), before);
  net.setOnline(bobPub, false);
  await run();
  assert.deepEqual(await listing(bob.dataDir), before);
  net.setOnline(bobPub, true);
  await run();
  await alice.engine.sendStoreFile(aId, id);
  await run();
  assert.equal((await bob.engine.storeFiles()).length, 1);
  assert.deepEqual(await listing(bob.dataDir), before);
});

test('an image transfer between two contacts behaves as before', async (t) => {
  const {
    alice, bob, aId, bId, run,
  } = await vaults(t);
  const image = png(3000);
  const { id } = await alice.engine.sendImage(aId, image);
  await run();
  await bob.engine.fetchImage(bId, id);
  await run();
  assert.deepEqual(bob.events.imageData.map((e) => e.bytes), [image]);
  assert.deepEqual(bob.events.storeTransfer, []);
  assert.deepEqual(await bob.engine.storeFiles(), []);
});

async function watchedVaults(t, acceptTransfer) {
  const net = MODES['tox-like']();
  const alice = await vault(t, net);
  const bob = await vault(t, net, { acceptTransfer });
  const { aId } = await connect(net, alice, bob);
  const run = () => settle(net, [alice.engine, bob.engine]);
  return {
    net, alice, bob, aId, run,
  };
}

test('a rule that answers silent sends no file control, writes nothing, and ignores later pieces of that offer', async (t) => {
  const {
    net, alice, bob, aId, run,
  } = await watchedVaults(t, () => 'silent');
  const id = await stored(alice, pdf(150_000, 12));
  const before = await containerContent(bob.dataDir);
  const mark = bob.calls.length;
  const wireMark = net.wire.length;
  await alice.engine.sendStoreFile(aId, id);
  await run();
  assert.deepEqual(bob.calls.slice(mark).filter((call) => call.name === 'fileControl'), []);
  const offer = net.wire.slice(wireMark).find((item) => item.kind === 'file');
  await bob.conns.at(-1).fileControl(alice.pub, offer.file, 'resume');
  await run();
  assert.ok(wireOf(net, 'chunk', wireMark).length > 0, 'the pieces did arrive');
  assert.deepEqual(await containerContent(bob.dataDir), before);
  assert.deepEqual(bob.events.storeTransfer, []);
  assert.deepEqual(await bob.engine.storeFiles(), []);
  assert.deepEqual(bob.engine.storeTransfers(), []);
});

test('a rule that answers later through a promise is honoured', async (t) => {
  const wanted = expectations();
  let answer;
  const decided = new Promise((resolve) => { answer = resolve; });
  const {
    net, alice, bob, aId, run,
  } = await watchedVaults(t, (offer) => decided.then(() => wanted.rule(offer)));
  const doc = pdf(120_000, 13);
  const id = await stored(alice, doc);
  await wanted.expect(alice, id);
  const wireMark = net.wire.length;
  await alice.engine.sendStoreFile(aId, id);
  await run();
  assert.deepEqual(wireOf(net, 'resume', wireMark), []);
  answer();
  await run();
  assert.deepEqual(await bob.engine.storeFile(id), doc);
});

test('a memory answer hands the bytes to onBytes and writes no block', async () => {
  const bytes = patterned(5000, 3);
  const h = createHash('sha256').update(bytes).digest('hex');
  const touched = [];
  const container = new Proxy({}, { get: (_, name) => () => { touched.push(name); throw new Error('no store write'); } });
  const controls = [];
  const connection = { fileControl: async (ref, file, control, options) => { controls.push([control, options?.position]); } };
  const got = [];
  const transfers = createStoreTransfers({
    session: { container },
    accept: () => ({ h, memory: true }),
    onBytes: (event) => { got.push({ ...event, bytes: new Uint8Array(event.bytes) }); },
    connectionOf: async () => { throw new Error('unused'); },
  });
  const id = new Uint8Array(STREAM_ID_BYTES).fill(4);
  await transfers.offer({
    laneId: 'tox', connection, capabilities: { fileStream: { maxFileBytes: 1e9 } }, contact: { id: 'c1' }, event: { ref: 'r', file: 1, size: bytes.length, id },
  });
  for (let at = 0; at < bytes.length; at += 1371) {
    await transfers.fileChunk('tox', { ref: 'r', file: 1, position: at, data: bytes.slice(at, at + 1371) });
  }
  await transfers.fileDone('tox', { ref: 'r', file: 1 });
  assert.deepEqual(controls, [['resume', 0]]);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].bytes, bytes);
  assert.deepEqual([got[0].ref, got[0].contactId, got[0].id], ['r', 'c1', id]);
  assert.deepEqual(touched, []);
});

function unitTransfers({ accept, onBytes = () => {}, connection = null } = {}) {
  const controls = [];
  const moves = [];
  const touched = [];
  const container = new Proxy({}, { get: (_, name) => () => { touched.push(name); throw new Error('no store write'); } });
  const conn = connection ?? { fileControl: async (ref, file, control) => { controls.push([file, control]); } };
  const later = [];
  const transfers = createStoreTransfers({
    session: { container },
    accept,
    onBytes,
    onMove: (event) => moves.push(event),
    later: (fn) => { later.push(fn); },
    connectionOf: async () => ({
      laneId: 'tox', connection: conn, ref: 'r', capabilities: { fileStream: { maxFileBytes: 1e12 } },
    }),
  });
  const offer = (size, id = new Uint8Array(STREAM_ID_BYTES).fill(4), file = 1) => transfers.offer({
    laneId: 'tox', connection: conn, capabilities: { fileStream: { maxFileBytes: 1e12 } }, contact: { id: 'c1' }, event: { ref: 'r', file, size, id },
  });
  const runLater = async () => {
    while (later.length > 0) await later.shift()();
  };
  return {
    transfers, controls, moves, touched, offer, runLater,
  };
}

test('a memory transfer whose hash fails never reaches onBytes and reports failed', async () => {
  const bytes = patterned(3000, 5);
  const got = [];
  const unit = unitTransfers({ accept: () => ({ h: 'ab'.repeat(32), memory: true }), onBytes: (event) => got.push(event) });
  await unit.offer(bytes.length);
  await unit.transfers.fileChunk('tox', { ref: 'r', file: 1, position: 0, data: bytes });
  await unit.transfers.fileDone('tox', { ref: 'r', file: 1 });
  assert.deepEqual(got, []);
  assert.deepEqual(unit.moves.filter((move) => move.state !== 'chunk').map((move) => move.state), ['failed']);
  assert.deepEqual(unit.touched, []);
});

test('a promise rule whose offer is cancelled or whose peer goes away before it settles sends nothing afterwards', async () => {
  let answer;
  const unit = unitTransfers({ accept: () => new Promise((resolve) => { answer = resolve; }) });
  await unit.offer(100, undefined, 1);
  await unit.transfers.fileCancel('tox', { ref: 'r', file: 1 });
  answer(null);
  await new Promise((resolve) => { setImmediate(resolve); });
  await unit.runLater();
  await unit.offer(100, undefined, 3);
  await unit.transfers.unreachable('tox', 'r');
  answer(null);
  await new Promise((resolve) => { setImmediate(resolve); });
  await unit.runLater();
  assert.deepEqual(unit.controls, []);
  assert.deepEqual(unit.moves.map((move) => move.state), ['cut', 'cut']);
});

test('a memory answer over the largest list size is not taken into memory and is left unanswered', async () => {
  const unit = unitTransfers({ accept: () => ({ h: 'ab'.repeat(32), memory: true }) });
  await unit.offer(MIRROR_LIST_MAX_BYTES + 1);
  assert.deepEqual(unit.controls, []);
  assert.equal(unit.transfers.owns('tox', { ref: 'r', file: 1 }), true);
  await unit.transfers.fileChunk('tox', { ref: 'r', file: 1, position: 0, data: new Uint8Array(10) });
  assert.deepEqual(unit.moves, []);
});

test('a sending file number the driver reuses settles each transfer with its own end', async () => {
  const connection = { fileSendStream: async () => 1, fileControl: async () => {} };
  const unit = unitTransfers({ connection });
  const first = await unit.transfers.sendBytes('c1', { id: new Uint8Array(STREAM_ID_BYTES).fill(1), bytes: new Uint8Array(5) });
  const second = await unit.transfers.sendBytes('c1', { id: new Uint8Array(STREAM_ID_BYTES).fill(2), bytes: new Uint8Array(5) });
  assert.deepEqual(unit.moves, []);
  await unit.transfers.fileDone('tox', { ref: 'r', file: 1 });
  assert.deepEqual(unit.moves.map((move) => [move.stream, move.state]), [[first.id, 'sent']]);
  await unit.transfers.fileCancel('tox', { ref: 'r', file: 1 });
  assert.deepEqual(unit.moves.map((move) => [move.stream, move.state]), [[first.id, 'sent'], [second.id, 'cancelled']]);
  assert.equal(unit.transfers.owns('tox', { ref: 'r', file: 1 }), false);
});
