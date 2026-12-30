import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ROOM_CRYPTO_METHODS, drawIndexedValue } from '../../lib/phoenician-core/js/lib/room.js';
import { ROOM_CRYPTO, nodeRoomCrypto } from '../../src/session/roomCrypto.js';
import { ROOM_DUMMY_BYTES, ROOM_DUMMY_LABEL, dummyDatabaseBytes } from '../../src/session/roomDatabases.js';
import { SOLE, branchWorlds, workSummary } from '../helpers/roomUnlockBranches.mjs';
import { UnlockWorld } from '../helpers/roomUnlockWorld.mjs';

const CORE_WEB_CRYPTO = null;
const BRANCHES = ['sole', 'real', 'duress'];
const bytes = (text, n) => {
  const out = new Uint8Array(n);
  const digest = createHash('sha256').update(text).digest();
  for (let i = 0; i < n; i += 1) out[i] = digest[i % 32] ^ (i >> 5);
  return out;
};

async function webCryptoDummy(D, k) {
  const key = await crypto.subtle.importKey('raw', await drawIndexedValue(D, ROOM_DUMMY_LABEL, k, 32), 'AES-CTR', false, ['encrypt']);
  const zeros = new Uint8Array(ROOM_DUMMY_BYTES);
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter: new Uint8Array(16), length: 64 }, key, zeros));
}

function diskContents(disk) {
  return disk.listing().map(({ path, type, size }) => [
    path, type, size, type === 'file' ? createHash('sha256').update(disk.read(path)).digest('hex') : null,
  ]);
}

const webCrypto = Object.freeze({
  async hmacSha256(key, data) {
    const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
  },
  async hkdfSha256(ikm, info, length) {
    const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info }, k, length * 8));
  },
  async sha256(data) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  },
  async aesGcmSeal(rawKey, plain, nonce = new Uint8Array(12)) {
    const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
    return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plain));
  },
  async aesGcmOpen(rawKey, sealed, nonce = new Uint8Array(12)) {
    const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
    try {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, sealed));
    } catch {
      return null;
    }
  },
});

function comparedBackend() {
  const calls = { total: 0, differ: [] };
  const backend = {};
  for (const name of ROOM_CRYPTO_METHODS) {
    backend[name] = async (...args) => {
      const copies = args.map((arg) => (arg instanceof Uint8Array ? arg.slice() : arg));
      const node = nodeRoomCrypto[name](...args);
      const web = await webCrypto[name](...copies);
      calls.total += 1;
      const same = node === null || web === null ? node === web : Buffer.from(node).equals(Buffer.from(web));
      if (!same) calls.differ.push(name);
      return node;
    };
  }
  return { backend: Object.freeze(backend), calls };
}

async function unlockedWith(w, pin, backend) {
  const replay = w.clone(`${w.seed} replay`);
  replay.crypto = backend;
  replay.newProcess();
  await replay.unlock.start();
  let screen = null;
  const work = await replay.counted(async (x) => { screen = (await x.unlock.attempt(pin)).screen; });
  return { screen, work: workSummary(work) };
}

async function created(crypto, android) {
  const w = new UnlockWorld({ seed: 'room crypto create', android, crypto });
  await w.unlock.start();
  await w.unlock.create({ pin: '5550', name: 'p0', id: 'p0' });
  await w.unlock.create({ pin: SOLE, name: 'target', id: 'p1' });
  const { screen } = await w.unlock.attempt(SOLE);
  return { screen, disk: diskContents(w.disk) };
}

test('the node room backend has every method core asks for and returns plain Uint8Arrays', async () => {
  assert.deepEqual(Object.keys(nodeRoomCrypto).sort(), [...ROOM_CRYPTO_METHODS].sort());
  const key = bytes('key', 32);
  const sealed = nodeRoomCrypto.aesGcmSeal(key, bytes('plain', 100), bytes('nonce', 12));
  for (const out of [
    nodeRoomCrypto.hmacSha256(key, bytes('data', 40)), nodeRoomCrypto.hkdfSha256(key, bytes('info', 9), 48),
    nodeRoomCrypto.sha256(bytes('data', 40)), sealed, nodeRoomCrypto.aesGcmOpen(key, sealed, bytes('nonce', 12)),
  ]) assert.equal(out.constructor, Uint8Array);
});

test('the node room backend matches WebCrypto byte for byte', async () => {
  const key = bytes('key', 32);
  const nonce = bytes('nonce', 12);
  const plain = bytes('plain', 1000);
  const hmacKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  assert.deepEqual(nodeRoomCrypto.hmacSha256(key, plain), new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, plain)));
  const ikm = await crypto.subtle.importKey('raw', key, 'HKDF', false, ['deriveBits']);
  for (const length of [1, 12, 32, 158, 256]) {
    const web = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: plain }, ikm, length * 8);
    assert.deepEqual(nodeRoomCrypto.hkdfSha256(key, plain, length), new Uint8Array(web));
  }
  assert.deepEqual(nodeRoomCrypto.sha256(plain), new Uint8Array(await crypto.subtle.digest('SHA-256', plain)));
  const gcm = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const webSealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, gcm, plain));
  assert.deepEqual(nodeRoomCrypto.aesGcmSeal(key, plain, nonce), webSealed);
  assert.deepEqual(nodeRoomCrypto.aesGcmOpen(key, webSealed, nonce), plain);
});

