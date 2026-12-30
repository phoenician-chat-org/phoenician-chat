import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILDS, actions, bridgedHost, buildDriver, byAction, dropEvent, fakeWorkers, imageFile, pasteEvent, runRenderer, settle, textNodes,
} from './renderer-helpers.mjs';

const TOX_ID = '76518406F6A9F2217E8DC487CC783C25CC16A15EB36FF32E335A235342C48A39218F515C39A6';
const LINK = 'fake-invite:00112233445566778899aabbccddeeff';

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

const buttonNamed = (node, label) => node.querySelectorAll('button').find((b) => textNodes(b)[0] === label);

async function until(check) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition never held');
}

async function shown(t, build, { state } = {}) {
  const workers = fakeWorkers(t);
  const net = BUILDS[build].makeNet();
  const { brand } = BUILDS[build];
  const h = await bridgedHost(t, net, buildDriver(net, build), { bridgeName: brand.bridgeName });
  await value(h.api.createProfile({ pin: 'pin-123456', confirm: 'pin-123456' }));
  const api = state ? { ...h.api, state: async () => { const r = await h.api.state(); return { ...r, value: { ...r.value, ...state } }; } } : h.api;
  const page = await runRenderer(t, { brand, driver: h.driver, api });
  await settle(net, h);
  return {
    ...page, net, h, workers, settled: () => settle(net, h),
  };
}

async function openForm(s, opener, keep) {
  const opening = buttonNamed(s.root, opener).click();
  await s.settled();
  const input = s.doc.body.querySelector(`[data-keep="${keep}"]`);
  assert.ok(input, `${keep} shows`);
  const form = s.doc.body.querySelector('.modal form');
  return {
    opening, input, form,
    async cancel() {
      await byAction(form, 'cancel').click();
      await opening;
    },
  };
}

const openAddForm = (s) => openForm(s, '+ Add contact', 'add-address');
const openLinkForm = (s) => openForm(s, 'Use a link I was given', 'connect-link');

test('tox-like: Open QR image on the add form fills the address from the picked file', async (t) => {
  const s = await shown(t, 'tox-like');
  const f = await openAddForm(s);
  assert.equal(actions(f.form).filter((a) => a === 'open-qr').length, 1);
  const picker = byAction(f.form, 'qr-file');
  assert.equal(picker.getAttribute('type'), 'file');
  const file = imageFile();
  picker.files = [file];
  const picking = picker.dispatch('change');
  await until(() => s.workers.length === 1);
  assert.equal(s.workers[0].options.type, 'module');
  assert.deepEqual(s.workers[0].posted, [{ blob: file }]);
  s.workers[0].reply({ text: TOX_ID });
  await picking;
  assert.equal(f.input.value, TOX_ID);
  assert.equal(s.doc.activeElement, f.input);
  assert.equal(s.workers[0].terminated, true);
  await f.cancel();
});

test('simplex-like: a pasted image on the link form fills the link and takes the paste', async (t) => {
  const s = await shown(t, 'simplex-like');
  const f = await openLinkForm(s);
  const event = pasteEvent([imageFile('shot.png')]);
  const pasting = f.form.dispatch('paste', event);
  await until(() => s.workers.length === 1);
  assert.equal(event.defaultPrevented, true);
  s.workers[0].reply({ text: LINK });
  await pasting;
  assert.equal(f.input.value, LINK);
  await f.cancel();
});

test('simplex-like: a dropped JPEG fills the link; dragging files over the form allows the drop', async (t) => {
  const s = await shown(t, 'simplex-like');
  const f = await openLinkForm(s);
  const over = dropEvent([imageFile('photo.jpg', 'image/jpeg')]);
  await f.form.dispatch('dragover', over);
  assert.equal(over.defaultPrevented, true);
  const drop = dropEvent([new File(['x'], 'notes.txt', { type: 'text/plain' }), imageFile('photo.jpg', 'image/jpeg')]);
  const dropping = f.form.dispatch('drop', drop);
  await until(() => s.workers.length === 1);
  assert.equal(s.workers[0].posted[0].blob.name, 'photo.jpg');
  s.workers[0].reply({ text: LINK });
  await dropping;
  assert.equal(f.input.value, LINK);
  await f.cancel();
});

test('a paste with only text, or a non-image file, is left to the browser and makes no worker', async (t) => {
  const s = await shown(t, 'simplex-like');
  const f = await openLinkForm(s);
  const text = pasteEvent([], LINK);
  await f.form.dispatch('paste', text);
  const gif = pasteEvent([new File(['GIF89a'], 'a.gif', { type: 'image/gif' })]);
  await f.form.dispatch('paste', gif);
  assert.equal(text.defaultPrevented, false);
  assert.equal(gif.defaultPrevented, false);
  assert.equal(s.workers.length, 0);
  await f.cancel();
});

test('a decode that answers after Cancel fills nothing and throws nothing', async (t) => {
  const s = await shown(t, 'simplex-like');
  const f = await openLinkForm(s);
  const pasting = f.form.dispatch('paste', pasteEvent([imageFile()]));
  await until(() => s.workers.length === 1);
  await f.cancel();
  s.workers[0].reply({ text: LINK });
  await pasting;
  assert.equal(f.input.value, '');
  assert.equal(s.doc.body.querySelector('.modal'), null);
});

