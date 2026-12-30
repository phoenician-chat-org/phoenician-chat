import test from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK_MARK as MARK } from '../../lib/phoenician-core/js/lib/wire-text.js';
import { utf8Bytes } from '../../lib/phoenician-core/js/lib/bytes.js';
import { GROUP_FRAME_PREFIX } from '../../lib/phoenician-core/js/core/group.js';
import {
  MODES, makeUser, connect, pair, settle, pubOf,
} from './helpers.mjs';

const SEED = Number(process.env.PARSER_FUZZ_SEED ?? 20261120);
const RANDOM_CASES = 150;
const SAMPLED_CUTS = 60;
const MUTATIONS = 60;
const ONE_MIB = 1 << 20;
const SETTLE_CPU_BUDGET_MS = 15_000;

function makeRng(seed) {
  let s = (seed >>> 0) || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 2 ** 32;
  };
}
const rand = makeRng(SEED);
const below = (n) => Math.floor(rand() * n);
const pick = (list) => list[below(list.length)];
const randomBytes = (n) => Uint8Array.from({ length: n }, () => below(256));
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const wireRun = (n) => Array.from({ length: n }, () => pick(BASE64_ALPHABET)).join('');
const CHAR_CLASSES = [
  () => pick(BASE64_ALPHABET),
  () => String.fromCodePoint(0x10900 + below(0x16)),
  () => MARK,
  () => String.fromCharCode(0x20 + below(0x5f)),
  () => String.fromCharCode(below(0x20)),
  () => String.fromCharCode(below(0x10000)),
  () => String.fromCodePoint(0x10000 + below(0x100000)),
  () => pick(['{', '}', '[', ']', '"', ':', ',', '\\', 'g1', 'm1', 'PH4:', 'PH4P:', 'fake:', '‮', '\u0000']),
];
const randomText = (n) => Array.from({ length: n }, () => pick(CHAR_CLASSES)()).join('');

function fitBytes(text, max) {
  let out = text;
  while (utf8Bytes(out).length > max) out = Array.from(out).slice(0, -1).join('');
  return out;
}

function* cuts(length) {
  if (length <= 300) {
    for (let i = 0; i < length; i += 1) yield i;
  } else {
    for (let i = 0; i < SAMPLED_CUTS; i += 1) yield below(length);
  }
}
function* truncations(valid) {
  const units = Array.from(valid);
  for (const i of cuts(units.length)) yield units.slice(0, i).join('');
}
function* mutations(valid) {
  for (let m = 0; m < MUTATIONS; m += 1) {
    const units = Array.from(valid);
    const at = below(units.length);
    const edit = below(3);
    if (edit === 0) units[at] = pick(CHAR_CLASSES)();
    else if (edit === 1) units.splice(at, 0, pick(CHAR_CLASSES)());
    else units.splice(at, 1);
    yield units.join('');
  }
}

