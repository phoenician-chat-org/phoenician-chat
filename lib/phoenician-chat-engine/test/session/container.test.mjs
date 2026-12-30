import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import {
  CONTAINER_DIR, containerCursorPath, containerPath, createContainer, openContainer, removeContainer,
} from '../../src/session/container.js';
import {
  CONTAINER_BLOCK_BYTES, CONTAINER_CURSOR_BYTES, CONTAINER_PAYLOAD_BYTES, CONTAINER_SIZES,
} from '../../lib/phoenician-core/js/lib/container.js';
import { containerStateOf } from '../../src/session/session.js';
import { createHash } from 'node:crypto';
import { VAULT_BODY_KIND, chunkedBodyBytes } from '../../lib/phoenician-core/js/lib/vault.js';
import { tempDir } from '../helpers.mjs';
import { oldChunkedBody } from '../helpers/oldVaultBody.mjs';
import {
  DURESS, NORMAL, TEST_BLOCKS, TEST_FILE_BYTES, addBytes, blocksOpeningUnder, containerRootOf, contentOf, copyProfile, discard,
  lockAndSettle, makeContainerProfile, observeUnlock, openTestProfiles, patterned, readerOf, stopPoints, treeOf, unlocked,
  watchContainerFiles,
} from '../helpers/containerFiles.mjs';

const MIB = 1024 * 1024;
const FILES = [
  { bytes: patterned(6 * MIB + 1, 1), title: 'scan.pdf' },
  { bytes: patterned(4 * MIB - 3, 2), mime: 'image/jpeg', title: 'photo' },
  { bytes: patterned(65_536, 3), mime: 'image/png', title: 'one chunk' },
  { bytes: patterned(0, 4), title: 'empty' },
];
const refusedWith = (code) => (error) => error.code === code;
const fileBytesOf = async (profile) => (await fs.stat(containerPath(profile.dataDir, profile.slotId))).size;

async function assertEveryFileReads(session, ids, files = FILES) {
  for (const [i, id] of ids.entries()) assert.deepEqual(await session.container.read(id), files[i].bytes, files[i].title);
}

test('files are listed and read back, whole and in ranges, across lock and unlock in both directions', async (t) => {
  const profile = await makeContainerProfile(t, { files: FILES });
  for (const direction of ['upward', 'downward']) {
    const { outcome, session } = await unlocked(t, profile, NORMAL);
    assert.equal(outcome, 'normal');
    const listed = await session.container.list();
    assert.deepEqual(listed.map((file) => file.id), profile.ids, direction);
    for (const [i, file] of listed.entries()) {
      assert.deepEqual(Object.keys(file).sort(), ['at', 'bytes', 'id', 'mime', 'title']);
      assert.equal(file.mime, FILES[i].mime ?? 'application/pdf');
      assert.equal(file.title, FILES[i].title);
      assert.equal(file.bytes, chunkedBodyBytes({ mime: file.mime, size: FILES[i].bytes.length }));
    }
    await assertEveryFileReads(session, profile.ids);
    const [{ bytes }] = FILES;
    for (const [from, to] of [[0, 1], [65_500, 65_600], [131_000, 262_200], [bytes.length - 1, bytes.length], [5, 5], [3 * MIB, 3 * MIB + 70_000]]) {
      assert.deepEqual(await session.container.read(profile.ids[0], { from, to }), bytes.subarray(from, to), `${direction} ${from}..${to}`);
    }
    assert.deepEqual(await session.container.read(profile.ids[0], { from: bytes.length - 9 }), bytes.subarray(bytes.length - 9));
    for (const range of [{ from: -1 }, { to: bytes.length + 1 }, { from: 2, to: 1 }, { from: 0.5 }]) {
      await assert.rejects(session.container.read(profile.ids[0], range), refusedWith('BAD_RANGE'));
    }
    await assert.rejects(session.container.read('no such id'), refusedWith('NO_SUCH_FILE'));
    await lockAndSettle(session);
  }
});

