import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { generateMediaKey, newMediaId, openMedia, sealMedia } from '../../lib/phoenician-core/js/core/media.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { CHAIN_SPECS, seedClassChains, slotAt } from '../../lib/phoenician-core/js/lib/chain.js';
import {
  DEADLINE_EXPIRED, DEADLINE_KEY, DEADLINE_NOT_NOW, deadlinePassed,
} from '../../lib/phoenician-core/js/lib/deadline.js';
import { createRing, tendRing } from '../../lib/phoenician-core/js/lib/ring.js';
import { deadlineMaskKey, maskKey } from '../../lib/phoenician-core/js/lib/vault.js';
import { MIGRATED_CONTACTS } from '../../src/session/migrate.js';
import { linuxDeviceKeys } from '../../src/session/deviceKeys.js';
import { createRoomProfiles } from '../../src/session/roomProfiles.js';
import { DB_HALVES, createRoomStore } from '../../src/session/roomStore.js';
import { createRoomUnlock } from '../../src/session/roomUnlock.js';
import { OLD_RING_FILES, OLD_SLOTS_DIR as OLD_SLOTS, oldDatabaseNames, oldNamesOf } from '../../src/session/migrate.js';
import { simplexLikeDriver, toxLikeDriver } from '../helpers.mjs';
import { FakeDisk, Stop, fakeRoomFiles } from './roomFakeFs.mjs';
import { fakeAndroidKeys, fakeKeystoreBridge, recordingFiles, recordingKeys } from './roomKeys.mjs';
import { seeded } from './roomDriver.mjs';
import { manualTimers } from './roomSessionWorld.mjs';
import { workSummary } from './roomUnlockBranches.mjs';
import { CONTACT_FORMAT } from '../../lib/phoenician-core/js/core/contact.js';
import { CLOCK, TEST_KDF, UNLOCK_LAYOUT } from './roomUnlockWorld.mjs';

export const X = '0123456789abcdef';
export const OLD_CELL_BYTES = 512;
export const NORMAL = '6161';
export const DURESS = '6262';
export const FAKE_CONTACT_SLOTS = 2;
export const MODES = Object.freeze(['lost', 'landed', 'torn']);
export const OLD_DATABASES = Object.freeze({
  [`db/${X}_chat.db`]: 64,
  [`db/${X}_chat.db-wal`]: 24,
  [`db/${X}-tor_agent.db`]: 8,
});
const IMAGE = new TextEncoder().encode('an old image');
const VAULT = new TextEncoder().encode('an old vault file');
const PNG = 'image/png';

function writeDurable(disk, path, bytes) {
  disk.create(path, { exclusive: false });
  disk.write(path, 0, bytes);
  disk.fdatasync(path);
}

function mkdirs(disk, ...dirs) {
  for (const dir of dirs) if (!disk.exists(dir)) disk.mkdir(dir);
}

export const deadlineKeyOf = (cls, slot) => new Uint8Array(createHash('sha256').update(`deadline ${cls} ${slot}`).digest());

export function fakeDeadlines(nowOf = () => CLOCK, gate = { notNow: () => false }) {
  const asks = [];
  return {
    asks,
    async ask(cls, slot) {
      asks.push(`${cls} ${slot}`);
      if (gate.notNow(cls, slot)) return { status: DEADLINE_NOT_NOW };
      if (deadlinePassed(cls, slot, nowOf())) return { status: DEADLINE_EXPIRED };
      return { status: DEADLINE_KEY, key: deadlineKeyOf(cls, slot) };
    },
    effective: async () => nowOf(),
    tend: async () => {},
  };
}

function held() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

const V6_PUBLIC_KEY = Object.freeze({ kty: 'EC', crv: 'P-384', x: 'x', y: 'y' });

export const CAPPED_REPLAY = 400;

async function cappedContact(n, ring) {
  const root = (label) => new Uint8Array(createHash('sha256').update(`${label} ${n}`).digest());
  return {
    id: `c${n}`, name: `contact ${n}`.padEnd(64, '.'), createdAt: CLOCK, myPublicKey: V6_PUBLIC_KEY, myKemSeed: 'seed', myKemPublicKey: 'kem', myKemKeyHash: 'kem hash', pseudonym: `x${n}`, format: CONTACT_FORMAT,
    replayCache: Array.from({ length: CAPPED_REPLAY }, (_, i) => ({ ts: CLOCK - i, h: toBase64(root(`replay ${i}`)) })),
    fsSend: await seedClassChains(root('send'), CLOCK, ring),
    fsReceive: await seedClassChains(root('receive'), CLOCK, ring),
  };
}