test('a paste on a form that has closed fills nothing in the form open now, and the page has no paste listener', async (t) => {
  const s = await shown(t, 'tox-like');
  const add = await openAddForm(s);
  await add.cancel();
  const again = await openAddForm(s);
  const late = add.form.dispatch('paste', pasteEvent([imageFile()]));
  await until(() => s.workers.length === 1);
  s.workers[0].reply({ text: TOX_ID });
  await late;
  assert.equal(again.input.value, '');
  await s.doc.dispatch('paste', pasteEvent([imageFile()]));
  await s.doc.dispatch('drop', dropEvent([imageFile()]));
  assert.equal(s.workers.length, 1);
  await again.cancel();
});

test('a failed read shows one error in the form and leaves the input alone', async (t) => {
  const s = await shown(t, 'tox-like');
  const f = await openAddForm(s);
  f.input.value = 'typed';
  for (const error of ['NOT_FOUND', 'TOO_LARGE', 'TIMEOUT', 'FORMAT']) {
    const pasting = f.form.dispatch('paste', pasteEvent([imageFile()]));
    await until(() => s.workers.length > 0 && !s.workers.at(-1).terminated && s.workers.at(-1).posted.length === 1);
    s.workers.at(-1).reply({ error });
    await pasting;
    assert.equal(f.input.value, 'typed');
    assert.equal(f.form.querySelectorAll('.alert.error').length, 1);
  }
  await f.cancel();
});

test('with the native scanner there is no Open QR image and paste reads nothing', async (t) => {
  const s = await shown(t, 'tox-like', { state: { scanner: 'native' } });
  const f = await openAddForm(s);
  assert.equal(byAction(f.form, 'open-qr'), null);
  assert.equal(byAction(f.form, 'qr-file'), null);
  await f.form.dispatch('paste', pasteEvent([imageFile()]));
  assert.equal(s.workers.length, 0);
  await f.cancel();
});

test('the invitation form and the chat get no QR import', async (t) => {
  const s = await shown(t, 'simplex-like');
  assert.equal(byAction(s.root, 'open-qr'), null);
  const opening = buttonNamed(s.root, '+ Invite a contact').click();
  await s.settled();
  const form = s.doc.body.querySelector('.modal form');
  assert.equal(byAction(form, 'open-qr'), null);
  await byAction(form, 'cancel').click();
  await opening;
});

test('unlocking with the normal passphrase and with the duress passphrase creates no worker', async (t) => {
  const workers = fakeWorkers(t);
  const build = 'tox-like';
  const net = BUILDS[build].makeNet();
  const { brand } = BUILDS[build];
  const h = await bridgedHost(t, net, buildDriver(net, build), { bridgeName: brand.bridgeName });
  const utf8 = (text) => new TextEncoder().encode(text);
  const normal = 'harbour lantern copper 7';
  const duress = 'orchard falcon marble 3';
  await value(h.api.createProfile({ pin: normal, confirm: normal }));
  assert.equal(await value(h.host.handlers['profile:change-credentials']({
    current: utf8(normal), duress: utf8(duress), duressConfirm: utf8(duress), duressMode: 'set',
  })), true);
  for (const pin of [normal, duress]) {
    await h.api.lock();
    const page = await runRenderer(t, { brand, driver: h.driver, api: h.api });
    await settle(net, h);
    const pinInput = page.root.querySelector('.pin-input');
    assert.ok(pinInput, 'the unlock gate shows');
    pinInput.value = pin;
    await page.root.querySelector('form').dispatch('submit');
    await settle(net, h);
    assert.equal(page.root.querySelector('.pin-input'), null, 'unlocked');
  }
  assert.equal(workers.length, 0);
});

test('only the newest read in a form fills it: an older one that answers late changes nothing', async (t) => {
  const s = await shown(t, 'simplex-like');
  const f = await openLinkForm(s);
  const first = f.form.dispatch('drop', dropEvent([imageFile('slow.jpg', 'image/jpeg')]));
  await until(() => s.workers.length === 1);
  const second = f.form.dispatch('paste', pasteEvent([imageFile('right.png')]));
  await until(() => s.workers.length === 2);
  s.workers[1].reply({ text: LINK });
  await second;
  s.workers[0].reply({ text: 'fake-invite:ffffffffffffffffffffffffffffffff' });
  await first;
  assert.equal(f.input.value, LINK);
  assert.equal(f.form.querySelectorAll('.alert.error').length, 0);
  const third = f.form.dispatch('paste', pasteEvent([imageFile('wrong.png')]));
  await until(() => s.workers.length === 3);
  const fourth = f.form.dispatch('paste', pasteEvent([imageFile('also.png')]));
  await until(() => s.workers.length === 4);
  s.workers[3].reply({ text: LINK });
  await fourth;
  s.workers[2].reply({ error: 'NOT_FOUND' });
  await third;
  assert.equal(f.form.querySelectorAll('.alert.error').length, 0);
  await f.cancel();
});
