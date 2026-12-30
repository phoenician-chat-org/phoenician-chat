import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILDS, bridgedHost, buildDriver, runRenderer, settle, textNodes,
} from './renderer-helpers.mjs';
import { keysChangedAgainWords, keysKeepChangingWords } from '../../desktop/renderer/words.js';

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

const lines = (root) => root.querySelector('.messages').textContent;

test('keys that keep changing show what happened and the one step, and the head says keys changing', async (t) => {
  const s = await chat(t, { keysKeepChanging: true });
  const banner = s.root.querySelector('[data-note="keys-keep-changing"]');
  assert.ok(banner, 'the banner shows');
  assert.equal(banner.querySelector('p').textContent, keysKeepChangingWords('Bob'));
  assert.ok(s.root.querySelector('[data-action="keys-keep-changing-rotate"]'), 'it offers Make new key');
  const head = textNodes(s.root.querySelector('.conv-head'));
  assert.ok(head.includes('keys changing'), head.join(' | '));
  assert.ok(!head.includes('new key'), 'nothing is waiting to be accepted');
});

test('the keys-keep-changing line in the conversation says what happened', () => {
  assert.equal(keysChangedAgainWords('Bob'), "Bob's key changed again before the last change finished.");
});

test('after Make new key the line says messages wait, and the banner waits for the contact to get the new key', async (t) => {
  const marks = {};
  const s = await chat(t, marks);
  await value(s.b.api.lock());
  await settle(s.net, s.a, s.b);
  await s.root.querySelector('[data-action="chat-menu"]').click();
  await settle(s.net, s.a, s.b);
  const asking = s.root.querySelector('[data-action="new-key"]').click();
  await settle(s.net, s.a, s.b);
  marks.handshake = 'pending';
  await s.doc.body.querySelector('.modal').querySelectorAll('button').at(-1).click();
  await asking;
  await settle(s.net, s.a, s.b);
  assert.equal(s.rotations.length, 1);
  assert.match(lines(s.root), /You made a new key\. Messages wait until Bob has it; Bob may be asked to accept it\./);
  assert.doesNotMatch(lines(s.root), /waiting for them to accept it/);
  const banner = s.root.querySelector('[data-note="new-key-made"]');
  assert.ok(banner, 'the new-key banner shows');
  assert.equal(banner.textContent, 'Waiting for Bob to get your new key. You can write once the keys are exchanged.');
  const tags = [...s.root.querySelectorAll('.tag')].map((x) => x.textContent);
  assert.ok(tags.includes('new key sent'), tags.join(', '));
  assert.ok(!tags.includes('waiting for them to accept'), tags.join(', '));
});

test('a first exchange keeps its own banner, not the new-key one', async (t) => {
  const s = await chat(t, { handshake: 'pending' });
  assert.equal(s.root.querySelector('[data-note="new-key-made"]'), null);
  assert.ok(![...s.root.querySelectorAll('.tag')].some((x) => x.textContent === 'new key sent'));
});
