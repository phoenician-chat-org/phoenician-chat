import test from 'node:test';
import assert from 'node:assert/strict';
import { STALL_MS } from '../../desktop/renderer/image.js';
import { png } from './helpers.mjs';
import {
  BUILDS, buildsFor, buildDriver, bridgedHost, pickImage, runRenderer, settle,
} from './renderer-helpers.mjs';

const BUILD = 'tox-like';
const IMAGE_ID = `${'A'.repeat(21)}A`;
const SENT_ID = `${'B'.repeat(21)}A`;
const OTHER_ID = `${'C'.repeat(21)}A`;
const DRAFT = 'hello there, Bob';

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

async function unlocked(t, net, build) {
  const { brand } = BUILDS[build];
  const h = await bridgedHost(t, net, buildDriver(net, build), { bridgeName: brand.bridgeName });
  assert.equal((await h.api.createProfile({ pin: 'pin-123456', confirm: 'pin-123456' })).ok, true);
  return h;
}

function withImageCodec(t) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  Object.defineProperty(globalThis, 'createImageBitmap', {
    value: async () => ({ width: 40, height: 30, close() {} }), configurable: true, writable: true,
  });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'createImageBitmap', saved);
    else delete globalThis.createImageBitmap;
  });
}

async function chatWithBob(t, build = BUILD, win = {}) {
  withImageCodec(t);
  const net = BUILDS[build].makeNet();
  const a = await unlocked(t, net, build);
  const b = await unlocked(t, net, build);
  const fetches = [];
  const api = {
    ...a.api,
    fetchImage: async (arg) => { fetches.push(arg); return { ok: true, value: { id: arg.id, status: 'arriving' } }; },
    sendImage: async () => ({ ok: true, value: { id: SENT_ID, total: 4 } }),
  };
  const shown = await runRenderer(t, {
    brand: BUILDS[build].brand, driver: a.driver, api, win,
  });
  await settle(net, a, b);
  if (BUILDS[build].capabilities.addById) {
    await value(b.api.addFriend({ toxId: (await value(a.api.overview())).myToxId, name: 'Alice' }));
    await settle(net, a, b);
    await value(a.api.acceptRequest({ ...(await value(a.api.overview())).requests[0], name: 'Bob' }));
  } else {
    const { link } = await value(a.api.invite({ name: 'Bob' }));
    await value(b.api.connect({ link, name: 'Alice' }));
  }
  await settle(net, a, b);
  const bobId = (await value(a.api.overview())).contacts[0].id;
  const aliceId = (await value(b.api.overview())).contacts[0].id;
  return {
    net, a, b, bobId, aliceId, fetches, ...shown,
  };
}

async function openBob(s) {
  await s.root.querySelector('.contact-item').click();
  await settle(s.net, s.a, s.b);
}

function typeDraft(root) {
  const composer = root.querySelector('.composer textarea');
  composer.value = DRAFT;
  composer.focus();
  composer.setSelectionRange(6, 11);
  return composer;
}

function assertTyping(doc, root, draft = DRAFT) {
  const composer = root.querySelector('.composer textarea');
  assert.equal(doc.activeElement, composer, 'the message box keeps focus');
  assert.equal(composer.value, draft);
  assert.deepEqual([composer.selectionStart, composer.selectionEnd], [6, 11], 'the caret stays where it was');
}

const announce = (s, id = IMAGE_ID) => s.a.emit({
  type: 'image:announced', contactId: s.bobId, name: 'Bob', id, mime: 'image/png', bytes: 20_480, w: 40, h: 30,
});
const received = (s, n, total = 8, id = IMAGE_ID) => s.a.emit({
  type: 'image:progress', contactId: s.bobId, id, received: n, total,
});
const sent = (s, n, total = 4) => s.a.emit({
  type: 'image:progress', contactId: s.bobId, id: SENT_ID, sent: n, total,
});

async function sendFromPicker(s) {
  await pickImage(s.root, s.doc);
  await settle(s.net, s.a, s.b);
}