export async function fullOld(old, { contacts = MIGRATED_CONTACTS } = {}) {
  const ring = tendRing(createRing(), CLOCK).ring;
  const list = [];
  for (let n = 0; n < contacts; n += 1) list.push(await cappedContact(n, ring));
  const image = old.history.messages[0].i;
  const cls = 'h';
  const s = slotAt(CLOCK, CHAIN_SPECS[cls]);
  const nonce = new Uint8Array(16).fill(4);
  const masked = await maskKey(ring, cls, s, nonce, new Uint8Array(Buffer.from(image.k, 'base64')));
  const maskedImage = {
    ...image, k: toBase64(masked), n: toBase64(nonce), c: cls, s, e: CLOCK + 86_400,
  };
  return {
    ring,
    old: { ...old, contacts: list, history: { v: 1, messages: [{ ...old.history.messages[0], i: maskedImage }] } },
  };
}

export function placeOldSlot(disk, name) {
  if (!disk.exists(OLD_SLOTS)) mkdirs(disk, OLD_SLOTS);
  writeDurable(disk, `${OLD_SLOTS}/${name}`, new TextEncoder().encode('{"old":"slot"}'));
  disk.dirsync(OLD_SLOTS);
}

export function placeOldRing(disk, ring) {
  writeDurable(disk, OLD_RING_FILES.at(-1), new TextEncoder().encode(JSON.stringify(ring)));
  disk.dirsync('');
}

export const OLD_ENVELOPE_ALIAS = 'history-00112233445566ff';
export const OLD_RING_ALIAS = 'ringkey-8899aabbccddeeff';

export function oldEnvelopeBlob(alias = OLD_ENVELOPE_ALIAS) {
  const blob = new Uint8Array(84).fill(5);
  blob.set(new TextEncoder().encode(alias), 0);
  return blob;
}

export function oldKeystore(disk, seed) {
  const shared = new Map([[OLD_ENVELOPE_ALIAS, new Uint8Array(32)], [OLD_RING_ALIAS, new Uint8Array(32)], ['history-aaaaaaaaaaaaaaaa', new Uint8Array(32)]]);
  return fakeKeystoreBridge(disk, { seed: `${seed} keystore`, device: [['pin-binding', { key: new Uint8Array(32).fill(9) }]], shared });
}

export async function oldDisk(seed = 'migrate fake', { android = false } = {}) {
  const random = seeded(`${seed} old`);
  const disk = new FakeDisk();
  mkdirs(disk, 'slots', 'media', 'vault', 'db');
  const slot = android ? { old: 'slot', envelope: { blob: toBase64(oldEnvelopeBlob()) } } : { old: 'slot' };
  writeDurable(disk, `slots/${X}`, new TextEncoder().encode(JSON.stringify(slot)));
  const imageKey = generateMediaKey();
  const vaultKey = generateMediaKey();
  const imageBlob = await sealMedia(imageKey, { mime: PNG, bytes: IMAGE });
  const vaultBlob = await sealMedia(vaultKey, { mime: PNG, bytes: VAULT });
  const media = random(32 * OLD_CELL_BYTES);
  media.set(imageBlob, 0);
  const vault = random(32 * OLD_CELL_BYTES);
  vault.set(vaultBlob, OLD_CELL_BYTES);
  writeDurable(disk, `media/${X}`, media);
  writeDurable(disk, `vault/${X}`, vault);
  const databases = {};
  for (const [path, size] of Object.entries(OLD_DATABASES)) {
    databases[path] = random(size);
    writeDurable(disk, path, databases[path]);
  }
  for (const name of OLD_RING_FILES) writeDurable(disk, name, new TextEncoder().encode('{}'));
  for (const dir of ['', 'slots', 'media', 'vault', 'db']) disk.dirsync(dir);
  const imageId = newMediaId();
  const vaultId = newMediaId();
  const old = {
    identities: [],
    history: {
      v: 1,
      messages: [{
        c: 'c0', d: 'in', i: { id: imageId, mime: PNG, b: IMAGE.length, w: 1, h: 1, k: toBase64(imageKey), cell: 0, z: imageBlob.length }, at: CLOCK,
      }],
    },
    groups: [],
    vault: {
      v: 1, files: [{ id: vaultId, mime: PNG, b: VAULT.length, w: 1, h: 1, k: toBase64(vaultKey), cell: 1, z: vaultBlob.length, at: CLOCK }], devices: [],
    },
    contacts: [],
    name: 'old',
    historyKey: random(32),
    hasDuress: true,
    restore: { old: true, salt: '00'.repeat(16), kdf: null, hash: random(32) },
  };
  disk.opCount = 0;
  disk.trace = [];
  return {
    disk, old, databases, vaultId, keystore: android ? oldKeystore(disk, seed) : null,
  };
}

