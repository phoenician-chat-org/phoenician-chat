import test from 'node:test';
import assert from 'node:assert/strict';
import { png } from './helpers.mjs';
import {
  BUILDS, actions, bridgedHost, buildDriver, byAction, canvasEncoder, downloadLinks, runRenderer, settle, submitCreate, textNodes,
} from './renderer-helpers.mjs';
import { PDF_VIEWER_ASSETS } from '../../desktop/assets.js';
import { SEALED_FILE_TYPE } from '../../desktop/renderer/image.js';
import { TEST_BLOCKS } from '../helpers/containerFiles.mjs';
import { CONTAINER_SIZES } from '../../lib/phoenician-core/js/lib/container.js';

const BUILD = 'tox-like';
const { brand } = BUILDS[BUILD];
const PIN = 'pin-123456';
const MARKUP = '<img src=x onerror=alert(1)>';
const VAULT_SCREEN_ACTIONS = ['store-add', 'store-add-file', 'store-take', 'store-take-file', 'store-card', 'store-view', 'store-seal', 'store-remove', 'quarantine-accept', 'quarantine-discard', 'container-size'];
const pdf = (text) => new TextEncoder().encode(`%PDF-1.7\n${text}`);

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

function withImageCodec(t) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  Object.defineProperty(globalThis, 'createImageBitmap', {
    value: async () => ({ width: 40, height: 30, close() {} }), configurable: true, writable: true,
  });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'createImageBitmap', saved);
    else delete globalThis.createImageBitmap;
  });
}

function objectUrlTypes(t) {
  const types = new Map();
  const create = URL.createObjectURL;
  URL.createObjectURL = (blob) => {
    const url = create.call(URL, blob);
    types.set(url, blob.type);
    return url;
  };
  t.after(() => { URL.createObjectURL = create; });
  return types;
}

function recorded(api, calls) {
  return Object.fromEntries(Object.entries(api).map(([name, fn]) => [name, name === 'onEvent' ? fn : async (arg) => {
    calls.push([name, arg]);
    return fn(arg);
  }]));
}

async function vaultView(t, {
  vaultMode = true, create = true, native = false, prepare = async () => {}, wrap = (api) => api,
} = {}) {
  const net = BUILDS[BUILD].makeNet();
  const h = await bridgedHost(t, net, buildDriver(net, BUILD), {
    bridgeName: brand.bridgeName, vaultMode, containerBlocks: TEST_BLOCKS, nativeImageSave: native,
  });
  if (create) await value(h.api.createProfile({ pin: PIN, confirm: PIN, ...(vaultMode ? { containerBytes: CONTAINER_SIZES[0] } : {}) }));
  await prepare(h);
  const calls = [];
  const saves = [];
  const api = wrap(recorded({
    ...h.api,
    saveImage: async (arg) => {
      saves.push(arg);
      return { ok: true, value: 'saved' };
    },
  }, calls));
  withImageCodec(t);
  const urlTypes = objectUrlTypes(t);
  const shown = await runRenderer(t, {
    brand, driver: h.driver, api, clipboard: true, assets: PDF_VIEWER_ASSETS,
  });
  canvasEncoder(shown.doc);
  const links = downloadLinks(shown.doc);
  await settle(net, h);
  return {
    net, h, calls, saves, links, urlTypes, ...shown,
  };
}

const called = (s, name) => s.calls.filter(([n]) => n === name).map(([, arg]) => arg);
const dialog = (s) => s.doc.body.querySelector('.modal');

async function answer(s, action, fill = () => {}) {
  await settle(s.net, s.h);
  const shown = dialog(s);
  assert.ok(shown, `a dialog shows for ${action}`);
  fill(shown);
  await byAction(shown, action).click();
}

async function pick(s, action, file, ...answers) {
  const input = byAction(s.root, `${action}-file`);
  assert.ok(input, `${action} has a file input`);
  input.files = [file];
  const picking = input.dispatch('change');
  for (const step of answers) await answer(s, ...[].concat(step));
  await picking;
  await settle(s.net, s.h);
}

async function addFile(s, bytes, name, title) {
  await pick(s, 'store-add', new File([bytes], name), ['confirm', (shown) => {
    if (title !== undefined) byAction(shown, 'store-title').value = title;
  }]);
}

