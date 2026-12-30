// Tests node/slots.js against a real filesystem (a fresh tmpdir per
// test) rather than mocking fs - the whole point of this module is atomic
// rename + fsync + optimistic concurrency, which a mock would just assert
// were called rather than actually prove.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtemp, rm, readdir, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir, hostname, homedir, uptime } from 'node:os';
import path from 'node:path';
import {
  defaultDataDir, ensureDataDir, listSlots, createSlot, readSlot, writeSlot, deleteSlot, acquireLock,
} from '../../node/slots.js';

async function freshRoot() {
  return mkdtemp(path.join(tmpdir(), 'phoenician-slots-test-'));
}

test('ensureDataDir creates the root, slots/, and a format marker', async () => {
  const root = await freshRoot();
  await ensureDataDir(root);

  const entries = await readdir(root);
  assert.ok(entries.includes('slots'));
  assert.ok(entries.includes('format'));
  assert.equal(await readFile(path.join(root, 'format'), 'utf8'), '1\n');

  await rm(root, { recursive: true, force: true });
});

test('ensureDataDir is idempotent (does not overwrite an existing format file)', async () => {
  const root = await freshRoot();
  await ensureDataDir(root);
  await writeFile(path.join(root, 'marker'), 'still here');
  await ensureDataDir(root);
  assert.equal(await readFile(path.join(root, 'marker'), 'utf8'), 'still here');

  await rm(root, { recursive: true, force: true });
});

test('createSlot + readSlot round-trips a document and assigns seq 0', async () => {
  const root = await freshRoot();
  const { id, doc } = await createSlot(root, { security: null, meta: { onboarded: false } });

  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal(doc.seq, 0);
  assert.equal(doc.v, 1);

  const reread = await readSlot(root, id);
  assert.deepEqual(reread, doc);

  await rm(root, { recursive: true, force: true });
});

test('createSlot assigns distinct ids to each new slot', async () => {
  const root = await freshRoot();
  const a = await createSlot(root, { meta: {} });
  const b = await createSlot(root, { meta: {} });
  assert.notEqual(a.id, b.id);

  await rm(root, { recursive: true, force: true });
});

test('listSlots returns every created slot, and skips one that fails to parse', async () => {
  const root = await freshRoot();
  const a = await createSlot(root, { meta: { label: 'a' } });
  const b = await createSlot(root, { meta: { label: 'b' } });

  await ensureDataDir(root);
  await writeFile(path.join(root, 'slots', '0123456789abcdef'), 'not json');

  const slots = await listSlots(root);
  const ids = slots.map((s) => s.id).sort();
  assert.deepEqual(ids, [a.id, b.id].sort());

  await rm(root, { recursive: true, force: true });
});

test('writeSlot with the current seq succeeds and increments seq', async () => {
  const root = await freshRoot();
  const { id, doc } = await createSlot(root, { meta: { onboarded: false } });

  const updated = await writeSlot(root, id, { ...doc, meta: { onboarded: true } });
  assert.equal(updated.seq, 1);
  assert.equal(updated.meta.onboarded, true);

  const reread = await readSlot(root, id);
  assert.deepEqual(reread, updated);

  await rm(root, { recursive: true, force: true });
});

test('writeSlot with a stale seq is rejected rather than clobbering the newer write', async () => {
  const root = await freshRoot();
  const { id, doc: original } = await createSlot(root, { meta: { onboarded: false } });

  // Two "sessions" both read the doc at seq 0.
  const staleDoc = original;
  await writeSlot(root, id, { ...original, meta: { onboarded: true } }); // this one wins, now at seq 1

  await assert.rejects(
    writeSlot(root, id, { ...staleDoc, meta: { onboarded: false, tamperedBy: 'stale writer' } }),
    /modified by another writer/,
  );

  // The winning write's data survived; the stale writer's data never landed.
  const final = await readSlot(root, id);
  assert.equal(final.seq, 1);
  assert.equal(final.meta.onboarded, true);
  assert.equal('tamperedBy' in final.meta, false);

  await rm(root, { recursive: true, force: true });
});

test('writeSlot on a nonexistent slot throws', async () => {
  const root = await freshRoot();
  await ensureDataDir(root);
  await assert.rejects(writeSlot(root, '0000000000000000', { seq: 0 }), /does not exist/);

  await rm(root, { recursive: true, force: true });
});

test('deleteSlot removes the slot from disk and from listSlots', async () => {
  const root = await freshRoot();
  const { id } = await createSlot(root, { meta: {} });
  await deleteSlot(root, id);

  await assert.rejects(readSlot(root, id));
  assert.deepEqual(await listSlots(root), []);

  await rm(root, { recursive: true, force: true });
});