test('a removed file is gone after lock and unlock, the others stay, and none of its blocks opens any more', async (t) => {
  const profile = await makeContainerProfile(t, { files: FILES });
  const root = await containerRootOf(profile);
  const before = await blocksOpeningUnder(profile, root);
  const first = await unlocked(t, profile, NORMAL);
  await first.session.container.remove(profile.ids[0]);
  await assert.rejects(first.session.container.read(profile.ids[0]), refusedWith('NO_SUCH_FILE'));
  await assert.rejects(first.session.container.remove(profile.ids[0]), refusedWith('NO_SUCH_FILE'));
  await lockAndSettle(first.session);
  const gone = Math.ceil(chunkedBodyBytes({ mime: 'application/pdf', size: FILES[0].bytes.length }) / CONTAINER_PAYLOAD_BYTES);
  assert.equal(await blocksOpeningUnder(profile, root), before - gone);

  const second = await unlocked(t, profile, NORMAL);
  assert.deepEqual((await second.session.container.list()).map((file) => file.id), profile.ids.slice(1));
  await assertEveryFileReads(second.session, profile.ids.slice(1), FILES.slice(1));
  await lockAndSettle(second.session);
});

test('an add over the free space is refused and writes nothing; a remove gives the space back', async (t) => {
  const profile = await makeContainerProfile(t);
  const { session } = await unlocked(t, profile, NORMAL);
  const empty = await session.container.free();
  assert.ok(empty <= TEST_BLOCKS * CONTAINER_PAYLOAD_BYTES && empty >= (TEST_BLOCKS - 2) * CONTAINER_PAYLOAD_BYTES);
  assert.equal(await session.container.size(), TEST_FILE_BYTES);

  const watch = watchContainerFiles(t, profile.dataDir);
  let reads = 0;
  const tooBig = {
    mime: 'application/pdf', title: 'too big', size: empty, read: async (position, length) => { reads += 1; return new Uint8Array(length); },
  };
  await assert.rejects(session.container.add(tooBig), refusedWith('CONTAINER_FULL'));
  assert.equal(reads, 0);
  assert.deepEqual(watch.events, []);
  watch.restore();
  assert.deepEqual(await session.container.list(), []);
  assert.equal(await session.container.free(), empty);

  const ids = [];
  const piece = { bytes: patterned(5 * MIB, 9) };
  await assert.rejects(async () => {
    for (;;) ids.push(await addBytes(session, piece));
  }, refusedWith('CONTAINER_FULL'));
  assert.ok(ids.length >= 2);
  assert.equal((await session.container.list()).length, ids.length);
  const full = await session.container.free();
  assert.ok(full < chunkedBodyBytes({ mime: 'application/pdf', size: piece.bytes.length }));
  for (const id of ids) assert.deepEqual(await session.container.read(id), piece.bytes);

  await session.container.remove(ids[0]);
  assert.ok(await session.container.free() > full);
  ids[0] = await addBytes(session, piece);
  for (const id of ids) assert.deepEqual(await session.container.read(id), piece.bytes);
  await lockAndSettle(session);
  assert.equal(await fileBytesOf(profile), TEST_FILE_BYTES);
});

test('a containerBytes outside CONTAINER_SIZES is refused and makes neither a profile nor a file', async (t) => {
  const dataDir = await tempDir(t);
  const profiles = await openTestProfiles(dataDir);
  t.after(() => profiles.close());
  for (const containerBytes of [0, CONTAINER_BLOCK_BYTES, CONTAINER_SIZES[0] + 1, CONTAINER_SIZES[0] / 2, String(CONTAINER_SIZES[0]), null]) {
    await assert.rejects(profiles.create({ normalPin: NORMAL, duressPin: DURESS, containerBytes }), refusedWith('BAD_SIZE'));
    await assert.rejects(createContainer(dataDir, 'slot', containerBytes), refusedWith('BAD_SIZE'));
  }
  assert.deepEqual(await profiles.listProfileIds(), []);
  await assert.rejects(fs.stat(containerPath(dataDir, 'slot')));
});

test('a new container is written in full with random bytes, and its size never changes', async (t) => {
  const profile = await makeContainerProfile(t);
  const file = await fs.readFile(containerPath(profile.dataDir, profile.slotId));
  assert.equal(file.length, TEST_FILE_BYTES);
  for (let at = 0; at < file.length; at += CONTAINER_BLOCK_BYTES) {
    assert.ok(file.subarray(at, at + CONTAINER_BLOCK_BYTES).some((byte) => byte !== 0), `block at ${at}`);
  }
  const { blocks } = await fs.stat(containerPath(profile.dataDir, profile.slotId));
  if (process.platform !== 'win32') assert.ok(blocks * 512 >= TEST_FILE_BYTES, 'not sparse');
  assert.equal((await fs.stat(containerCursorPath(profile.dataDir, profile.slotId))).size, CONTAINER_CURSOR_BYTES);

  for (const pin of [NORMAL, NORMAL, DURESS, NORMAL]) {
    const { session } = await unlocked(t, profile, pin);
    const id = await addBytes(session, FILES[2]);
    assert.equal(await fileBytesOf(profile), TEST_FILE_BYTES);
    await session.container.remove(id);
    await lockAndSettle(session);
    assert.equal(await fileBytesOf(profile), TEST_FILE_BYTES);
  }
});

