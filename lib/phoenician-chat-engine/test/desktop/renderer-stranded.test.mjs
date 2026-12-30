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
  const rotations = [];
  const api = {
    ...a.api,
    overview: async () => {
      const result = await a.api.overview();
      if (!result.ok) return result;
      return { ...result, value: { ...result.value, contacts: result.value.contacts.map((c) => ({ ...c, ...marks })) } };
    },
    rotateKey: async (arg) => {
      rotations.push(arg);
      return a.api.rotateKey(arg);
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
    net, a, b, rotations, ...shown,
  };
}

const note = (root) => root.querySelector('[data-note="stranded"]');

test('a stranded conversation shows the note, and its New key button runs the New key flow with its confirm', async (t) => {
  const s = await chat(t, { stranded: true, strandedRing: false });
  assert.ok(note(s.root), 'the note shows');
  assert.equal(s.root.querySelector('[data-action="stranded-reset"]'), null);
  const asking = s.root.querySelector('[data-action="stranded-new-key"]').click();
  await settle(s.net, s.a, s.b);
  const dialog = s.doc.body.querySelector('.modal');
  assert.ok(dialog, 'the New key confirm shows first');
  assert.deepEqual(s.rotations, []);
  await dialog.querySelectorAll('button').at(-1).click();
  await asking;
  await settle(s.net, s.a, s.b);
  assert.equal(s.rotations.length, 1);
});

test('when the ring is still ahead the note offers Reset expiring keys first and holds New key back', async (t) => {
  const s = await chat(t, { stranded: true, strandedRing: true });
  assert.ok(s.root.querySelector('[data-action="stranded-reset"]'));
  assert.equal(s.root.querySelector('[data-action="stranded-new-key"]').disabled, true);
});

test('a conversation that is not stranded shows no note', async (t) => {
  const s = await chat(t, { stranded: false, strandedRing: false });
  assert.equal(note(s.root), null);
});
