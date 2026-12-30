import test from 'node:test';
import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { createHash } from 'node:crypto';
import {
  DEFAULT_KDF, KDF_FLOOR, deriveCredential, stretchSecret, upgradeStoredHash, vaultKeyFromPin,
} from '../../lib/phoenician-core/js/lib/kdf.js';
import { argon2id } from '../../lib/phoenician-core/js/lib/vendor/argon2id.js';
import {
  argon2Matches, nativeArgon2, nodeStretch, stretchFor, stretchUnder,
} from '../../src/session/roomCrypto.js';
import { createRoomUnlock } from '../../src/session/roomUnlock.js';
import { branchWorlds, workSummary } from '../helpers/roomUnlockBranches.mjs';
import { UnlockWorld } from '../helpers/roomUnlockWorld.mjs';

const NO_NATIVE_ARGON2 = !(await argon2Matches(nativeArgon2))
  && `node:crypto has no working argon2 in Node ${process.version} (added in 24.7; BoringSSL has none); the fallback tests cover this host`;
const PROBE_CALL = Object.freeze({ algorithm: 'argon2id', memory: 8, passes: 1, parallelism: 1, tagLength: 32 });
const BRANCHES = ['sole', 'real', 'duress'];
const RFC9106_ARGON2ID = Object.freeze({
  message: new Uint8Array(32).fill(0x01),
  nonce: new Uint8Array(16).fill(0x02),
  secret: new Uint8Array(8).fill(0x03),
  associatedData: new Uint8Array(12).fill(0x04),
  memory: 32,
  passes: 3,
  parallelism: 4,
  tagLength: 32,
  tag: '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659',
});
const KDF_AT_FLOOR = Object.freeze({ ...DEFAULT_KDF, m: KDF_FLOOR.m, t: KDF_FLOOR.t });
const RFC_PARAMS_KDF = Object.freeze({
  ...DEFAULT_KDF, m: RFC9106_ARGON2ID.memory, t: RFC9106_ARGON2ID.passes, p: RFC9106_ARGON2ID.parallelism,
});

const bytes = (text, n) => new Uint8Array(createHash('sha512').update(text).digest().subarray(0, n));
const hex = (u8) => Buffer.from(u8).toString('hex');

function hashWasmArgon2(calls = []) {
  return async (algorithm, {
    message, nonce, parallelism, tagLength, memory, passes,
  }) => {
    calls.push({ algorithm, memory, passes, parallelism, tagLength });
    const tag = await argon2id({
      password: message, salt: nonce, parallelism, hashLength: tagLength, memorySize: memory, iterations: passes, outputType: 'binary',
    });
    return Buffer.from(tag);
  };
}

const unlockWith = (stretch) => (options) => createRoomUnlock({ ...options, stretchSecret: stretch });

function diskContents(disk) {
  return disk.listing().map(({ path, type, size }) => [
    path, type, size, type === 'file' ? createHash('sha256').update(disk.read(path)).digest('hex') : null,
  ]);
}

async function createdAndOpened(stretch, android) {
  const w = new UnlockWorld({ seed: 'room stretch create', android, createUnlock: unlockWith(stretch) });
  await w.unlock.start();
  await w.unlock.create({ pin: '5550', name: 'p0', id: 'p0' });
  await w.unlock.create({ pin: '1111', name: 'target', id: 'p1' });
  const { screen } = await w.unlock.attempt('1111');
  const taken = await w.unlock.create({ pin: '5550', name: 'again', id: 'p2' });
  return { screen, taken: taken.screen, disk: diskContents(w.disk) };
}

async function branchRuns(worlds, stretch) {
  const runs = {};
  for (const name of BRANCHES) {
    const [w, pin] = worlds[name];
    const replay = w.clone(`${w.seed} replay`);
    replay.createUnlock = unlockWith(stretch);
    replay.newProcess();
    await replay.unlock.start();
    let screen = null;
    const work = await replay.counted(async (x) => { screen = (await x.unlock.attempt(pin)).screen; });
    runs[name] = { screen, work: workSummary(work) };
  }
  return runs;
}

test('native Argon2id gives the RFC 9106 test vector tag', { skip: NO_NATIVE_ARGON2 }, async () => {
  const { tag, ...params } = RFC9106_ARGON2ID;
  assert.equal(hex(await nativeArgon2('argon2id', params)), tag);
});

