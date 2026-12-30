import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILDS, actions, assertSafetyGrid, buildDriver, bridgedHost, byAction, controlsWithoutAction, runRenderer, settle, submitCreate,
} from './renderer-helpers.mjs';

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

function assertEveryControlNamed(node, view) {
  const unnamed = controlsWithoutAction(node).map((c) => `${c.tagName} ${c.textContent || c.getAttribute('placeholder') || ''}`);
  assert.deepEqual(unnamed, [], `${view}: every control has a data-action`);
}

function assertActionsUnique(node, view) {
  const keyed = node.querySelectorAll('[data-action]')
    .map((c) => `${c.getAttribute('data-action')}#${c.getAttribute('data-id') ?? ''}`);
  assert.equal(new Set(keyed).size, keyed.length, `${view}: each data-action and data-id pair is unique: ${keyed}`);
}

function assertNamedView(node, view) {
  assertEveryControlNamed(node, view);
  assertActionsUnique(node, view);
}

async function openModal(doc, net, hosts, opening) {
  const pending = opening();
  await settle(net, ...hosts);
  const dialog = doc.body.querySelector('.modal');
  assert.ok(dialog, 'a dialog opens');
  return { dialog, pending };
}

async function closeModal(dialog, pending, action = 'cancel') {
  await byAction(dialog, action).click();
  await pending;
}

async function pair(t, build, wrap = (api) => api) {
  const { brand } = BUILDS[build];
  const net = BUILDS[build].makeNet();
  const a = await bridgedHost(t, net, buildDriver(net, build), { bridgeName: brand.bridgeName });
  const b = await bridgedHost(t, net, buildDriver(net, build), { bridgeName: brand.bridgeName });
  const shown = await runRenderer(t, { brand, driver: a.driver, api: wrap(a.api), clipboard: true });
  await settle(net, a, b);
  const creating = shown.root.querySelector('.gate');
  assert.ok(creating, 'the create gate shows');
  assertNamedView(creating, `${build} create gate`);
  byAction(creating, 'pin').value = 'pin-123456';
  byAction(creating, 'pin-confirm').value = 'pin-123456';
  await submitCreate(creating.querySelector('form'));
  await value(b.api.createProfile({ pin: 'pin-654321', confirm: 'pin-654321' }));
  await settle(net, a, b);
  assert.equal(shown.root.querySelector('.gate'), null, 'the profile is made through the gate');
  return {
    net, a, b, brand, hosts: [a, b], ...shown,
  };
}

async function linkFromB(s, build) {
  if (BUILDS[build].capabilities.addById) {
    await value(s.b.api.addFriend({ toxId: (await value(s.a.api.overview())).myToxId, name: 'Alice' }));
  } else {
    const { link } = await value(s.a.api.invite({ name: 'Bob' }));
    await value(s.b.api.connect({ link, name: 'Alice' }));
  }
  await settle(s.net, ...s.hosts);
}

async function acceptRequest({ root, net, hosts }) {
  byAction(root, 'request-name').value = 'Bob';
  await byAction(root, 'request-accept').click();
  await settle(net, ...hosts);
}

for (const build of Object.keys(BUILDS)) {
  test(`${build}: every control in the gate, the sidebar, a conversation and its dialogs has a data-action`, async (t) => {
    const s = await pair(t, build);
    const { root, doc, net, hosts } = s;
    assertNamedView(root, `${build} empty main view`);

    const opener = BUILDS[build].capabilities.addById ? 'open-add' : 'open-invite';
    const form = await openModal(doc, net, hosts, () => byAction(root, opener).click());
    assertNamedView(form.dialog, `${build} ${opener} form`);
    await closeModal(form.dialog, form.pending);

    await linkFromB(s, build);
    assertNamedView(root, `${build} main view with a request or a contact`);
    if (byAction(root, 'request-accept')) await acceptRequest(s);
    const [contactId] = root.querySelectorAll('[data-action="open-contact"]').map((c) => c.getAttribute('data-id'));
    assert.ok(contactId, 'the contact is listed');
    await byAction(root, 'open-contact', contactId).click();
    await settle(net, ...hosts);
    assert.ok(byAction(root, 'message'), 'the composer shows');
    assertNamedView(root, `${build} conversation`);

    await byAction(root, 'chat-menu').click();
    const safety = await openModal(doc, net, hosts, () => byAction(root, 'safety-number').click());
    assertNamedView(safety.dialog, `${build} safety number`);
    await closeModal(safety.dialog, safety.pending, 'close');

    const groups = await openModal(doc, net, hosts, () => root.querySelector('[data-action="new-group"]').click());
    assertNamedView(groups.dialog, `${build} new group`);
    await closeModal(groups.dialog, groups.pending);
  });
}

test('byAction finds a repeated control by its data-id, and actions lists what a view offers', async (t) => {
  const s = await pair(t, 'tox-like');
  await linkFromB(s, 'tox-like');
  const [requestId] = s.root.querySelectorAll('[data-action="request-accept"]').map((c) => c.getAttribute('data-id'));
  assert.ok(requestId, 'the request carries an id');
  assert.equal(byAction(s.root, 'request-accept', requestId), byAction(s.root, 'request-accept'));
  assert.equal(byAction(s.root, 'request-accept', `${requestId}-other`), null);
  assert.ok(actions(s.root).includes('request-decline'));
});