export class MigrateWorld {
  constructor(disk, {
    seed = 'migrate', createStore = createRoomStore, createUnlock = createRoomUnlock, createProfiles = createRoomProfiles,
    contacts = FAKE_CONTACT_SLOTS, ring = null, wrapFiles = (files) => files, now = CLOCK, deadlinesOf = null, keystore = null,
  } = {}) {
    this.disk = disk;
    this.keystore = keystore;
    this.deadlinesOf = deadlinesOf;
    this.now = now;
    this.gate = { notNow: () => false };
    this.createProfiles = createProfiles;
    this.wrapFiles = wrapFiles;
    this.ring = ring;
    this.contacts = contacts;
    this.seed = seed;
    this.createStore = createStore;
    this.createUnlock = createUnlock;
    this.log = null;
    this.work = null;
    this.processes = 0;
    this.newProcess();
  }

  newProcess() {
    this.processes += 1;
    const tag = `${this.seed} p${this.processes}`;
    this.files = recordingFiles(this.wrapFiles(fakeRoomFiles(this.disk)), () => this.log);
    const keys = this.keystore ? fakeAndroidKeys(this.disk, { bridge: this.keystore })
      : linuxDeviceKeys({ machineId: async () => 'ef'.repeat(16), clockNs: () => 1n });
    this.keys = recordingKeys(keys, () => this.log);
    this.deadlines = this.deadlinesOf ? this.deadlinesOf(this) : fakeDeadlines(() => this.now, this.gate);
    this.ringHeld = held();
    const ringHeld = this.ringHeld;
    this.profiles = this.createProfiles({
      oldRing: async () => {
        await ringHeld.promise;
        return this.disk.exists(OLD_RING_FILES.at(-1)) ? this.ring : null;
      },
      deadlines: this.deadlines,
      files: this.files,
      keys: this.keys,
      bootId: async () => this.disk.bootId(),
      layout: UNLOCK_LAYOUT,
      minFree: 0,
      drivers: [toxLikeDriver(), simplexLikeDriver()],
      halves: DB_HALVES,
      kdf: TEST_KDF,
      clock: () => this.now,
      random: seeded(`${tag} unlock`),
      storeRandom: seeded(`${tag} store`),
      sessionRandom: seeded(`${tag} session`),
      timers: manualTimers(),
      oldCellBytes: OLD_CELL_BYTES,
      migratedContacts: this.contacts,
      count: (kind) => this.work?.push(kind),
      createStore: this.createStore,
      createUnlock: this.createUnlock,
    });
    return this.profiles;
  }

  releaseRing() {
    this.ringHeld.release();
  }

  migrate(pin, old, duress) {
    return this.profiles.migrate({
      pin, id: X, duress, old: duress ? { restore: old.restore } : old, ring: this.ring,
    });
  }

  async traced(run) {
    this.log = [];
    try {
      await run(this);
      return this.log;
    } finally {
      this.log = null;
    }
  }
}

export function durableBytes(disk, path) {
  const ino = disk.resolve(disk.durable, path);
  return ino == null ? null : disk.durable.inodes.get(ino).data;
}

const sameBytes = (a, b) => a !== null && b !== null && a.length === b.length && a.every((v, i) => v === b[i]);

export function treeFiles(disk, prefix) {
  return disk.listing().filter((e) => e.type === 'file' && e.path.startsWith(prefix)).map((e) => e.path);
}

