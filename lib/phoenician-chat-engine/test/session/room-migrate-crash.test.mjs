import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MODES, MigrateWorld, OLD_CELL_BYTES, branchWork, checkLinkSyncs, checkMigrateWork, checkRingOrder, checkStepFiveOrder, checkStrictStart,
  failingUnlinkOnce, NORMAL, NORMAL_CONTENT, X, assertSweep, checkMigrateParity, checkStopAfter, isDatabaseMove, isSlotUnlink,
  migrationOps, oldDisk, oldNamesWhole, sessionContent, stopAndJudge,
} from '../helpers/roomMigrateFake.mjs';
import {
  MIGRATED_CONTACTS, MIGRATION_WORK, OLD_RING_FILES, deadlineWindow, oldRestore,
} from '../../src/session/migrate.js';
import { roomCellKinds } from '../../src/session/roomSession.js';
import { UNLOCK_LAYOUT, CLOCK } from '../helpers/roomUnlockWorld.mjs';
import { workSummary } from '../helpers/roomUnlockBranches.mjs';
import { RoomUnlockError } from '../../src/session/roomProfiles.js';

const tallyOf = (work) => workSummary(work).tally;

async function checkCellOpens(variant = {}) {
  const { normal, duress } = await branchWork('opens', variant);
  for (const [name, branch] of [['normal', normal], ['duress', duress]]) {
    assert.equal(tallyOf(branch.work)[`${MIGRATION_WORK.open} ${OLD_CELL_BYTES}`], 64, name);
  }
  assert.deepEqual(workSummary(duress.work), workSummary(normal.work));
}

function writeDurableFile(disk, path) {
  disk.create(path, { exclusive: false });
  disk.write(path, 0, new TextEncoder().encode('{}'));
  disk.fdatasync(path);
  disk.dirsync('');
}
import { migrateVariant } from '../helpers/roomMigrateVariants.mjs';

const FAST_STOPS = 6;

