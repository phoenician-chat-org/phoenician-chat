import assert from 'node:assert/strict';
import { createRoomStore } from '../../src/session/roomStore.js';
import { passCursorWrites, passPhases } from '../../lib/phoenician-core/js/lib/room.js';
import { World, settle } from './roomDriver.mjs';
import { DURESS, ID, REAL, SOLE } from './roomCrash.mjs';

const ROOM = `rooms/${ID}`;
export const LISTED_UNLINKS = Object.freeze([`db/${ID}/a/direct/_chat.db`, `db/${ID}/a/direct/_agent.db`]);

export async function soleWorldWith(createStore, platform = 'linux', variant = '', keysLayer = undefined) {
  const w = new World({ platform, seed: `checks sole ${platform}${variant}`, createStore, keysLayer });
  await w.create(ID, SOLE);
  const u = await w.unlock(SOLE);
  await w.save(u.session, { history: 'h1', cellText: 'img' });
  return w;
}

export async function pairWorldWith(createStore, platform = 'linux', variant = '', keysLayer = undefined) {
  const w = new World({ platform, seed: `checks pair ${platform}${variant}`, createStore, keysLayer });
  await w.create(ID, REAL);
  const u = await w.unlock(REAL, { duressPin: DURESS });
  await w.save(u.session, { history: 'h1', cellText: 'img' });
  return w;
}

export async function traced(w, run) {
  w.log = [];
  await run(w);
  const log = w.log;
  w.log = null;
  return log;
}

const fileOf = (p) => p.split('/').pop();
const isRoomOp = (e) => typeof e[1] === 'string' && e[1].startsWith(`${ROOM}/`);

export function commitSequence(log) {
  const firstWrite = log.findIndex((e) => e[0] === 'write' && isRoomOp(e));
  const out = [];
  for (const e of log.slice(firstWrite)) {
    if (e[0] === 'keys') out.push(`keys ${e[1]}`);
    else if (e[0] === 'syncDir' && e[1].startsWith('db/')) out.push('database check');
    else if ((e[0] === 'write' || e[0] === 'sync') && isRoomOp(e)) out.push(`${e[0]} ${fileOf(e[1])}`);
  }
  return out;
}

export async function checkCommitOrder(createStore = createRoomStore, platform = 'linux') {
  const w = (await pairWorldWith(createStore, platform)).clone('order');
  w.databaseCheck = async ({ marked }) => { await marked.syncDir(`db/${ID}/a/direct`); };
  const seq = commitSequence(await traced(w, (x) => x.unlock(REAL)));
  const head = platform === 'android'
    ? ['write head', 'sync head', 'write cursor', 'sync cursor', 'write stage', 'sync stage',
      'keys deleteEnvAlias', 'keys wrap', 'keys headTag', 'keys cursorCheck', 'write cursor', 'sync cursor',
      'write head', 'sync head', 'keys deleteEnvAlias', 'write head', 'sync head']
    : ['write head', 'sync head', 'write cursor', 'sync cursor', 'write stage', 'sync stage',
      'keys headTag', 'keys cursorCheck', 'write cursor', 'sync cursor', 'write head', 'sync head', 'write head', 'sync head'];
  assert.deepEqual(seq.slice(0, head.length), head);
  assert.deepEqual(seq.slice(head.length, head.length + 2), ['database check', 'write r0']);
  assert.equal(seq.filter((x) => x === 'database check').length, 1);
  assert.deepEqual(seq.slice(-3), ['write stage', 'write stage', 'sync stage']);
}

export async function owedWorld(createStore = createRoomStore) {
  const base = await pairWorldWith(createStore);
  const probe = base.clone('owed probe');
  const from = probe.disk.opCount;
  await probe.unlock(REAL);
  const headSyncs = probe.disk.trace.filter((e) => e.at >= from && e.op === 'sync' && e.path === `${ROOM}/head`);
  const w = base.clone('owed');
  w.disk.control = { stopAt: headSyncs[2].at - from + w.disk.opCount + 1 };
  assert.ok((await settle(() => w.unlock(REAL))).stopped);
  w.disk.control = null;
  w.disk.crash('landed');
  return w;
}

function cursorWrites(log) {
  return log.filter((e) => e[0] === 'write' && e[1] === `${ROOM}/cursor`).map((e) => e[2]);
}

export async function checkCursorNeverOverCounting(createStore = createRoomStore) {
  for (const w of [(await pairWorldWith(createStore)).clone('cursor'), await owedWorld(createStore)]) {
    const offsets = cursorWrites(await traced(w, (x) => x.unlock(REAL)));
    assert.ok(offsets.length > 3);
    for (let i = 1; i < offsets.length; i += 1) assert.notEqual(offsets[i], offsets[i - 1], `cursor write ${i} goes over the counting cell`);
  }
}

