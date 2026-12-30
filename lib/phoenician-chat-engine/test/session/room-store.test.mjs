import { envelopeAliasName } from '../../src/session/deviceKeys.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FAIL_MARK_BYTES, FAIL_MARK_NAME, ROOM_FILE_NAMES, createRoomStore, linuxRoomKeys, nodeRoomFiles, roomFileSizes,
} from '../../src/session/roomStore.js';
import { ROOM_BLOCK_BYTES, ROOM_PHASE, cellBlockIndex, regionLayout } from '../../lib/phoenician-core/js/lib/room.js';
import { SMALL_LAYOUT, World, settle } from '../helpers/roomDriver.mjs';
import { DURESS, ID, REAL, SOLE } from '../helpers/roomCrash.mjs';
import { owedWorld, pairWorldWith, traced } from '../helpers/roomChecks.mjs';

const ROOM = `rooms/${ID}`;

async function soleWorld(platform = 'linux') {
  const w = new World({ platform, seed: `unit ${platform}` });
  await w.create(ID, SOLE);
  return w;
}

test('create makes the five files at their sizes, the six database directories, and no .tmp', async () => {
  const w = await soleWorld();
  const sizes = roomFileSizes(SMALL_LAYOUT);
  for (const name of ROOM_FILE_NAMES) assert.equal(w.disk.stat(`${ROOM}/${name}`).size, sizes[name], name);
  assert.deepEqual(w.disk.list(ROOM), [...ROOM_FILE_NAMES].sort());
  for (const set of ['a', 'b']) assert.deepEqual(w.disk.list(`db/${ID}/${set}`), ['direct', 'tor']);
  assert.deepEqual(w.disk.list('rooms'), [ID]);
  w.disk.crash('lost');
  assert.deepEqual(w.disk.list(ROOM), [...ROOM_FILE_NAMES].sort(), 'every name is durable');
  assert.equal(roomFileSizes().r0, regionLayout().positions * ROOM_BLOCK_BYTES);
  assert.equal(roomFileSizes().r0, (2 * 32 + 64 * 5 + 16) * 65536);
});

test('create builds in rooms/<id>.<n>.tmp and renames it into place after the files and directories are synced', async () => {
  const w = new World({ seed: 'create order' });
  const log = await traced(w, (x) => x.create(ID, SOLE));
  const ops = log.filter((e) => ['mkdir', 'syncDir', 'createFile', 'sync', 'rename'].includes(e[0])).map((e) => e.join(' '));
  const tmp = ops.find((o) => /^mkdir rooms\/p1\.[0-9a-f]{16}\.tmp$/.test(o)).split(' ')[1];
  assert.deepEqual(ops.slice(ops.indexOf(`mkdir ${tmp}`), ops.indexOf(`mkdir ${tmp}`) + 2), [`mkdir ${tmp}`, 'syncDir rooms']);
  const rename = ops.indexOf(`rename ${tmp} ${ROOM}`);
  assert.ok(ops.indexOf(`syncDir ${tmp}`) < ops.indexOf('mkdir db'));
  assert.ok(ops.lastIndexOf(`syncDir db/${ID}/b`) < rename);
  assert.equal(ops[rename + 1], 'syncDir rooms');
  for (const name of ROOM_FILE_NAMES) {
    const at = ops.indexOf(`createFile ${tmp}/${name}`);
    assert.equal(ops[at + 1], `sync ${tmp}/${name}`);
  }
});

test('create refuses an id that exists', async () => {
  const w = await soleWorld();
  await w.start();
  await assert.rejects(w.store.create(ID, {}), (err) => err.code === 'EXISTS' || err.code === 'BAD_PLAN');
});

test('a missing file, a read-only file system or too little free space is one uniform refusal before any PIN', async () => {
  const missing = await soleWorld();
  missing.disk.unlink(`${ROOM}/r1`);
  assert.equal((await missing.start()).status, 'unwritable');
  const readOnly = await soleWorld();
  readOnly.disk.readOnly = true;
  assert.equal((await readOnly.start()).status, 'unwritable');
  const full = await soleWorld();
  full.disk.free = -1;
  assert.equal((await full.start()).status, 'unwritable');
  const noDir = await soleWorld();
  noDir.disk.rmdir(`db/${ID}/b/tor`);
  assert.equal((await noDir.start()).status, 'unwritable');
  assert.equal((await (await soleWorld()).start()).status, 'ok');
});