test('a replaced key shows no number until its accept is pressed, then the new one; nothing is sent before', async (t) => {
  const sent = [];
  const accepted = [];
  const s = await pair(t, 'tox-like', (api) => ({
    ...api,
    send: async (arg) => { sent.push(arg); return api.send(arg); },
    acceptKey: async (arg) => { accepted.push(arg); return api.acceptKey(arg); },
  }));
  const { root, doc, net, hosts } = s;
  await linkFromB(s, 'tox-like');
  await acceptRequest(s);
  const bob = (await value(s.a.api.overview())).contacts[0];
  const before = (await value(s.a.api.safetyNumber({ contactId: bob.id }))).digits;
  await byAction(root, 'open-contact', bob.id).click();
  await settle(net, ...hosts);

  const aliceId = (await value(s.b.api.overview())).contacts[0].id;
  await value(s.b.api.rotateKey({ contactId: aliceId }));
  await settle(net, ...hosts);
  assert.ok(byAction(root, 'accept-key'), 'the key change asks for a decision');

  byAction(root, 'message').value = 'hello';
  await byAction(root, 'send').click();
  await settle(net, ...hosts);
  assert.deepEqual(sent, [], 'nothing is sent while the key change waits');

  const asking = await openModal(doc, net, hosts, () => byAction(root, 'accept-key').click());
  assert.equal(asking.dialog.querySelector('.safety-digits'), null, 'the dialog shows no number before the accept');
  assert.doesNotMatch(asking.dialog.textContent, /\d{5} \d{5}/);
  assert.deepEqual(accepted, [], 'opening the dialog accepts nothing');
  await closeModal(asking.dialog, asking.pending, 'cancel');
  await settle(net, ...hosts);
  assert.deepEqual(accepted, [], 'cancelling accepts nothing');
  assert.deepEqual(sent, []);

  const accepting = await openModal(doc, net, hosts, () => byAction(root, 'accept-key').click());
  await closeModal(accepting.dialog, accepting.pending, 'confirm');
  await settle(net, ...hosts);
  assert.equal(accepted.length, 1);
  assert.equal(byAction(root, 'accept-key'), null, 'the key change is settled');
  assert.match(root.querySelector('.messages').textContent, /You accepted \S+'s new key\. Compare the new safety number/, 'the accept line stays after the transcript reloads');
  const after =(await value(s.a.api.safetyNumber({ contactId: bob.id }))).digits;
  assert.match(after, /^\d{5}( \d{5}){11}$/);
  assert.notEqual(after, before, 'the number to compare after the accept is the new one');
  byAction(root, 'message').value = 'hello again';
  await byAction(root, 'send').click();
  await settle(net, ...hosts);
  assert.equal(sent.length, 1, 'sending works once the key is accepted');
});

const turns = async () => {
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
};

async function openedContact(s) {
  await linkFromB(s, 'tox-like');
  await acceptRequest(s);
  const bob = (await value(s.a.api.overview())).contacts[0];
  await byAction(s.root, 'open-contact', bob.id).click();
  await settle(s.net, ...s.hosts);
  return bob;
}

test('the safety number dialog opens at once, fills in when the engine answers, and a second tap opens no second dialog', async (t) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const asked = [];
  const s = await pair(t, 'tox-like', (api) => ({
    ...api,
    safetyNumber: async (arg) => {
      asked.push(arg);
      await held;
      return api.safetyNumber(arg);
    },
  }));
  const { root, doc, net, hosts } = s;
  const bob = await openedContact(s);

  await byAction(root, 'chat-menu').click();
  const pending = byAction(root, 'safety-number').click();
  await turns();
  const dialogs = () => doc.body.querySelectorAll('.modal');
  assert.equal(dialogs().length, 1, 'the dialog is open before the engine answers');
  const [dialog] = dialogs();
  assert.equal(dialog.querySelectorAll('[data-note="safety-waiting"]').length, 1);
  assert.equal(byAction(dialog, 'verify').disabled, true, 'nothing can be marked verified before the number shows');

  await byAction(root, 'chat-menu').click();
  await byAction(root, 'safety-number').click();
  await turns();
  assert.equal(dialogs().length, 1, 'a second tap opens no second dialog');
  assert.equal(asked.length, 1);

  release();
  await settle(net, ...hosts);
  assert.equal(dialog.querySelectorAll('[data-note="safety-waiting"]').length, 0);
  assertSafetyGrid(dialog.querySelector('.safety-digits'), (await value(s.a.api.safetyNumber({ contactId: bob.id }))).digits);
  assert.equal(byAction(dialog, 'verify').disabled, false);
  await closeModal(dialog, pending, 'close');
  assert.equal(dialogs().length, 0);
});

test('a safety number the engine refuses closes the dialog and shows the error instead', async (t) => {
  const s = await pair(t, 'tox-like', (api) => ({
    ...api,
    safetyNumber: async () => ({ ok: false, error: 'refused for the test' }),
  }));
  const { root, doc, net, hosts } = s;
  await openedContact(s);
  await byAction(root, 'chat-menu').click();
  const pending = byAction(root, 'safety-number').click();
  await settle(net, ...hosts);
  const dialogs = doc.body.querySelectorAll('.modal');
  assert.equal(dialogs.length, 1, 'one dialog: the error');
  assert.equal(dialogs[0].querySelectorAll('.safety-digits').length, 0);
  await closeModal(dialogs[0], pending, 'confirm');
  await byAction(root, 'chat-menu').click();
  const again = byAction(root, 'safety-number').click();
  await settle(net, ...hosts);
  assert.equal(doc.body.querySelectorAll('.modal').length, 1, 'a later tap opens the dialog again');
  await closeModal(doc.body.querySelector('.modal'), again, 'confirm');
});