async function act(s, action, id, ...answers) {
  const control = byAction(s.root, action, id);
  assert.ok(control, `${action} for ${id} shows`);
  const acting = control.click();
  for (const step of answers) await answer(s, ...[].concat(step));
  await acting;
  await settle(s.net, s.h);
}

const listedIds = async (s) => (await value(s.h.api.storeFiles())).map((f) => f.id);
const waitingIds = async (s) => (await value(s.h.api.quarantined())).map((f) => f.id);
const shownIds = (s, action) => s.root.querySelectorAll(`[data-action="${action}"]`).map((b) => b.getAttribute('data-id'));

test('the vault screen lists an added file, and a title with markup shows as text', async (t) => {
  const s = await vaultView(t);
  assert.deepEqual(shownIds(s, 'store-view'), []);
  await addFile(s, pdf('lease'), 'lease.pdf', MARKUP);
  const ids = await listedIds(s);
  assert.equal(ids.length, 1);
  assert.deepEqual(called(s, 'addToStore').map(({ mime, title }) => [mime, title]), [['application/pdf', MARKUP]]);
  assert.deepEqual(shownIds(s, 'store-view'), ids);
  assert.ok(textNodes(s.root).includes(MARKUP), 'the title is one text node');
  assert.equal(s.root.querySelectorAll('img').length, 0);
  assert.equal(dialog(s), null);
});

test('remove asks before anything is removed: Cancel keeps the file, the confirm removes it', async (t) => {
  const s = await vaultView(t);
  await addFile(s, pdf('keep'), 'keep.pdf');
  const [id] = await listedIds(s);
  const control = byAction(s.root, 'store-remove', id);
  const acting = control.click();
  await settle(s.net, s.h);
  assert.ok(dialog(s), 'a confirm shows');
  assert.deepEqual(called(s, 'removeFromStore'), []);
  assert.deepEqual(await listedIds(s), [id]);
  await byAction(dialog(s), 'cancel').click();
  await acting;
  await settle(s.net, s.h);
  assert.deepEqual(called(s, 'removeFromStore'), []);
  assert.deepEqual(await listedIds(s), [id]);
  assert.deepEqual(shownIds(s, 'store-view'), [id]);

  await act(s, 'store-remove', id, 'confirm');
  assert.deepEqual(called(s, 'removeFromStore'), [{ id }]);
  assert.deepEqual(await listedIds(s), []);
  assert.deepEqual(shownIds(s, 'store-view'), []);
});

test('a sealed file opened from disk waits in the quarantine: an accepted one moves to the list, a discarded one is gone', async (t) => {
  const sealed = [];
  const s = await vaultView(t, {
    prepare: async (h) => {
      for (const text of ['first', 'second']) {
        const id = await value(h.api.addToStore({ mime: 'application/pdf', title: text, bytes: pdf(text) }));
        sealed.push(await value(h.api.sealStoreFile({ id })));
        await value(h.api.removeFromStore({ id }));
      }
    },
  });
  for (const bytes of sealed) await pick(s, 'store-take', new File([bytes], 'file.phv'));
  const waiting = await waitingIds(s);
  assert.equal(waiting.length, 2);
  assert.deepEqual(shownIds(s, 'quarantine-accept').sort(), [...waiting].sort());
  assert.deepEqual(shownIds(s, 'store-view'), []);
  const [kept, dropped] = waiting;

  await act(s, 'quarantine-accept', kept);
  assert.deepEqual(await listedIds(s), [kept]);
  assert.deepEqual(shownIds(s, 'store-view'), [kept]);
  assert.deepEqual(shownIds(s, 'quarantine-accept'), [dropped]);

  await act(s, 'quarantine-discard', dropped, 'cancel');
  assert.deepEqual(await waitingIds(s), [dropped]);
  await act(s, 'quarantine-discard', dropped, 'confirm');
  assert.deepEqual(await waitingIds(s), []);
  assert.deepEqual(await listedIds(s), [kept]);
  assert.deepEqual(shownIds(s, 'quarantine-accept'), []);
  assert.deepEqual(shownIds(s, 'quarantine-discard'), []);
});