test('no valid head slot, or no cursor cell naming the current fsid, reads as unreadable', async () => {
  const noHead = await soleWorld();
  noHead.disk.write(`${ROOM}/head`, 0, new Uint8Array(8192).fill(7));
  await noHead.start();
  assert.equal((await noHead.store.read(ID)).readable, false);
  assert.equal((await noHead.unlock(SOLE)).screen, 'wrong');
  const noCell = await soleWorld();
  noCell.disk.write(`${ROOM}/cursor`, 0, new Uint8Array(8192).fill(7));
  await noCell.start();
  const read = await noCell.store.read(ID);
  assert.equal(read.current >= 0, true);
  assert.equal(read.readable, false);
  await assert.rejects(noCell.store.readStates(read, {}), (err) => err.code === 'UNREADABLE');
});

test('the attempt\'s reads make a tag call for every head slot and cursor cell, and one unwrap per slot', async () => {
  const w = await soleWorld('android');
  const log = await traced(w, async (x) => { await x.start(); await x.store.read(ID); });
  assert.deepEqual(log.filter((e) => e[0] === 'keys').map((e) => e[1]),
    ['headTag', 'headTag', 'cursorCheck', 'cursorCheck', 'unwrap', 'unwrap']);
  assert.ok(!log.some((e) => e[0] === 'write'));
});

test('a room whose state doesn\'t open gets step 0\'s resync and nothing more written', async () => {
  const w = (await pairWorldWith()).clone('state damaged');
  const size = roomFileSizes(SMALL_LAYOUT).r0;
  for (const region of ['r0', 'r1']) w.disk.write(`${ROOM}/${region}`, 0, new Uint8Array(size).fill(7));
  let screen;
  const log = await traced(w, async (x) => { screen = (await x.unlock(REAL)).screen; });
  assert.equal(screen, 'corrupt');
  const writes = log.filter((e) => ['write', 'sync', 'syncDir', 'createFile', 'rename', 'unlink', 'rmdir', 'mkdir'].includes(e[0]));
  assert.deepEqual(writes.map((e) => `${e[0]} ${e[1]}`), ['syncDir rooms', `write ${ROOM}/head`, `sync ${ROOM}/head`, `write ${ROOM}/cursor`, `sync ${ROOM}/cursor`]);
  const reads = log.map((e, i) => (e[0] === 'read' && /\/(r[01]|stage)$/.test(e[1]) ? i : -1)).filter((i) => i >= 0);
  assert.ok(reads.length > 0 && reads[0] > log.findIndex((e) => e[0] === 'sync' && e[1] === `${ROOM}/cursor`), 'the state is read after the resync');
});

test('a torn or scrubbed head slot gets the same tag and unwrap calls as a whole one', async () => {
  for (const [slot, fillByte] of [[0, 0], [0, 9], [1, 9]]) {
    const w = await soleWorld('android');
    w.disk.write(`${ROOM}/head`, slot * 4096 + 1000, new Uint8Array(3096).fill(fillByte));
    let read;
    const log = await traced(w, async (x) => { await x.start(); read = await x.store.read(ID); });
    assert.equal(read.slots[slot].valid, false);
    assert.deepEqual(log.filter((e) => e[0] === 'keys').map((e) => e[1]),
      ['headTag', 'headTag', 'cursorCheck', 'cursorCheck', 'unwrap', 'unwrap']);
  }
});

test('a device-key call that fails during the reads ends the attempt with no write', async () => {
  const w = await soleWorld('android');
  const probe = w.clone('probe');
  const from = probe.disk.opCount;
  await probe.unlock(SOLE);
  const firstKey = probe.disk.trace.find((e) => e.at >= from && e.op.startsWith('keys:'));
  const failAt = w.disk.opCount + (firstKey.at - from);
  w.disk.control = { failAt };
  const r = await settle(() => w.unlock(SOLE));
  w.disk.control = null;
  assert.equal(r.err.code, 'KEYS');
  assert.ok(!w.disk.trace.some((e) => e.at > failAt && e.op === 'write'));
  assert.equal(w.store.failed(), false);
});

