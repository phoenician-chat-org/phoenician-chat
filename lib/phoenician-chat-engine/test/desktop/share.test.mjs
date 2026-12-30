import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canCopy, canShare, copyMessageText, copyText, shareText,
} from '../../desktop/renderer/share.js';

const ADDRESS = 'A'.repeat(76);

function clipboardNav(writeText) {
  return { clipboard: { writeText } };
}

test('canShare is false without navigator.share', () => {
  assert.equal(canShare({}), false);
  assert.equal(canShare(undefined), false);
  assert.equal(canShare({ share: async () => {} }), true);
});

test('canCopy needs navigator.clipboard.writeText', () => {
  assert.equal(canCopy({}), false);
  assert.equal(canCopy(null), false);
  assert.equal(canCopy({ clipboard: {} }), false);
  assert.equal(canCopy(clipboardNav(async () => {})), true);
});

test('copyText writes the exact text and resolves true', async () => {
  const written = [];
  assert.equal(await copyText({}, clipboardNav(async (text) => { written.push(text); }), ADDRESS), true);
  assert.deepEqual(written, [ADDRESS]);
});

test('copyText resolves false when writeText rejects or throws', async () => {
  assert.equal(await copyText({}, clipboardNav(async () => { throw new DOMException('denied', 'NotAllowedError'); }), ADDRESS), false);
  assert.equal(await copyText({}, clipboardNav(() => { throw new Error('sync'); }), ADDRESS), false);
});

test('copyText resolves false without a clipboard', async () => {
  assert.equal(await copyText({}, {}, ADDRESS), false);
  assert.equal(await copyText({}, undefined, ADDRESS), false);
});

test('shareText passes title and text and resolves true', async () => {
  const shared = [];
  const nav = { share: async (data) => { shared.push(data); } };
  assert.equal(await shareText(nav, { title: 'Your Tox ID', text: ADDRESS }), true);
  assert.deepEqual(shared, [{ title: 'Your Tox ID', text: ADDRESS }]);
});

test('shareText resolves false on AbortError and without navigator.share', async () => {
  const nav = { share: async () => { throw new DOMException('cancelled', 'AbortError'); } };
  assert.equal(await shareText(nav, { title: 'Your Tox ID', text: ADDRESS }), false);
  assert.equal(await shareText({}, { title: 'Your Tox ID', text: ADDRESS }), false);
});

test('copyMessageText uses the bridge\'s own copy when it has one, and the clipboard otherwise', async () => {
  const written = [];
  const nav = clipboardNav(async (text) => { written.push(['clipboard', text]); });
  const api = { copyMessage: async (text) => { written.push(['bridge', text]); return { ok: true, value: true }; } };
  assert.equal(await copyMessageText(api, nav, 'hello'), true);
  assert.equal(await copyMessageText({}, nav, 'there'), true);
  assert.deepEqual(written, [['bridge', 'hello'], ['clipboard', 'there']]);
});

test('copyMessageText reports a bridge that refuses or throws as not copied, without falling back to the clipboard', async () => {
  const written = [];
  const nav = clipboardNav(async (text) => { written.push(text); });
  assert.equal(await copyMessageText({ copyMessage: async () => ({ ok: true, value: false }) }, nav, 'x'), false);
  assert.equal(await copyMessageText({ copyMessage: async () => { throw new Error('gone'); } }, nav, 'x'), false);
  assert.deepEqual(written, []);
});

test('copyText uses the desktop bridge when it has one, and a refusal does not fall back to the page clipboard', async () => {
  const page = [];
  const bridge = [];
  const nav = clipboardNav(async (text) => { page.push(text); });
  const answering = (reply) => ({ copyText: async (text) => { bridge.push(text); return reply; } });
  assert.equal(await copyText(answering({ ok: true, value: true }), nav, ADDRESS), true);
  assert.equal(await copyMessageText(answering({ ok: true, value: true }), nav, 'a message'), true);
  assert.equal(await copyText(answering({ ok: true, value: false }), nav, 'x'), false);
  assert.equal(await copyText(answering({ ok: false, error: 'locked' }), nav, 'y'), false);
  assert.equal(await copyText({ copyText: async () => { throw new Error('gone'); } }, nav, 'z'), false);
  assert.deepEqual(bridge, [ADDRESS, 'a message', 'x', 'y']);
  assert.deepEqual(page, []);
});