export async function sessionContent(session) {
  const history = session.history.messages;
  const image = history.find((m) => m.i);
  let imageText = null;
  if (image?.i.cell !== undefined) {
    const blob = await session.imageCells.read(image.i.cell, image.i.z);
    const { fromBase64 } = await import('../../lib/phoenician-core/js/lib/bytes.js');
    const key = image.i.n === undefined ? fromBase64(image.i.k)
      : (await deadlineMaskKey((cls, slot) => session.deadlines.ask(cls, slot), image.i.c, image.i.s, fromBase64(image.i.n), fromBase64(image.i.k))).key;
    imageText = blob ? new TextDecoder().decode((await openMedia(key, blob)).bytes) : null;
  }
  const files = await session.vault.list();
  const vaultText = files.length ? new TextDecoder().decode((await session.vault.read(files[0].id)).bytes) : null;
  return { messages: history.length, imageText, vaultText };
}

export const NORMAL_CONTENT = Object.freeze({ messages: 1, imageText: 'an old image', vaultText: 'an old vault file' });
export const FRESH_CONTENT = Object.freeze({ messages: 0, imageText: null, vaultText: null });

export function oldNamesWhole(disk, databases) {
  const { unlinks, last } = oldNamesOf(X);
  for (const path of [...unlinks.filter((p) => !p.startsWith('db/')), last]) if (!disk.exists(path)) return `${path} is gone`;
  for (const [path, bytes] of Object.entries(databases)) if (!sameBytes(durableBytes(disk, path), bytes)) return `${path} changed`;
  return null;
}

export function oldNamesGone(disk) {
  const { unlinks, last } = oldNamesOf(X);
  const left = [...unlinks, last].filter((p) => disk.exists(p));
  return left.length ? `old names left: ${left.join(', ')}` : null;
}

export function databaseHolders(disk, databases) {
  const out = {};
  for (const [path, bytes] of Object.entries(databases)) {
    out[path] = treeFiles(disk, `db/${X}/`).filter((p) => sameBytes(durableBytes(disk, p), bytes));
  }
  return out;
}

export function liveNameOf(oldPath) {
  const entry = oldDatabaseNames(X).find((n) => n.path === oldPath);
  return `${entry.half}/${entry.name}`;
}

export function oldAliasesLeft(keystore) {
  return keystore ? [OLD_ENVELOPE_ALIAS, OLD_RING_ALIAS].filter((name) => keystore.shared.has(name)) : [];
}

export async function judgeAfterStop(disk, {
  pin, duress, old, databases, keystore = null, wrapFiles,
}) {
  const w = new MigrateWorld(disk, { seed: 'judge', keystore, ...(wrapFiles ? { wrapFiles } : {}) });
  const started = await w.profiles.start();
  if (started.screen !== 'ready') return `start ${started.screen}`;
  if (disk.exists('rooms') && disk.list('rooms').some((n) => n.endsWith('.tmp'))) return 'a .tmp survived the start';
  const roomMade = disk.exists(`rooms/${X}`);
  let session;
  if (roomMade) {
    const gone = oldNamesGone(disk);
    if (gone) return `after the rename the start left ${gone}`;
    if (disk.exists(OLD_RING_FILES.at(-1))) return 'the old ring outlived the last old profile';
    const left = oldAliasesLeft(keystore);
    if (left.length) return `old aliases left after the start: ${left.join(', ')}`;
    const opened = await w.profiles.attempt(pin, { restore: old.restore });
    if (!opened.session) return `the migrated room did not open: ${opened.screen}`;
    session = opened.session;
  } else {
    const whole = oldNamesWhole(disk, databases);
    if (whole) return `before the rename: ${whole}`;
    if (disk.exists(`db/${X}`)) return 'the links outlived their .tmp';
    try {
      session = await w.migrate(pin, old, duress);
    } catch (err) {
      return `migration again failed: ${err.message}`;
    }
  }
  const content = await sessionContent(session);
  const want = duress ? FRESH_CONTENT : NORMAL_CONTENT;
  if (JSON.stringify(content) !== JSON.stringify(want)) return `content ${JSON.stringify(content)}`;
  const holders = databaseHolders(disk, databases);
  for (const [path, held] of Object.entries(holders)) {
    if (duress && held.length > 0) return `${path} still held after a duress migration: ${held.join(', ')}`;
    if (!duress && !held.some((p) => p.endsWith(liveNameOf(path)))) return `${path} lost from the live set`;
  }
  await session.lock();
  return null;
}

const linksOf = (copies) => (copies ? { wrapFiles: refusingLinks() } : {});