test('a pass owed after a stop is finished from the stage, then the full pass runs; the room is unchanged', async () => {
  const w = await owedWorld();
  await w.start();
  const read = await w.store.read(ID);
  assert.equal(read.cells[read.counting].phase, ROOM_PHASE.finish);
  const log = await traced(w, (x) => x.unlock(REAL));
  const cursorWrites = log.filter((e) => e[0] === 'write' && e[1] === `${ROOM}/cursor`).length;
  const blocks = SMALL_LAYOUT.blocks;
  const perPass = Math.ceil(blocks / SMALL_LAYOUT.cursorEvery);
  assert.equal(cursorWrites, 2 + 2 * perPass);
  const again = await w.unlock(REAL);
  assert.equal(again.history, 'h1');
  assert.deepEqual(await w.cellTexts(again.session), ['img 0']);
  assert.equal((await w.unlock(DURESS)).screen, 'fresh');
});

test('a session commit is refused while a pass is owed, and never writes over a referenced cell', async () => {
  const w = await owedWorld();
  await w.start();
  const read = await w.store.read(ID);
  await assert.rejects(w.store.sessionCommit(read, { records: [new Uint8Array(512), new Uint8Array(512)], content: new Uint8Array(2 * 65504) }),
    (err) => err.code === 'PASS_OWED');
  const v = (await pairWorldWith()).clone('referenced');
  const u = await v.unlock(REAL);
  const fresh = await v.store.read(ID);
  const referenced = u.session.table.findIndex((e) => e.state === 1);
  await assert.rejects(v.store.sessionCommit(fresh, {
    records: [new Uint8Array(512), new Uint8Array(512)], content: new Uint8Array(2 * 65504), table: u.session.table,
    newCells: [{ cell: referenced }],
  }), (err) => err.code === 'BAD_PLAN');
});

test('a session commit writes the new state slot and cells, syncs, commits the head, scrubs, then the old slot, and syncs', async () => {
  const w = (await pairWorldWith()).clone('session order');
  const u = await w.unlock(REAL);
  const log = await traced(w, (x) => x.save(u.session, { history: 'h2', cellText: 'img2' }));
  const seq = log.filter((e) => ['write', 'sync'].includes(e[0])).map((e) => `${e[0]} ${e[1].split('/').pop()}`);
  const region = `r${u.session.rho}`;
  const expected = [
    'write head', 'sync head', 'write cursor', 'sync cursor',
    ...Array(SMALL_LAYOUT.stateBlocks).fill(`write ${region}`), `write ${region}`, `sync ${region}`,
    'write head', 'sync head', 'write head', 'sync head',
    ...Array(SMALL_LAYOUT.stateBlocks).fill(`write ${region}`), `sync ${region}`,
  ];
  assert.deepEqual(seq, expected);
  const again = await w.unlock(REAL);
  assert.equal(again.history, 'h2');
  assert.deepEqual(await w.cellTexts(again.session), ['img 0', 'img2 0']);
});

test('a failed write ends the flow with no mark; a failed sync sets the mark, and only a reboot clears it', async () => {
  const base = (await pairWorldWith()).clone('failures');
  const probe = base.clone('probe');
  const from = probe.disk.opCount;
  await probe.unlock(REAL);
  const ops = probe.disk.trace.filter((e) => e.at >= from);
  const firstWrite = ops.find((e) => e.op === 'write').at - from;
  const firstSync = ops.find((e) => e.op === 'sync').at - from;

  const w1 = base.clone('write fails');
  w1.disk.control = { failAt: w1.disk.opCount + firstWrite };
  assert.equal((await settle(() => w1.unlock(REAL))).err.code, 'STORAGE');
  w1.disk.control = null;
  assert.equal(w1.store.failed(), false);
  assert.equal((await w1.start()).status, 'ok');

  const w2 = base.clone('sync fails');
  w2.disk.control = { failAt: w2.disk.opCount + firstSync };
  assert.equal((await settle(() => w2.unlock(REAL))).err.code, 'STORAGE');
  w2.disk.control = null;
  assert.equal(w2.store.failed(), true);
  assert.deepEqual(w2.disk.read(FAIL_MARK_NAME, 0, 16), w2.disk.bootId());
  assert.equal((await w2.start()).status, 'reboot');
  assert.equal((await w2.unlock(REAL)).screen, 'reboot');
  w2.disk.crash('landed');
  assert.equal((await w2.start()).status, 'ok');
  assert.equal((await w2.unlock(REAL)).history, 'h1');
});