test('a write leaves no leftover .tmp- files in the slots directory', async () => {
  const root = await freshRoot();
  const { id, doc } = await createSlot(root, { meta: {} });
  await writeSlot(root, id, { ...doc, meta: { x: 1 } });

  const entries = await readdir(path.join(root, 'slots'));
  const tmpFiles = entries.filter((name) => name.startsWith('.tmp-'));
  assert.deepEqual(tmpFiles, []);

  await rm(root, { recursive: true, force: true });
});

test('a write whose rename fails removes its temporary file and rethrows the rename error', async () => {
  const root = await freshRoot();
  const { id, doc } = await createSlot(root, { name: 'kept' });
  const renameError = Object.assign(new Error('rename refused'), { code: 'EBUSY' });
  const rename = mock.method(fs, 'rename', async () => { throw renameError; });
  try {
    await assert.rejects(writeSlot(root, id, { ...doc, name: 'changed' }), (err) => err === renameError);
  } finally {
    rename.mock.restore();
  }
  assert.deepEqual((await readdir(path.join(root, 'slots'))).filter((name) => name.startsWith('.tmp-')), []);
  assert.deepEqual(await readSlot(root, id), doc);
  await rm(root, { recursive: true, force: true });
});

async function onPlatform(platform, fn) {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...real, value: platform });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', real);
  }
}

function renameRefused(code, times) {
  const realRename = fs.rename;
  let calls = 0;
  const rename = mock.method(fs, 'rename', async (...args) => {
    calls += 1;
    if (calls <= times) throw Object.assign(new Error(`${code}: held`), { code });
    return realRename(...args);
  });
  return { rename, calls: () => calls };
}

test('on Windows a slot rename held open by another handle is tried again and the write lands', async () => {
  const root = await freshRoot();
  const { id, doc } = await createSlot(root, { name: 'kept' });
  const { rename, calls } = renameRefused('EPERM', 2);
  try {
    await onPlatform('win32', () => writeSlot(root, id, { ...doc, name: 'changed' }));
  } finally {
    rename.mock.restore();
  }
  assert.equal(calls(), 3);
  assert.equal((await readSlot(root, id)).name, 'changed');
  assert.deepEqual((await readdir(path.join(root, 'slots'))).filter((name) => name.startsWith('.tmp-')), []);
  await rm(root, { recursive: true, force: true });
});

test('on Windows a slot rename that stays held gives up after a bounded number of tries and leaves no temporary file', async () => {
  const root = await freshRoot();
  const { id, doc } = await createSlot(root, { name: 'kept' });
  const { rename, calls } = renameRefused('EBUSY', Infinity);
  try {
    await assert.rejects(onPlatform('win32', () => writeSlot(root, id, { ...doc, name: 'changed' })), { code: 'EBUSY' });
  } finally {
    rename.mock.restore();
  }
  assert.equal(calls(), 8);
  assert.deepEqual(await readSlot(root, id), doc);
  assert.deepEqual((await readdir(path.join(root, 'slots'))).filter((name) => name.startsWith('.tmp-')), []);
  await rm(root, { recursive: true, force: true });
});

test('off Windows a refused slot rename fails at once, without a second try', async () => {
  const root = await freshRoot();
  const { id, doc } = await createSlot(root, { name: 'kept' });
  const { rename, calls } = renameRefused('EPERM', 1);
  try {
    await assert.rejects(onPlatform('linux', () => writeSlot(root, id, { ...doc, name: 'changed' })), { code: 'EPERM' });
  } finally {
    rename.mock.restore();
  }
  assert.equal(calls(), 1);
  assert.deepEqual(await readSlot(root, id), doc);
  await rm(root, { recursive: true, force: true });
});

test('readSlot rejects a non-hex or path-traversal-shaped id before touching the filesystem', async () => {
  const root = await freshRoot();
  await ensureDataDir(root);
  await assert.rejects(readSlot(root, '../../../etc/passwd'), /invalid slot id/);
  await assert.rejects(readSlot(root, 'not-hex-at-all'), /invalid slot id/);

  await rm(root, { recursive: true, force: true });
});

if (process.platform !== 'win32') {
  test('slot files and the slots directory are created with restrictive permissions (POSIX only)', async () => {
    const root = await freshRoot();
    const { id } = await createSlot(root, { meta: {} });

    const rootMode = (await stat(root)).mode & 0o777;
    const slotsMode = (await stat(path.join(root, 'slots'))).mode & 0o777;
    const slotMode = (await stat(path.join(root, 'slots', id))).mode & 0o777;

    assert.equal(rootMode, 0o700);
    assert.equal(slotsMode, 0o700);
    assert.equal(slotMode, 0o600);

    await rm(root, { recursive: true, force: true });
  });
}

