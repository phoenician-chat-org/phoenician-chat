import test from 'node:test';
import assert from 'node:assert/strict';
import { isAtBottom } from '../../desktop/renderer/stick.js';
import {
  png, twoDriverNets, until, withCapabilities, withSendGate,
} from './helpers.mjs';
import {
  BUILDS, bridgedHost, pickImage, runRenderer, settle, textNodes, withRequestView,
} from './renderer-helpers.mjs';
import { MEDIA_TEXT_PIECE_BYTES_FOR } from '../../lib/phoenician-core/js/core/media.js';

const BRAND = BUILDS['tox-like'].brand;
const SENT_BYTES = 8000;
const PIECES = Math.ceil(SENT_BYTES / MEDIA_TEXT_PIECE_BYTES_FOR.simplex);
const VIEWPORT_PX = 200;

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

function driversOf(nets, gateSimplex) {
  const simplex = withRequestView(withCapabilities(nets.simplex.driver, { addById: false, reactions: false }), 'requestId');
  const gated = gateSimplex ? withSendGate(simplex) : { gate: null, driver: simplex };
  return {
    gate: gated.gate,
    drivers: [withRequestView(withCapabilities(nets.tox.driver, { invite: false, address: false }), 'publicKey'), gated.driver],
  };
}

function withImageCodec(t, doc) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  Object.defineProperty(globalThis, 'createImageBitmap', {
    value: async () => ({ width: 40, height: 30, close() {} }), configurable: true, writable: true,
  });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'createImageBitmap', saved);
    else delete globalThis.createImageBitmap;
  });
  const createElement = doc.createElement;
  doc.createElement = (tag) => {
    const node = createElement(tag);
    if (tag === 'canvas') node.toBlob = (done, type) => done(new Blob([png(SENT_BYTES)], { type }));
    return node;
  };
}

function withScrollGeometry(t, doc) {
  const proto = Object.getPrototypeOf(doc.createElement('div'));
  const loaded = new Set();
  const tops = new WeakMap();
  const heightOf = (node) => {
    if (node.nodeType !== 1) return 0;
    if (node.tagName === 'IMG') return loaded.has(node.getAttribute('src')) ? 300 : 0;
    const own = node.classList.contains('msg') ? 50 : node.classList.contains('image-status') ? 20 : 0;
    return own + node.children.reduce((sum, child) => sum + heightOf(child), 0);
  };
  Object.defineProperties(proto, {
    scrollHeight: { get() { return this.children.reduce((sum, child) => sum + heightOf(child), 0); }, configurable: true },
    clientHeight: { get() { return VIEWPORT_PX; }, configurable: true },
    scrollTop: {
      get() { return tops.get(this) ?? 0; },
      set(v) {
        const top = Math.max(0, Math.min(Number(v) || 0, this.scrollHeight - this.clientHeight));
        if (top === (tops.get(this) ?? 0)) return;
        tops.set(this, top);
        this.dispatch('scroll');
      },
      configurable: true,
    },
  });
  t.after(() => {
    delete proto.scrollHeight;
    delete proto.clientHeight;
    delete proto.scrollTop;
  });
  return {
    pictureLoads(messages) {
      for (const img of messages.querySelectorAll('img')) loaded.add(img.getAttribute('src'));
      return messages.dispatch('load');
    },
  };
}

