import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFakeDriverNetwork, FAKE_MAX_FILE_BYTES } from '../../src/driver/fake.js';
import { runDriverConformance, driverChecks } from './driver-conformance.mjs';

const MODES = Object.freeze({
  relay: { storeAndForward: false, maxTextBytes: 1372, media: 'file', handshake: 'records' },
  stored: { storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text' },
});

async function waitForEvent(network, conn, name) {
  return new Promise((resolve) => {
    conn.once(name, resolve);
    network.settle();
  });
}

function makeFakePair(mode, flaws = {}) {
  return async () => {
    const network = createFakeDriverNetwork({ ...mode, flaws });
    const { driver } = network;
    const contexts = [];
    for (const slotId of ['a', 'b']) contexts.push({ identity: await driver.mintIdentity(), dataDir: '/nowhere', slotId });
    return {
      drivers: [driver, driver],
      contexts,
      settle: () => network.settle(),
      async link(a, b) {
        if (mode.storeAndForward) {
          const { link } = await a.createInvitation();
          const bLinked = waitForEvent(network, b, 'linked');
          const aLinked = waitForEvent(network, a, 'linked');
          await b.connect(link);
          const [{ ref: bRef }, { ref: aRef }] = await Promise.all([bLinked, aLinked]);
          return { aRef, bRef };
        }
        const request = waitForEvent(network, b, 'request');
        const { ref: aRef } = await a.addById(await b.address());
        const { ref: bRef } = await b.acceptRequest((await request).request);
        return { aRef, bRef };
      },
    };
  };
}

for (const [name, mode] of Object.entries(MODES)) {
  runDriverConformance(makeFakePair(mode), { name: `fake driver (${name})` });
  runDriverConformance(makeFakePair({ ...mode, notices: true }), { name: `fake driver with notice watchers (${name})` });
}

const checkNamed = (prefix) => driverChecks.find((c) => c.name.startsWith(prefix));

for (const [name, mode] of Object.entries(MODES)) {
  test(`the suite fails a ${name} driver that accepts text to an unknown ref`, async () => {
    await assert.rejects(checkNamed('refuses text to an unknown ref').run(makeFakePair(mode, { deliverUnknownRef: true })), /Missing expected rejection/);
  });

  test(`the suite fails a ${name} driver that sends more than maxTextBytes`, async () => {
    await assert.rejects(checkNamed('accepts maxTextBytes').run(makeFakePair(mode, { ignoreMaxTextBytes: true })), /Missing expected rejection/);
  });

  test(`the suite fails a ${name} driver that emits text before reachable`, async () => {
    await assert.rejects(checkNamed('emits no text or handshake').run(makeFakePair(mode, { textBeforeReachable: true })), /text from .* before reachable/);
  });
}

test('a fresh open destroys what the identity left behind', async () => {
  const network = createFakeDriverNetwork(MODES.stored);
  const pair = await makeFakePair(MODES.stored)();
  const { driver } = network;
  const [ca, cb] = [{ ...pair.contexts[0] }, { ...pair.contexts[1] }];
  const a = driver.open({ ...ca, fresh: true });
  const b = driver.open({ ...cb, fresh: true });
  await a.start();
  await a.reconcile([]);
  await b.start();
  await b.reconcile([]);
  const { link } = await a.createInvitation();
  const linked = waitForEvent(network, b, 'linked');
  await b.connect(link);
  const { ref } = await linked;
  await network.settle();
  await b.stop();
  const kept = driver.open({ ...cb, fresh: false });
  await kept.start();
  assert.deepEqual((await kept.reconcile([{ ref, pending: null }])).ready, [ref]);
  await kept.stop();
  const wiped = driver.open({ ...cb, fresh: true });
  await wiped.start();
  assert.deepEqual((await wiped.reconcile([{ ref, pending: null }])).ready, []);
  await wiped.stop();
  await a.stop();
});

test('the fake counts maxTextBytes in UTF-8 bytes, not characters', async () => {
  const { a, b, aRef } = await linkedRelay();
  await a.sendText(aRef, '\u00e9'.repeat(1372 / 2));
  await assert.rejects(a.sendText(aRef, `${'\u00e9'.repeat(1372 / 2)}A`), /too long/);
  await assert.rejects(a.sendText(aRef, '\u{10900}'.repeat(344)), /too long/);
  await a.stop();
  await b.stop();
});

async function linkedRelay() {
  const network = createFakeDriverNetwork(MODES.relay);
  const pair = await makeFakePair(MODES.relay)();
  const { driver } = network;
  const [a, b] = pair.contexts.map((context) => driver.open({ ...context, fresh: true }));
  for (const conn of [a, b]) {
    await conn.start();
    await conn.reconcile([]);
  }
  const request = waitForEvent(network, b, 'request');
  const { ref: aRef } = await a.addById(await b.address());
  const { ref: bRef } = await b.acceptRequest((await request).request);
  await network.settle();
  return {
    network, a, b, aRef, bRef,
  };
}

async function streamed(link, bytes, control) {
  const {
    network, a, b, aRef, bRef,
  } = link;
  const reads = [];
  const read = async (position, length) => {
    reads.push(position);
    return bytes.slice(position, position + length);
  };
  const offered = waitForEvent(network, b, 'fileOffer');
  const id = new Uint8Array(32).fill(7);
  const file = await a.fileSendStream(aRef, { id, size: bytes.length, read });
  const offer = await offered;
  assert.deepEqual([offer.file, offer.size, offer.id], [file, bytes.length, id]);
  const chunks = [];
  const onChunk = (chunk) => chunks.push(chunk);
  b.on('fileChunk', onChunk);
  const done = waitForEvent(network, b, 'fileDone');
  await b.fileControl(bRef, file, 'resume', ...control);
  await done;
  b.off('fileChunk', onChunk);
  return { chunks, reads };
}

const assembled = (chunks, from) => {
  const parts = [];
  let at = from;
  for (const chunk of chunks) {
    assert.equal(chunk.position, at);
    parts.push(chunk.data);
    at += chunk.data.length;
  }
  return new Uint8Array(Buffer.concat(parts));
};

test('a streamed file larger than FAKE_MAX_FILE_BYTES arrives whole, and a resume with no position starts at 0', async () => {
  const link = await linkedRelay();
  const bytes = new Uint8Array(FAKE_MAX_FILE_BYTES + 5000).map((_, i) => (i * 31) % 251);
  await assert.rejects(link.a.fileSend(link.aRef, 'big', bytes));
  const { chunks, reads } = await streamed(link, bytes, []);
  assert.equal(reads[0], 0);
  assert.deepEqual(assembled(chunks, 0), bytes);
  await link.a.stop();
  await link.b.stop();
});

test('a streamed file resumed at a position delivers only the bytes from it', async () => {
  const link = await linkedRelay();
  const bytes = new Uint8Array(40_000).map((_, i) => (i * 17) % 253);
  const { chunks, reads } = await streamed(link, bytes, [{ position: 12_345 }]);
  assert.ok(reads.every((position) => position >= 12_345));
  assert.deepEqual(assembled(chunks, 12_345), bytes.slice(12_345));
  await link.a.stop();
  await link.b.stop();
});

test('the fake driver and the conformance suite import nothing from core', async () => {
  const files = [new URL('../../src/driver/fake.js', import.meta.url), new URL('driver-conformance.mjs', import.meta.url)];
  for (const file of files) {
    const imports = [...(await readFile(file, 'utf8')).matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    for (const specifier of imports) assert.ok(specifier.startsWith('node:') || specifier.startsWith('./'), `${file.pathname}: ${specifier}`);
  }
});
