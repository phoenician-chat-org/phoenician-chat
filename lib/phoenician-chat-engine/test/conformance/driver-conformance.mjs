import test from 'node:test';
import assert from 'node:assert/strict';

export const CAPABILITY_NAMES = Object.freeze([
  'presence', 'history', 'retention', 'addById', 'invite', 'address', 'images', 'reactions',
  'storeAndForward', 'maxTextBytes', 'reassemblyTimeoutMs', 'outboxRetryMs', 'media', 'groupIntroduction', 'handshake',
]);
export const OPTIONAL_CAPABILITY_NAMES = Object.freeze(['fileStream']);
export const STREAM_ID_BYTES = 32;
export const BOOLEAN_CAPABILITIES = Object.freeze([
  'presence', 'history', 'retention', 'addById', 'invite', 'address', 'images', 'reactions', 'storeAndForward',
]);
export const PEER_EVENTS = Object.freeze([
  'request', 'linked', 'reachable', 'text', 'handshake', 'receipt', 'fileOffer', 'fileChunk', 'fileDone', 'fileCancel',
]);
export const DRIVER_EVENTS = Object.freeze(['online', ...PEER_EVENTS]);
export const DRIVER_METHODS = Object.freeze(['mintIdentity', 'encodeIdentity', 'decodeIdentity', 'refOf', 'pendingOf', 'contactView', 'open']);
export const CONNECTION_METHODS = Object.freeze([
  'start', 'reconcile', 'address', 'parseAddress', 'addById', 'normalizeRequest', 'acceptRequest', 'declineRequest',
  'createInvitation', 'connect', 'remove', 'sendText', 'sendHandshake', 'snapshot', 'stop',
]);
export const FILE_METHODS = Object.freeze(['fileSend', 'fileControl']);

const WAIT_MS = 5000;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const ONE_CHAR = 'A';

function utf8Length(text) {
  return new TextEncoder().encode(text).byteLength;
}

async function waitFor(pair, predicate, what) {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    await pair.settle?.();
    const found = predicate();
    if (found) return found;
    if (Date.now() > deadline) throw new assert.AssertionError({ message: `timed out waiting for ${what}` });
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
}

function record(conn, phase) {
  const events = [];
  for (const name of DRIVER_EVENTS) conn.on(name, (event) => events.push({ ...event, type: name, beforeReconcile: phase.before }));
  return events;
}

async function openSide(pair, side, { fresh = true, peers = [] } = {}) {
  const driver = pair.drivers[side];
  const context = { ...pair.contexts[side], fresh };
  const conn = driver.open(context);
  const phase = { before: true };
  const events = record(conn, phase);
  await conn.start();
  const { ready } = await conn.reconcile(peers);
  phase.before = false;
  return {
    driver, context, conn, events, ready,
  };
}

async function linkedPair(makeDriverPair, options) {
  const pair = await makeDriverPair(options);
  const a = await openSide(pair, 0);
  const b = await openSide(pair, 1);
  const { aRef, bRef } = await pair.link(a.conn, b.conn);
  await waitFor(pair, () => a.events.some((e) => e.type === 'reachable' && e.ref === aRef && e.reachable)
    && b.events.some((e) => e.type === 'reachable' && e.ref === bRef && e.reachable), 'both sides reachable');
  return {
    pair, a, b, aRef, bRef,
  };
}

async function closeAll(pair, ...sides) {
  for (const side of sides) await side?.conn.stop();
  await pair.close?.();
}

const asciiText = (n) => Array.from({ length: n }, (_, i) => BASE64_ALPHABET[(i * 7) % 64]).join('');