test('the device card shows the card the host gives and nothing that names another device', async (t) => {
  const s = await vaultView(t);
  const card = await value(s.h.api.storeCard());
  await act(s, 'store-card', undefined, ['confirm', (shown) => {
    assert.ok(textNodes(shown).includes(card.text));
  }]);
  assert.deepEqual(called(s, 'storeCard').length, 1);
  assert.deepEqual(called(s, 'vaultDevices'), []);
  assert.equal(dialog(s), null);
});

test('creating a profile in the vault mode passes the offered size: only the sizes that are on can be chosen', async (t) => {
  const s = await vaultView(t, { create: false });
  const gate = s.root.querySelector('.gate');
  const sizes = gate.querySelectorAll('[data-action="container-size"]');
  assert.deepEqual(sizes.map((i) => Number(i.getAttribute('data-id'))), [CONTAINER_SIZES[0]]);
  assert.deepEqual(sizes.map((i) => i.checked), [true]);
  byAction(gate, 'pin').value = PIN;
  byAction(gate, 'pin-confirm').value = PIN;
  await submitCreate(gate.querySelector('form'));
  await settle(s.net, s.h);
  assert.deepEqual(called(s, 'createProfile').map((arg) => arg.containerBytes), [CONTAINER_SIZES[0]]);
  assert.equal(s.root.querySelector('.gate'), null);
  assert.ok(byAction(s.root, 'store-add'), 'the vault screen is the home screen');
});

test('creating a profile passes the size the user picked', async (t) => {
  const asked = [];
  const s = await vaultView(t, {
    create: false,
    wrap: (api) => ({
      ...api,
      state: async () => {
        const reply = await api.state();
        return { ...reply, value: { ...reply.value, containerSizes: CONTAINER_SIZES.map((bytes) => ({ bytes, on: true })) } };
      },
      createProfile: async (arg) => {
        asked.push(arg);
        return { ok: false, error: 'stopped' };
      },
    }),
  });
  const gate = s.root.querySelector('.gate');
  const sizes = gate.querySelectorAll('[data-action="container-size"]');
  sizes[0].checked = false;
  sizes[2].checked = true;
  byAction(gate, 'pin').value = PIN;
  byAction(gate, 'pin-confirm').value = PIN;
  await submitCreate(gate.querySelector('form'));
  assert.deepEqual(asked.map((arg) => arg.containerBytes), [CONTAINER_SIZES[2]]);
});

for (const native of [false, true]) {
  test(`${native ? 'native save' : 'download'}: viewing a PDF and an image saves nothing, and Save sealed saves only the sealed type`, async (t) => {
    const s = await vaultView(t, { native });
    await addFile(s, pdf('report'), 'report.pdf');
    await addFile(s, png(2_000), 'photo.png');
    const files = await value(s.h.api.storeFiles());
    assert.equal(files.length, 2);
    const byType = Object.fromEntries(files.map((f) => [f.mime, f.id]));

    await act(s, 'store-view', byType['image/png'], ['cancel', (shown) => {
      const picture = shown.querySelector('[data-image-key]');
      assert.ok(picture, 'the image opens in the image view');
      assert.equal(picture.getAttribute('draggable'), 'false');
      assert.equal(picture.getAttribute('alt'), 'photo', 'the picture is named by its title');
    }]);
    await act(s, 'store-view', byType['application/pdf'], ['cancel', (shown) => {
      const view = shown.querySelector('.pdf-view');
      assert.ok(view, 'the PDF opens in the PDF view');
      assert.equal(view.getAttribute('draggable'), 'false');
    }]);
    assert.ok(called(s, 'readStoreFile').length >= 4, 'the bytes come from the host in ranges');
    assert.deepEqual(s.saves, []);
    assert.deepEqual(s.links, []);

    await act(s, 'store-seal', byType['application/pdf']);
    await act(s, 'store-view', byType['image/png'], 'store-seal');
    assert.deepEqual(called(s, 'sealStoreFile').map(({ id }) => id), [byType['application/pdf'], byType['image/png']]);
    if (native) {
      assert.deepEqual(s.saves.map((arg) => arg.mime), [SEALED_FILE_TYPE, SEALED_FILE_TYPE]);
      assert.deepEqual(s.links, []);
    } else {
      assert.deepEqual(s.saves, []);
      assert.deepEqual(s.links.map((link) => s.urlTypes.get(link.href)), [SEALED_FILE_TYPE, SEALED_FILE_TYPE]);
    }
    assert.deepEqual(s.copied, []);
    assert.equal(dialog(s), null);
  });
}

