import { openRoomSession } from '../../src/session/roomState.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOM_BLOCK_BYTES, ROOM_CELL_STATE, blockPosition, passOwed } from '../../lib/phoenician-core/js/lib/room.js';
import { UNLOCK_LAYOUT, UnlockWorld } from '../helpers/roomUnlockWorld.mjs';
import { ROOM_UNLOCK_SCREENS as SCREEN } from '../../src/session/roomUnlock.js';
import { ROOM_DUMMY_BYTES, ROOM_TOUCH_NAME, databaseDir, liveDatabaseSet, recordDatabaseSalts } from '../../src/session/roomDatabases.js';
import { DB_HALVES, DB_SETS, FAIL_MARK_NAME } from '../../src/session/roomStore.js';
import { Stop } from '../helpers/roomFakeFs.mjs';

const ID = 'p1';

async function opened(seed, pin = '2222') {
  const w = new UnlockWorld({ seed });
  await w.unlock.start();
  await w.unlock.create({ pin, name: 'Real', id: ID });
  const { room } = await w.unlock.attempt(pin);
  return { w, room };
}

const otherSet = (rho) => DB_SETS[1 - (rho & 1)];

function putFile(w, path, salt) {
  w.disk.create(path);
  w.disk.write(path, 0, new Uint8Array(4096).fill(salt));
}

test('the database check leaves dummy files in the other set and nothing extra in the live one', async () => {
  const { w, room } = await opened('v3u-8');
  const live = liveDatabaseSet(room.rho);
  for (const half of DB_HALVES) {
    assert.deepEqual(w.disk.list(databaseDir(ID, live, half)), []);
    const dummy = databaseDir(ID, otherSet(room.rho), half);
    assert.deepEqual(w.disk.list(dummy), ['_agent.db', '_chat.db']);
    for (const name of w.disk.list(dummy)) assert.equal(w.disk.stat(`${dummy}/${name}`).size, ROOM_DUMMY_BYTES);
  }
  for (const set of DB_SETS) for (const half of DB_HALVES) assert.equal(w.disk.exists(`${databaseDir(ID, set, half)}/${ROOM_TOUCH_NAME}`), false);
});

test('a live half the room has not started, or whose salt changed, is emptied; a recorded one stays', async () => {
  const { w, room } = await opened('v3u-9');
  const live = liveDatabaseSet(room.rho);
  const [kept, changed] = DB_HALVES.map((half) => databaseDir(ID, live, half));
  putFile(w, `${kept}/_chat.db`, 1);
  putFile(w, `${kept}/_agent.db`, 2);
  putFile(w, `${changed}/_chat.db`, 3);
  w.newProcess();
  assert.equal((await w.unlock.attempt('2222')).screen, SCREEN.open);
  assert.deepEqual([w.disk.list(kept), w.disk.list(changed)], [[], []]);

  const { room: again } = await w.unlock.attempt('2222');
  putFile(w, `${kept}/_chat.db`, 1);
  putFile(w, `${kept}/_agent.db`, 2);
  putFile(w, `${changed}/_chat.db`, 3);
  const salts = await recordDatabaseSalts({ files: w.files, id: ID, rho: again.rho, salts: again.state.databaseSalts });
  await w.sessionCommit(again, { state: { ...again.state, databaseSalts: salts } });
  w.disk.write(`${changed}/_chat.db`, 0, new Uint8Array(16).fill(9));
  putFile(w, `${kept}/journal`, 4);
  w.newProcess();
  assert.equal((await w.unlock.attempt('2222')).screen, SCREEN.open);
  assert.deepEqual(w.disk.list(kept), ['_agent.db', '_chat.db', 'journal']);
  assert.deepEqual(w.disk.list(changed), []);
});

const ioError = () => Object.assign(new Error('injected'), { code: 'EIO' });