test('createContainer, openContainer and removeContainer: a made container opens at its size and block count, and a removed one is gone', async (t) => {
  const dataDir = await tempDir(t);
  await assert.rejects(openContainer(dataDir, 'slot', { blocks: TEST_BLOCKS }), refusedWith('NO_CONTAINER'));
  await createContainer(dataDir, 'slot', CONTAINER_SIZES[0], { blocks: TEST_BLOCKS });
  const container = await openContainer(dataDir, 'slot', { blocks: TEST_BLOCKS });
  assert.equal(container.blocks, TEST_BLOCKS);
  assert.deepEqual(container.cursor, { direction: 'up', next: 0 });
  container.close();
  await assert.rejects(openContainer(dataDir, 'slot'), refusedWith('BAD_SIZE'));
  await removeContainer(dataDir, 'slot');
  await assert.rejects(fs.stat(containerPath(dataDir, 'slot')));
  await assert.rejects(fs.stat(containerCursorPath(dataDir, 'slot')));
  await removeContainer(dataDir, 'slot');
});

const failure = (code) => Object.assign(new Error(code), { code });
const FAILED_CREATES = {
  'the disk fills while the file is written': (t) => {
    const real = syncFs.writeSync;
    let writes = 0;
    syncFs.writeSync = function writeSync(...args) {
      writes += 1;
      if (writes === 3) throw failure('ENOSPC');
      return real.apply(this, args);
    };
    return () => { syncFs.writeSync = real; };
  },
  'the cursor cannot be written': (t) => {
    const real = syncFs.renameSync;
    syncFs.renameSync = function renameSync(from, to) {
      if (String(to).endsWith('.cursor')) throw failure('EIO');
      return real.call(this, from, to);
    };
    return () => { syncFs.renameSync = real; };
  },
  'the last rename fails': (t) => {
    const real = syncFs.renameSync;
    syncFs.renameSync = function renameSync(from, to) {
      if (!String(to).endsWith('.cursor')) throw failure('EACCES');
      return real.call(this, from, to);
    };
    return () => { syncFs.renameSync = real; };
  },
};

for (const [name, breakFiles] of Object.entries(FAILED_CREATES)) {
  test(`a create that fails because ${name} leaves no profile, no container, no cursor and no temporary file`, async (t) => {
    const dataDir = await tempDir(t);
    const profiles = await openTestProfiles(dataDir);
    t.after(() => profiles.close());
    const kept = await profiles.create({ normalPin: 'another horse 3', duressPin: null, name: 'kept' });
    await lockAndSettle(kept);
    const before = await treeOf(dataDir);

    const mend = breakFiles(t);
    t.after(mend);
    await assert.rejects(profiles.create({
      normalPin: NORMAL, duressPin: DURESS, name: 'Papers', containerBytes: CONTAINER_SIZES[0],
    }), (error) => ['ENOSPC', 'EIO', 'EACCES'].includes(error.code));
    mend();

    assert.deepEqual(await profiles.listProfileIds(), [kept.slotId]);
    const after = await treeOf(dataDir);
    delete before['ring.json'];
    delete after['ring.json'];
    assert.deepEqual(after, before);
    assert.deepEqual(await profiles.unlock(NORMAL), { outcome: 'reject' });
    const made = await profiles.create({
      normalPin: NORMAL, duressPin: DURESS, name: 'Papers', containerBytes: CONTAINER_SIZES[0],
    });
    assert.equal(made.containerState, 'open');
    await lockAndSettle(made);
  });
}

test('a create whose cleanup also fails still rejects with the first error and carries the second', async (t) => {
  const dataDir = await tempDir(t);
  const profiles = await openTestProfiles(dataDir);
  t.after(() => profiles.close());
  const mendWrites = FAILED_CREATES['the disk fills while the file is written'](t);
  const realRm = fs.rm;
  fs.rm = async () => { throw failure('EBUSY'); };
  const mend = () => {
    mendWrites();
    fs.rm = realRm;
  };
  t.after(mend);
  await assert.rejects(profiles.create({
    normalPin: NORMAL, duressPin: DURESS, name: 'Papers', containerBytes: CONTAINER_SIZES[0],
  }), (error) => error.code === 'ENOSPC' && error.cleanupError?.code === 'EBUSY');
  mend();
});

