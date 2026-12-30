import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILDS, CAPABILITY_LESS, buildsFor, actions, buildDriver, bridgedHost, runRenderer, settle, buttons, textNodes,
} from './renderer-helpers.mjs';

const MARKUP = '<img src=x onerror=alert(1)>';

async function unlocked(t, net, build, capabilities) {
  const { brand } = BUILDS[build];
  const h = await bridgedHost(t, net, buildDriver(net, build, capabilities), { bridgeName: brand.bridgeName });
  const created = await h.api.createProfile({ pin: 'pin-123456', confirm: 'pin-123456' });
  assert.equal(created.ok, true, created.error);
  return h;
}

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

function bubbleOf(root, text) {
  return root.querySelectorAll('.msg .text').find((node) => node.textContent === text)?.parentNode ?? null;
}

async function actOnBubble({ doc, net, hosts }, bubble, ...labels) {
  const acting = bubble.click();
  for (const label of labels) {
    await settle(net, ...hosts);
    await answerModal(doc, label);
  }
  await acting;
}

async function checkBubbleActions(view, { root, copied }, text, kept) {
  assert.equal(view.doc.body.querySelector('.modal'), null);
  assert.deepEqual(buttons(bubbleOf(root, text)), [], 'a text bubble carries no control of its own');

  await actOnBubble(view, bubbleOf(root, text), 'Copy text');
  assert.deepEqual(copied, [text]);
  assert.ok(bubbleOf(root, text).querySelector('[role="status"]'), 'the copy reports under the bubble');

  await actOnBubble(view, bubbleOf(root, text), 'Cancel');
  await actOnBubble(view, bubbleOf(root, text), 'Delete', 'Cancel');
  await settle(view.net, ...view.hosts);
  assert.ok(bubbleOf(root, text), 'cancelling keeps the bubble');
  assert.ok((await kept()).some((l) => l.text === text), 'cancelling keeps the kept line');

  await actOnBubble(view, bubbleOf(root, text), 'Delete', 'Delete');
  await settle(view.net, ...view.hosts);
  assert.equal(bubbleOf(root, text), null, 'the bubble is gone');
  assert.equal((await kept()).some((l) => l.text === text), false, 'the kept line is gone');
  assert.equal(view.doc.body.querySelector('.modal'), null);
}

test('a capability-less build still renders: no add, link, history or image controls, and the groups section', async (t) => {
  const net = BUILDS['tox-like'].makeNet();
  const a = await unlocked(t, net, 'tox-like', CAPABILITY_LESS);
  const { root } = await runRenderer(t, { brand: BUILDS['tox-like'].brand, driver: a.driver, api: a.api });
  await settle(net, a);
  const shown = buttons(root);
  assert.equal(shown.length, 4);
  assert.ok(root.querySelector('[data-action="change-passphrase"]'));
  assert.ok(root.querySelector('button.danger[data-action="new-identity"]'));
  assert.equal(root.querySelector('[data-action="clear-messages"]'), null);
  assert.equal(root.querySelector('[data-action="about"]'), null);
  const text = textNodes(root).join('\n');
  assert.match(text, /No contacts yet\./);
  assert.match(text, /No groups yet\./);
  assert.match(text, /This app keeps no copy of what you send or receive/);
  assert.doesNotMatch(text, /The same time is sent with your messages/);
  assert.equal(root.querySelector('input'), null);
});