function imageNode(root, key) {
  return root.querySelectorAll('[data-image-key]').find((node) => node.getAttribute('data-image-key') === key) ?? null;
}

function described(node) {
  if (node.nodeType === 3) return node.data;
  return {
    tag: node.tagName,
    className: node.className,
    attributes: [...node.attributes].sort(([x], [y]) => x.localeCompare(y)),
    children: node.children.map(described),
  };
}

function assertSameAsFullRender(s, key, words) {
  const patched = imageNode(s.root, key);
  assert.ok(patched, 'the image is on screen');
  const before = described(patched);
  assert.match(patched.textContent, words);
  s.a.emit({ type: 'online', online: true });
  const rendered = imageNode(s.root, key);
  assert.notEqual(rendered, patched, 'the full render made a new node');
  assert.deepEqual(before, described(rendered));
}

test('image progress patches the image in place: the message box, its caret and the rest of the screen stay', async (t) => {
  const s = await chatWithBob(t);
  await openBob(s);
  announce(s);
  await sendFromPicker(s);
  const topbar = s.root.querySelector('.topbar');
  const sidebar = s.root.querySelector('.sidebar');
  const composer = typeDraft(s.root);
  for (const n of [1, 3, 5]) received(s, n);
  for (const n of [1, 2, 3]) sent(s, n);
  for (const tick of s.intervals) tick();
  await settle(s.net, s.a, s.b);
  assert.equal(s.root.querySelector('.composer textarea'), composer, 'the same message box');
  assert.equal(s.root.querySelector('.topbar'), topbar, 'no full render');
  assert.equal(s.root.querySelector('.sidebar'), sidebar, 'no full render');
  assertTyping(s.doc, s.root);
  assert.match(s.root.querySelectorAll('[data-image-key]').map((n) => n.textContent).join('\n'), /Arriving 62%[\s\S]*Sending 75%/);
});

test('the patched image shows what a full render shows, in every state', async (t) => {
  const s = await chatWithBob(t);
  await openBob(s);
  const key = `${s.bobId}\n${IMAGE_ID}`;
  announce(s);
  await settle(s.net, s.a, s.b);
  assertSameAsFullRender(s, key, /Tap to load\.$/);
  received(s, 2);
  assertSameAsFullRender(s, key, /Arriving 25%\. Tap to load\.$/);
  const tapping = imageNode(s.root, key).click();
  assertSameAsFullRender(s, key, /Loading 25%$/);
  await tapping;
  await settle(s.net, s.a, s.b);
  assert.equal(s.fetches.length, 1);
  received(s, 4);
  assertSameAsFullRender(s, key, /Loading 50%$/);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + STALL_MS + 1 });
  for (const tick of s.intervals) tick();
  assertSameAsFullRender(s, key, /Stalled at 50%\.$/);
  t.mock.timers.reset();
  received(s, 8);
  await settle(s.net, s.a, s.b);
  s.a.emit({
    type: 'image:data', contactId: s.bobId, id: IMAGE_ID, mime: 'image/png', bytes: png(2_000),
  });
  assertSameAsFullRender(s, key, /Opening…$/);
  await settle(s.net, s.a, s.b);
  assertSameAsFullRender(s, key, /^$/);
  assert.equal(imageNode(s.root, key).tagName, 'IMG');

  const failing = `${s.bobId}\n${OTHER_ID}`;
  announce(s, OTHER_ID);
  s.a.emit({
    type: 'image:failed', contactId: s.bobId, id: OTHER_ID, reason: 'timeout',
  });
  assertSameAsFullRender(s, failing, /The rest of it never arrived\.$/);

  const sending = `${s.bobId}\n${SENT_ID}`;
  await sendFromPicker(s);
  assertSameAsFullRender(s, sending, /^Sending…$|^Sending 0%$/);
  sent(s, 1);
  assertSameAsFullRender(s, sending, /^Sending 25%$/);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + STALL_MS + 1 });
  for (const tick of s.intervals) tick();
  assertSameAsFullRender(s, sending, /Stalled at 25%\.$/);
  t.mock.timers.reset();
  sent(s, 4);
  assertSameAsFullRender(s, sending, /^$/);
  assert.equal(imageNode(s.root, sending).tagName, 'IMG');
});