test('containerState names a profile without a container, an unusable one, one this session holds and one it does not', () => {
  assert.equal(containerStateOf({ has: false, usable: false, held: false }), 'none');
  assert.equal(containerStateOf({ has: true, usable: false, held: true }), 'unusable');
  assert.equal(containerStateOf({ has: true, usable: true, held: true }), 'open');
  assert.equal(containerStateOf({ has: true, usable: true, held: false }), 'closed');
});

test('a rekey keeps the container as it is: no block is rewritten, the new PIN reads every file and the old one opens nothing', async (t) => {
  const profile = await makeContainerProfile(t, { files: FILES.slice(1) });
  const profiles = await openTestProfiles(profile.dataDir);
  t.after(() => profiles.close());
  const before = (await contentOf(profile.dataDir))[`${CONTAINER_DIR}/${profile.slotId}`];
  const watch = watchContainerFiles(t, profile.dataDir);
  assert.equal(await profiles.rekey([{ currentPin: NORMAL, normalPin: 'another horse 3', duressPin: 'another duress 4' }], { screenLock: false }), true);
  watch.restore();
  assert.deepEqual(watch.events.filter((event) => event.file?.startsWith(CONTAINER_DIR)), []);
  assert.equal((await contentOf(profile.dataDir))[`${CONTAINER_DIR}/${profile.slotId}`], before);
  assert.deepEqual(await profiles.unlock(NORMAL), { outcome: 'reject' });
  const { session } = await profiles.unlock('another horse 3');
  assert.equal(session.containerState, 'open');
  await assertEveryFileReads(session, profile.ids, FILES.slice(1));
  await lockAndSettle(session);
  const { outcome, session: hidden } = await profiles.unlock('another duress 4');
  assert.equal(outcome, 'duress');
  assert.deepEqual(await hidden.container.list(), []);
  await lockAndSettle(hidden);
});

const RESUME_STOP = 300;
const STOPS = {
  upward: [
    'inside the first interval', 'at the first data sync', 'at the first cursor write', 'at the first cursor rename',
    'at the first directory sync', 'inside the second interval', 'at the last cursor rename', 'inside the closing writes', 'at the last data sync',
  ],
  downward: ['inside the first interval', 'at the first cursor rename', 'inside the second interval', 'at the last cursor rename', 'inside the closing writes'],
};

for (const [direction, places] of Object.entries(STOPS)) {
  test(`a rewrite going ${direction}, stopped at a block, a sync or a cursor write and stopped again while it resumes: the next unlock reads every file`, async (t) => {
    const profile = await makeContainerProfile(t, { files: FILES });
    if (direction === 'downward') assert.equal((await observeUnlock(t, profile, NORMAL)).outcome, 'normal');
    const reference = await copyProfile(t, profile);
    const stops = stopPoints((await observeUnlock(t, reference, NORMAL)).events, profile.slotId);
    await discard(reference);

    for (const [i, where] of places.entries()) {
      assert.ok(stops[where] >= 0, where);
      const state = await copyProfile(t, profile);
      const first = await observeUnlock(t, state, NORMAL, { stopAt: stops[where], seed: 10 + i });
      assert.equal(first.outcome, 'stopped', where);
      await observeUnlock(t, state, NORMAL, { stopAt: RESUME_STOP + 7 * i, seed: 20 + i });

      const { session } = await unlocked(t, state, NORMAL);
      assert.deepEqual((await session.container.list()).map((file) => file.id), profile.ids, where);
      await assertEveryFileReads(session, profile.ids);
      await lockAndSettle(session);
      assert.equal(await fileBytesOf(state), TEST_FILE_BYTES);
      await discard(state);
    }
  });
}