for (const [build] of buildsFor('addById', 'invite', 'address')) {
  const { brand, capabilities } = BUILDS[build];

  test(`${build}: the renderer shows the controls its capabilities name and peer text only as text`, async (t) => {
    const net = BUILDS[build].makeNet();
    const a = await unlocked(t, net, build);
    const b = await unlocked(t, net, build);
    const { root, doc, copied } = await runRenderer(t, {
      brand, driver: a.driver, api: a.api, clipboard: true,
    });
    await settle(net, a, b);

    const shown = buttons(root);
    assert.deepEqual(actions(root.querySelector('header')), ['change-passphrase', 'vault', 'clear-messages', 'new-identity', 'lock']);
    assert.equal(textNodes(root).some((line) => line.startsWith(`Your ${brand.words.ownId ?? 'ID'} - `)), capabilities.addById);
    assert.equal(shown.includes('+ Add contact'), capabilities.addById);
    assert.equal(shown.includes('+ Invite a contact'), capabilities.invite);
    assert.equal(shown.includes('Use a link I was given'), capabilities.invite);
    assert.equal(root.querySelector('.sidebar [data-action="my-address"]') !== null, !capabilities.addById && capabilities.address);
    assert.ok(root.querySelector('button.danger[data-action="clear-messages"]'));
    assert.equal(doc.title, brand.productName);
    assert.ok(textNodes(root).includes(brand.words.connected ?? 'Connected'));
    assert.ok(textNodes(root).some((line) => line.startsWith(`Every message is sealed with a post-quantum hybrid key exchange and carried over ${brand.carrier}. `)));

    let bobId;
    if (capabilities.addById) {
      const overview = await value(a.api.overview());
      await value(b.api.addFriend({ toxId: overview.myToxId, name: 'Alice' }));
      await settle(net, a, b);
      const card = root.querySelector('.request');
      assert.ok(card, 'the request shows');
      assert.ok(textNodes(root).includes(brand.words.requests));
      const name = card.querySelector('input');
      name.value = MARKUP;
      await card.querySelector('button.primary').click();
      await settle(net, a, b);
      bobId = (await value(a.api.overview())).contacts[0].id;
    } else {
      const { contact, link } = await value(a.api.invite({ name: MARKUP }));
      await value(b.api.connect({ link, name: 'Alice' }));
      bobId = contact.id;
      await settle(net, a, b);
    }

    const item = root.querySelector('.contact-item');
    assert.ok(item, 'the contact shows');
    await item.click();
    await settle(net, a, b);
    assert.ok(root.querySelector('.composer textarea'));
    assert.ok(textNodes(root).includes(MARKUP), 'the contact name is one text node');

    const aliceId = (await value(b.api.overview())).contacts[0].id;
    await value(b.api.send({ contactId: aliceId, text: MARKUP }));
    await settle(net, a, b);
    const line = root.querySelectorAll('.msg .text').find((node) => node.textContent === MARKUP);
    assert.ok(line, 'the message shows');
    assert.ok(line.children.every((child) => child.nodeType === 3));
    assert.equal(buttons(root).includes('Image'), true);
    assert.ok(bobId);

    const system = root.querySelector('.messages .system');
    assert.ok(system, 'a system line shows');
    await system.click();
    assert.equal(doc.body.querySelector('.modal'), null, 'a system line opens nothing');

    await checkBubbleActions({ doc, net, hosts: [a, b] }, { root, copied }, MARKUP, () => value(a.api.history({ contactId: bobId })));
  });
}

function buttonNamed(node, label) {
  const found = node.querySelectorAll('button').find((b) => b.textContent === label);
  assert.ok(found, `no ${label} button`);
  return found;
}

async function answerModal(doc, label, fill = () => {}) {
  const dialog = doc.body.querySelector('.modal');
  assert.ok(dialog, 'a dialog shows');
  fill(dialog);
  await buttonNamed(dialog, label).click();
}

function qrCodes(node) {
  return node.querySelectorAll('svg').filter((svg) => svg.classList.contains('qr'));
}

test('tox-like: the empty pane shows the own ID as one QR code above the ID, and the build has no address button', async (t) => {
  const net = BUILDS['tox-like'].makeNet();
  const a = await unlocked(t, net, 'tox-like');
  const { root } = await runRenderer(t, { brand: BUILDS['tox-like'].brand, driver: a.driver, api: a.api });
  await settle(net, a);
  const pane = root.querySelector('.conversation .empty');
  assert.equal(qrCodes(pane).length, 1);
  assert.equal(pane.querySelector('svg').namespaceURI, 'http://www.w3.org/2000/svg');
  const { myToxId } = await value(a.api.overview());
  assert.ok(pane.querySelectorAll('.mono').some((node) => node.textContent === myToxId));
  assert.equal(root.querySelector('[data-action="my-address"]'), null);
});

for (const [build] of buildsFor()) {
  test(`${build}: neither the create gate nor the unlock gate has an About button`, async (t) => {
    const net = BUILDS[build].makeNet();
    const { brand } = BUILDS[build];
    const h = await bridgedHost(t, net, buildDriver(net, build), { bridgeName: brand.bridgeName });
    const creating = await runRenderer(t, { brand, driver: h.driver, api: h.api });
    await settle(net, h);
    assert.ok(creating.root.querySelector('.gate'), 'the create gate shows');
    assert.equal(creating.root.querySelector('[data-action="about"]'), null);

    await value(h.api.createProfile({ pin: 'pin-123456', confirm: 'pin-123456' }));
    await h.api.lock();
    const unlocking = await runRenderer(t, { brand, driver: h.driver, api: h.api });
    await settle(net, h);
    assert.ok(unlocking.root.querySelector('.gate'), 'the unlock gate shows');
    assert.equal(unlocking.root.querySelector('[data-action="about"]'), null);
  });
}