test('a failed directory sync in the database check sets the mark like the store\'s own', async () => {
  const base = await pairWorldWith();
  const probe = base.clone('6b sync probe');
  probe.databaseCheck = async ({ marked }) => { await marked.syncDir(`db/${ID}/a/direct`); };
  const from = probe.disk.opCount;
  await probe.unlock(REAL);
  const hookSync = probe.disk.trace.find((e) => e.at >= from && e.op === 'syncDir' && e.path === `db/${ID}/a/direct`);
  const w = base.clone('6b sync');
  w.databaseCheck = probe.databaseCheck;
  w.disk.control = { failAt: w.disk.opCount + (hookSync.at - from) };
  const r = await settle(() => w.unlock(REAL));
  w.disk.control = null;
  assert.equal(r.err?.code, 'STORAGE');
  assert.equal(w.store.failed(), true);
  assert.equal((await w.start()).status, 'reboot');
});

test('a missing or short failure mark is made again whole, with its directory synced', async () => {
  const w = await soleWorld();
  w.disk.unlink(FAIL_MARK_NAME);
  w.disk.create(FAIL_MARK_NAME);
  w.disk.write(FAIL_MARK_NAME, 0, new Uint8Array(100));
  const log = await traced(w, (x) => x.start());
  assert.equal(w.disk.stat(FAIL_MARK_NAME).size, FAIL_MARK_BYTES);
  const ops = log.map((e) => e.slice(0, 2).join(' '));
  assert.ok(ops.indexOf(`sync ${FAIL_MARK_NAME}`) < ops.indexOf('syncDir '));
  assert.equal(log[0].join(' '), `exists ${FAIL_MARK_NAME}`);
});

test('a failure mark longer than 4 KiB is made again at its size, and then holds after a failed sync', async () => {
  const w = await soleWorld();
  w.disk.write(FAIL_MARK_NAME, 0, new Uint8Array(FAIL_MARK_BYTES + 512));
  assert.equal((await w.start()).status, 'ok');
  assert.equal(w.disk.stat(FAIL_MARK_NAME).size, FAIL_MARK_BYTES);
  const probe = w.clone('long mark probe');
  const from = probe.disk.opCount;
  await probe.unlock(SOLE);
  const firstSync = probe.disk.trace.find((e) => e.at >= from && e.op === 'sync');
  w.disk.control = { failAt: w.disk.opCount + (firstSync.at - from) };
  await settle(() => w.unlock(SOLE));
  w.disk.control = null;
  w.newProcess();
  assert.equal((await w.store.start()).status, 'reboot');
});

test('a failed head scrub runs the database check, then fails', async () => {
  const base = (await pairWorldWith()).clone('scrub');
  const probe = base.clone('probe');
  const from = probe.disk.opCount;
  await probe.unlock(REAL);
  const headSyncs = probe.disk.trace.filter((e) => e.at >= from && e.op === 'sync' && e.path === `${ROOM}/head`);
  const w = base.clone('scrub fails');
  const calls = [];
  w.databaseCheck = async () => { calls.push('check'); };
  w.disk.control = { failAt: w.disk.opCount + (headSyncs[2].at - from) };
  assert.equal((await settle(() => w.unlock(REAL))).err.code, 'STORAGE');
  assert.deepEqual(calls, ['check']);
  assert.ok(!w.disk.trace.some((e) => e.at > headSyncs[2].at - from + base.disk.opCount && e.op === 'write' && e.path.startsWith(ROOM)));
});

async function commitStep(platform, pick) {
  const base = (await pairWorldWith(undefined, platform)).clone(`step ${platform}`);
  const probe = base.clone('probe');
  const from = probe.disk.opCount;
  await probe.unlock(REAL);
  const trace = probe.disk.trace.filter((e) => e.at >= from);
  return { base, at: pick(trace) - from };
}

test('a failed head scrub write runs the database check, then fails', async () => {
  const { base, at } = await commitStep('linux', (trace) => trace.filter((e) => e.op === 'write' && e.path === `${ROOM}/head`)[2].at);
  const w = base.clone('scrub write fails');
  const calls = [];
  w.databaseCheck = async () => { calls.push('check'); };
  w.disk.control = { failAt: w.disk.opCount + at };
  assert.equal((await settle(() => w.unlock(REAL))).err.code, 'STORAGE');
  assert.deepEqual(calls, ['check']);
});