for (const [mode, makeNet] of Object.entries(MODES)) {
  const { maxTextBytes: maxBytes } = makeNet().driver.capabilities;

  test(`${mode}: hostile text from the network never crashes the engine or reaches the user`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, bId,
    } = await pair(t, net);
    const mal = await makeUser(t, net);
    await connect(net, alice, mal, 'invitation', { aName: 'Mal', bName: 'Alice' });
    const engines = [alice.engine, bob.engine, mal.engine];
    const runAll = () => settle(net, engines);

    await alice.engine.send(aId, 'genuine before');
    await runAll();
    const alicePub = pubOf(await alice.engine.myAddress());
    const bobPub = pubOf(await bob.engine.myAddress());
    const malPub = pubOf(await mal.engine.myAddress());
    const genuine = net.wire.filter((w) => w.kind === 'text' && w.from === alicePub).at(-1).text;
    const warningsBefore = alice.events.warning.length;
    const acksBefore = net.acks;
    let injected = 0;
    const inject = (from, text) => {
      net.inject(from, alicePub, text);
      injected += 1;
    };

    const hostileText = () => {
      switch (below(5)) {
        case 0: return fitBytes(randomText(1 + below(400)), maxBytes);
        case 1: return wireRun(1 + below(maxBytes));
        case 2: return pick([MARK, '']) + wireRun(1 + below(300)) + pick([MARK, '']);
        case 3: return fitBytes(pick([...mutations(genuine)]), maxBytes);
        default: return wireRun(ONE_MIB / 64);
      }
    };
    for (let i = 0; i < RANDOM_CASES; i += 1) inject(pick([bobPub, malPub]), hostileText());
    for (const piece of truncations(genuine)) inject(bobPub, piece);
    inject(bobPub, '');
    inject(malPub, Buffer.from(randomBytes(40)).toString('latin1'));

    const cpuBefore = process.cpuUsage();
    await runAll();
    const { user, system } = process.cpuUsage(cpuBefore);
    const cpuMs = (user + system) / 1000;
    assert.ok(cpuMs < SETTLE_CPU_BUDGET_MS, `the engine used ${cpuMs.toFixed(0)} ms of CPU to settle (seed ${SEED})`);

    assert.equal(net.acks - acksBefore, injected, `every text is acknowledged (seed ${SEED})`);
    const warnings = alice.events.warning.slice(warningsBefore);
    assert.ok(warnings.length > 0, 'hostile input is reported as warnings');
    for (const w of warnings) {
      assert.notEqual(w.code, 'INTERNAL', `a handler threw: ${w.message} (seed ${SEED})`);
      assert.equal(typeof w.code, 'string');
      assert.equal(w.text, undefined, 'warnings carry no peer text');
    }
    assert.deepEqual(alice.events.message.map((m) => m.text), [], 'nothing hostile is shown as a message');

    await alice.engine.send(aId, 'still here');
    await bob.engine.send(bId, 'me too');
    await runAll();
    assert.deepEqual(bob.events.message.map((m) => m.text), ['genuine before', 'still here']);
    assert.deepEqual(alice.events.message.map((m) => m.text), ['me too']);
    const views = await alice.engine.contacts();
    assert.deepEqual(views.map((c) => c.name).sort(), ['Bob', 'Mal']);
    assert.ok(views.every((c) => c.handshake === 'complete' && c.keyChangePending === false));
  });

  test(`${mode}: hostile sealed plaintext from a real contact never crashes the engine and is shown only as safe text`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net);
    const id64 = () => Buffer.from(randomBytes(16)).toString('base64');
    const groupish = () => {
      const id = id64();
      const kind = pick(['invite', 'accept', 'propose', 'members', 'msg', 'leave', 'sync', 'link', randomText(4)]);
      const fields = {
        k: kind, g: id, h: randomText(below(40)), p: pick(['owner-contacts', 'member-proposals', randomText(5)]), r: below(5), y: id, n: below(3), t: randomText(below(40)), a: randomText(below(60)), i: id, m: Array.from({ length: below(10) }, () => ({ i: id64(), d: randomText(below(20)), a: randomText(below(10)) })),
      };
      for (const key of Object.keys(fields)) if (below(4) === 0) delete fields[key];
      return `${GROUP_FRAME_PREFIX}${JSON.stringify(fields)}`;
    };
    const texts = Array.from({ length: 80 }, () => pick([
      () => groupish(),
      () => `${GROUP_FRAME_PREFIX}${randomText(below(200))}`,
      () => `m1${JSON.stringify({
        t: pick(['a', 'g', 'p', 'x']), id: randomText(8), mime: 'image/png', bytes: below(999999), w: below(5000), h: below(5000), i: below(9), n: below(9), data: randomText(below(50)),
      })}`,
      () => fitBytes(randomText(1 + below(300)), 3000) || 'x',
    ])());
    for (const text of texts) await bob.engine.send(bId, text);
    await run();

    for (const w of alice.events.warning) assert.notEqual(w.code, 'INTERNAL', `a handler threw: ${w.message} (seed ${SEED})`);
    for (const m of alice.events.message) {
      assert.equal(typeof m.text, 'string');
      assert.ok(!/[\u0000-\u0008\u000b-\u001f‪-‮]/.test(m.text), 'shown text has no control or bidi characters');
    }
    await alice.engine.send(aId, 'still here');
    await run();
    assert.equal(bob.events.message.at(-1).text, 'still here');
  });
}