async function chatOnSimplex(t) {
  const nets = twoDriverNets();
  const alice = driversOf(nets, true);
  const a = await bridgedHost(t, nets, alice.drivers[0], { bridgeName: BRAND.bridgeName, drivers: alice.drivers });
  const b = await bridgedHost(t, nets, driversOf(nets, false).drivers[0], { bridgeName: BRAND.bridgeName, drivers: driversOf(nets, false).drivers });
  await value(a.api.createProfile({ pin: 'pin-123456', confirm: 'pin-123456' }));
  await value(b.api.createProfile({ pin: 'pin-654321', confirm: 'pin-654321' }));
  const progress = [];
  const api = {
    ...a.api,
    onEvent: (callback) => a.api.onEvent((event) => {
      if (event.type === 'image:progress') progress.push(event);
      callback(event);
    }),
  };
  const shown = await runRenderer(t, { brand: BRAND, driver: alice.drivers[1], api });
  withImageCodec(t, shown.doc);
  const geometry = withScrollGeometry(t, shown.doc);
  const { link } = await value(a.api.invite({ name: 'Bob' }));
  await value(b.api.connect({ link, name: 'Alice', transport: 'simplex' }));
  await settle(nets, a, b);
  const aliceId = (await value(b.api.overview())).contacts[0].id;
  for (const text of ['one', 'two', 'three', 'four', 'five']) await value(b.api.send({ contactId: aliceId, text }));
  await settle(nets, a, b);
  await shown.root.querySelector('.contact-item').click();
  await settle(nets, a, b);
  return {
    nets, a, b, gate: alice.gate, progress, geometry, ...shown,
  };
}

const messagesOf = (root) => root.querySelector('.messages');
const sentBubble = (root) => root.querySelectorAll('.msg.out [data-image-key]')[0] ?? null;
const statusOf = (root) => sentBubble(root)?.querySelector('.image-status')?.textContent ?? null;

async function stepUntil(s, done, what) {
  for (let step = 0; step < 100 && !done(); step += 1) {
    await until(() => s.gate.waiting.length > 0 || done(), `a send waiting at the driver before ${what}`);
    if (!done()) s.gate.step();
    await new Promise((resume) => { setTimeout(resume, 20); });
  }
  assert.ok(done(), `${what} never shown`);
}

function assertStuck(root, when) {
  const messages = messagesOf(root);
  assert.ok(messages.scrollHeight > VIEWPORT_PX, 'the transcript is taller than its viewport');
  assert.ok(isAtBottom(messages), `the newest line is in view ${when}`);
}

test('two drivers, SimpleX-like pieces: a picked image shows at once in a bubble with its own picture and "Sending 0%", counts up per piece, is ready at the last, and the transcript stays at the bottom', async (t) => {
  const s = await chatOnSimplex(t);
  assertStuck(s.root, 'before the send');
  s.gate.held = true;
  await pickImage(s.root, s.doc);
  await until(() => sentBubble(s.root) !== null, 'the sending bubble');

  const bubble = sentBubble(s.root);
  assert.equal(bubble.className, 'image-sending');
  const picture = bubble.querySelector('img');
  assert.match(picture.getAttribute('src'), /^blob:/);
  assert.equal(picture.getAttribute('alt'), 'Image you sent');
  assert.equal(statusOf(s.root), 'Sending 0%');
  assert.deepEqual(s.progress, [], 'the bubble is up before any piece has gone');
  await until(() => s.gate.waiting.length === 1, 'the announce waiting at the driver');
  await s.geometry.pictureLoads(messagesOf(s.root));
  assertStuck(s.root, 'once the picture has loaded');

  for (let n = 1; n < PIECES; n += 1) {
    const words = `Sending ${Math.floor((n / PIECES) * 100)}%`;
    await stepUntil(s, () => statusOf(s.root) === words, words);
    assert.equal(s.progress.length, n, 'one piece at a time');
    assertStuck(s.root, `at "${words}"`);
  }
  s.gate.release();
  await until(() => s.progress.length === PIECES, 'every piece counted');
  await settle(s.nets, s.a, s.b);
  assert.deepEqual(s.progress.map((e) => [e.sent, e.total]), Array.from({ length: PIECES }, (_, i) => [i + 1, PIECES]));
  const ready = sentBubble(s.root);
  assert.equal(ready.tagName, 'IMG', 'ready: the picture alone, no status line');
  assert.ok(!textNodes(messagesOf(s.root)).some((text) => /Sending|Stalled|Not sent/.test(text)));
  assertStuck(s.root, 'when the image is ready');
});
