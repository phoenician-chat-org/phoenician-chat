import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { resolvePolicy } from '../../src/policy/policy.js';
import { CHAT_MENU_WORDS, NOT_VERIFIED_WORDS } from '../../desktop/renderer/words.js';
import {
  BUILDS, buildDriver, bridgedHost, runRenderer, settle, buttons, textNodes,
} from './renderer-helpers.mjs';

const PIN = 'pin-123456';
const BUILD = 'simplex-like';
const { brand } = BUILDS[BUILD];
const CSS = await fs.readFile(new URL('../../desktop/renderer/app.css', import.meta.url), 'utf8');

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

function buttonNamed(node, label) {
  const found = node.querySelectorAll('button').find((b) => b.textContent === label);
  assert.ok(found, `no ${label} button`);
  return found;
}

async function befriended(t) {
  const net = BUILDS[BUILD].makeNet();
  const userSettings = [];
  const options = { policy: resolvePolicy({ drivers: [{ id: net.driver.id }], policy: { verificationProminent: true }, userSettings }), userSettings };
  const users = [];
  for (let i = 0; i < 2; i += 1) {
    const h = await bridgedHost(t, net, buildDriver(net, BUILD), { bridgeName: brand.bridgeName, ...options });
    await value(h.api.createProfile({ pin: PIN, confirm: PIN }));
    users.push(h);
  }
  const [a, b] = users;
  const { root, doc } = await runRenderer(t, { brand, driver: a.driver, api: a.api });
  const { link } = await value(a.api.invite({ name: 'Bob' }));
  await value(b.api.connect({ link, name: 'Alice' }));
  await settle(net, a, b);
  return {
    net, a, b, root, doc, quiet: () => settle(net, a, b),
  };
}

const topbarOf = (root) => root.querySelector('.topbar');
const shownOnChat = (root) => topbarOf(root).querySelectorAll('button').filter((b) => !b.classList.contains('off-chat')).map((b) => b.textContent);
const menuButtonOf = (root) => root.querySelector('.conv-head .head-menu-button');
const menuItemsOf = (root) => root.querySelector('.conv-head .head-menu-items');
const isOpen = (root) => !menuItemsOf(root).hasAttribute('hidden') && menuButtonOf(root).getAttribute('aria-expanded') === 'true';

test('with a chat open the narrow top bar keeps only Lock, and with none open every button shows', async (t) => {
  const { root, quiet } = await befriended(t);
  assert.ok(!topbarOf(root).classList.contains('chat-open'));
  assert.ok(buttons(topbarOf(root)).includes('Lock'));
  assert.ok(buttons(topbarOf(root)).length > 1, 'more than Lock without a chat');

  await root.querySelector('.contact-item').click();
  await quiet();
  assert.ok(topbarOf(root).classList.contains('chat-open'));
  assert.deepEqual(shownOnChat(root), ['Lock']);
  assert.ok(topbarOf(root).querySelectorAll('.net').every((n) => n.classList.contains('off-chat') || n.classList.contains('warn')), 'only a warning stays');
  const narrow = CSS.slice(CSS.indexOf('@media (max-width: 700px) {'));
  assert.ok(narrow.slice(0, narrow.indexOf('\n}\n')).includes('.topbar.chat-open .off-chat { display: none; }'), 'only the narrow layout hides them');
  assert.ok(!CSS.slice(0, CSS.indexOf('@media (max-width: 700px) {')).includes('.off-chat'), 'a wide window keeps the full top bar');

  await buttonNamed(root.querySelector('.conv-head'), '‹ Contacts').click();
  await quiet();
  assert.ok(!topbarOf(root).classList.contains('chat-open'));
});

test('the conversation head shows the contact and its marks, and its actions sit in one menu', async (t) => {
  const { root, quiet } = await befriended(t);
  await root.querySelector('.contact-item').click();
  await quiet();
  const head = root.querySelector('.conv-head');
  const outside = head.children.filter((n) => !n.classList.contains('head-menu'));
  assert.deepEqual(outside.filter((n) => n.tagName === 'BUTTON').map((b) => b.textContent), ['‹ Contacts', '×']);
  assert.deepEqual(outside.filter((n) => n.tagName === 'SELECT'), []);
  assert.ok(outside.flatMap(textNodes).includes('Bob'));
  assert.ok(outside.flatMap(textNodes).includes(NOT_VERIFIED_WORDS), 'the not-verified mark stays outside the menu');

  const items = buttons(menuItemsOf(root));
  assert.ok(items.includes('Safety number'));
  assert.ok(items.includes('Remove'));
  assert.ok(menuItemsOf(root).querySelector('.retention'), 'Keep messages is in the menu');
  const button = menuButtonOf(root);
  assert.equal(button.textContent, CHAT_MENU_WORDS);
  assert.equal(button.getAttribute('aria-haspopup'), 'true');
  assert.equal(button.getAttribute('aria-controls'), menuItemsOf(root).getAttribute('id'));
  assert.ok(!isOpen(root));
});