test('native Argon2id equals hash-wasm on the RFC 9106 inputs, DEFAULT_KDF and the floor', { skip: NO_NATIVE_ARGON2 }, async () => {
  const { message, nonce } = RFC9106_ARGON2ID;
  for (const [kdf, secret, salt] of [
    [RFC_PARAMS_KDF, message, nonce],
    [DEFAULT_KDF, bytes('pin', 32), bytes('salt', 32)],
    [KDF_AT_FLOOR, bytes('pin', 32), bytes('salt', 16)],
  ]) {
    const native = await nodeStretch(secret, salt, kdf);
    assert.equal(native.constructor, Uint8Array);
    assert.equal(native.length, 32);
    assert.deepEqual(native, await stretchSecret(secret, salt, kdf), `m=${kdf.m} t=${kdf.t} p=${kdf.p}`);
  }
});

test('the injected Argon2id gets the kdf mapped to argon2id, KiB of memory, passes, lanes and a 32-byte tag', async () => {
  const calls = [];
  const stretch = stretchUnder(hashWasmArgon2(calls));
  for (const [kdf, salt] of [[DEFAULT_KDF, bytes('salt', 32)], [KDF_AT_FLOOR, bytes('salt', 16)], [RFC_PARAMS_KDF, bytes('salt', 16)]]) {
    const out = await stretch(bytes('pin', 32), salt, kdf);
    assert.equal(out.constructor, Uint8Array);
    assert.deepEqual(out, await stretchSecret(bytes('pin', 32), salt, kdf));
  }
  assert.deepEqual(calls, [
    PROBE_CALL,
    { algorithm: 'argon2id', memory: DEFAULT_KDF.m, passes: DEFAULT_KDF.t, parallelism: DEFAULT_KDF.p, tagLength: 32 },
    { algorithm: 'argon2id', memory: KDF_FLOOR.m, passes: KDF_FLOOR.t, parallelism: DEFAULT_KDF.p, tagLength: 32 },
    { algorithm: 'argon2id', memory: 32, passes: 3, parallelism: 4, tagLength: 32 },
  ]);
});

test('a null kdf stays on core PBKDF2 and an unsupported kdf is refused before Argon2id runs', async () => {
  const calls = [];
  const stretch = stretchUnder(hashWasmArgon2(calls));
  assert.deepEqual(await stretch(bytes('pin', 4), bytes('salt', 16), null), await stretchSecret(bytes('pin', 4), bytes('salt', 16), null));
  await assert.rejects(stretch(bytes('pin', 4), bytes('salt', 16), { ...DEFAULT_KDF, v: 16 }), { code: 'KDF_UNSUPPORTED' });
  await assert.rejects(stretch(bytes('pin', 4), bytes('salt', 16), { ...DEFAULT_KDF, alg: 'argon2i' }), { code: 'KDF_UNSUPPORTED' });
  assert.deepEqual(calls, []);
});

test('without node:crypto argon2 the stretch is core stretchSecret', () => {
  assert.equal(stretchUnder(null), stretchSecret);
  assert.equal(stretchUnder({}), stretchSecret);
  assert.equal(nodeStretch === stretchSecret, typeof nodeCrypto.argon2 !== 'function');
});

function unsupportedArgon2(calls) {
  return async (algorithm, { memory, passes, parallelism, tagLength }) => {
    calls.push({ algorithm, memory, passes, parallelism, tagLength });
    throw Object.assign(new Error('Argon2 is not supported'), { code: 'ERR_CRYPTO_ARGON2_NOT_SUPPORTED' });
  };
}

function wrongArgon2(calls) {
  const right = hashWasmArgon2(calls);
  return async (...args) => {
    const tag = await right(...args);
    tag[0] ^= 1;
    return tag;
  };
}

test('the probe accepts a matching Argon2id and refuses a missing, throwing or wrong one', async () => {
  assert.equal(await argon2Matches(hashWasmArgon2()), true);
  assert.equal(await argon2Matches(null), false);
  assert.equal(await argon2Matches(unsupportedArgon2([])), false);
  assert.equal(await argon2Matches(wrongArgon2([])), false);
  assert.equal(await argon2Matches(async () => 'not bytes'), false);
});