test('simplex-like: the sidebar address button asks the driver for the address once', async (t) => {
  const net = BUILDS['simplex-like'].makeNet();
  const a = await unlocked(t, net, 'simplex-like');
  let asked = 0;
  const api = { ...a.api, myAddress: async (arg) => { asked += 1; return a.api.myAddress(arg); } };
  const { root, doc } = await runRenderer(t, { brand: BUILDS['simplex-like'].brand, driver: a.driver, api });
  await settle(net, a);
  const opening = root.querySelector('.sidebar [data-action="my-address"]').click();
  await settle(net, a);
  const dialog = doc.body.querySelector('.modal');
  assert.ok(dialog, 'a dialog shows');
  assert.equal(asked, 1);
  await buttonNamed(dialog, 'Close').click();
  await opening;
});

test('simplex-like: a second tap while the address is still coming opens no second dialog', async (t) => {
  const net = BUILDS['simplex-like'].makeNet();
  const a = await unlocked(t, net, 'simplex-like');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const api = { ...a.api, myAddress: async (arg) => { await gate; return a.api.myAddress(arg); } };
  const { root, doc } = await runRenderer(t, { brand: BUILDS['simplex-like'].brand, driver: a.driver, api });
  await settle(net, a);
  const button = root.querySelector('.sidebar [data-action="my-address"]');
  const first = button.click();
  const second = button.click();
  release();
  await settle(net, a);
  assert.equal(doc.body.querySelectorAll('.modal').length, 1);
  await buttonNamed(doc.body.querySelector('.modal'), 'Close').click();
  await Promise.all([first, second]);
  await settle(net, a);
  assert.equal(doc.body.querySelectorAll('.modal').length, 0);
  const again = button.click();
  await settle(net, a);
  assert.equal(doc.body.querySelectorAll('.modal').length, 1, 'once closed, it opens again');
  await buttonNamed(doc.body.querySelector('.modal'), 'Close').click();
  await again;
});

test('simplex-like: an invitation dialog shows one QR code for its link', async (t) => {
  const net = BUILDS['simplex-like'].makeNet();
  const a = await unlocked(t, net, 'simplex-like');
  const { root, doc } = await runRenderer(t, { brand: BUILDS['simplex-like'].brand, driver: a.driver, api: a.api });
  await settle(net, a);
  const opening = buttonNamed(root, '+ Invite a contact').click();
  await settle(net, a);
  assert.equal(root.querySelector('form'), null, 'the form is in the modal, not in the page');
  doc.body.querySelector('[data-keep="invite-name"]').value = 'Bob';
  const making = doc.body.querySelector('.modal form.inline-form').dispatch('submit');
  await settle(net, a);
  const dialog = doc.body.querySelector('.modal');
  assert.ok(dialog, 'a dialog shows');
  assert.ok(textNodes(dialog).includes('Invitation for Bob'));
  assert.equal(qrCodes(dialog).length, 1);
  await buttonNamed(dialog, 'Done').click();
  await making;
  await opening;
});

test('simplex-like: an address too long for a QR code shows the "Too long" line and no code', async (t) => {
  const net = BUILDS['simplex-like'].makeNet();
  const a = await unlocked(t, net, 'simplex-like');
  const long = `fake:${'a'.repeat(300)}`;
  const api = { ...a.api, myAddress: async () => ({ ok: true, value: long }) };
  const { root, doc } = await runRenderer(t, { brand: BUILDS['simplex-like'].brand, driver: a.driver, api });
  await settle(net, a);
  const opening = root.querySelector('[data-action="my-address"]').click();
  await settle(net, a);
  const dialog = doc.body.querySelector('.modal');
  assert.ok(dialog, 'a dialog shows');
  assert.equal(qrCodes(dialog).length, 0);
  assert.ok(textNodes(dialog).includes('Too long for a QR code'));
  assert.ok(dialog.querySelectorAll('.mono').some((node) => node.textContent === long));
  await buttonNamed(dialog, 'Close').click();
  await opening;
});