function failOnce(w, name, matches) {
  const original = w.files[name];
  let armed = true;
  w.files[name] = async (...args) => {
    if (armed && matches(...args)) {
      armed = false;
      throw ioError();
    }
    return original(...args);
  };
}

test('a failed directory sync in the database check ends the unlock and the device waits for a reboot', async () => {
  const { w } = await opened('v3u-10');
  w.newProcess();
  failOnce(w, 'syncDir', (p) => p.startsWith('db/'));
  assert.equal((await w.unlock.attempt('2222')).screen, SCREEN.error);
  assert.equal((await w.unlock.attempt('2222')).screen, SCREEN.reboot);
  w.disk.crash('landed');
  w.newProcess();
  assert.equal((await w.unlock.attempt('2222')).screen, SCREEN.open);
});

test('a failed write ends the unlock with the error screen, and the next PIN starts again first', async () => {
  const { w } = await opened('v3u-11');
  w.newProcess();
  await w.unlock.start();
  failOnce(w, 'write', (h) => (h.path ?? '').endsWith('/stage'));
  assert.equal((await w.unlock.attempt('2222')).screen, SCREEN.error);
  const log = await w.traced(async (x) => assert.equal((await x.unlock.attempt('2222')).screen, SCREEN.open));
  const restart = log.findIndex((e) => e[0] === 'syncDir' && e[1] === 'rooms');
  assert.ok(restart >= 0 && restart < log.findIndex((e) => e[0] === 'read' && e[1].endsWith('/head')));
});

test('a room whose state no longer opens shows corrupt and writes nothing after the resync; the duress PIN still opens', async () => {
  const { w, room } = await opened('v3u-12');
  await w.addDuress(room, '3333');
  for (const region of ['r0', 'r1']) {
    const path = `rooms/${ID}/${region}`;
    const size = w.disk.stat(path).size;
    w.disk.write(path, 0, new Uint8Array(size).fill(7));
    w.disk.fdatasync(path);
  }
  const corrupt = w.clone('v3u-12 real');
  corrupt.newProcess();
  await corrupt.unlock.start();
  const log = await corrupt.traced(async (x) => assert.equal((await x.unlock.attempt('2222')).screen, SCREEN.corrupt));
  assert.deepEqual(log.filter((e) => e[0] === 'write').map((e) => e[1]), [`rooms/${ID}/head`, `rooms/${ID}/cursor`]);
  const duress = w.clone('v3u-12 duress');
  duress.newProcess();
  const fresh = await duress.unlock.attempt('3333');
  assert.equal(fresh.screen, SCREEN.open);
  assert.equal(openRoomSession(fresh.room.state).profile.name, '');
});

test('a referenced cell that fails to open shows corrupt once, then the room opens with the cell marked damaged', async () => {
  const { w, room } = await opened('v3u-13');
  const index = await w.addCell(room, 1, 'picture');
  const read = await w.store.read(ID);
  const cell = read.cells[read.counting];
  const position = blockPosition({ direction: cell.direction, next: cell.next, owed: passOwed(cell) }, UNLOCK_LAYOUT, index);
  const path = `rooms/${ID}/r${room.rho}`;
  w.disk.write(path, position * ROOM_BLOCK_BYTES + 100, new Uint8Array(64).fill(1));
  w.disk.fdatasync(path);
  w.newProcess();
  assert.equal((await w.unlock.attempt('2222')).screen, SCREEN.corrupt);
  const after = await w.unlock.attempt('2222');
  assert.equal(after.screen, SCREEN.open);
  assert.equal(after.room.state.cells[1].state, ROOM_CELL_STATE.damaged);
  assert.equal(openRoomSession(after.room.state).profile.name, 'Real');
});