test('index() and saveIndex(change) keep what a caller puts there across lock and unlock, and blocks it names are not given to a file', async (t) => {
  const profile = await makeContainerProfile(t, { files: FILES.slice(2) });
  const first = await unlocked(t, profile, NORMAL);
  const free = await first.session.container.free();
  const taken = new Set((await first.session.container.index()).files.flatMap((file) => file.blocks));
  const spare = Array.from({ length: TEST_BLOCKS }, (_, block) => block).filter((block) => !taken.has(block)).slice(0, 2);
  await first.session.container.saveIndex((draft) => {
    draft.quarantine.push({ id: 'waiting', blocks: spare });
    draft.later = { kept: true };
  });
  await first.session.container.saveIndex((draft) => ({ ...draft, transfers: [{ id: 'half', got: 2 }] }));
  assert.equal(await first.session.container.free(), free - 2 * CONTAINER_PAYLOAD_BYTES);
  await assert.rejects(first.session.container.saveIndex((draft) => { draft.transfers.push({ id: 'twice', blocks: [spare[1]] }); }), refusedWith('BAD_INDEX'));
  await assert.rejects(first.session.container.saveIndex((draft) => { draft.transfers.push({ id: 'outside', blocks: [TEST_BLOCKS] }); }), refusedWith('BAD_INDEX'));
  await lockAndSettle(first.session);

  const second = await unlocked(t, profile, NORMAL);
  const index = await second.session.container.index();
  assert.deepEqual(index.quarantine.map((entry) => entry.id), ['waiting']);
  assert.deepEqual(index.transfers, [{ id: 'half', got: 2 }]);
  assert.deepEqual(index.later, { kept: true });
  assert.deepEqual(index.files.map((file) => file.id), profile.ids);
  index.files.length = 0;
  assert.equal((await second.session.container.list()).length, profile.ids.length, 'index() gives a copy');
  await assertEveryFileReads(second.session, profile.ids, FILES.slice(2));
  await lockAndSettle(second.session);
});

test('an add whose bytes cannot be read, or of an unknown type, is refused: nothing is listed and no block of it opens', async (t) => {
  const profile = await makeContainerProfile(t);
  const root = await containerRootOf(profile);
  const { session } = await unlocked(t, profile, NORMAL);
  const size = 3 * MIB;
  const failing = async (position, length) => {
    if (position >= MIB) throw new Error('the disk went away');
    return new Uint8Array(length);
  };
  await assert.rejects(session.container.add({
    mime: 'application/pdf', title: 'a', size, read: failing,
  }), /the disk went away/);
  await assert.rejects(session.container.add({
    mime: 'application/pdf', title: 'b', size, read: async () => new Uint8Array(10),
  }), refusedWith('BAD_READ'));
  await assert.rejects(session.container.add({
    mime: 'text/html', title: 'c', size: 4, read: readerOf(patterned(4)),
  }), refusedWith('BAD_FILE'));
  await assert.rejects(session.container.add({ mime: 'application/pdf', title: 'd', size: 4 }), refusedWith('BAD_FILE'));
  assert.deepEqual(await session.container.list(), []);
  await lockAndSettle(session);
  assert.equal(await blocksOpeningUnder(profile, root), 0);
});

test('a locked session lists nothing and refuses every other call', async (t) => {
  const profile = await makeContainerProfile(t, { files: FILES.slice(2) });
  const { session } = await unlocked(t, profile, NORMAL);
  await lockAndSettle(session);
  assert.deepEqual(await session.container.list(), []);
  await assert.rejects(session.container.read(profile.ids[0]));
  await assert.rejects(addBytes(session, FILES[2]));
  await assert.rejects(session.container.remove(profile.ids[0]));
  await assert.rejects(session.container.free());
  await assert.rejects(session.container.saveIndex(() => {}));
});

test('a credential change keeps the container: the new PIN reads every file and the old one opens nothing', async (t) => {
  const profile = await makeContainerProfile(t, { files: FILES.slice(1) });
  const { session, profiles } = await unlocked(t, profile, NORMAL);
  assert.equal(await session.changeCredentials({ currentPin: NORMAL, normalPin: 'another horse 3', duressPin: 'another duress 4' }), true);
  await lockAndSettle(session);
  assert.deepEqual(await profiles.unlock(NORMAL), { outcome: 'reject' });
  const { session: after } = await profiles.unlock('another horse 3');
  await assertEveryFileReads(after, profile.ids, FILES.slice(1));
  await lockAndSettle(after);
});

async function arrivedTransfer(container, bytes, title) {
  const made = await container.add({
    mime: 'application/pdf', title, size: bytes.length, read: readerOf(bytes),
  });
  const { h, n, k } = (await container.index()).files.find((file) => file.id === made);
  const body = await container.body(made);
  await container.remove(made);
  await container.beginTransfer({
    id: made, h, n, from: 'device',
  });
  for (let at = 0; at * CONTAINER_PAYLOAD_BYTES < n; at += 1) {
    await container.writeTransfer(made, at, body.subarray(at * CONTAINER_PAYLOAD_BYTES, Math.min(n, (at + 1) * CONTAINER_PAYLOAD_BYTES)));
  }
  return { id: made, key: new Uint8Array(Buffer.from(k, 'base64')) };
}