export async function checkRegionSyncsBeforeCursor(createStore = createRoomStore) {
  const w = await owedWorld(createStore);
  const log = (await traced(w, (x) => x.unlock(REAL))).filter((e) => e[0] !== 'keys');
  const headWrites = log.map((e, i) => (e[0] === 'write' && e[1] === `${ROOM}/head` ? i : -1)).filter((i) => i >= 0);
  const scrub = headWrites[2];
  let passCursorWrites = 0;
  log.forEach((e, i) => {
    if (i <= scrub || e[0] !== 'write' || e[1] !== `${ROOM}/cursor`) return;
    passCursorWrites += 1;
    assert.deepEqual(log.slice(i - 2, i).map((x) => `${x[0]} ${x[1]}`), [`sync ${ROOM}/r0`, `sync ${ROOM}/r1`], `cursor write at ${i}`);
  });
  assert.ok(passCursorWrites >= 4);
}

export async function checkPassLength(createStore = createRoomStore) {
  for (const w of [(await pairWorldWith(createStore)).clone('pass length'), await owedWorld(createStore)]) {
    const probe = w.clone('pass length probe');
    await probe.start();
    const read = await probe.store.read(ID);
    const expected = passPhases(read.cells[read.counting]).reduce((n, spec) => n + passCursorWrites(spec, w.layout).length, 0);
    const log = (await traced(w, (x) => x.unlock(REAL))).filter((e) => e[0] !== 'keys');
    const scrub = log.map((e, i) => (e[0] === 'write' && e[1] === `${ROOM}/head` ? i : -1)).filter((i) => i >= 0)[2];
    const passWrites = log.filter((e, i) => i > scrub && e[0] === 'write' && e[1] === `${ROOM}/cursor`).length;
    assert.equal(passWrites, expected, 'pass cursor writes');
  }
}

export async function checkSessionStopsAfterFailedSync(createStore = createRoomStore) {
  const base = await pairWorldWith(createStore);
  const probe = base.clone('probe');
  const u = await probe.unlock(REAL);
  const from = probe.disk.opCount;
  await probe.save(u.session, { history: 'h2', cellText: 'img2' });
  const firstSync = probe.disk.trace.find((e) => e.at >= from && e.op === 'sync');
  const w = base.clone('probe');
  const v = await w.unlock(REAL);
  const at = w.disk.opCount + (firstSync.at - from);
  w.disk.control = { failAt: at };
  await assert.rejects(w.save(v.session, { history: 'h2', cellText: 'img2' }), (err) => err?.name === 'RoomStoreError' && err.code === 'STORAGE');
  w.disk.control = null;
  const after = w.disk.trace.filter((e) => e.at > at && ['write', 'sync', 'create', 'unlink', 'rename', 'mkdir'].includes(e.op));
  assert.ok(after.every((e) => e.path === 'fail-mark'), `written after the failed sync: ${JSON.stringify(after)}`);
  assert.ok(w.store.failed());
}

export async function tmpWorld(createStore = createRoomStore, platform = 'linux', stopBefore = (e) => e.op === 'rename') {
  const probe = new World({ platform, seed: `tmp ${platform}`, createStore });
  const from = probe.disk.opCount;
  await probe.create(ID, SOLE);
  const stop = probe.disk.trace.find((e) => e.at >= from && stopBefore(e));
  const w = new World({ platform, seed: `tmp ${platform}`, createStore });
  w.disk.control = { stopAt: stop.at };
  assert.ok((await settle(() => w.create(ID, SOLE))).stopped);
  w.disk.control = null;
  w.disk.crash('landed');
  return w;
}

export async function checkTmpOrder(createStore = createRoomStore, platform = 'linux') {
  const w = await tmpWorld(createStore, platform);
  const log = await traced(w, (x) => x.start());
  const at = (pred) => log.findIndex(pred);
  const lastAt = (pred) => log.findLastIndex(pred);
  const inTmp = (e) => typeof e[1] === 'string' && /^rooms\/[^/]+\.tmp(\/|$)/.test(e[1]);
  const lastDb = lastAt((e) => typeof e[1] === 'string' && e[1].startsWith('db/') && e[0] !== 'exists');
  const firstTmpUnlink = at((e) => e[0] === 'unlink' && inTmp(e));
  const tmpRmdir = at((e) => e[0] === 'rmdir' && inTmp(e));
  assert.ok(lastDb >= 0 && firstTmpUnlink > lastDb, 'the database tree goes before the marker\'s files');
  assert.ok(tmpRmdir > lastAt((e) => e[0] === 'unlink' && inTmp(e)), 'the directory goes after its files');
  assert.deepEqual(log[tmpRmdir + 1], ['syncDir', 'rooms']);
  const parent = (p) => p.split('/').slice(0, -1).join('/');
  log.forEach((e, i) => {
    if (e[0] !== 'rmdir' || !e[1].startsWith(`db/${ID}/`)) return;
    const parentGone = log.findIndex((x, j) => j > i && x[0] === 'rmdir' && x[1] === parent(e[1]));
    const synced = log.findIndex((x, j) => j > i && x[0] === 'syncDir' && x[1] === parent(e[1]));
    assert.ok(synced > i && synced < parentGone, `${e[1]} synced out of its parent before the parent goes`);
  });
  if (platform === 'android') {
    const firstKey = at((e) => e[0] === 'keys');
    assert.ok(firstKey >= 0 && firstKey < at((e) => e[0] === 'unlink'), 'aliases first');
    const early = await tmpWorld(createStore, platform, (e) => e.op === 'create' && e.path.endsWith('/head'));
    assert.equal(early.keys.aliases.size, 1, 'the new alias exists before its head is written');
    await early.start();
    assert.equal(early.keys.aliases.size, 0, 'the alias the .tmp name names is deleted');
  }
  assert.equal(w.disk.list('rooms').length, 0);
  assert.equal(w.disk.exists(`db/${ID}`), false);
}

