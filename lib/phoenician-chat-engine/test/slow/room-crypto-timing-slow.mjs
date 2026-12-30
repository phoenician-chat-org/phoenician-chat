// Usage: node test/slow/room-crypto-timing-slow.mjs [--rounds N] [--containers N] [--min-ratio 3] [--out file.json]
import fs from 'node:fs';
import { ROOM_CRYPTO_METHODS } from '../../lib/phoenician-core/js/lib/room.js';
import { nodeRoomCrypto } from '../../src/session/roomCrypto.js';
import { branchWorlds } from '../helpers/roomUnlockBranches.mjs';

const CORE_WEB_CRYPTO = null;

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

function parseArgs(argv) {
  const out = {
    rounds: 7, containers: 2, minRatio: 3, out: null,
  };
  for (let i = 2; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === '--rounds') out.rounds = Number(value);
    else if (flag === '--containers') out.containers = Number(value);
    else if (flag === '--min-ratio') out.minRatio = Number(value);
    else if (flag === '--out') out.out = value;
    else throw new Error(`unknown flag ${flag}`);
  }
  return out;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

async function pass(w, pin, backend, tag) {
  const replay = w.clone(`${w.seed} ${tag}`);
  replay.crypto = backend;
  replay.newProcess();
  await replay.unlock.start();
  const started = performance.now();
  const { screen } = await replay.unlock.attempt(pin);
  const ms = performance.now() - started;
  if (screen !== 'open') throw new Error(`pass ended on ${screen}`);
  return ms;
}

function recorder(calls) {
  const backend = {};
  for (const name of ROOM_CRYPTO_METHODS) {
    backend[name] = (...args) => {
      calls.push([name, args.map((arg) => (arg instanceof Uint8Array ? arg.slice() : arg))]);
      return nodeRoomCrypto[name](...args);
    };
  }
  return Object.freeze(backend);
}

async function replayed(calls, backend) {
  const started = performance.now();
  for (const [name, args] of calls) await backend[name](...args);
  return performance.now() - started;
}

const args = parseArgs(process.argv);
const worlds = await branchWorlds(args.containers, { seed: 'room crypto timing', duressRho: 'other' });
const [w, pin] = worlds.real;
const calls = [];
await pass(w, pin, recorder(calls), 'recorded');
const times = {
  passNode: [], passWeb: [], callsNode: [], callsWeb: [],
};
for (let round = 0; round < args.rounds; round += 1) {
  for (const backend of round % 2 ? ['web', 'node'] : ['node', 'web']) {
    const web = backend === 'web';
    times[web ? 'passWeb' : 'passNode'].push(await pass(w, pin, web ? CORE_WEB_CRYPTO : undefined, `round ${round}`));
    times[web ? 'callsWeb' : 'callsNode'].push(await replayed(calls, web ? webCrypto : nodeRoomCrypto));
  }
  process.stdout.write(`round ${round + 1}/${args.rounds}\n`);
}
const ms = Object.fromEntries(Object.entries(times).map(([k, v]) => [k, median(v)]));
const ratio = ms.callsWeb / ms.callsNode;
const passRatio = ms.passWeb / ms.passNode;
const report = {
  containers: args.containers, rounds: args.rounds, calls: calls.length, medianMs: ms, ratio, passRatio, minRatio: args.minRatio, times,
};
if (args.out) fs.writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${calls.length} crypto calls in one pass: node ${ms.callsNode.toFixed(0)} ms, WebCrypto ${ms.callsWeb.toFixed(0)} ms, ratio ${ratio.toFixed(2)}x\n`);
process.stdout.write(`whole pass in the test world: node ${ms.passNode.toFixed(0)} ms, WebCrypto ${ms.passWeb.toFixed(0)} ms, ratio ${passRatio.toFixed(2)}x\n`);
process.exitCode = ratio >= args.minRatio ? 0 : 1;
