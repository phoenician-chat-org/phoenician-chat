import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILDS, bridgedHost, buildDriver, runRenderer, settle,
} from './renderer-helpers.mjs';

const BUILD = 'tox-like';
const { brand } = BUILDS[BUILD];

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

async function chat(t, marks) {
  const net = BUILDS[BUILD].makeNet();
  const a = await bridgedHost(t, net, buildDriver(net, BUILD), { bridgeName: brand.bridgeName });
  const b = await bridgedHost(t, net, buildDriver(net, BUILD), { bridgeName: brand.bridgeName });
  await value(a.api.createProfile({ pin: 'pin-123456', confirm: 'pin-123456' }));
  await value(b.api.createProfile({ pin: 'pin-654321', confirm: 'pin-654321' }));
  const undone = [];
  const api = {
    ...a.api,
    overview: async () => {
      const result = await a.api.overview();
      if (!result.ok) return result;
      return { ...result, value: { ...result.value, contacts: result.value.contacts.map((c) => ({ ...c, ...marks })) } };
    },
    undoRefusal: async (arg) => {
      undone.push(arg);
      return a.api.undoRefusal(arg);
    },
  };
  const shown = await runRenderer(t, { brand, driver: a.driver, api });
  await settle(net, a, b);
  await value(b.api.addFriend({ toxId: (await value(a.api.overview())).myToxId, name: 'Alice' }));
  await settle(net, a, b);
  await value(a.api.acceptRequest({ ...(await value(a.api.overview())).requests[0], name: 'Bob' }));
  await settle(net, a, b);
  await shown.root.querySelector('.contact-item').click();
  await settle(net, a, b);
  return {
    net, a, b, undone, ...shown,
  };
}

const undoItem = (root) => root.querySelector('.conv-head [data-action="undo-refusal"]');

test('a contact with a refused key offers Undo refusal in its menu, which asks first and then undoes it', async (t) => {
  const s = await chat(t, { keyRefused: true, keyChangePending: false });
  const item = undoItem(s.root);
  assert.ok(item, 'the menu offers Undo refusal');
  assert.equal(item.textContent, 'Undo refusal');
  const asking = item.click();
  await settle(s.net, s.a, s.b);
  const dialog = s.doc.body.querySelector('.modal');
  assert.ok(dialog, 'a confirm shows first');
  assert.match(dialog.textContent, /If Bob sends the key you refused again, you are asked to accept it or keep the old key\./);
  assert.deepEqual(s.undone, []);
  await dialog.querySelectorAll('button').at(-1).click();
  await asking;
  await settle(s.net, s.a, s.b);
  assert.equal(s.undone.length, 1);
});

test('a contact without a refused key, or with a key change waiting, has no Undo refusal', async (t) => {
  const s = await chat(t, { keyRefused: false });
  assert.equal(undoItem(s.root), null);
  const waiting = await chat(t, { keyRefused: true, keyChangePending: true });
  assert.equal(undoItem(waiting.root), null);
});