test('the menu opens and closes by its button, Escape, an outside click and a choice, and Safety number still opens the dialog', async (t) => {
  const { root, doc, quiet } = await befriended(t);
  await root.querySelector('.contact-item').click();
  await quiet();

  await menuButtonOf(root).click();
  assert.ok(isOpen(root));
  await menuButtonOf(root).click();
  assert.ok(!isOpen(root));

  await menuButtonOf(root).click();
  await root.querySelector('.conv-head .head-menu').dispatch('keydown', { key: 'Escape' });
  assert.ok(!isOpen(root));
  assert.equal(doc.activeElement, menuButtonOf(root), 'focus returns to the menu button');

  await menuButtonOf(root).click();
  await doc.dispatch('click', { target: buttonNamed(menuItemsOf(root), 'Safety number') });
  assert.ok(isOpen(root), 'a click inside keeps it open');
  await doc.dispatch('click', { target: root.querySelector('.messages') });
  assert.ok(!isOpen(root));

  await menuButtonOf(root).click();
  buttonNamed(menuItemsOf(root), 'Safety number').click();
  await quiet();
  assert.ok(!isOpen(root), 'a choice closes it');
  const dialog = doc.body.querySelector('.modal');
  assert.ok(dialog?.querySelector('.safety-digits'), 'the safety number dialog opens');
});

test('the menu stays open across a re-render of the same chat and is closed in another', async (t) => {
  const { root, b, quiet } = await befriended(t);
  await root.querySelector('.contact-item').click();
  await quiet();
  await menuButtonOf(root).click();
  const contactId = (await value(b.api.overview())).contacts[0].id;
  await value(b.api.send({ contactId, text: 'hi' }));
  await quiet();
  assert.ok(isOpen(root));
  await buttonNamed(root.querySelector('.conv-head'), '‹ Contacts').click();
  await quiet();
  await root.querySelector('.contact-item').click();
  await quiet();
  assert.ok(!isOpen(root));
});

const PANEL_WIDTH = 220;
const atLeft = { left: 12, right: 72, width: 60, top: 40, bottom: 76, height: 36 };
const atRight = { left: 290, right: 350, width: 60, top: 8, bottom: 44, height: 36 };
const alignOf = (root) => menuItemsOf(root).getAttribute('data-align') ?? null;

async function openWithButtonAt(root, rect) {
  menuButtonOf(root).rect = { ...rect };
  menuItemsOf(root).rect = { ...menuItemsOf(root).rect, width: PANEL_WIDTH };
  await menuButtonOf(root).click();
}

test('the menu opens from the button\'s left edge when it would leave the screen on the left, and to the left otherwise', async (t) => {
  const { root, quiet } = await befriended(t);
  await root.querySelector('.contact-item').click();
  await quiet();

  await openWithButtonAt(root, atLeft);
  assert.ok(isOpen(root));
  assert.equal(alignOf(root), 'start');
  await menuButtonOf(root).click();
  assert.equal(alignOf(root), null, 'closing drops the side');

  await openWithButtonAt(root, atRight);
  assert.ok(isOpen(root));
  assert.equal(alignOf(root), null);
});

test('the side chosen at open survives a re-render, and an unmeasured button does not flip it', async (t) => {
  const { root, b, quiet } = await befriended(t);
  await root.querySelector('.contact-item').click();
  await quiet();
  await openWithButtonAt(root, atLeft);
  const contactId = (await value(b.api.overview())).contacts[0].id;
  await value(b.api.send({ contactId, text: 'hi' }));
  await quiet();
  assert.ok(isOpen(root));
  assert.equal(alignOf(root), 'start');
  await menuButtonOf(root).click();
  assert.ok(!isOpen(root));

  await menuButtonOf(root).click();
  assert.ok(isOpen(root));
  assert.equal(alignOf(root), null, 'zero rects measure as fitting');
});