export async function migrationOps({
  duress, createStore, createUnlock, android = false, copies = false,
}) {
  const made = await oldDisk(undefined, { android });
  const w = new MigrateWorld(made.disk, {
    createStore, createUnlock, keystore: made.keystore, ...linksOf(copies),
  });
  const session = await w.migrate(duress ? DURESS : NORMAL, made.old, duress);
  await session.lock();
  return made.disk.opCount;
}

export async function stopAndJudge({
  at, mode, duress, createStore, createUnlock, seed = 0, android = false, copies = false,
}) {
  const made = await oldDisk(undefined, { android });
  const w = new MigrateWorld(made.disk, {
    createStore, createUnlock, keystore: made.keystore, ...linksOf(copies),
  });
  made.disk.control = { stopAt: at };
  const pin = duress ? DURESS : NORMAL;
  try {
    const session = await w.migrate(pin, made.old, duress);
    await session.lock();
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
  }
  made.disk.control = null;
  made.disk.crash(mode, seed);
  return judgeAfterStop(made.disk, {
    pin, duress, old: made.old, databases: made.databases, keystore: made.keystore, ...linksOf(copies),
  });
}

export async function crashSweep({
  duress, step = 1, modes = MODES, createStore, createUnlock, android = false,
}) {
  const total = await migrationOps({
    duress, createStore, createUnlock, android,
  });
  const failures = [];
  for (let at = 0; at < total; at += step) {
    for (const mode of modes) {
      const verdict = await stopAndJudge({
        at, mode, duress, createStore, createUnlock, seed: at, android,
      });
      if (verdict) failures.push(`op ${at} ${mode}: ${verdict}`);
    }
  }
  return { total, failures };
}

export function assertSweep({ total, failures }) {
  assert.ok(total > 50, `only ${total} operations`);
  assert.deepEqual(failures, []);
}

const LIVE_ENTRY = new RegExp(`^db/${X}/[ab]/(direct|tor)/(.+)$`);
const SET_PART = new RegExp(`(db/${X}/)[ab]/`, 'g');

export function listedUnlinks(log) {
  return log.filter(([op, p]) => op === 'unlink' && LIVE_ENTRY.test(p) && !p.endsWith('/.v1-touch'));
}

export function withoutListedUnlinks(log) {
  const listed = new Set(listedUnlinks(log));
  return log.filter((entry) => !listed.has(entry))
    .map((entry) => entry.map((part) => (typeof part === 'string' ? part.replaceAll(SET_PART, '$1S/') : part)));
}

export async function branchLogs({
  createStore, createUnlock, android = false, wrapFiles,
} = {}) {
  const logs = {};
  for (const duress of [false, true]) {
    const made = await oldDisk(undefined, { android });
    const w = new MigrateWorld(made.disk, {
      createStore, createUnlock, keystore: made.keystore, ...(wrapFiles ? { wrapFiles } : {}),
    });
    let session;
    logs[duress ? 'duress' : 'normal'] = await w.traced(async () => {
      session = await w.migrate(duress ? DURESS : NORMAL, made.old, duress);
    });
    await session.lock();
  }
  return logs;
}

const SET_ENTRY = new RegExp(`^db/${X}/S/(direct|tor)(/(?!\\.v1-touch$).+)?$`);
const isSetRead = ([op, p]) => ['openFile', 'stat', 'read', 'close', 'list'].includes(op) && SET_ENTRY.test(p);
const liveSetOf = (log) => log.find(([op]) => op === 'link')?.[2]?.split('/')[2];

export async function checkMigrateParity(variant = {}) {
  const logs = await branchLogs(variant);
  assert.ok(logs.normal.length > 200);
  const [normal, duress] = [logs.normal, logs.duress].map(withoutListedUnlinks);
  if (liveSetOf(logs.normal) === liveSetOf(logs.duress)) {
    assert.deepEqual(duress, normal, 'duress and normal');
  } else {
    assert.deepEqual(duress.filter((e) => !isSetRead(e)), normal.filter((e) => !isSetRead(e)), 'duress and normal');
    const setReads = (log) => log.filter(isSetRead).map((e) => JSON.stringify(e)).sort();
    assert.deepEqual(setReads(duress), setReads(normal), 'the reads of the set files');
  }
  return logs;
}

export async function firstOpAt(match, { android = false, ...variant } = {}) {
  const made = await oldDisk(undefined, { android });
  const w = new MigrateWorld(made.disk, { ...variant, keystore: made.keystore });
  const session = await w.migrate(NORMAL, made.old, false);
  await session.lock();
  const found = made.disk.trace.find((entry) => match(entry));
  assert.ok(found, 'no such operation');
  return found.at;
}