test('an unreadable container is skipped with the same derivation, and the others still open', async () => {
  const w = new UnlockWorld({ seed: 'v3u-14' });
  await w.unlock.start();
  await w.unlock.create({ pin: '5550', name: 'Other', id: 'p0' });
  await w.unlock.create({ pin: '2222', name: 'Real', id: ID });
  w.disk.write(`rooms/p0/head`, 0, new Uint8Array(8192).fill(3));
  w.disk.write(`rooms/p0/cursor`, 0, new Uint8Array(8192).fill(3));
  w.newProcess();
  const work = await w.counted(async (x) => {
    assert.equal((await x.unlock.attempt('2222')).screen, SCREEN.open);
  });
  assert.equal(work.filter((k) => k === 'derive').length, 2);
  assert.equal((await w.unlock.attempt('5550')).screen, SCREEN.wrong);
});

const isDatabaseEntry = (p) => typeof p === 'string' && /^db\/[^/]+\/[ab]\/(direct|tor)\/[^.]/.test(p);

function heldOpens(log) {
  const opened = log.filter((e) => (e[0] === 'openFile' || e[0] === 'createFile') && isDatabaseEntry(e[1])).length;
  const closed = log.filter((e) => e[0] === 'close' && isDatabaseEntry(e[1])).length;
  return opened - closed;
}

test('the database check holds its entries open until the caller has shown the screen, on an open and on a failure', async () => {
  const { w, room } = await opened('v3u-21');
  await w.addDatabases(room);
  w.newProcess();
  await w.unlock.start();
  const during = await w.traced(async (x) => assert.equal((await x.unlock.attempt('2222')).screen, SCREEN.open));
  const held = heldOpens(during);
  assert.ok(held >= 4, `held ${held}`);
  const after = await w.traced((x) => x.unlock.afterScreen());
  assert.equal(after.filter((e) => e[0] === 'close' && isDatabaseEntry(e[1])).length, held);

  w.newProcess();
  await w.unlock.start();
  failOnce(w, 'syncDir', (p) => p.startsWith('db/'));
  const failing = await w.traced(async (x) => assert.equal((await x.unlock.attempt('2222')).screen, SCREEN.error));
  assert.ok(heldOpens(failing) >= 4);
  const closed = await w.traced((x) => x.unlock.afterScreen());
  assert.equal(closed.filter((e) => e[0] === 'close').length, heldOpens(failing));
});

test('a stop before the damaged mark is saved leaves the cell to be found damaged again', async () => {
  const { w, room } = await opened('v3u-22');
  const index = await w.addCell(room, 1, 'picture');
  const read = await w.store.read(ID);
  const cell = read.cells[read.counting];
  const position = blockPosition({ direction: cell.direction, next: cell.next, owed: passOwed(cell) }, UNLOCK_LAYOUT, index);
  const path = `rooms/${ID}/r${room.rho}`;
  w.disk.write(path, position * ROOM_BLOCK_BYTES + 100, new Uint8Array(64).fill(1));
  w.disk.fdatasync(path);

  const probe = w.clone('v3u-22 probe');
  probe.newProcess();
  await probe.unlock.start();
  const from = probe.disk.opCount;
  assert.equal((await probe.unlock.attempt('2222')).screen, SCREEN.corrupt);
  const steps = probe.disk.trace.filter((e) => e.at >= from);
  const stageSyncs = steps.filter((e) => e.op === 'sync' && e.path.endsWith('/stage'));
  const saveStarts = stageSyncs[stageSyncs.length - 1].at - from + 1;

  w.newProcess();
  await w.unlock.start();
  w.disk.control = { stopAt: w.disk.opCount + saveStarts };
  await assert.rejects(w.unlock.attempt('2222'), Stop);
  w.disk.control = null;
  w.disk.crash('lost');
  w.newProcess();
  assert.equal((await w.unlock.attempt('2222')).screen, SCREEN.corrupt);
  const after = await w.unlock.attempt('2222');
  assert.equal(after.screen, SCREEN.open);
  assert.equal(after.room.state.cells[1].state, ROOM_CELL_STATE.damaged);
});
