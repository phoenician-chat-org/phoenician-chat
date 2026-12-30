import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { modesFor } from './helpers.mjs';
import {
  ENGINE_LAYOUT, ROOM_PIN_TEXT, gatedDeadlines, makeRoomUser, restartRoomUser, roomClock,
} from '../helpers/roomEngine.mjs';
import { freshWorld, roomsOf } from '../helpers/roomProfilesWorld.mjs';
import { manualTimers } from '../helpers/roomSessionWorld.mjs';
import { openProfiles } from '../fast-kdf.mjs';
import { startEngine } from '../../src/engine/engine.js';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { tempDir } from '../helpers.mjs';
import { fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { ROOM_DATABASE_FILES } from '../../src/session/roomState.js';
import { DB_DIR, DB_SETS } from '../../src/session/roomStore.js';

const [[, makeNet]] = modesFor('storeAndForward');
const pin = (text) => new TextEncoder().encode(text);

function databaseDriver(net) {
  const contexts = [];
  const plan = { user: null, write: false, fail: false };
  const driver = {
    ...net.driver,
    open(context) {
      contexts.push(context);
      const connection = net.driver.open(context);
      const start = connection.start.bind(connection);
      connection.start = async () => {
        await start();
        if (!plan.write || !context.database) return;
        const relative = path.relative(plan.user.dataDir, context.database.dir).split(path.sep).join('/');
        for (const file of ROOM_DATABASE_FILES) {
          const h = await plan.user.w.files.createFile(`${relative}/${file}`, { exclusive: false });
          await plan.user.w.files.write(h, 0, new Uint8Array(4096).fill(file.length));
          await plan.user.w.files.close(h);
        }
        if (plan.fail) throw new Error('start failed after the files were made');
      };
      return connection;
    },
  };
  return { net: { ...net, driver }, contexts, plan };
}

const mainFilesIn = async (user, relative) => (await user.w.files.list(relative)).filter((n) => ROOM_DATABASE_FILES.includes(n)).sort();
const liveRelative = (user, context) => path.relative(user.dataDir, context.database.dir).split(path.sep).join('/');

test('a room lane gets its half directory in the live set and the room\'s database key', async (t) => {
  const { net, contexts } = databaseDriver(makeNet());
  const user = await makeRoomUser(t, net, 'v3x-1', roomClock());
  const context = contexts.at(-1);
  assert.ok(context.database, 'a room lane carries its database');
  const id = user.session.slotId;
  const relative = liveRelative(user, context);
  const [dir, room, set, half] = relative.split('/');
  assert.deepEqual([dir, room, half], [DB_DIR, id, 'direct']);
  assert.ok(DB_SETS.includes(set));
  const other = DB_SETS.find((s) => s !== set);
  assert.deepEqual((await user.w.files.list(relative)).filter((n) => ROOM_DATABASE_FILES.includes(n)), [], 'the live half starts empty');
  assert.deepEqual(
    (await user.w.files.list(`${DB_DIR}/${id}/${other}/direct`)).filter((n) => ROOM_DATABASE_FILES.includes(n)).sort(),
    [...ROOM_DATABASE_FILES].sort(),
    'the dummy is in the other set',
  );
  assert.deepEqual(context.database.key, fromBase64(user.session.databaseKey('direct', net.driver.id)));
});

test('an old-format session gives a lane no database', async (t) => {
  const { net, contexts } = databaseDriver(makeNet());
  const dataDir = await tempDir();
  const profiles = await openProfiles(dataDir, { drivers: [net.driver], rooms: false });
  const session = await profiles.create({ normalPin: pin('4826'), name: 'Old' });
  const engine = await startEngine({ session, drivers: [net.driver] });
  t.after(async () => {
    await engine.stop().catch(() => {});
    await session.lock();
    await profiles.close();
  });
  assert.equal(contexts.at(-1).database, undefined);
});

test('a start that makes database files marks the room for saving, and the files survive the next unlock', async (t) => {
  const { net, contexts, plan } = databaseDriver(makeNet());
  const clock = roomClock();
  let user = await makeRoomUser(t, net, 'v3x-3', clock);
  await user.session.flush();
  user = await restartRoomUser(t, net, user);
  assert.equal(user.session.dirty, false, 'nothing to save before the files exist');
  plan.user = user;
  plan.write = true;
  user = await restartRoomUser(t, net, user);
  assert.equal(user.session.dirty, true, 'the start that made the files marks the room');
  await user.session.flush();
  plan.write = false;
  user = await restartRoomUser(t, net, user);
  const relative = liveRelative(user, contexts.at(-1));
  assert.deepEqual(
    (await user.w.files.list(relative)).filter((n) => ROOM_DATABASE_FILES.includes(n)).sort(),
    [...ROOM_DATABASE_FILES].sort(),
    'the room\'s own files are kept',
  );
  assert.equal(user.session.dirty, false, 'a start that changes nothing marks nothing');
});


test('a start that fails after making its database files still marks the room for saving', async (t) => {
  const steady = createFakeDriverNetwork({ id: 'steady', prefix: 'steady', storeAndForward: true });
  const { net, contexts, plan } = databaseDriver(createFakeDriverNetwork({ id: 'shaky', prefix: 'shaky', storeAndForward: true }));
  const drivers = [steady.driver, net.driver];
  const clock = roomClock();
  const w = freshWorld('v3x-4');
  const { deadlines } = gatedDeadlines(w, clock, 'v3x-4');
  const user = { w, dataDir: await tempDir() };
  const open = async () => {
    const profiles = await openProfiles(user.dataDir, {
      drivers, rooms: roomsOf(w, { timers: manualTimers(), deadlines, layout: ENGINE_LAYOUT }),
    });
    t.after(() => profiles.close());
    return profiles;
  };
  let profiles = await open();
  await deadlines.tend({ headExists: false });
  let session = await profiles.create({ normalPin: pin(ROOM_PIN_TEXT), name: 'Me' });
  let engine = await startEngine({ session, drivers, now: () => clock.s * 1000 });
  await engine.stop();
  await session.lock();
  await profiles.close();
  w.newProcess();
  profiles = await open();
  await deadlines.tend({ headExists: true });
  ({ session } = await profiles.unlock(pin(ROOM_PIN_TEXT)));
  assert.equal(session.dirty, false);
  plan.user = user;
  plan.write = true;
  plan.fail = true;
  engine = await startEngine({ session, drivers, now: () => clock.s * 1000 });
  t.after(() => engine.stop().catch(() => {}));
  assert.equal(session.dirty, true, 'the failed start\'s files are to be recorded');
  await engine.stop();
  await session.lock();
  await profiles.close();
  plan.write = false;
  plan.fail = false;
  w.newProcess();
  profiles = await open();
  await deadlines.tend({ headExists: true });
  await profiles.unlock(pin(ROOM_PIN_TEXT));
  assert.deepEqual(await mainFilesIn(user, liveRelative(user, contexts.at(-1))), [...ROOM_DATABASE_FILES].sort());
});

test('a lock alone records the files a start made', async (t) => {
  const { net, contexts, plan } = databaseDriver(makeNet());
  let user = await makeRoomUser(t, net, 'v3x-5', roomClock());
  await user.session.flush();
  plan.user = user;
  plan.write = true;
  user = await restartRoomUser(t, net, user);
  plan.write = false;
  const relative = liveRelative(user, contexts.at(-1));
  user = await restartRoomUser(t, net, user);
  assert.deepEqual(await mainFilesIn(user, relative), [...ROOM_DATABASE_FILES].sort());
});

test('the Tor half\'s view gives its own directory and key; after the lock it gives none', async (t) => {
  const net = makeNet();
  const user = await makeRoomUser(t, net, 'v3x-6', roomClock());
  await user.shutdown();
  user.w.newProcess();
  const profiles = await openProfiles(user.dataDir, {
    drivers: [net.driver], halves: ['direct', 'tor'],
    rooms: roomsOf(user.w, { timers: manualTimers(), deadlines: user.deadlines, layout: ENGINE_LAYOUT }),
  });
  t.after(() => profiles.close());
  await user.deadlines.tend({ headExists: true });
  const { session } = await profiles.unlock(pin(ROOM_PIN_TEXT));
  const direct = session.forHalf('direct').databaseOf(net.driver.id);
  const tor = session.forHalf('tor').databaseOf(net.driver.id);
  assert.equal(path.basename(tor.dir), 'tor');
  assert.equal(path.dirname(tor.dir), path.dirname(direct.dir));
  assert.deepEqual(tor.key, fromBase64(session.databaseKey('tor', net.driver.id)));
  assert.notDeepEqual(tor.key, direct.key);
  await session.lock();
  assert.throws(() => session.forHalf('tor').databaseOf(net.driver.id));
  await session.databaseStarted();
});