export async function checkStartSyncsRoomsFirst(createStore = createRoomStore) {
  const w = await tmpWorld(createStore);
  const log = await traced(w, (x) => x.start());
  const sync = log.findIndex((e) => e[0] === 'syncDir' && e[1] === 'rooms');
  const acted = log.findIndex((e) => ['unlink', 'rmdir', 'stat', 'openFile', 'keys'].includes(e[0]) && typeof e[1] === 'string' && (e[1].startsWith('rooms/') || e[1].startsWith('db/')));
  assert.ok(sync >= 0 && sync < acted, 'rooms/ synced before its listing is acted on');
}

function databaseHook() {
  return async ({ fresh, files, marked }) => {
    for (const set of ['a', 'b']) {
      for (const half of ['direct', 'tor']) {
        await files.list(`db/${ID}/${set}/${half}`);
        await marked.syncDir(`db/${ID}/${set}/${half}`);
      }
    }
    if (fresh) for (const p of LISTED_UNLINKS) await files.unlink(p);
  };
}

function withDatabaseFiles(w) {
  for (const p of LISTED_UNLINKS) w.disk.create(p);
  w.disk.dirsync(`db/${ID}/a/direct`);
  w.databaseCheck = databaseHook();
  return w;
}

export const BRANCH_VARIANTS = Object.freeze(['', ' b', ' c']);

export async function branchWorlds(createStore, platform, variant = '', keysLayer = undefined) {
  const sole = withDatabaseFiles((await soleWorldWith(createStore, platform, variant, keysLayer)).clone('sole branch'));
  const pair = await pairWorldWith(createStore, platform, variant, keysLayer);
  return {
    sole: [sole, SOLE],
    real: [withDatabaseFiles(pair.clone('real branch')), REAL],
    duress: [withDatabaseFiles(pair.clone('duress branch')), DURESS],
  };
}

export async function checkEqualIo(createStore = createRoomStore, platform = 'linux', variant = '') {
  const logs = {};
  const places = {};
  for (const [name, [w, pin]] of Object.entries(await branchWorlds(createStore, platform, variant))) {
    logs[name] = await traced(w, async (x) => {
      const { session } = await x.unlock(pin);
      places[name] = `${session.rho}${session.slotP}`;
    });
  }
  const listed = logs.duress.filter((e) => e[0] === 'unlink' && LISTED_UNLINKS.includes(e[1]));
  assert.deepEqual(listed.map((e) => e[1]), LISTED_UNLINKS);
  const duress = logs.duress.filter((e) => !(e[0] === 'unlink' && LISTED_UNLINKS.includes(e[1])));
  assert.deepEqual(logs.real, logs.sole, 'real and sole');
  assert.deepEqual(duress, logs.real, 'duress and real');
  return places;
}

export async function checkEqualWork(createStore = createRoomStore, platform = 'linux', variant = '') {
  const counts = {};
  for (const [name, [w, pin]] of Object.entries(await branchWorlds(createStore, platform, variant))) {
    const seen = [];
    w.count = (kind) => seen.push(kind);
    await w.unlock(pin);
    w.count = null;
    counts[name] = seen;
  }
  assert.ok(counts.real.length > 100);
  assert.deepEqual(counts.real, counts.sole, 'real and sole');
  assert.deepEqual(counts.duress, counts.real, 'duress and real');
}

export async function checkEqualIoWithPassOwed(createStore = createRoomStore) {
  const w = await owedWorld(createStore);
  for (const p of LISTED_UNLINKS) w.disk.create(p);
  w.disk.dirsync(`db/${ID}/a/direct`);
  w.databaseCheck = databaseHook();
  const real = await traced(w.clone('owed real'), (x) => x.unlock(REAL));
  const duress = (await traced(w.clone('owed duress'), (x) => x.unlock(DURESS)))
    .filter((e) => !(e[0] === 'unlink' && LISTED_UNLINKS.includes(e[1])));
  assert.deepEqual(duress, real, 'duress and real with a pass owed');
}