export async function checkStopAfter(match, variant = {}, { branches = [false], modes = ['landed', 'lost'] } = {}) {
  const at = await firstOpAt(match, variant);
  for (const duress of branches) {
    for (const mode of modes) {
      const verdict = await stopAndJudge({ at: at + 1, mode, duress, ...variant });
      assert.equal(verdict, null, `stop after op ${at} (${mode}${duress ? ', duress' : ''})`);
    }
  }
}

export const isDatabaseMove = ({ op, path }) => (op === 'link' || op === 'rename') && path.startsWith(`db/${X}_`);
export const isSlotUnlink = ({ op, path }) => op === 'unlink' && path === `slots/${X}`;

export const WORK_SEEDS = Object.freeze(['s1', 's2', 's3', 's4']);

export async function branchWork(seed, variant = {}, { full = false } = {}) {
  const out = {};
  for (const duress of [false, true]) {
    const made = await oldDisk();
    const contacts = full === true ? MIGRATED_CONTACTS : FAKE_CONTACT_SLOTS;
    const extra = full ? await fullOld(made.old, { contacts: full === true ? MIGRATED_CONTACTS : full }) : { old: made.old, ring: null };
    if (extra.ring) placeOldRing(made.disk, extra.ring);
    const w = new MigrateWorld(made.disk, {
      seed, ...variant, ring: extra.ring, contacts,
    });
    w.work = [];
    let session;
    const log = await w.traced(async () => {
      session = await w.migrate(duress ? DURESS : NORMAL, extra.old, duress);
    });
    const work = w.work;
    w.work = null;
    out[duress ? 'duress' : 'normal'] = {
      work, liveSet: log.find(([op]) => op === 'link')?.[2]?.split('/')[2], log, asks: [...w.deadlines.asks],
      contacts: (await session.store.getContacts()).length, content: await sessionContent(session),
    };
    await session.lock();
  }
  return out;
}

export async function checkMigrateWork(seeds = WORK_SEEDS, variant = {}, options = {}) {
  const liveSets = [];
  for (const seed of seeds) {
    const { normal, duress } = await branchWork(seed, variant, options);
    liveSets.push([normal.liveSet, duress.liveSet]);
    assert.ok(normal.work.length > 1000, seed);
    assert.deepEqual(workSummary(duress.work), workSummary(normal.work), `core work, seed ${seed}`);
  }
  return liveSets;
}

export async function migrationTrace({ android = false, ...variant } = {}) {
  const made = await oldDisk(undefined, { android });
  const w = new MigrateWorld(made.disk, { ...variant, keystore: made.keystore });
  const session = await w.migrate(NORMAL, made.old, false);
  await session.lock();
  return made.disk.trace;
}

const indexOf = (trace, op, path) => trace.findIndex((e) => e.op === op && e.path === path);
const lastIndexOf = (trace, match) => trace.reduce((at, e, i) => (match(e) ? i : at), -1);

export async function checkRingOrder(variant = {}) {
  const trace = await migrationTrace(variant);
  const journal = indexOf(trace, 'unlink', OLD_RING_FILES[0]);
  const ring = indexOf(trace, 'unlink', OLD_RING_FILES.at(-1));
  const sync = trace.findIndex((e, i) => i > ring && e.op === 'syncDir' && e.path === '');
  assert.ok(journal >= 0 && ring > journal, `ring.json unlinked at ${ring}, the journal at ${journal}`);
  assert.ok(sync > ring, 'the directory is synced after ring.json');
}

export async function checkStepFiveOrder(variant = {}) {
  const trace = await migrationTrace(variant);
  const slot = indexOf(trace, 'unlink', `slots/${X}`);
  const lastOld = lastIndexOf(trace, (e) => e.op === 'unlink' && oldNamesOf(X).unlinks.includes(e.path));
  for (const dir of oldNamesOf(X).syncs) {
    const at = trace.findIndex((e, i) => i > lastOld && e.op === 'syncDir' && e.path === dir);
    assert.ok(at > lastOld && at < slot, `${dir} synced at ${at}, the slot unlinked at ${slot}`);
  }
}