test('progress for an image in a conversation that is not open changes state only', async (t) => {
  const s = await chatWithBob(t);
  announce(s);
  await settle(s.net, s.a, s.b);
  const topbar = s.root.querySelector('.topbar');
  assert.equal(s.root.querySelector('[data-image-key]'), null);
  received(s, 6);
  assert.equal(s.root.querySelector('.topbar'), topbar, 'no full render');
  await openBob(s);
  assert.match(s.root.querySelector('[data-image-key]').textContent, /Arriving 75%\. Tap to load\.$/);
});

test('the group message box keeps the same node, focus and caret through image progress', async (t) => {
  const s = await chatWithBob(t);
  await openBob(s);
  announce(s);
  await settle(s.net, s.a, s.b);
  const opening = s.root.querySelectorAll('button').find((b) => b.textContent === '+ New group').click();
  const dialog = s.doc.body.querySelector('.modal');
  dialog.querySelector('input').value = 'Crew';
  await dialog.querySelectorAll('button').find((b) => b.textContent === 'Create group').click();
  await opening;
  await settle(s.net, s.a, s.b);
  assert.ok(s.root.querySelector('.members'), 'the group is open');
  const composer = typeDraft(s.root);
  received(s, 3);
  await settle(s.net, s.a, s.b);
  assert.equal(s.root.querySelector('.composer textarea'), composer);
  assertTyping(s.doc, s.root);
});

for (const [build] of buildsFor()) {
  test(`${build}: a message arriving while typing re-renders but keeps the message box's focus, caret and draft`, async (t) => {
    const s = await chatWithBob(t, build);
    await openBob(s);
    const old = typeDraft(s.root);
    await value(s.b.api.send({ contactId: s.aliceId, text: 'ping' }));
    await settle(s.net, s.a, s.b);
    assert.notEqual(s.root.querySelector('.composer textarea'), old, 'the message rebuilt the screen');
    assertTyping(s.doc, s.root);
  });
}

test('a re-render does not focus the message box when it was not focused', async (t) => {
  const s = await chatWithBob(t);
  await openBob(s);
  const composer = s.root.querySelector('.composer textarea');
  composer.value = DRAFT;
  s.doc.activeElement = null;
  await value(s.b.api.send({ contactId: s.aliceId, text: 'ping' }));
  await settle(s.net, s.a, s.b);
  assert.equal(s.doc.activeElement, null);
  const picker = s.root.querySelector('.retention button');
  picker?.focus();
  await value(s.b.api.send({ contactId: s.aliceId, text: 'pong' }));
  await settle(s.net, s.a, s.b);
  assert.notEqual(s.doc.activeElement, s.root.querySelector('.composer textarea'));
  assert.equal(s.root.querySelector('.composer textarea').value, DRAFT);
});

test('after the conversation changes, a re-render focuses the new message box only if it was focused', async (t) => {
  const s = await chatWithBob(t);
  await openBob(s);
  const bobKey = s.root.querySelector('.composer textarea').getAttribute('data-keep');
  assert.equal(bobKey, `composer-${s.bobId}`);
  typeDraft(s.root);
  const opening = s.root.querySelectorAll('button').find((b) => b.textContent === '+ New group').click();
  const dialog = s.doc.body.querySelector('.modal');
  dialog.querySelector('input').value = 'Crew';
  await dialog.querySelectorAll('button').find((b) => b.textContent === 'Create group').click();
  await opening;
  await settle(s.net, s.a, s.b);
  assert.match(s.root.querySelector('.composer textarea').getAttribute('data-keep'), /^composer-group-/);
  s.doc.activeElement = null;
  await value(s.b.api.send({ contactId: s.aliceId, text: 'ping' }));
  await settle(s.net, s.a, s.b);
  assert.equal(s.doc.activeElement, null, 'the group box is not focused by a render');
  await s.root.querySelector('.contact-item').click();
  await settle(s.net, s.a, s.b);
  s.doc.activeElement = null;
  await value(s.b.api.send({ contactId: s.aliceId, text: 'pong' }));
  await settle(s.net, s.a, s.b);
  assert.equal(s.doc.activeElement, null, 'Bob\'s box is not focused again by a render');
});