async function connectedPair(t, build, net) {
  const { capabilities } = BUILDS[build];
  const a = await unlocked(t, net, build);
  const b = await unlocked(t, net, build);
  const shown = await runRenderer(t, {
    brand: BUILDS[build].brand, driver: a.driver, api: a.api, clipboard: true,
  });
  await settle(net, a, b);
  if (capabilities.addById) {
    await value(b.api.addFriend({ toxId: (await value(a.api.overview())).myToxId, name: 'Alice' }));
    await settle(net, a, b);
    await value(a.api.acceptRequest({ ...(await value(a.api.overview())).requests[0], name: 'Bob' }));
  } else {
    const { link } = await value(a.api.invite({ name: 'Bob' }));
    await value(b.api.connect({ link, name: 'Alice' }));
  }
  await settle(net, a, b);
  const bobId = (await value(a.api.overview())).contacts[0].id;
  return {
    a, b, bobId, ...shown,
  };
}

for (const [build] of buildsFor('addById')) {
  const { capabilities } = BUILDS[build];

  test(`${build}: the renderer creates a group, invites, sends, shows peer group text as text and acts on a proposal by capability`, async (t) => {
    const net = BUILDS[build].makeNet();
    const {
      a, b, bobId, root, doc, copied,
    } = await connectedPair(t, build, net);
    assert.ok(textNodes(root).includes('No groups yet.'));

    const opening = buttonNamed(root, '+ New group').click();
    await answerModal(doc, 'Create group', (dialog) => {
      dialog.querySelector('input').value = 'Crew';
      dialog.querySelector('input[type="checkbox"]').checked = true;
    });
    await opening;
    await settle(net, a, b);
    assert.ok(root.querySelector('.members'), 'the group conversation opens');
    assert.ok(textNodes(root).includes('Crew'));
    assert.ok(buttons(root).includes('Stop proposals'), 'the group takes proposals');
    assert.deepEqual(buttons(root.querySelector('.conv-head .head-menu-items')), ['Invite', 'Stop proposals', 'Leave'], 'the owner\'s group actions sit in the menu');
    assert.ok(root.querySelector('.topbar').classList.contains('chat-open'), 'an open group counts as a chat for the top bar');

    const inviting = buttonNamed(root, 'Invite').click();
    await answerModal(doc, 'Invite', (dialog) => { dialog.querySelector('select').value = bobId; });
    await inviting;
    await settle(net, a, b);
    const groupId = (await value(a.api.overview())).groups[0].id;
    const invited = (await value(b.api.overview())).groups[0];
    assert.equal(invited.invitation, true);
    await value(b.api.acceptGroupInvite({ groupId }));
    await settle(net, a, b);

    root.querySelector('.composer textarea').value = 'hello crew';
    await buttonNamed(root, 'Send').click();
    await settle(net, a, b);
    assert.ok(root.querySelectorAll('.msg.out .text').some((node) => node.textContent === 'hello crew'));
    assert.ok(textNodes(root).some((line) => / · delivered to 1 of 1$/.test(line)), 'the receipt counts');
    assert.deepEqual((await value(b.api.groupHistory({ groupId }))).map((l) => [l.kind, l.text]), [['in', 'hello crew']]);

    await value(b.api.sendGroup({ groupId, text: MARKUP }));
    await settle(net, a, b);
    const line = root.querySelectorAll('.msg .text').find((node) => node.textContent === MARKUP);
    assert.ok(line, 'the group message shows');
    assert.ok(line.children.every((child) => child.nodeType === 3));
    assert.ok(root.querySelectorAll('.msg .from').some((node) => node.textContent === 'Bob'));

    const dee = await unlocked(t, net, build);
    const proposed = capabilities.addById
      ? { address: (await value(dee.api.overview())).myToxId }
      : { link: (await value(dee.api.invite({ name: 'Owner' }))).link };
    await value(b.api.proposeToGroup({ groupId, name: 'Dee', ...proposed }));
    await settle(net, a, b, dee);
    const banner = root.querySelector('.banner');
    assert.ok(banner, 'the proposal shows to the owner');
    const act = capabilities.addById ? 'Add contact' : 'Connect';
    assert.deepEqual(buttons(banner), [act, 'Dismiss']);
    await buttonNamed(banner, act).click();
    await settle(net, a, b, dee);
    assert.equal(root.querySelector('.banner'), null, 'the proposal is done');
    assert.ok((await value(a.api.overview())).contacts.some((c) => c.name === 'Dee'));

    await checkBubbleActions({ doc, net, hosts: [a, b, dee] }, { root, copied }, MARKUP, () => value(a.api.groupHistory({ groupId })));
  });
}
