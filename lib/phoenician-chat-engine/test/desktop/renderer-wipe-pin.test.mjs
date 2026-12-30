import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILDS, buildDriver, bridgedHost, byAction, runRenderer, settle,
} from './renderer-helpers.mjs';

const PIN = 'harbour lantern copper 7';
const KEPT = 'orchard falcon marble 3';
const BUILD = 'simplex-like';
const { brand } = BUILDS[BUILD];

async function movedRenderer(t, { notMoved = null } = {}) {
  const net = BUILDS[BUILD].makeNet();
  const driver = buildDriver(net, BUILD);
  const h = await bridgedHost(t, net, driver, { bridgeName: brand.bridgeName });
  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  const room = {
    asked: true, lost: false, sent: [], notMoved,
  };
  const api = {
    ...h.api,
    async overview(arg) {
      const result = await h.api.overview(arg);
      const extra = {
        ...(room.asked ? { keepWipePin: true } : {}), ...(room.lost ? { wipePinLost: true } : {}), ...(room.notMoved ? { notMoved: room.notMoved } : {}),
      };
      return { ...result, value: { ...result.value, ...extra } };
    },
    async notMovedSeen() {
      room.sent.push('seen');
      room.notMoved = null;
      return { ok: true, value: true };
    },
    async keepWipePin(arg) {
      if (arg?.skip === true) {
        room.sent.push('skip');
        room.asked = false;
        room.lost = true;
        return { ok: true, value: true };
      }
      const typed = new TextDecoder().decode(arg.pin);
      room.sent.push(typed);
      if (typed !== KEPT) return { ok: true, value: false };
      room.asked = false;
      return { ok: true, value: true };
    },
  };
  const { root, doc } = await runRenderer(t, { brand, driver: h.driver, api });
  const step = () => settle(net, h);
  await step();
  return {
    root, doc, room, step,
  };
}

const dialog = (doc) => doc.body.querySelector('.modal');

async function typeAndPress(r, text, action) {
  dialog(r.doc).querySelector('input[data-action="pin-keep-wipe"]').value = text;
  byAction(dialog(r.doc), action).click();
  await r.step();
}

test('after a move the renderer asks before the chats; a wrong entry keeps the ask open, skip leaves the notice on the Wipe settings page only', async (t) => {
  const r = await movedRenderer(t);
  assert.ok(dialog(r.doc));
  assert.equal(r.doc.body.querySelector('[data-note="wipe-pin-lost"]'), null);
  await typeAndPress(r, 'wrong words here 1', 'keep-wipe-pin');
  assert.ok(dialog(r.doc));
  assert.equal(dialog(r.doc).querySelector('input[data-action="pin-keep-wipe"]').value, '');
  await typeAndPress(r, '', 'keep-wipe-skip');
  assert.equal(dialog(r.doc), null);
  assert.deepEqual(r.room.sent, ['wrong words here 1', 'skip']);
  await r.step();
  assert.equal(r.doc.body.querySelector('[data-note="wipe-pin-lost"]'), null);
  byAction(r.root, 'change-passphrase').click();
  await r.step();
  assert.equal(dialog(r.doc).querySelector('[data-note="wipe-pin-lost"]'), null);
  byAction(dialog(r.doc), 'duress').click();
  await r.step();
  assert.match(dialog(r.doc).querySelector('[data-note="wipe-pin-lost"]').textContent, /^Your Wipe Passphrase wasn't kept and doesn't wipe anything now\. Set it again, or remove it\.$/);
});

test('the old Wipe passphrase typed on the ask keeps it and no notice follows', async (t) => {
  const r = await movedRenderer(t);
  await typeAndPress(r, KEPT, 'keep-wipe-pin');
  assert.equal(dialog(r.doc), null);
  assert.deepEqual(r.room.sent, [KEPT]);
  assert.equal(r.root.querySelector('[data-note="wipe-pin-lost"]'), null);
});

test('the ask says the old Wipe passphrase wipes nothing until it is kept; after it, a notice lists what the move left out until it is seen', async (t) => {
  const notMoved = {
    contacts: ['Ana', 'Bo'], identities: 1, images: 0, vaultFiles: 2, groups: 0, devices: 0, name: false, cellFiles: ['media'],
  };
  const r = await movedRenderer(t, { notMoved });
  assert.match(dialog(r.doc).textContent, /enter it again to keep it\. Until you do, it won't wipe anything\. Otherwise, skip\./);
  await typeAndPress(r, KEPT, 'keep-wipe-pin');
  const items = [...dialog(r.doc).querySelectorAll('li')].map((li) => li.textContent);
  assert.deepEqual(items, [
    '2 contacts: Ana, Bo', '1 network identity, made new', '2 Vault files', 'The kept images, whose file had the wrong size',
  ]);
  byAction(dialog(r.doc), 'not-moved-ok').click();
  await r.step();
  assert.equal(dialog(r.doc), null);
  assert.deepEqual(r.room.sent, [KEPT, 'seen']);
});