export const driverChecks = Object.freeze([
  {
    name: 'describes itself: id, recordBytes, recordType, capabilities and methods',
    async run(makeDriverPair) {
      const pair = await makeDriverPair();
      try {
        for (const driver of pair.drivers) {
          assert.match(driver.id, /^[a-z][a-z0-9-]{0,31}$/);
          assert.ok(Number.isSafeInteger(driver.recordBytes) && driver.recordBytes > 0, 'recordBytes');
          assert.equal(typeof driver.recordType, 'string');
          for (const name of DRIVER_METHODS) assert.equal(typeof driver[name], 'function', name);
          const caps = driver.capabilities;
          const optional = OPTIONAL_CAPABILITY_NAMES.filter((name) => Object.hasOwn(caps, name));
          assert.deepEqual(Object.keys(caps).sort(), [...CAPABILITY_NAMES, ...optional].sort());
          if (caps.fileStream) {
            assert.equal(caps.media, 'file', 'fileStream needs media file');
            assert.ok(Number.isSafeInteger(caps.fileStream.maxFileBytes) && caps.fileStream.maxFileBytes > 0, 'fileStream.maxFileBytes');
            assert.ok(Object.isFrozen(caps.fileStream), 'fileStream is frozen');
          }
          for (const name of BOOLEAN_CAPABILITIES) assert.equal(typeof caps[name], 'boolean', name);
          assert.ok(Number.isSafeInteger(caps.maxTextBytes) && caps.maxTextBytes > 0, 'maxTextBytes');
          assert.ok(Number.isSafeInteger(caps.reassemblyTimeoutMs) && caps.reassemblyTimeoutMs > 0, 'reassemblyTimeoutMs');
          assert.ok(Array.isArray(caps.outboxRetryMs) && caps.outboxRetryMs.length > 0, 'outboxRetryMs');
          for (const ms of caps.outboxRetryMs) assert.ok(Number.isSafeInteger(ms) && ms > 0, 'outboxRetryMs entry');
          assert.ok(['file', 'pieces'].includes(caps.media), 'media');
          assert.ok(['address', 'link'].includes(caps.groupIntroduction), 'groupIntroduction');
          assert.ok(['records', 'text'].includes(caps.handshake), 'handshake');
          assert.ok(Object.isFrozen(caps), 'capabilities are frozen');
        }
      } finally {
        await pair.close?.();
      }
    },
  },
  {
    name: 'mints distinct identities that round trip and fit recordBytes, without a connection',
    async run(makeDriverPair) {
      const pair = await makeDriverPair();
      try {
        const [driver] = pair.drivers;
        const one = await driver.mintIdentity();
        const two = await driver.mintIdentity();
        const plainOne = JSON.parse(JSON.stringify(driver.encodeIdentity(one)));
        const plainTwo = JSON.parse(JSON.stringify(driver.encodeIdentity(two)));
        assert.notDeepEqual(plainOne, plainTwo);
        assert.ok(utf8Length(JSON.stringify(plainOne)) <= driver.recordBytes, 'encoded identity fits recordBytes');
        const reopened = driver.decodeIdentity(plainOne);
        assert.notEqual(reopened, null);
        assert.deepEqual(JSON.parse(JSON.stringify(driver.encodeIdentity(reopened))), plainOne);
        for (const junk of [null, undefined, {}, [], 'x', 7, { settings: {} }]) assert.equal(driver.decodeIdentity(junk), null);
      } finally {
        await pair.close?.();
      }
    },
  },
  {
    name: 'emits no peer event before reconcile resolves, and refuses work after stop',
    async run(makeDriverPair) {
      const {
        pair, a, b, aRef, bRef,
      } = await linkedPair(makeDriverPair);
      try {
        await a.conn.sendText(aRef, ONE_CHAR);
        await b.conn.stop();
        await a.conn.sendText(aRef, ONE_CHAR).catch(() => {});
        await pair.settle?.();
        const again = await openSide(pair, 1, { fresh: false, peers: [{ ref: bRef, pending: null }] });
        const early = again.events.filter((e) => e.beforeReconcile && PEER_EVENTS.includes(e.type));
        assert.deepEqual(early, []);
        await again.conn.stop();
        await a.conn.stop();
        await assert.rejects(a.conn.sendText(aRef, ONE_CHAR));
      } finally {
        await pair.close?.();
      }
    },
  },
  {
    name: 'links two peers and reports both reachable',
    async run(makeDriverPair) {
      const { pair, a, b, aRef, bRef } = await linkedPair(makeDriverPair);
      try {
        for (const method of CONNECTION_METHODS) assert.equal(typeof a.conn[method], 'function', method);
        assert.equal(typeof aRef, 'string');
        assert.equal(typeof bRef, 'string');
        assert.notEqual(aRef, bRef);
      } finally {
        await closeAll(pair, a, b);
      }
    },
  },
  {
    name: 'delivers text once with an acknowledgement, and a receipt with the send\'s receiptId',
    async run(makeDriverPair) {
      const { pair, a, b, aRef, bRef } = await linkedPair(makeDriverPair);
      try {
        const sent = await a.conn.sendText(aRef, asciiText(3));
        assert.notEqual(sent?.receiptId, undefined);
        const text = await waitFor(pair, () => b.events.find((e) => e.type === 'text'), 'text');
        assert.equal(text.ref, bRef);
        assert.equal(text.text, asciiText(3));
        assert.equal(typeof text.ack, 'function');
        text.ack();
        text.ack();
        const receipt = await waitFor(pair, () => a.events.find((e) => e.type === 'receipt'), 'receipt');
        assert.equal(receipt.ref, aRef);
        assert.equal(receipt.receiptId, sent.receiptId);
        assert.equal(b.events.filter((e) => e.type === 'text').length, 1);
      } finally {
        await closeAll(pair, a, b);
      }
    },
  },
  {
    name: 'refuses text to an unknown ref',
    async run(makeDriverPair) {
      const { pair, a, b, aRef } = await linkedPair(makeDriverPair);
      try {
        const unknown = `${aRef}x`;
        await assert.rejects(a.conn.sendText(unknown, ONE_CHAR));
        await assert.rejects(a.conn.sendHandshake(unknown, []));
      } finally {
        await closeAll(pair, a, b);
      }
    },
  },
  {
    name: 'accepts maxTextBytes ASCII bytes, refuses one more, delivers byte-exact',
    async run(makeDriverPair) {
      const { pair, a, b, aRef } = await linkedPair(makeDriverPair);
      try {
        const { maxTextBytes } = a.driver.capabilities;
        const longest = asciiText(maxTextBytes);
        await a.conn.sendText(aRef, longest);
        const text = await waitFor(pair, () => b.events.find((e) => e.type === 'text'), 'text');
        assert.equal(text.text, longest);
        text.ack();
        await assert.rejects(a.conn.sendText(aRef, asciiText(maxTextBytes + 1)));
      } finally {
        await closeAll(pair, a, b);
      }
    },
  },
  {
    name: 'emits no text or handshake from a ref before that ref is reachable',
    async run(makeDriverPair) {
      const { pair, a, b, aRef, bRef } = await linkedPair(makeDriverPair);
      try {
        await a.conn.sendText(aRef, ONE_CHAR);
        await waitFor(pair, () => b.events.some((e) => e.type === 'text'), 'text');
        for (const side of [a, b]) {
          const reachableSince = new Set(side.ready ?? []);
          for (const event of side.events) {
            if (event.type === 'reachable') {
              if (event.reachable) reachableSince.add(event.ref);
              else reachableSince.delete(event.ref);
            } else if (event.type === 'text' || event.type === 'handshake') {
              assert.ok(reachableSince.has(event.ref), `${event.type} from ${event.ref} before reachable`);
            }
          }
        }
        assert.ok(b.events.some((e) => e.ref === bRef));
      } finally {
        await closeAll(pair, a, b);
      }
    },
  },
  {
    name: 'carries handshake payloads unchanged in the driver\'s carrier',
    async run(makeDriverPair) {
      const { pair, a, b, aRef, bRef } = await linkedPair(makeDriverPair);
      try {
        const payload = a.driver.capabilities.handshake === 'records'
          ? new Uint8Array(1252).map((_, i) => i % 251)
          : `{"offer":"${'A'.repeat(64)}"}`;
        await a.conn.sendHandshake(aRef, [payload]);
        const arrived = await waitFor(pair, () => b.events.find((e) => e.type === 'handshake'), 'handshake');
        assert.equal(arrived.ref, bRef);
        assert.deepEqual(arrived.payload, payload);
      } finally {
        await closeAll(pair, a, b);
      }
    },
  },
  {
    name: 'removing a peer stops sends to it',
    async run(makeDriverPair) {
      const { pair, a, b, aRef } = await linkedPair(makeDriverPair);
      try {
        await a.conn.remove(aRef);
        await assert.rejects(a.conn.sendText(aRef, ONE_CHAR));
      } finally {
        await closeAll(pair, a, b);
      }
    },
  },
  {
    name: 'delivery mode: without storeAndForward a stopped peer is unreachable and refused; with it, sends wait for the peer',
    async run(makeDriverPair) {
      const { pair, a, b, aRef, bRef } = await linkedPair(makeDriverPair);
      let again = null;
      try {
        await b.conn.stop();
        if (!a.driver.capabilities.storeAndForward) {
          await waitFor(pair, () => a.events.find((e) => e.type === 'reachable' && e.ref === aRef && !e.reachable), 'reachable false');
          await assert.rejects(a.conn.sendText(aRef, ONE_CHAR));
          return;
        }
        assert.ok(!a.events.some((e) => e.type === 'reachable' && !e.reachable), 'a store-and-forward driver never reports a peer unreachable');
        const sent = await a.conn.sendText(aRef, asciiText(2));
        again = await openSide(pair, 1, { fresh: false, peers: [{ ref: bRef, pending: null }] });
        assert.ok(again.ready.includes(bRef), 'reconcile reports the stored peer ready');
        const text = await waitFor(pair, () => again.events.find((e) => e.type === 'text'), 'stored text');
        assert.equal(text.text, asciiText(2));
        assert.notEqual(sent.receiptId, undefined);
      } finally {
        await closeAll(pair, a, again);
      }
    },
  },
  {
    name: 'images: a file driver offers, resumes, chunks and finishes a transfer; a pieces driver has no file calls',
    async run(makeDriverPair) {
      const { pair, a, b, aRef, bRef } = await linkedPair(makeDriverPair);
      try {
        if (a.driver.capabilities.media !== 'file') {
          for (const name of FILE_METHODS) {
            if (typeof a.conn[name] === 'function') await assert.rejects(a.conn[name](aRef, 'x', new Uint8Array(1)));
          }
          return;
        }
        for (const name of FILE_METHODS) assert.equal(typeof a.conn[name], 'function', name);
        const bytes = new Uint8Array(4000).map((_, i) => i % 256);
        const file = await a.conn.fileSend(aRef, 'image-id', bytes);
        const offer = await waitFor(pair, () => b.events.find((e) => e.type === 'fileOffer'), 'fileOffer');
        assert.deepEqual([offer.ref, offer.file, offer.size, offer.name], [bRef, file, bytes.length, 'image-id']);
        await b.conn.fileControl(bRef, offer.file, 'resume');
        await waitFor(pair, () => b.events.find((e) => e.type === 'fileDone'), 'fileDone');
        const got = new Uint8Array(bytes.length);
        let at = 0;
        for (const chunk of b.events.filter((e) => e.type === 'fileChunk')) {
          assert.equal(chunk.position, at);
          got.set(chunk.data, at);
          at += chunk.data.length;
        }
        assert.deepEqual(got, bytes);
      } finally {
        await closeAll(pair, a, b);
      }
    },
  },
  {
    name: 'streamed files: a fileStream driver reads the body through read, reports the id on the offer and resumes at a position',
    async run(makeDriverPair) {
      const { pair, a, b, aRef, bRef } = await linkedPair(makeDriverPair);
      try {
        if (!a.driver.capabilities.fileStream) {
          if (typeof a.conn.fileSendStream === 'function') {
            await assert.rejects(a.conn.fileSendStream(aRef, { id: new Uint8Array(STREAM_ID_BYTES), size: 1, read: async () => new Uint8Array(1) }));
          }
          return;
        }
        assert.equal(typeof a.conn.fileSendStream, 'function');
        const bytes = new Uint8Array(150_000).map((_, i) => (i * 13) % 256);
        const read = async (position, length) => bytes.slice(position, position + length);
        const received = async (id, position) => {
          const file = await a.conn.fileSendStream(aRef, { id, size: bytes.length, read });
          const offer = await waitFor(pair, () => b.events.find((e) => e.type === 'fileOffer' && e.file === file && e.ref === bRef && !e.seen), 'streamed fileOffer');
          offer.seen = true;
          assert.equal(offer.size, bytes.length);
          assert.deepEqual(offer.id, id);
          const mark = b.events.length;
          await b.conn.fileControl(bRef, offer.file, 'resume', position === undefined ? undefined : { position });
          await waitFor(pair, () => b.events.slice(mark).find((e) => e.type === 'fileDone' && e.file === file), 'streamed fileDone');
          const chunks = b.events.slice(mark).filter((e) => e.type === 'fileChunk' && e.file === file);
          const start = position ?? 0;
          const got = new Uint8Array(bytes.length - start);
          let at = start;
          for (const chunk of chunks) {
            assert.equal(chunk.position, at);
            got.set(chunk.data, at - start);
            at += chunk.data.length;
          }
          assert.equal(at, bytes.length);
          assert.deepEqual(got, bytes.slice(start));
        };
        await received(new Uint8Array(STREAM_ID_BYTES).fill(1));
        await received(new Uint8Array(STREAM_ID_BYTES).fill(2), 70_001);
        await assert.rejects(a.conn.fileSendStream(aRef, { id: new Uint8Array(STREAM_ID_BYTES - 1), size: bytes.length, read }));
      } finally {
        await closeAll(pair, a, b);
      }
    },
  },
  {
    name: 'streamed files: an offer nobody answers delivers no chunk and is gone after the peer is unreachable',
    async run(makeDriverPair) {
      const { pair, a, b, aRef, bRef } = await linkedPair(makeDriverPair);
      let again = null;
      try {
        if (!a.driver.capabilities.fileStream || a.driver.capabilities.storeAndForward) return;
        const reads = [];
        const read = async (position, length) => {
          reads.push(position);
          return new Uint8Array(length);
        };
        const file = await a.conn.fileSendStream(aRef, { id: new Uint8Array(STREAM_ID_BYTES).fill(9), size: 5000, read });
        const offer = await waitFor(pair, () => b.events.find((e) => e.type === 'fileOffer' && e.file === file), 'unanswered fileOffer');
        await pair.settle?.();
        assert.deepEqual(b.events.filter((e) => e.type === 'fileChunk'), []);
        await b.conn.stop();
        await waitFor(pair, () => a.events.find((e) => e.type === 'reachable' && e.ref === aRef && !e.reachable), 'reachable false');
        again = await openSide(pair, 1, { fresh: false, peers: [{ ref: bRef, pending: null }] });
        await waitFor(pair, () => again.events.find((e) => e.type === 'reachable' && e.ref === bRef && e.reachable), 'reachable again');
        await Promise.resolve().then(() => again.conn.fileControl(bRef, offer.file, 'resume')).catch(() => {});
        await pair.settle?.();
        assert.deepEqual(again.events.filter((e) => e.type === 'fileChunk' || e.type === 'fileDone'), []);
        assert.deepEqual(reads, []);
      } finally {
        await closeAll(pair, a, again ?? b);
      }
    },
  },
  {
    name: 'notice watcher: a connection that offers one hands it out once per start, and a watcher starts and stops without a peer',
    async run(makeDriverPair) {
      const { pair, a, b } = await linkedPair(makeDriverPair);
      try {
        if (typeof a.conn.takeNoticeWatcher !== 'function') return;
        let reported = 0;
        const first = a.conn.takeNoticeWatcher(() => { reported += 1; });
        const second = a.conn.takeNoticeWatcher(() => { reported += 1; });
        for (const watcher of [first, second]) {
          assert.equal(typeof watcher?.start, 'function');
          assert.equal(typeof watcher?.stop, 'function');
        }
        await a.conn.stop();
        first.start();
        second.start();
        first.stop();
        second.stop();
        first.stop();
        assert.equal(reported, 0);
      } finally {
        await closeAll(pair, b);
      }
    },
  },
]);

export function runDriverConformance(makeDriverPair, { name = 'driver' } = {}) {
  for (const check of driverChecks) {
    test(`${name} conformance: ${check.name}`, () => check.run(makeDriverPair));
  }
}