test('a failed delete of the formerly current alias ends the commit without the database check', async () => {
  const { base, at } = await commitStep('android', (trace) => {
    const commitPoint = trace.filter((e) => e.op === 'sync' && e.path === `${ROOM}/head`)[1].at;
    return trace.find((e) => e.at > commitPoint && e.op === 'keys:delete').at;
  });
  const w = base.clone('alias delete fails');
  const calls = [];
  w.databaseCheck = async () => { calls.push('check'); };
  w.disk.control = { failAt: w.disk.opCount + at };
  assert.equal((await settle(() => w.unlock(REAL))).err.code, 'KEYS');
  assert.deepEqual(calls, []);
});

test('delete renames the room to .tmp, syncs rooms/, then removes it by the .tmp rule', async () => {
  for (const platform of ['linux', 'android']) {
    const w = await soleWorld(platform);
    await w.unlock(SOLE);
    const log = await traced(w, (x) => x.remove(ID));
    const ops = log.map((e) => e.slice(0, 2).join(' '));
    const rename = ops.findIndex((o) => o.startsWith(`rename ${ROOM}`));
    assert.equal(ops[rename + 1], 'syncDir rooms');
    assert.deepEqual(w.disk.list('rooms'), []);
    assert.equal(w.disk.exists(`db/${ID}`), false);
    if (platform === 'android') assert.equal(w.keys.aliases.size, 0);
  }
});

test('after any number of commits, every alias left is named by a head slot', async () => {
  const w = new World({ platform: 'android', seed: 'aliases' });
  await w.create(ID, REAL);
  const named = () => {
    const head = w.disk.read(`${ROOM}/head`);
    return new Set([0, 1].map((j) => envelopeAliasName(head.subarray(j * 4096 + 91, j * 4096 + 175))));
  };
  const u = await w.unlock(REAL, { duressPin: DURESS });
  await w.save(u.session, { history: 'h1', cellText: 'img' });
  await w.unlock(REAL);
  await w.unlock(DURESS);
  await w.unlock(DURESS);
  const left = [...w.keys.aliases.keys()];
  assert.ok(left.length >= 1 && left.length <= 2);
  for (const alias of left) assert.ok(named().has(alias), alias);
});

test('a referenced cell that doesn\'t open is reported, and the rest of the room opens', async () => {
  const w = (await pairWorldWith()).clone('damaged');
  const u = await w.unlock(REAL);
  const cell = u.session.table.findIndex((e) => e.state === 1);
  const read = await w.store.read(ID);
  const c = read.cells[read.counting];
  const index = cellBlockIndex(SMALL_LAYOUT, cell, 0);
  const position = c.direction === 0 ? index : index + SMALL_LAYOUT.spares;
  w.disk.write(`${ROOM}/r${u.session.rho}`, position * ROOM_BLOCK_BYTES + 100, new Uint8Array(64).fill(1));
  const r = await w.unlock(REAL);
  assert.deepEqual(r.damagedCells, [cell]);
  assert.equal(r.history, 'h1');
});

test('the Node file layer holds a room on a real directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-store-'));
  try {
    const files = nodeRoomFiles(root);
    const w = new World({ seed: 'node files', files });
    assert.equal((await w.create(ID, SOLE)).screen, 'created');
    const sizes = roomFileSizes(SMALL_LAYOUT);
    for (const name of ROOM_FILE_NAMES) assert.equal(fs.statSync(path.join(root, 'rooms', ID, name)).size, sizes[name]);
    const u = await w.unlock(SOLE);
    assert.equal(u.screen, 'room');
    await w.save(u.session, { history: 'on disk' });
    assert.equal((await w.unlock(SOLE)).history, 'on disk');
    assert.equal(fs.statSync(path.join(root, FAIL_MARK_NAME)).size, FAIL_MARK_BYTES);
    await w.remove(ID);
    assert.deepEqual(fs.readdirSync(path.join(root, 'rooms')), []);
    const store = createRoomStore({ files, keys: linuxRoomKeys(), bootId: async () => new Uint8Array(16), layout: SMALL_LAYOUT, minFree: Number.MAX_SAFE_INTEGER });
    assert.equal((await store.start()).status, 'unwritable');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