const pointer = (coarse) => ({ matchMedia: (query) => ({ matches: coarse && query === '(pointer: coarse)' }) });
const TOUCH = pointer(true);
const MOUSE = pointer(false);

const buttonNamed = (root, label) => root.querySelectorAll('button').find((b) => b.textContent === label);

async function tapSend(s, text) {
  const composer = s.root.querySelector('.composer textarea');
  composer.value = text;
  s.doc.activeElement = buttonNamed(s.root, 'Send');
  await buttonNamed(s.root, 'Send').click();
  await settle(s.net, s.a, s.b);
}

async function openGroup(s) {
  const opening = buttonNamed(s.root, '+ New group').click();
  const dialog = s.doc.body.querySelector('.modal');
  dialog.querySelector('input').value = 'Crew';
  await dialog.querySelectorAll('button').find((b) => b.textContent === 'Create group').click();
  await opening;
  await settle(s.net, s.a, s.b);
}

const composerOf = (s) => s.root.querySelector('.composer textarea');

test('on a touch device opening a conversation does not focus the message box', async (t) => {
  const s = await chatWithBob(t, BUILD, TOUCH);
  await openBob(s);
  assert.notEqual(s.doc.activeElement, composerOf(s));
});

test('on a touch device a send does not focus the message box', async (t) => {
  const s = await chatWithBob(t, BUILD, TOUCH);
  await openBob(s);
  await tapSend(s, 'hi Bob');
  assert.match(s.root.querySelector('.messages').textContent, /hi Bob/);
  assert.notEqual(s.doc.activeElement, composerOf(s));
});

test('on a touch device an image send does not focus the message box', async (t) => {
  const s = await chatWithBob(t, BUILD, TOUCH);
  await openBob(s);
  s.doc.activeElement = buttonNamed(s.root, 'Image');
  await sendFromPicker(s);
  assert.ok(imageNode(s.root, `${s.bobId}\n${SENT_ID}`), 'the image was sent');
  assert.notEqual(s.doc.activeElement, composerOf(s));
});

test('on a touch device opening a group and a group send do not focus the message box', async (t) => {
  const s = await chatWithBob(t, BUILD, TOUCH);
  await openBob(s);
  await openGroup(s);
  assert.notEqual(s.doc.activeElement, composerOf(s), 'opening the group');
  await tapSend(s, 'hi crew');
  assert.match(s.root.querySelector('.messages').textContent, /hi crew/);
  assert.notEqual(s.doc.activeElement, composerOf(s));
});

test('on a touch device a message box the user focused keeps focus, caret and draft across a re-render', async (t) => {
  const s = await chatWithBob(t, BUILD, TOUCH);
  await openBob(s);
  const old = typeDraft(s.root);
  await value(s.b.api.send({ contactId: s.aliceId, text: 'ping' }));
  await settle(s.net, s.a, s.b);
  assert.notEqual(composerOf(s), old, 'the message rebuilt the screen');
  assertTyping(s.doc, s.root);
});

for (const [name, win] of [['a fine pointer', MOUSE], ['no matchMedia', {}]]) {
  test(`with ${name} opening a conversation, a send and a group send still focus the message box`, async (t) => {
    const s = await chatWithBob(t, BUILD, win);
    await openBob(s);
    assert.equal(s.doc.activeElement, composerOf(s), 'opening');
    await tapSend(s, 'hi Bob');
    assert.equal(s.doc.activeElement, composerOf(s), 'after the send');
    await openGroup(s);
    await tapSend(s, 'hi crew');
    assert.equal(s.doc.activeElement, composerOf(s), 'after the group send');
  });
}