test('the node room backend opens a bad tag, a short input or a wrong key to null without throwing', () => {
  const key = bytes('key', 32);
  const nonce = bytes('nonce', 12);
  const sealed = nodeRoomCrypto.aesGcmSeal(key, bytes('plain', 64), nonce);
  const flipped = sealed.slice();
  flipped[flipped.length - 1] ^= 1;
  assert.equal(nodeRoomCrypto.aesGcmOpen(key, flipped, nonce), null);
  assert.equal(nodeRoomCrypto.aesGcmOpen(bytes('other key', 32), sealed, nonce), null);
  assert.equal(nodeRoomCrypto.aesGcmOpen(key, sealed.subarray(0, 8), nonce), null);
  assert.equal(nodeRoomCrypto.aesGcmOpen(key, new Uint8Array(0), nonce), null);
});

test('dummy database bytes are the same as the WebCrypto AES-CTR ones and draw with the node backend', async () => {
  assert.equal(ROOM_CRYPTO.crypto, nodeRoomCrypto);
  const D = bytes('dummy D', 32);
  for (const k of [0, 1, 7]) {
    const out = await dummyDatabaseBytes(D, k);
    assert.equal(out.constructor, Uint8Array);
    assert.equal(out.length, ROOM_DUMMY_BYTES);
    assert.deepEqual(out, await webCryptoDummy(D, k));
  }
});

for (const android of [false, true]) {
  const on = android ? 'Android' : 'Linux';
  test(`create and first unlock write the same room files on the node backend as on WebCrypto (${on})`, async () => {
    const web = await created(CORE_WEB_CRYPTO, android);
    const node = await created(undefined, android);
    assert.equal(node.screen, 'open');
    assert.deepEqual(node, web);
  });
}

for (const [containers, android] of [[2, false], [1, true]]) {
  const where = `${containers} container${containers > 1 ? 's' : ''}${android ? ', Android' : ''}`;
  test(`an unlock gets the WebCrypto bytes from every node backend call and keeps one tally (${where})`, async () => {
    const worlds = await branchWorlds(containers, { seed: 'room crypto', duressRho: 'other', android });
    const runs = {};
    for (const name of BRANCHES) {
      const [w, pin] = worlds[name];
      const { backend, calls } = comparedBackend();
      const compared = await unlockedWith(w, pin, backend);
      const web = await unlockedWith(w, pin, CORE_WEB_CRYPTO);
      runs[name] = await unlockedWith(w, pin, undefined);
      assert.equal(runs[name].screen, 'open', name);
      assert.ok(calls.total > 1000, `${name} calls ${calls.total}`);
      assert.deepEqual(calls.differ, [], `${name} calls that differ`);
      assert.deepEqual(compared, runs[name], `${name} compared run`);
      assert.deepEqual(web, runs[name], `${name} WebCrypto run`);
    }
    assert.ok(runs.real.work.length > 1000);
    assert.deepEqual(runs.sole.work, runs.real.work, 'sole and real tally');
    assert.deepEqual(runs.duress.work, runs.real.work, 'duress and real tally');
  });
}

function subtleSpy() {
  const subtle = globalThis.crypto.subtle;
  const names = Object.getOwnPropertyNames(Object.getPrototypeOf(subtle))
    .filter((name) => name !== 'constructor' && typeof subtle[name] === 'function');
  const calls = [];
  for (const name of names) {
    const original = subtle[name];
    subtle[name] = function spied(...args) {
      calls.push(name);
      return original.apply(this, args);
    };
  }
  return {
    calls,
    restore() {
      for (const name of names) delete subtle[name];
    },
  };
}

async function spiedOn(run) {
  const spy = subtleSpy();
  try {
    await run();
  } finally {
    spy.restore();
  }
  return spy.calls;
}

for (const android of [false, true]) {
  const on = android ? 'Android' : 'Linux';
  test(`default create, attempts, save, credentials change and taken never call WebCrypto (${on})`, async () => {
    const worlds = await branchWorlds(1, { seed: 'room crypto spy', duressRho: 'other', android });
    const screens = [];
    const calls = await spiedOn(async () => {
      const fresh = new UnlockWorld({ seed: 'room crypto spy create', android });
      await fresh.unlock.start();
      await fresh.unlock.create({ pin: '5550', name: 'p0', id: 'p0' });
      for (const name of BRANCHES) {
        const [w, pin] = worlds[name];
        w.newProcess();
        await w.unlock.start();
        const opened = await w.unlock.attempt(pin);
        screens.push(opened.screen);
        const saved = await w.unlock.save(opened.room, opened.room.state);
        screens.push(saved.screen);
        await w.unlock.change(saved.room, { currentPin: pin, duressPin: '7770' });
        screens.push((await w.unlock.taken('7771')).screen);
      }
    });
    assert.deepEqual(screens, BRANCHES.flatMap(() => ['open', 'open', 'ready']));
    assert.deepEqual(calls, []);
  });
}