// --- Advisory lock -----------------------------------------------------------

test('acquireLock succeeds, and release() lets a subsequent acquireLock succeed again', async () => {
  const root = await freshRoot();
  const first = await acquireLock(root);
  await first.release();
  const second = await acquireLock(root);
  await second.release();

  await rm(root, { recursive: true, force: true });
});

test('acquireLock rejects while a live holder still has the lock, after the timeout elapses', async () => {
  const root = await freshRoot();
  const held = await acquireLock(root);

  await assert.rejects(acquireLock(root, { timeoutMs: 200 }), /already using this profile/);

  await held.release();
  await rm(root, { recursive: true, force: true });
});

test('acquireLock reclaims a stale lock left by a dead process, without waiting for the timeout', async () => {
  const root = await freshRoot();
  await ensureDataDir(root);

  // Fabricate a lock file as if a process on this host had crashed without
  // cleaning up: a pid guaranteed not to be running, well past the
  // same-host staleness threshold.
  const DEAD_PID = 2147483647;
  await writeFile(
    path.join(root, 'lock'),
    JSON.stringify({ pid: DEAD_PID, hostname: hostname(), startedAt: Date.now() - 60_000 }),
  );

  const start = Date.now();
  const lock = await acquireLock(root, { timeoutMs: 10_000 });
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 2000, `expected the stale lock to be reclaimed quickly, took ${elapsed}ms`);
  await lock.release();

  await rm(root, { recursive: true, force: true });
});

test('acquireLock reclaims a lock from before this boot even when its pid now belongs to a live process', async () => {
  const root = await freshRoot();
  await ensureDataDir(root);

  const bootedAt = Date.now() - uptime() * 1000;
  await writeFile(
    path.join(root, 'lock'),
    JSON.stringify({ pid: process.pid, hostname: hostname(), startedAt: bootedAt - 10 * 60_000 }),
  );

  const lock = await acquireLock(root, { timeoutMs: 200 });
  await lock.release();

  await rm(root, { recursive: true, force: true });
});

test('acquireLock does not reclaim a fresh lock even if its pid check is inconclusive across hosts', async () => {
  const root = await freshRoot();
  await ensureDataDir(root);

  await writeFile(
    path.join(root, 'lock'),
    JSON.stringify({ pid: 1, hostname: 'some-other-machine', startedAt: Date.now() }),
  );

  await assert.rejects(acquireLock(root, { timeoutMs: 200 }), /already using this profile/);

  await rm(root, { recursive: true, force: true });
});

test('acquireLock does not reclaim a fresh empty lock file another process has just created', async () => {
  const root = await freshRoot();
  await ensureDataDir(root);
  await writeFile(path.join(root, 'lock'), '');

  await assert.rejects(acquireLock(root, { timeoutMs: 200 }), /already using this profile/);

  await rm(root, { recursive: true, force: true });
});

test('acquireLock reclaims an unparseable lock file once its mtime is past the same-host threshold', async () => {
  const root = await freshRoot();
  await ensureDataDir(root);
  const lockPath = path.join(root, 'lock');
  await writeFile(lockPath, '{"pid":');
  const longAgo = new Date(Date.now() - 60_000);
  await fs.utimes(lockPath, longAgo, longAgo);

  const lock = await acquireLock(root, { timeoutMs: 200 });
  await lock.release();

  await rm(root, { recursive: true, force: true });
});

test('defaultDataDir follows XDG_DATA_HOME, else ~/.local/share', () => {
  const saved = process.env.XDG_DATA_HOME;
  try {
    process.env.XDG_DATA_HOME = path.join(tmpdir(), 'xdg-home');
    assert.equal(defaultDataDir(), path.join(tmpdir(), 'xdg-home', 'phoenician'));
    delete process.env.XDG_DATA_HOME;
    assert.equal(defaultDataDir(), path.join(homedir(), '.local', 'share', 'phoenician'));
  } finally {
    if (saved === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = saved;
  }
});

test('a failed write leaves no temporary file behind and the slot unchanged', async () => {
  const root = await freshRoot();
  const { id, doc } = await createSlot(root, { name: 'kept' });
  const serializesToNothing = { ...doc, toJSON: () => undefined };
  await assert.rejects(writeSlot(root, id, serializesToNothing), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.deepEqual((await readdir(path.join(root, 'slots'))).filter((name) => name.startsWith('.tmp-')), []);
  assert.deepEqual(await readSlot(root, id), doc);
  await rm(root, { recursive: true, force: true });
});