test('a finished transfer lands in the list named by into, in files without one, and a list that holds no file is refused with the transfer dropped', async (t) => {
  const profile = await makeContainerProfile(t);
  const { session } = await unlocked(t, profile, NORMAL);
  const { container } = session;
  await container.saveIndex(() => {});
  const free = await container.free();
  const listsHolding = async (id) => {
    const index = await container.index();
    return ['files', 'quarantine', 'transfers'].filter((list) => index[list].some((entry) => entry.id === id));
  };
  const bytes = patterned(200_000, 9);

  const plain = await arrivedTransfer(container, bytes, 'plain');
  await container.finishTransfer(plain.id, { key: plain.key });
  assert.deepEqual(await listsHolding(plain.id), ['files']);

  const named = await arrivedTransfer(container, patterned(200_000, 10), 'named');
  await container.finishTransfer(named.id, { key: named.key, into: 'files' });
  assert.deepEqual(await listsHolding(named.id), ['files']);

  const waiting = await arrivedTransfer(container, bytes, 'waiting');
  await container.finishTransfer(waiting.id, { key: waiting.key, title: 'kept', into: 'quarantine' });
  assert.deepEqual(await listsHolding(waiting.id), ['quarantine']);
  const entry = (await container.index()).quarantine.find((one) => one.id === waiting.id);
  assert.equal(entry.at, 0);
  assert.equal(entry.title, 'kept');
  assert.equal((await container.list()).some((file) => file.id === waiting.id), false);
  await container.saveIndex((draft) => {
    draft.files.push(...draft.quarantine.splice(0));
  });
  assert.deepEqual(await container.read(waiting.id), bytes);

  const used = await container.free();
  assert.ok(used < free);
  for (const into of ['transfers', 'removed', '', null, 7]) {
    const refused = await arrivedTransfer(container, patterned(200_000, 11), 'refused');
    await assert.rejects(container.finishTransfer(refused.id, { key: refused.key, into }), refusedWith('BAD_FILE'));
    assert.deepEqual(await listsHolding(refused.id), [], String(into));
    assert.equal(await container.free(), used, String(into));
  }
  await lockAndSettle(session);
});

test('an entry kept by 0.9.0 with no body kind reads back as a SHA-256 body, and a new entry records body kind 3', async (t) => {
  const profile = await makeContainerProfile(t);
  const { session, profiles } = await unlocked(t, profile, NORMAL);
  const old = await oldChunkedBody();
  await session.container.addSealed({
    id: old.id, key: old.fileKey, n: old.body.length, bodyKind: old.bodyKind, read: readerOf(old.body), into: 'files',
  });
  await session.container.saveIndex((draft) => {
    delete draft.files.find((entry) => entry.id === old.id).b;
  });
  const bytes = patterned(200_000, 12);
  const made = await session.container.add({ mime: 'application/pdf', size: bytes.length, read: readerOf(bytes) });
  await lockAndSettle(session);
  const { session: after } = await profiles.unlock(NORMAL);
  const index = await after.container.index();
  assert.equal('b' in index.files.find((entry) => entry.id === old.id), false);
  assert.equal(index.files.find((entry) => entry.id === made).b, VAULT_BODY_KIND.chunkedV2);
  assert.deepEqual(await after.container.read(old.id), old.bytes);
  assert.deepEqual(await after.container.read(made), bytes);
  await lockAndSettle(after);
});

test('a transfer of a 0.9.0 body is kept with body kind 2 and reads back', async (t) => {
  const profile = await makeContainerProfile(t);
  const { session } = await unlocked(t, profile, NORMAL);
  const { container } = session;
  const old = await oldChunkedBody();
  await container.beginTransfer({
    id: old.id, h: createHash('sha256').update(old.body).digest('hex'), n: old.body.length, from: 'device',
  });
  await container.writeTransfer(old.id, 0, old.body);
  await container.finishTransfer(old.id, { key: old.fileKey, mime: old.mime });
  assert.equal((await container.index()).files.find((entry) => entry.id === old.id).b, VAULT_BODY_KIND.chunked);
  assert.deepEqual(await container.read(old.id), old.bytes);
  const fresh = await arrivedTransfer(container, patterned(200_000, 13), 'fresh');
  await container.finishTransfer(fresh.id, { key: fresh.key });
  assert.equal((await container.index()).files.find((entry) => entry.id === fresh.id).b, VAULT_BODY_KIND.chunkedV2);
  await lockAndSettle(session);
});