export async function checkLinkSyncs(variant = {}) {
  const trace = await migrationTrace(variant);
  const lastLink = lastIndexOf(trace, (e) => e.op === 'link');
  const rename = trace.findIndex((e) => e.op === 'rename' && e.path.startsWith('rooms/') && e.path.endsWith(`-> rooms/${X}`));
  const set = trace[lastLink].path.split(' -> ')[1].split('/')[2];
  for (const half of DB_HALVES) {
    const at = trace.findIndex((e, i) => i > lastLink && e.op === 'syncDir' && e.path === `db/${X}/${set}/${half}`);
    assert.ok(at > lastLink && at < rename, `db/${X}/${set}/${half} synced at ${at}, the rename at ${rename}`);
  }
}

export function failingUnlinkOnce(path) {
  let failed = false;
  return (files) => ({
    ...files,
    async unlink(p) {
      if (!failed && p === path) {
        failed = true;
        throw Object.assign(new Error('injected unlink failure'), { code: 'EIO' });
      }
      return files.unlink(p);
    },
  });
}

export async function checkStrictStart(variant = {}) {
  const made = await oldDisk();
  const at = await firstOpAt(({ op, path }) => op === 'rename' && path.endsWith(`-> rooms/${X}`));
  const w = new MigrateWorld(made.disk, variant);
  made.disk.control = { stopAt: at + 1 };
  await assert.rejects(w.migrate(NORMAL, made.old, false), Stop);
  made.disk.control = null;
  made.disk.crash('landed');
  const failing = new MigrateWorld(made.disk, { ...variant, wrapFiles: failingUnlinkOnce(`media/${X}`) });
  assert.notEqual((await failing.profiles.start()).screen, 'ready', 'a start that could not finish the old names');
  assert.ok(made.disk.exists(`slots/${X}`));
  const next = new MigrateWorld(made.disk, variant);
  assert.equal((await next.profiles.start()).screen, 'ready');
  assert.equal(oldNamesGone(made.disk), null);
}

const isKeyOp = (name) => (e) => e.op.startsWith('keys:') && e.path === name;

export async function checkOldAliasOrder(variant = {}) {
  const trace = await migrationTrace({ ...variant, android: true });
  const rename = trace.findIndex((e) => e.op === 'rename' && e.path.endsWith(`-> rooms/${X}`));
  const lastOld = lastIndexOf(trace, (e) => e.op === 'unlink' && oldNamesOf(X).unlinks.includes(e.path));
  const alias = trace.findIndex((e, i) => i > rename && isKeyOp('history.delete')(e));
  const slot = indexOf(trace, 'unlink', `slots/${X}`);
  const firstSync = trace.findIndex((e, i) => i > lastOld && e.op === 'syncDir' && oldNamesOf(X).syncs.includes(e.path));
  assert.ok(alias > lastOld, `alias deleted at ${alias}, the last old name unlinked at ${lastOld}`);
  assert.ok(alias < firstSync && alias < slot, `alias deleted at ${alias}, the old directories synced from ${firstSync}, the slot unlinked at ${slot}`);
}

export async function checkRingAliasOrder(variant = {}) {
  const trace = await migrationTrace({ ...variant, android: true });
  const aliases = trace.findIndex(isKeyOp('ring.delete'));
  const journal = indexOf(trace, 'unlink', OLD_RING_FILES[0]);
  const ring = indexOf(trace, 'unlink', OLD_RING_FILES.at(-1));
  assert.ok(aliases >= 0 && aliases < journal && journal < ring, `ring aliases at ${aliases}, journal ${journal}, ring.json ${ring}`);
}

export const refusingLinks = (code = 'EPERM') => (files) => ({
  ...files,
  async link() {
    throw Object.assign(new Error('link refused'), { code });
  },
});

export async function checkCopiesSynced(variant = {}) {
  const trace = await migrationTrace({ ...variant, wrapFiles: refusingLinks() });
  const rename = trace.findIndex((e) => e.op === 'rename' && e.path.endsWith(`-> rooms/${X}`));
  const copies = trace.filter((e) => e.op === 'create' && e.path.startsWith(`db/${X}/`) && !e.path.endsWith('.v1-touch'));
  assert.ok(copies.length >= Object.keys(OLD_DATABASES).length, `${copies.length} copies`);
  for (const copy of copies.filter((e) => e.at < trace[rename].at)) {
    const synced = trace.findIndex((e) => e.op === 'sync' && e.path === copy.path && e.at > copy.at);
    assert.ok(synced >= 0 && synced < rename, `${copy.path} synced at ${synced}, the room renamed at ${rename}`);
  }
}
