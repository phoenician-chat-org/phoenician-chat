import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { QR_FILE_NAME } from '../../desktop/renderer/qrExport.js';
import {
  BUILDS, ENGINE_ROOT, actions, bridgedHost, buildDriver, byAction, canvasEncoder, downloadLinks, revokedUrls, runRenderer, settle, textNodes,
} from './renderer-helpers.mjs';

function loadJsQR() {
  const module = { exports: {} };
  new Function('module', 'exports', fs.readFileSync(path.join(ENGINE_ROOT, 'lib/phoenician-core/js/lib/vendor/jsQR.js'), 'utf8'))(module, module.exports);
  return module.exports.default ?? module.exports;
}
const jsQR = loadJsQR();

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

async function unlocked(t, net, build) {
  const { brand } = BUILDS[build];
  const h = await bridgedHost(t, net, buildDriver(net, build), { bridgeName: brand.bridgeName });
  await value(h.api.createProfile({ pin: 'pin-123456', confirm: 'pin-123456' }));
  return h;
}

function withCopyRecorder(api, { answer = true } = {}) {
  const copies = [];
  return {
    copies,
    api: { ...api, copyQrImage: async (arg) => { copies.push(arg); return { ok: true, value: answer }; } },
  };
}

const buttonNamed = (node, label) => node.querySelectorAll('button').find((b) => b.textContent === label);

async function simplexAddressDialog(t, { api: makeApi = (api) => ({ api }) } = {}) {
  const net = BUILDS['simplex-like'].makeNet();
  const a = await unlocked(t, net, 'simplex-like');
  const made = makeApi(a.api);
  const shown = await runRenderer(t, { brand: BUILDS['simplex-like'].brand, driver: a.driver, api: made.api });
  const encoded = canvasEncoder(shown.doc);
  const links = downloadLinks(shown.doc);
  await settle(net, a);
  const opening = shown.root.querySelector('[data-action="my-address"]').click();
  await settle(net, a);
  const dialog = shown.doc.body.querySelector('.modal');
  assert.ok(dialog, 'a dialog shows');
  const address = await value(a.api.myAddress());
  return {
    ...shown, ...made, net, a, dialog, opening, address, encoded, links,
    async close() {
      await buttonNamed(dialog, 'Close').click();
      await opening;
    },
  };
}

test('the own address dialog has one Save QR image and one Copy QR image', async (t) => {
  const s = await simplexAddressDialog(t, { api: withCopyRecorder });
  assert.equal(actions(s.dialog).filter((a) => a === 'save-qr').length, 1);
  assert.equal(actions(s.dialog).filter((a) => a === 'copy-qr').length, 1);
  await s.close();
});

test('Save QR image downloads a PNG named contact-qr.png that decodes to the shown address, then revokes its URL', async (t) => {
  const s = await simplexAddressDialog(t);
  const revoked = revokedUrls(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await byAction(s.dialog, 'save-qr').click();
  assert.equal(s.links.length, 1);
  assert.equal(s.links[0].download, QR_FILE_NAME);
  assert.equal(s.encoded.length, 1);
  assert.equal(s.encoded[0].type, 'image/png');
  const { width, height, data } = s.encoded[0].painted;
  assert.equal(jsQR(data, width, height).data, s.address);
  assert.ok(!revoked.includes(s.links[0].href));
  t.mock.timers.tick(60_000);
  assert.ok(revoked.includes(s.links[0].href));
  t.mock.timers.reset();
  await s.close();
});

test('Copy QR image sends the shown text, and only it, to the bridge', async (t) => {
  const s = await simplexAddressDialog(t, { api: withCopyRecorder });
  await byAction(s.dialog, 'copy-qr').click();
  assert.deepEqual(s.copies, [{ text: s.address }]);
  assert.equal(s.dialog.querySelectorAll('.copy-status').length, 1);
  await s.close();
});

test('a copy the bridge refuses still shows one note and nothing else changes', async (t) => {
  const s = await simplexAddressDialog(t, { api: (api) => withCopyRecorder(api, { answer: false }) });
  const before = textNodes(s.dialog).length;
  await byAction(s.dialog, 'copy-qr').click();
  assert.equal(s.copies.length, 1);
  assert.equal(s.dialog.querySelectorAll('.copy-status').length, 1);
  assert.equal(textNodes(s.dialog).length, before + 1);
  await s.close();
});

test('without copyQrImage on the bridge there is no Copy QR image, and Save stays', async (t) => {
  const s = await simplexAddressDialog(t, {
    api: (api) => {
      const { copyQrImage, ...rest } = api;
      assert.equal(typeof copyQrImage, 'function');
      return { api: rest };
    },
  });
  assert.equal(byAction(s.dialog, 'copy-qr'), null);
  assert.ok(byAction(s.dialog, 'save-qr'));
  await s.close();
});

test('an invitation dialog has Copy QR image and no Save QR image', async (t) => {
  const net = BUILDS['simplex-like'].makeNet();
  const a = await unlocked(t, net, 'simplex-like');
  const { api, copies } = withCopyRecorder(a.api);
  const { root, doc } = await runRenderer(t, { brand: BUILDS['simplex-like'].brand, driver: a.driver, api });
  await settle(net, a);
  const opening = buttonNamed(root, '+ Invite a contact').click();
  await settle(net, a);
  doc.body.querySelector('[data-keep="invite-name"]').value = 'Bob';
  const making = doc.body.querySelector('.modal form.inline-form').dispatch('submit');
  await settle(net, a);
  const dialog = doc.body.querySelector('.modal');
  assert.equal(byAction(dialog, 'save-qr'), null);
  await byAction(dialog, 'copy-qr').click();
  const shownLink = dialog.querySelectorAll('.mono').map((node) => node.textContent)[0];
  assert.deepEqual(copies, [{ text: shownLink }]);
  await buttonNamed(dialog, 'Done').click();
  await making;
  await opening;
});

test('an address too long for a QR code has neither QR action', async (t) => {
  const long = `fake:${'a'.repeat(300)}`;
  const s = await simplexAddressDialog(t, {
    api: (api) => withCopyRecorder({ ...api, myAddress: async () => ({ ok: true, value: long }) }),
  });
  assert.equal(byAction(s.dialog, 'save-qr'), null);
  assert.equal(byAction(s.dialog, 'copy-qr'), null);
  assert.ok(byAction(s.dialog, 'copy'));
  await s.close();
});

test('tox-like: the own ID on the empty pane has both QR actions and copies the shown ID', async (t) => {
  const net = BUILDS['tox-like'].makeNet();
  const a = await unlocked(t, net, 'tox-like');
  const { api, copies } = withCopyRecorder(a.api);
  const { root } = await runRenderer(t, { brand: BUILDS['tox-like'].brand, driver: a.driver, api });
  await settle(net, a);
  const pane = root.querySelector('.conversation .empty');
  assert.ok(byAction(pane, 'save-qr'));
  await byAction(pane, 'copy-qr').click();
  const { myToxId } = await value(a.api.overview());
  assert.deepEqual(copies, [{ text: myToxId }]);
});