test('without vaultMode none of the vault screens exists, at create or after unlock', async (t) => {
  const s = await vaultView(t, { vaultMode: false, create: false });
  const gate = s.root.querySelector('.gate');
  assert.ok(gate);
  assert.deepEqual(actions(gate).filter((a) => VAULT_SCREEN_ACTIONS.includes(a)), []);
  byAction(gate, 'pin').value = PIN;
  byAction(gate, 'pin-confirm').value = PIN;
  await submitCreate(gate.querySelector('form'));
  await settle(s.net, s.h);
  assert.equal(s.root.querySelector('.gate'), null);
  assert.equal('containerBytes' in called(s, 'createProfile')[0], false);
  assert.deepEqual(actions(s.root).filter((a) => VAULT_SCREEN_ACTIONS.includes(a)), []);
  assert.deepEqual(called(s, 'storeFiles'), []);
  assert.deepEqual(called(s, 'quarantined'), []);
  assert.ok(byAction(s.root, 'vault'), 'the image Vault stays');
});

test('in the vault mode the home screen has no contact or conversation controls', async (t) => {
  const s = await vaultView(t);
  const shown = actions(s.root);
  for (const action of ['store-add', 'store-take', 'store-card']) assert.ok(shown.includes(action), action);
  assert.equal(s.root.querySelector('.sidebar'), null);
  assert.equal(s.root.querySelector('.composer'), null);
  assert.equal(byAction(s.root, 'vault'), null);
  assert.equal(byAction(s.root, 'clear-messages'), null);
});

test('a failing store read shows the error and no file list', async (t) => {
  const s = await vaultView(t, {
    prepare: async (h) => { await value(h.api.addToStore({ mime: 'application/pdf', title: 'kept', bytes: pdf('kept') })); },
    wrap: (api) => ({ ...api, storeFiles: async () => ({ ok: false, error: 'locked' }) }),
  });
  assert.ok(s.root.querySelector('.alert.error'), 'the error shows');
  assert.deepEqual(actions(s.root).filter((a) => VAULT_SCREEN_ACTIONS.includes(a)), []);
  assert.equal(s.root.querySelector('.vault-home').children.length, 1, 'the error alone');
});

test('a file the vault cannot take is refused before any store call, with an error', async (t) => {
  const s = await vaultView(t);
  for (const [name, bytes] of [
    ['empty.pdf', new Uint8Array(0)],
    ['page.html', new TextEncoder().encode('<html></html>')],
    ['wide.png', png(2_000, { w: 20_000, h: 100 })],
    ['huge.png', png(2_000, { w: 10_000, h: 10_000 })],
  ]) {
    await pick(s, 'store-add', new File([bytes], name), ['confirm', (shown) => {
      assert.equal(byAction(shown, 'store-title'), null, `${name}: no add dialog`);
    }]);
  }
  const big = new File([new Uint8Array(61 * 1024 * 1024)], 'big.pdf');
  await pick(s, 'store-add', big, 'confirm');
  await pick(s, 'store-take', new File([new Uint8Array(0)], 'empty.phv'), 'confirm');
  assert.deepEqual(called(s, 'addToStore'), []);
  assert.deepEqual(called(s, 'takeSealedFile'), []);
  assert.deepEqual(await listedIds(s), []);
});

test('a sealed file the host refuses shows a refusal, not the raw code, and nothing waits', async (t) => {
  const s = await vaultView(t);
  await pick(s, 'store-take', new File([new Uint8Array(200)], 'bad.phv'), ['confirm', (shown) => {
    assert.equal(textNodes(shown).some((text) => text.includes('CORRUPT')), false);
  }]);
  assert.equal(called(s, 'takeSealedFile').length, 1);
  assert.deepEqual(await waitingIds(s), []);
  assert.deepEqual(shownIds(s, 'quarantine-accept'), []);
});

for (const vaultMode of [true, false]) {
  test(`${vaultMode ? 'vault mode' : 'without vaultMode'}: a drag is stopped`, async (t) => {
    const s = await vaultView(t, { vaultMode });
    let stopped = 0;
    await s.doc.dispatch('dragstart', { preventDefault: () => { stopped += 1; } });
    assert.equal(stopped, 1);
  });
}