for (const [name, fake] of [['throws ERR_CRYPTO_ARGON2_NOT_SUPPORTED', unsupportedArgon2], ['returns wrong bytes', wrongArgon2]]) {
  test(`a native Argon2id that ${name} is probed once and every derivation falls back to core with the same files and tallies`, async () => {
    for (const android of [false, true]) {
      const calls = [];
      const stretch = stretchUnder(fake(calls));
      assert.deepEqual(await createdAndOpened(stretch, android), await createdAndOpened(stretchSecret, android));
      assert.deepEqual(calls, [PROBE_CALL]);
    }
    const calls = [];
    const worlds = await branchWorlds(1, { seed: 'room stretch probe', duressRho: 'other' });
    const runs = await branchRuns(worlds, stretchUnder(fake(calls)));
    assert.deepEqual(runs, await branchRuns(worlds, stretchSecret));
    assert.deepEqual(calls, [PROBE_CALL]);
  });
}

test('stretchFor binds the kdf and core deriveCredential, upgradeStoredHash and vaultKeyFromPin give the same results through it', async () => {
  const stretch = stretchUnder(hashWasmArgon2());
  const salt = bytes('salt', 16);
  assert.deepEqual(await stretchFor(DEFAULT_KDF, stretch)(bytes('pin', 4), salt), await stretchSecret(bytes('pin', 4), salt, DEFAULT_KDF));
  const saltHex = hex(salt);
  const viaEngine = await deriveCredential('1234', saltHex, DEFAULT_KDF, stretch);
  const viaCore = await deriveCredential('1234', saltHex, DEFAULT_KDF);
  assert.deepEqual(viaEngine, viaCore);
  const old = await deriveCredential('1234', saltHex, null, stretch);
  assert.deepEqual(old, await deriveCredential('1234', saltHex, null));
  assert.equal(await upgradeStoredHash(old.hash, saltHex, KDF_AT_FLOOR, stretch), await upgradeStoredHash(old.hash, saltHex, KDF_AT_FLOOR));
  const sealedWith = async (key) => new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, key, salt));
  assert.deepEqual(await sealedWith(await vaultKeyFromPin('1234', saltHex, stretch)), await sealedWith(await vaultKeyFromPin('1234', saltHex)));
});

for (const android of [false, true]) {
  const on = android ? 'Android' : 'Linux';
  test(`create, unlock and the taken check write the same files with core, native and injected Argon2id (${on})`, async () => {
    const core = await createdAndOpened(stretchSecret, android);
    assert.equal(core.screen, 'open');
    assert.equal(core.taken, 'taken');
    assert.deepEqual(await createdAndOpened(nodeStretch, android), core, 'node:crypto or its fallback');
    assert.deepEqual(await createdAndOpened(stretchUnder(hashWasmArgon2()), android), core, 'injected');
    assert.deepEqual(await createdAndOpened(stretchUnder(null), android), core, 'fallback');
  });
}

test('every room derivation goes through the injected stretch: one that differs from core still creates and opens', async () => {
  const kdfs = [];
  const flipped = async (secret, salt, kdf = null) => {
    kdfs.push(kdf);
    const out = await stretchSecret(secret, salt, kdf);
    out[0] ^= 1;
    return out;
  };
  const core = await createdAndOpened(stretchSecret, false);
  const other = await createdAndOpened(flipped, false);
  assert.equal(other.screen, 'open');
  assert.equal(other.taken, 'taken');
  assert.notDeepEqual(other.disk, core.disk);
  assert.ok(kdfs.length >= 4);
  assert.ok(kdfs.every((kdf) => kdf !== null));
});

test('an unlock keeps one tally on core, native, injected and fallback Argon2id', async () => {
  const worlds = await branchWorlds(1, { seed: 'room stretch', duressRho: 'other' });
  const core = await branchRuns(worlds, stretchSecret);
  for (const name of BRANCHES) assert.equal(core[name].screen, 'open', name);
  assert.deepEqual(core.sole.work, core.real.work, 'sole and real tally');
  assert.deepEqual(core.duress.work, core.real.work, 'duress and real tally');
  assert.ok(core.real.work.tally.derive > 0);
  assert.deepEqual(await branchRuns(worlds, nodeStretch), core, 'node:crypto or its fallback');
  assert.deepEqual(await branchRuns(worlds, stretchUnder(hashWasmArgon2())), core, 'injected');
  assert.deepEqual(await branchRuns(worlds, stretchUnder(null)), core, 'fallback');
});