test('the order of the reads, writes, syncs and key calls of a move, with all 64 old cells read and opened at full size', async () => {
  const logs = await checkMigrateParity();
  const cellReads = (log) => log.filter(([op, p]) => op === 'read' && /^(media|vault)\//.test(p)).length;
  assert.equal(cellReads(logs.normal), 64);
  assert.equal(cellReads(logs.duress), 64);
  await checkCellOpens();
});

test('a stop at sampled operations of either branch leaves a profile the next start finishes', async () => {
  for (const duress of [false, true]) {
    const total = await migrationOps({ duress });
    const step = Math.max(1, Math.floor(total / FAST_STOPS));
    const failures = [];
    let n = 0;
    for (let at = 1; at < total; at += step) {
      const mode = MODES[n % MODES.length];
      n += 1;
      const verdict = await stopAndJudge({ at, mode, duress, seed: at });
      if (verdict) failures.push(`op ${at} ${mode}: ${verdict}`);
    }
    assertSweep({ total, failures });
  }
});

test('a stop just after the first database link or after the old slot unlink loses nothing', async () => {
  await checkStopAfter(isDatabaseMove);
  await checkStopAfter(isSlotUnlink);
});

test('each seeded broken variant fails the check for its rule', async () => {
  await assert.rejects(checkMigrateParity(await migrateVariant('duressSkipsLinks')));
  await assert.rejects(checkStopAfter(isDatabaseMove, await migrateVariant('renamesDatabases')));
  await assert.rejects(checkStopAfter(isSlotUnlink, await migrateVariant('slotFirst')));
});

test('a start that finds only the rekey journal of the old ring unlinks it durably: the directory is synced although ring.json is gone', async () => {
  const made = await oldDisk();
  const w = new MigrateWorld(made.disk);
  const session = await w.migrate(NORMAL, made.old, false);
  await session.lock();
  writeDurableFile(made.disk, OLD_RING_FILES[0]);
  assert.equal(made.disk.exists(OLD_RING_FILES.at(-1)), false);
  w.newProcess();
  assert.equal((await w.profiles.start()).screen, 'ready');
  assert.equal(made.disk.exists(OLD_RING_FILES[0]), false);
  made.disk.crash('lost');
  assert.equal(made.disk.exists(OLD_RING_FILES[0]), false);
});

test('an error while building the moved room ends the unlock with the common error line and leaves the old profile whole for the next start', async () => {
  const made = await oldDisk();
  const w = new MigrateWorld(made.disk);
  const throwing = (field) => Object.defineProperty({ ...made.old }, field, { get() { throw new TypeError(`${field} unreadable`); } });
  for (const broken of [throwing('history'), throwing('contacts')]) {
    await assert.rejects(w.profiles.migrate({ pin: NORMAL, id: X, duress: false, old: broken }), (err) => err instanceof RoomUnlockError && err.code === 'UNLOCK_ERROR');
  }
  w.newProcess();
  assert.equal((await w.profiles.start()).screen, 'ready');
  assert.equal(oldNamesWhole(made.disk, made.databases), null);
  const session = await w.migrate(NORMAL, made.old, false);
  assert.deepEqual(await sessionContent(session), NORMAL_CONTENT);
  await session.lock();
});

test('the order of the core work of a move', async () => {
  const liveSets = await checkMigrateWork();
  assert.ok(liveSets.some(([normal, duress]) => normal !== duress), JSON.stringify(liveSets));
  assert.ok(liveSets.some(([normal, duress]) => normal === duress), JSON.stringify(liveSets));
  await assert.rejects(checkMigrateWork(['s1'], await migrateVariant('fillerDrawsOnly')), /core work, seed s1/);
});

test('a full old profile, 64 contacts at their caps with ring-masked chains and a ring-masked image, moves with a fixed count of core work and deadline asks', async () => {
  const { normal, duress } = await branchWork('full', {}, { full: true });
  assert.deepEqual(workSummary(duress.work), workSummary(normal.work));
  const tally = tallyOf(normal.work);
  assert.equal(tally[MIGRATION_WORK.carry], 2 * MIGRATED_CONTACTS);
  assert.equal(tally[MIGRATION_WORK.contact], MIGRATED_CONTACTS);
  assert.equal(tally[MIGRATION_WORK.upgrade], MIGRATED_CONTACTS);
  assert.equal(tally[MIGRATION_WORK.mask], 32);
  assert.equal(tally[MIGRATION_WORK.remask], roomCellKinds(UNLOCK_LAYOUT.cellCount).images);
  assert.equal(normal.contacts, MIGRATED_CONTACTS);
  assert.equal(duress.contacts, 0);
  assert.equal(normal.content.imageText, 'an old image');
  const window = deadlineWindow(CLOCK).map(({ cls, slot }) => `${cls} ${slot}`);
  assert.deepEqual(normal.asks.slice(0, window.length), window);
  assert.deepEqual(duress.asks, normal.asks);
  const { withoutListedUnlinks } = await import('../helpers/roomMigrateFake.mjs');
  assert.deepEqual(withoutListedUnlinks(duress.log), withoutListedUnlinks(normal.log));
});

test('a link whose copy also fails while the room is built ends the unlock; the same process removes the .tmp before it takes the PIN again, and the retyped PIN moves everything', async () => {
  const made = await oldDisk();
  let failed = false;
  const w = new MigrateWorld(made.disk, {
    wrapFiles: (files) => ({
      ...files,
      async link(from, to) {
        if (!failed) throw Object.assign(new Error('injected link failure'), { code: 'EIO' });
        return files.link(from, to);
      },
      async createFile(path, options) {
        if (!failed && path.startsWith(`db/${X}/`)) {
          failed = true;
          throw Object.assign(new Error('injected copy failure'), { code: 'EIO' });
        }
        return files.createFile(path, options);
      },
    }),
  });
  await assert.rejects(w.migrate(NORMAL, made.old, false), (err) => err instanceof RoomUnlockError && err.code === 'UNLOCK_ERROR');
  assert.equal(oldNamesWhole(made.disk, made.databases), null);
  const session = await w.migrate(NORMAL, made.old, false);
  assert.equal(made.disk.list('rooms').some((n) => n.endsWith('.tmp')), false);
  assert.deepEqual(await sessionContent(session), NORMAL_CONTENT);
  await session.lock();
});

test('the value the one-time screen of a move compares with is 32 bytes long', async () => {
  const security = { salt: 'aa', kdf: null, duressHash: 'ab'.repeat(32) };
  assert.deepEqual([...oldRestore(security, false).hash], Array(32).fill(0xab));
  const duress = oldRestore(security, true).hash;
  assert.equal(duress.length, 32);
  assert.notDeepEqual([...duress], Array(32).fill(0xab));
});

test('teeth: each further seeded broken variant fails the check for its rule', async () => {
  await assert.rejects(checkRingOrder(await migrateVariant('ringJournalLast')));
  await assert.rejects(checkStepFiveOrder(await migrateVariant('syncsAfterSlot')));
  await assert.rejects(checkLinkSyncs(await migrateVariant('linksUnsynced')));
  await assert.rejects(checkStrictStart(await migrateVariant('lenientStart')));
  await assert.rejects(checkCellOpens(await migrateVariant('referencedCellsOnly')));
  await assert.rejects(checkCellOpens(await migrateVariant('referencedAtLength')));
  await checkMigrateWork(['s1'], {}, { full: 1 });
  await assert.rejects(checkMigrateWork(['s1'], await migrateVariant('noDummyContacts'), { full: 1 }), /core work, seed s1/);
  const { oldRestore: broken } = await migrateVariant('duressComparesRealHash');
  const security = { salt: 'aa', kdf: null, duressHash: 'ab'.repeat(32) };
  assert.deepEqual([...broken(security, true).hash], Array(32).fill(0xab));
});

test('the rules those variants break hold: ring.json last, directories synced before the slot, links synced before the rename, a strict start', async () => {
  await checkRingOrder();
  await checkStepFiveOrder();
  await checkLinkSyncs();
  await checkStrictStart();
});
