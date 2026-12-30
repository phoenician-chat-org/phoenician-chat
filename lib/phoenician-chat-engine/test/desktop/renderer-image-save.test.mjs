import test from 'node:test';
import assert from 'node:assert/strict';
import { png } from './helpers.mjs';
import {
  BUILDS, actions, assertSafetyGrid, bridgedHost, buildDriver, buttons, byAction, canvasEncoder, downloadLinks, pickImage, revokedUrls, runRenderer, settle,
} from './renderer-helpers.mjs';

const BUILD = 'tox-like';
const { brand } = BUILDS[BUILD];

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

async function imageChat(t, { native }) {
  const net = BUILDS[BUILD].makeNet();
  const a = await bridgedHost(t, net, buildDriver(net, BUILD), { bridgeName: brand.bridgeName, nativeImageSave: native });
  const b = await bridgedHost(t, net, buildDriver(net, BUILD), { bridgeName: brand.bridgeName });
  await value(a.api.createProfile({ pin: 'pin-123456', confirm: 'pin-123456' }));
  await value(b.api.createProfile({ pin: 'pin-654321', confirm: 'pin-654321' }));
  const saves = [];
  const deletes = [];
  const sends = [];
  const picked = { bytes: null };
  const allows = [];
  const asks = [];
  const exports = [];
  const refusing = { exportImage: false };
  const ownSends = [];
  const marks = [];
  const routing = { transports: null, outcome: 'accepted' };
  const gates = { vaultImage: null, vaultImageReads: 0 };
  const fromDevices = {
    choices: null, files: null, acceptCode: null, calls: [],
  };
  const withoutFile = (id) => {
    fromDevices.files = fromDevices.files.filter((file) => file.id !== id);
  };
  let announced = 0;
  const historyLines = { map: (lines) => lines };
  const api = {
    ...a.api,
    history: async (arg) => {
      const result = await a.api.history(arg);
      return result.ok ? { ...result, value: historyLines.map(result.value) } : result;
    },
    onEvent: (callback) => a.api.onEvent((event) => {
      if (event.type !== 'image:announced') return callback(event);
      announced += 1;
      return callback(announced === 1 ? { ...event, expiring: false } : event);
    }),
    saveImage: async (arg) => {
      saves.push({ ...arg, bytes: Uint8Array.from(arg.bytes) });
      return { ok: true, value: 'saved' };
    },
    allowExport: async (arg) => {
      allows.push(arg);
      return a.api.allowExport(arg);
    },
    askExport: async (arg) => {
      asks.push(arg);
      return a.api.askExport(arg);
    },
    exportImage: async (arg) => {
      exports.push(arg);
      return refusing.exportImage ? { ok: false, error: 'refused' } : a.api.exportImage(arg);
    },
    deleteMessage: async (arg) => {
      deletes.push(arg);
      return a.api.deleteMessage(arg);
    },
    sendImage: async (arg) => {
      sends.push(arg);
      return a.api.sendImage(arg);
    },
    pickSealedFile: async () => ({ ok: true, value: picked.bytes }),
    overview: async () => {
      const result = await a.api.overview();
      if (!routing.transports || !result.ok) return result;
      return { ...result, value: { ...result.value, transports: routing.transports, contacts: result.value.contacts.map((c) => ({ ...c, transport: 'switched-off' })) } };
    },
    sendVaultFileToDevice: async (arg) => {
      ownSends.push(arg);
      return { ok: true, value: { outcome: routing.outcome } };
    },
    markOwnDevice: async (arg) => {
      marks.push(arg);
      return a.api.markOwnDevice(arg);
    },
    sendChoices: async (arg) => (fromDevices.choices ? { ok: true, value: fromDevices.choices } : a.api.sendChoices(arg)),
    deviceFiles: async () => (fromDevices.files ? { ok: true, value: fromDevices.files.map((file) => ({ ...file })) } : a.api.deviceFiles()),
    acceptDeviceFile: async (arg) => {
      fromDevices.calls.push(['accept', arg.id]);
      if (fromDevices.acceptCode) return { ok: true, value: { code: fromDevices.acceptCode } };
      withoutFile(arg.id);
      return { ok: true, value: { vaultId: 'AAAAAAAAAAAAAAAAAAAAAA' } };
    },
    discardDeviceFile: async (arg) => {
      fromDevices.calls.push(['discard', arg.id]);
      withoutFile(arg.id);
      return { ok: true, value: true };
    },
    vaultImage: async (arg) => {
      gates.vaultImageReads += 1;
      await gates.vaultImage;
      return a.api.vaultImage(arg);
    },
  };

  withImageCodec(t);
  const revoked = revokedUrls(t);
  const shown = await runRenderer(t, { brand, driver: a.driver, api });
  canvasEncoder(shown.doc);
  const links = downloadLinks(shown.doc);
  await settle(net, a, b);
  await value(b.api.addFriend({ toxId: (await value(a.api.overview())).myToxId, name: 'Alice' }));
  await settle(net, a, b);
  await value(a.api.acceptRequest({ ...(await value(a.api.overview())).requests[0], name: 'Bob' }));
  await settle(net, a, b);
  await shown.root.querySelector('.contact-item').click();
  await settle(net, a, b);
  const aliceId = (await value(b.api.overview())).contacts[0].id;
  return {
    net, a, b, aliceId, saves, deletes, sends, picked, links, revoked, historyLines, allows, asks, exports, refusing, ownSends, marks, routing, gates, fromDevices, ...shown,
  };
}

const imageBubbles = (root) => root.querySelectorAll('.msg').filter((node) => node.querySelector('[data-image-key]'));

async function sheetButtons(s, bubble) {
  const opening = bubble.click();
  await settle(s.net, s.a, s.b);
  const dialog = s.doc.body.querySelector('.modal');
  assert.ok(dialog, 'a dialog shows');
  const shown = buttons(dialog);
  await dialog.querySelectorAll('button').find((node) => node.textContent === 'Cancel').click();
  await opening;
  return shown;
}

async function choose(s, bubble, ...labels) {
  const acting = bubble.click();
  for (const label of labels) {
    await settle(s.net, s.a, s.b);
    const dialog = s.doc.body.querySelector('.modal');
    assert.ok(dialog, `a dialog shows for ${label}`);
    await dialog.querySelectorAll('button').find((node) => node.textContent === label).click();
  }
  await acting;
  await settle(s.net, s.a, s.b);
}

async function receiveShownImage(s, options = {}) {
  await value(s.b.api.sendImage({ contactId: s.aliceId, bytes: png(2000), ...options }));
  await settle(s.net, s.a, s.b);
  const bubble = imageBubbles(s.root).at(-1);
  assert.ok(bubble.querySelector('.image-placeholder'), 'the image waits behind a placeholder');
  return bubble;
}

async function loadImage(s) {
  await imageBubbles(s.root).at(-1).querySelector('.image-placeholder').click();
  await settle(s.net, s.a, s.b);
  const picture = imageBubbles(s.root).at(-1).querySelector('img');
  assert.ok(picture, 'the picture shows');
  return picture.getAttribute('src');
}

test('no image bubble offers a save to disk: the sheet has Save to Vault for a non-expiring image and never Save image or Save sealed', async (t) => {
  const s = await imageChat(t, { native: true });
  await receiveShownImage(s, { expiring: false });
  await loadImage(s);
  const buttons = await sheetButtons(s, imageBubbles(s.root).at(-1));
  assert.ok(buttons.includes('Save to Vault'));
  assert.equal(buttons.some((b) => b === 'Save image' || b === 'Save sealed'), false);
  assert.equal(s.saves.length, 0);
});

test('a shown chat image cannot be dragged out: the picture is not draggable and a drag from it is cancelled', async (t) => {
  const s = await imageChat(t, { native: true });
  await receiveShownImage(s, { expiring: false });
  await loadImage(s);
  const picture = imageBubbles(s.root).at(-1).querySelector('img');
  assert.equal(picture.getAttribute('draggable'), 'false');
  let stopped = 0;
  await s.doc.dispatch('dragstart', { target: picture, preventDefault: () => { stopped += 1; } });
  assert.equal(stopped, 1);
  assert.equal(s.saves.length, 0);
});

test('Delete on a live image line removes the bubble, revokes its picture and deletes the kept copy', async (t) => {
  const s = await imageChat(t, { native: true });
  await receiveShownImage(s);
  const url = await loadImage(s);
  await choose(s, imageBubbles(s.root).at(-1), 'Delete', 'Delete');
  assert.equal(imageBubbles(s.root).length, 0, 'the bubble is gone');
  assert.ok(s.revoked.includes(url), 'the cached picture is revoked');
  assert.equal(s.deletes.length, 1);
  await reloadHistory(s);
  assert.equal(imageBubbles(s.root).length, 0, 'it does not come back from history');
});

async function reloadHistory(s) {
  await s.root.querySelector('.retention').querySelectorAll('button').find((b) => b.getAttribute('data-value') === 'forever').click();
  await settle(s.net, s.a, s.b);
}

const transcriptOf = (root) => root.querySelectorAll('.msg').map((node) => (node.querySelector('[data-image-key]') ? 'image' : node.querySelector('.text')?.textContent ?? null)).filter((line) => line !== null);

test('after a forced history load a kept image sits at its place among the text lines and opens from its cell', async (t) => {
  const s = await imageChat(t, { native: true });
  await value(s.b.api.send({ contactId: s.aliceId, text: 'before' }));
  await settle(s.net, s.a, s.b);
  await receiveShownImage(s);
  await value(s.b.api.send({ contactId: s.aliceId, text: 'after' }));
  await settle(s.net, s.a, s.b);
  assert.deepEqual(transcriptOf(s.root), ['before', 'image', 'after']);

  await reloadHistory(s);
  assert.deepEqual(transcriptOf(s.root), ['before', 'image', 'after'], 'one image bubble, in its place');
  await loadImage(s);
});

test('a history image line whose copy is gone renders as failed and cannot be tapped', async (t) => {
  const s = await imageChat(t, { native: true });
  const placeholder = await receiveShownImage(s);
  assert.equal(placeholder.querySelector('.image-placeholder').disabled, false, 'a fresh image can be tapped');
  s.historyLines.map = (lines) => lines.map((l) => (l.image ? { ...l, image: { ...l.image, state: 'gone' } } : l));
  await reloadHistory(s);
  const bubble = imageBubbles(s.root).at(-1);
  assert.ok(bubble, 'the line stays');
  assert.equal(bubble.querySelector('.image-placeholder').disabled, true);
  assert.equal(bubble.querySelector('img'), null);
});

test('Delete on an image line loaded from history deletes the kept entry too', async (t) => {
  const s = await imageChat(t, { native: true });
  await receiveShownImage(s);
  await reloadHistory(s);
  await choose(s, imageBubbles(s.root).at(-1), 'Delete', 'Delete');
  assert.equal(imageBubbles(s.root).length, 0);
  assert.equal(s.deletes.length, 1);
  assert.deepEqual((await value(s.a.api.history({ contactId: s.deletes[0].contactId }))).filter((l) => l.image), []);
});

test('a picked image waits for the expiring choice: Cancel sends nothing, each choice reaches the host as its boolean, and only a non-expiring one offers Save to Vault', async (t) => {
  const s = await imageChat(t, { native: true });
  const dialog = await pickImage(s.root, s.doc, 'cancel');
  assert.ok(dialog, 'the choice is offered before anything is sent');
  await settle(s.net, s.a, s.b);
  assert.deepEqual(s.sends, []);
  assert.equal(imageBubbles(s.root).length, 0);

  await pickImage(s.root, s.doc, 'nonExpiring');
  await settle(s.net, s.a, s.b);
  await pickImage(s.root, s.doc, 'expiring');
  await settle(s.net, s.a, s.b);
  assert.deepEqual(s.sends.map((arg) => arg.expiring), [false, true]);
  const [kept, expiring] = imageBubbles(s.root);
  assert.ok((await sheetButtons(s, kept)).includes('Save to Vault'));
  assert.equal((await sheetButtons(s, expiring)).includes('Save to Vault'), false);
});


test('Save to Vault is offered only for a non-expiring image, and the Vault dialog lists the copy until Remove', async (t) => {
  const s = await imageChat(t, { native: true });
  await receiveShownImage(s, { expiring: false });
  await loadImage(s);
  const nonExpiring = imageBubbles(s.root).at(-1);
  await receiveShownImage(s);
  await loadImage(s);
  const expiring = imageBubbles(s.root).at(-1);
  assert.equal((await sheetButtons(s, expiring)).includes('Save to Vault'), false);
  assert.ok((await sheetButtons(s, nonExpiring)).includes('Save to Vault'));
  await choose(s, nonExpiring, 'Save to Vault');
  assert.equal((await value(s.a.api.vaultFiles())).length, 1);

  const opening = s.root.querySelector('[data-action="vault"]').click();
  await settle(s.net, s.a, s.b);
  let dialog = s.doc.body.querySelector('.modal');
  const fileButton = dialog.querySelectorAll('button').find((b) => b.getAttribute('data-action') === 'vault-file');
  assert.ok(fileButton, 'the kept file is listed');
  await fileButton.click();
  await settle(s.net, s.a, s.b);
  dialog = s.doc.body.querySelector('.modal');
  assert.ok(dialog.querySelector('img'), 'the file shows');
  await dialog.querySelectorAll('button').find((b) => b.textContent === 'Remove').click();
  await settle(s.net, s.a, s.b);
  await s.doc.body.querySelector('.modal').querySelectorAll('button').find((b) => b.textContent === 'Remove').click();
  await settle(s.net, s.a, s.b);
  dialog = s.doc.body.querySelector('.modal');
  assert.equal(dialog.querySelectorAll('button').some((b) => b.getAttribute('data-action') === 'vault-file'), false, 'the Vault is empty again');
  await dialog.querySelectorAll('button').at(-1).click();
  await opening;
  assert.deepEqual(await value(s.a.api.vaultFiles()), []);
});

test('a received image names its expiry on arrival, before it is opened or read back from history', async (t) => {
  const s = await imageChat(t, { native: true });
  const metaOf = (bubble) => bubble.querySelector('.meta').textContent;
  await receiveShownImage(s, { expiring: false });
  await receiveShownImage(s, { expiring: true });
  const [nonExpiring, expiring] = imageBubbles(s.root);
  assert.ok(metaOf(nonExpiring).endsWith('non-expiring'), metaOf(nonExpiring));
  assert.ok(metaOf(expiring).endsWith('expiring') && !metaOf(expiring).includes('non-'), metaOf(expiring));
});

const EXPORT_ACTIONS = ['export', 'ask-export', 'allow-export', 'allow-export-again'];
const exportActions = (shown) => shown.filter((action) => EXPORT_ACTIONS.includes(action));
const lastBubble = (s) => imageBubbles(s.root).at(-1);

async function sheetActions(s, bubble) {
  const opening = bubble.click();
  await settle(s.net, s.a, s.b);
  const dialog = s.doc.body.querySelector('.modal');
  assert.ok(dialog, 'a dialog shows');
  const shown = actions(dialog);
  await byAction(dialog, 'cancel').click();
  await opening;
  return shown;
}

async function act(s, bubble, ...steps) {
  const acting = bubble.click();
  for (const step of steps) {
    await settle(s.net, s.a, s.b);
    const dialog = s.doc.body.querySelector('.modal');
    assert.ok(dialog, `a dialog shows for ${step}`);
    const control = byAction(dialog, step);
    assert.ok(control, `the dialog has ${step}`);
    await control.click();
  }
  await acting;
  await settle(s.net, s.a, s.b);
}

async function receiveLoaded(s, options) {
  const { id } = await value(s.b.api.sendImage({ contactId: s.aliceId, bytes: png(2000), ...options }));
  await settle(s.net, s.a, s.b);
  await loadImage(s);
  return id;
}

test('a sent non-expiring image offers allow-export and export; a cancelled confirm sends nothing, a confirmed one calls allowExport once, and the repeat asks again', async (t) => {
  const s = await imageChat(t, { native: true });
  await pickImage(s.root, s.doc, 'nonExpiring');
  await settle(s.net, s.a, s.b);
  assert.deepEqual(exportActions(await sheetActions(s, lastBubble(s))), ['export', 'allow-export']);

  await act(s, lastBubble(s), 'allow-export', 'cancel');
  assert.deepEqual(s.allows, []);
  await act(s, lastBubble(s), 'allow-export', 'confirm');
  assert.equal(s.allows.length, 1);
  assert.deepEqual(exportActions(await sheetActions(s, lastBubble(s))), ['export', 'allow-export-again']);
  await act(s, lastBubble(s), 'allow-export-again', 'cancel');
  assert.equal(s.allows.length, 1);
  await act(s, lastBubble(s), 'allow-export-again', 'confirm');
  assert.equal(s.allows.length, 2);

  await act(s, lastBubble(s), 'export', 'cancel');
  assert.deepEqual([s.exports, s.saves], [[], []]);
  await act(s, lastBubble(s), 'export', 'confirm');
  assert.equal(s.exports.length, 1);
  assert.deepEqual(s.saves.map((save) => [save.mime, [...save.bytes]]), [['image/png', [...s.sends[0].bytes]]]);

  await reloadHistory(s);
  assert.deepEqual(exportActions(await sheetActions(s, lastBubble(s))), ['export', 'allow-export-again'], 'the kept line reads the same');
});

test('a received non-expiring image offers export only after its sender allows it, then saves the picture', async (t) => {
  const s = await imageChat(t, { native: true });
  const id = await receiveLoaded(s, { expiring: false });
  assert.deepEqual(exportActions(await sheetActions(s, lastBubble(s))), ['ask-export']);
  assert.ok((await sheetActions(s, lastBubble(s))).includes('vault'));
  await value(s.b.api.allowExport({ contactId: s.aliceId, imageId: id }));
  await settle(s.net, s.a, s.b);
  assert.deepEqual(exportActions(await sheetActions(s, lastBubble(s))), ['export']);
  await act(s, lastBubble(s), 'export', 'confirm');
  assert.deepEqual(s.saves.map((save) => [save.mime, [...save.bytes]]), [['image/png', [...png(2000)]]]);
  assert.deepEqual(s.allows, []);
});

test('an expiring image, sent or received, and an image whose copy is gone offer no export control', async (t) => {
  const s = await imageChat(t, { native: true });
  await pickImage(s.root, s.doc, 'expiring');
  await settle(s.net, s.a, s.b);
  assert.deepEqual(exportActions(await sheetActions(s, lastBubble(s))), []);
  await receiveLoaded(s, { expiring: false });
  const expiring = await receiveLoaded(s, { expiring: true });
  await value(s.b.api.allowExport({ contactId: s.aliceId, imageId: expiring })).catch(() => {});
  await settle(s.net, s.a, s.b);
  assert.deepEqual(exportActions(await sheetActions(s, lastBubble(s))), []);

  const gone = await imageChat(t, { native: true });
  const { id } = await value(gone.b.api.sendImage({ contactId: gone.aliceId, bytes: png(2000), expiring: false }));
  await settle(gone.net, gone.a, gone.b);
  await value(gone.b.api.allowExport({ contactId: gone.aliceId, imageId: id }));
  await settle(gone.net, gone.a, gone.b);
  gone.historyLines.map = (lines) => lines.map((l) => (l.image ? { ...l, image: { ...l.image, state: 'gone' } } : l));
  await reloadHistory(gone);
  assert.deepEqual(exportActions(await sheetActions(gone, lastBubble(gone))), []);
});

test('an export the engine refuses saves nothing, natively or as a download', async (t) => {
  for (const native of [true, false]) {
    const s = await imageChat(t, { native });
    await pickImage(s.root, s.doc, 'nonExpiring');
    await settle(s.net, s.a, s.b);
    s.refusing.exportImage = true;
    await act(s, lastBubble(s), 'export', 'confirm', 'confirm');
    assert.equal(s.exports.length, 1);
    assert.deepEqual([s.saves, s.links], [[], []]);
    s.refusing.exportImage = false;
    await act(s, lastBubble(s), 'export', 'confirm');
    assert.deepEqual([s.saves.length, s.links.length], native ? [1, 0] : [0, 1]);
  }
});

test('a Vault file offers vault-export only when it carries the permission, and saving it goes through exportVaultImage', async (t) => {
  const s = await imageChat(t, { native: true });
  const id = await receiveLoaded(s, { expiring: false });
  await act(s, lastBubble(s), 'vault');
  await value(s.b.api.allowExport({ contactId: s.aliceId, imageId: id }));
  await settle(s.net, s.a, s.b);
  await act(s, lastBubble(s), 'vault');
  const files = await value(s.a.api.vaultFiles());
  assert.deepEqual(files.map((f) => f.exportable).sort(), [false, true]);

  const opening = s.root.querySelector('[data-action="vault"]').click();
  for (const file of files) {
    await settle(s.net, s.a, s.b);
    await byAction(s.doc.body.querySelector('.modal'), 'vault-file', file.id).click();
    await settle(s.net, s.a, s.b);
    const dialog = s.doc.body.querySelector('.modal');
    assert.equal(byAction(dialog, 'vault-export') !== null, file.exportable, 'offered exactly for the exportable file');
    if (file.exportable) {
      await byAction(dialog, 'vault-export').click();
      await settle(s.net, s.a, s.b);
      await byAction(s.doc.body.querySelector('.modal'), 'confirm').click();
    } else {
      await byAction(dialog, 'cancel').click();
    }
  }
  await settle(s.net, s.a, s.b);
  await byAction(s.doc.body.querySelector('.modal'), 'cancel').click();
  await opening;
  assert.deepEqual(s.saves.map((save) => [save.mime, [...save.bytes]]), [['image/png', [...png(2000)]]]);
});

const systemLines = (root) => root.querySelectorAll('.system').length;

test('ask-export is offered only on a received non-expiring image without the permission; a cancelled confirm sends nothing, and after asking it is not offered', async (t) => {
  const s = await imageChat(t, { native: true });
  await pickImage(s.root, s.doc, 'nonExpiring');
  await settle(s.net, s.a, s.b);
  assert.equal(exportActions(await sheetActions(s, lastBubble(s))).includes('ask-export'), false, 'not on an own image');
  const id = await receiveLoaded(s, { expiring: false });
  await receiveLoaded(s, { expiring: true });
  assert.deepEqual(exportActions(await sheetActions(s, lastBubble(s))), [], 'not on an expiring image');
  const received = () => imageBubbles(s.root)[1];
  assert.deepEqual(exportActions(await sheetActions(s, received())), ['ask-export']);
  await act(s, received(), 'ask-export', 'cancel');
  assert.deepEqual(s.asks, []);
  await act(s, received(), 'ask-export', 'confirm');
  assert.equal(s.asks.length, 1);
  assert.deepEqual(exportActions(await sheetActions(s, received())), []);
  await reloadHistory(s);
  assert.deepEqual(exportActions(await sheetActions(s, received())), [], 'still not offered after the history is read again');

  const again = await receiveLoaded(s, { expiring: false });
  await value(s.a.api.askExport({ contactId: (await value(s.a.api.overview())).contacts[0].id, imageId: again }));
  assert.deepEqual(exportActions(await sheetActions(s, lastBubble(s))), ['ask-export'], 'the renderer does not know of an ask it did not make');
  await act(s, lastBubble(s), 'ask-export', 'confirm');
  assert.equal(s.doc.body.querySelector('.modal'), null, 'an ask the engine already holds ends without an error dialog');
  assert.deepEqual(exportActions(await sheetActions(s, lastBubble(s))), []);

  await value(s.b.api.allowExport({ contactId: s.aliceId, imageId: id }));
  await settle(s.net, s.a, s.b);
  assert.deepEqual(exportActions(await sheetActions(s, received())), ['export']);
});

test('image:export-asked adds one notice line to that conversation, and the sender then allows from the image sheet', async (t) => {
  const s = await imageChat(t, { native: true });
  await pickImage(s.root, s.doc, 'nonExpiring');
  await settle(s.net, s.a, s.b);
  const before = systemLines(s.root);
  const { id } = s.sends.length === 1 ? (await value(s.a.api.history({ contactId: (await value(s.a.api.overview())).contacts[0].id }))).find((l) => l.image).image : {};
  await value(s.b.api.fetchImage({ contactId: s.aliceId, id }));
  await settle(s.net, s.a, s.b);
  await value(s.b.api.askExport({ contactId: s.aliceId, imageId: id }));
  await settle(s.net, s.a, s.b);
  assert.equal(systemLines(s.root), before + 1, 'one line more');
  assert.equal(imageBubbles(s.root).length, 1);
  assert.deepEqual([s.allows, s.asks, s.sends.length], [[], [], 1], 'the app sends nothing by itself');
  await act(s, imageBubbles(s.root)[0], 'allow-export', 'confirm');
  assert.equal(s.allows.length, 1);
  const out = await value(s.b.api.exportImage({ contactId: s.aliceId, imageId: id }));
  assert.equal(out.mime, 'image/png');
});

const openVault = (s) => s.root.querySelector('[data-action="vault"]').click();
const topModal = (s) => s.doc.body.querySelector('.modal');

async function vaultFileDialog(s, pick = (files) => files[0]) {
  await settle(s.net, s.a, s.b);
  const file = pick(await value(s.a.api.vaultFiles()));
  await byAction(topModal(s), 'vault-file', file.id).click();
  await settle(s.net, s.a, s.b);
  return topModal(s);
}

const exportableFile = (files) => files.find((file) => file.exportable);
const vaultOnlyFile = (files) => files.find((file) => !file.exportable);

async function ownDeviceOn(s) {
  const [bobOnA] = (await value(s.a.api.overview())).contacts;
  const { digits } = await value(s.a.api.safetyNumber({ contactId: bobOnA.id }));
  await value(s.a.api.markOwnDevice({ contactId: bobOnA.id, digits }));
  return bobOnA;
}

async function keepExportable(s) {
  const id = await receiveLoaded(s, { expiring: false });
  await value(s.b.api.allowExport({ contactId: s.aliceId, imageId: id }));
  await settle(s.net, s.a, s.b);
  await act(s, lastBubble(s), 'vault');
}

async function closeVault(s, opening) {
  await settle(s.net, s.a, s.b);
  await byAction(topModal(s), 'cancel').click();
  await opening;
}

test('Send is offered only with an own device and only for an exportable file', async (t) => {
  const s = await imageChat(t, { native: true });
  await receiveLoaded(s, { expiring: false });
  await act(s, lastBubble(s), 'vault');
  await keepExportable(s);
  let opening = openVault(s);
  assert.equal(byAction(await vaultFileDialog(s, exportableFile), 'vault-send-own'), null, 'no own device, no button');
  await byAction(topModal(s), 'cancel').click();
  await closeVault(s, opening);

  const bobOnA = await ownDeviceOn(s);
  opening = openVault(s);
  assert.equal(byAction(await vaultFileDialog(s, vaultOnlyFile), 'vault-send-own'), null, 'not exportable, no button');
  await byAction(topModal(s), 'cancel').click();
  assert.notEqual(byAction(await vaultFileDialog(s, exportableFile), 'vault-send-own', bobOnA.id), null);
  await byAction(topModal(s), 'cancel').click();
  await closeVault(s, opening);
  assert.deepEqual(s.ownSends, []);
});

test('the confirm precedes the send: Cancel sends nothing, and after Send each result of the call ends up as the data of the result button', async (t) => {
  const s = await imageChat(t, { native: true });
  await keepExportable(s);
  const bobOnA = await ownDeviceOn(s);

  let opening = openVault(s);
  await byAction(await vaultFileDialog(s), 'vault-send-own').click();
  await settle(s.net, s.a, s.b);
  assert.notEqual(byAction(topModal(s), 'vault-send-confirm'), null);
  assert.deepEqual(s.ownSends, [], 'nothing is sent while the confirm shows');
  await byAction(topModal(s), 'cancel').click();
  await settle(s.net, s.a, s.b);
  assert.equal(byAction(topModal(s), 'send-own-result'), null);
  assert.deepEqual(s.ownSends, []);
  await closeVault(s, opening);

  const outcomes = [
    'accepted', 'declined', 'NO_ANSWER', 'SEND_CUT', 'SEND_OPEN', 'DEVICE_UNREACHABLE', 'KEY_CHANGE_PENDING',
    'NOT_EXPORTABLE', 'NO_CARRIER', 'TOO_LARGE', 'WRONG_TYPE', 'CANNOT_RECEIVE',
  ];
  for (const outcome of outcomes) {
    s.routing.outcome = outcome;
    opening = openVault(s);
    await byAction(await vaultFileDialog(s), 'vault-send-own').click();
    await settle(s.net, s.a, s.b);
    await byAction(topModal(s), 'vault-send-confirm').click();
    await settle(s.net, s.a, s.b);
    assert.equal(byAction(topModal(s), 'send-own-result').getAttribute('data-outcome'), outcome);
    await byAction(topModal(s), 'send-own-result').click();
    await closeVault(s, opening);
  }
  assert.deepEqual(s.ownSends.map((send) => send.contactId), Array(outcomes.length).fill(bobOnA.id));
});

test('with the contact\'s network switched off a press calls no send and the result button holds DRIVER_OFF', async (t) => {
  const s = await imageChat(t, { native: true });
  await keepExportable(s);
  await ownDeviceOn(s);
  s.routing.transports = [{ id: 'other', capabilities: { images: true } }];
  await value(s.b.api.send({ contactId: s.aliceId, text: 'refresh' }));
  await settle(s.net, s.a, s.b);
  openVault(s);
  await byAction(await vaultFileDialog(s), 'vault-send-own').click();
  await settle(s.net, s.a, s.b);
  assert.equal(byAction(topModal(s), 'send-own-result').getAttribute('data-outcome'), 'DRIVER_OFF');
  assert.deepEqual(s.ownSends, []);
});

test('pairing shows the digits before markOwnDevice is called, and calls it with those digits only after the owner agrees', async (t) => {
  const s = await imageChat(t, { native: true });
  const opening = openVault(s);
  await settle(s.net, s.a, s.b);
  await byAction(topModal(s), 'own-devices').click();
  await settle(s.net, s.a, s.b);
  await byAction(topModal(s), 'own-device-add').click();
  await settle(s.net, s.a, s.b);
  const [bobOnA] = (await value(s.a.api.overview())).contacts;
  await byAction(topModal(s), 'own-device-candidate', bobOnA.id).click();
  await settle(s.net, s.a, s.b);
  const { digits } = await value(s.a.api.safetyNumber({ contactId: bobOnA.id }));
  assertSafetyGrid(topModal(s).querySelector('[data-keep="own-digits"]'), digits);
  assert.deepEqual(s.marks, []);
  await byAction(topModal(s), 'own-digits-match').click();
  await settle(s.net, s.a, s.b);
  assert.deepEqual(s.marks, [{ contactId: bobOnA.id, digits }]);
  assert.equal((await value(s.a.api.ownDevices())).length, 1);
  await byAction(topModal(s), 'cancel').click();
  await settle(s.net, s.a, s.b);
  await byAction(topModal(s), 'cancel').click();
  await opening;
});

test('opening a Vault file shows a progress note and covers the screen until the image is ready, and a second tap cannot open it again', async (t) => {
  const s = await imageChat(t, { native: true });
  await receiveLoaded(s, { expiring: false });
  await act(s, lastBubble(s), 'vault');
  const opening = openVault(s);
  await settle(s.net, s.a, s.b);
  const [file] = await value(s.a.api.vaultFiles());
  const listed = byAction(topModal(s), 'vault-file', file.id);
  let release;
  s.gates.vaultImage = new Promise((resolve) => { release = resolve; });
  const tapped = listed.click();
  while (!s.doc.body.querySelector('[data-progress]')) await new Promise((resolve) => { setImmediate(resolve); });
  const progress = s.doc.body.querySelector('[data-progress]');
  assert.ok(progress, 'a progress note is shown while the file loads');
  assert.equal(progress.querySelectorAll('button').length, 0);
  assert.equal(s.doc.body.querySelector('.modal [data-action="vault-file"]'), null, 'the list is not tappable meanwhile');
  release();
  await tapped;
  await settle(s.net, s.a, s.b);
  assert.equal(s.doc.body.querySelector('[data-progress]'), null, 'the note is gone when the image is shown');
  assert.ok(topModal(s).querySelector('img'));
  assert.equal(s.gates.vaultImageReads, 1);
  await byAction(topModal(s), 'cancel').click();
  await settle(s.net, s.a, s.b);
  await topModal(s).querySelectorAll('button').at(-1).click();
  await opening;
});

const HOSTILE = '<img src=x onerror=alert(1)>Phone';
const deviceFile = (n, name = HOSTILE) => ({
  id: String(n).repeat(32), contactId: 'device-1', name, mime: 'image/png', bytes: 5000 + n,
});

test('the Vault dialog has the From my devices row with no waiting file, and its list draws no image and keeps a hostile device name as text', async (t) => {
  const s = await imageChat(t, { native: true });
  let opening = openVault(s);
  await settle(s.net, s.a, s.b);
  assert.notEqual(byAction(topModal(s), 'from-devices'), null, 'the row is there at zero');
  await byAction(topModal(s), 'from-devices').click();
  await settle(s.net, s.a, s.b);
  assert.equal(byAction(topModal(s), 'device-file'), null);
  await byAction(topModal(s), 'cancel').click();
  await closeVault(s, opening);

  s.fromDevices.files = [deviceFile(1), deviceFile(2)];
  opening = openVault(s);
  await settle(s.net, s.a, s.b);
  await byAction(topModal(s), 'from-devices').click();
  await settle(s.net, s.a, s.b);
  const listed = byAction(topModal(s), 'device-file', '1'.repeat(32));
  assert.ok(listed.textContent.includes(HOSTILE));
  assert.equal(topModal(s).querySelector('img'), null);
  await listed.click();
  await settle(s.net, s.a, s.b);
  assert.notEqual(byAction(topModal(s), 'device-file-accept', '1'.repeat(32)), null);
  assert.equal(topModal(s).querySelector('img'), null);
  await byAction(topModal(s), 'cancel').click();
  await settle(s.net, s.a, s.b);
  await byAction(topModal(s), 'cancel').click();
  await closeVault(s, opening);
  assert.deepEqual(s.fromDevices.calls, []);
});

test('Accept and Discard on a waiting file call their channels and the list redraws; a refused Accept leaves the file listed', async (t) => {
  const s = await imageChat(t, { native: true });
  s.fromDevices.files = [deviceFile(1, 'Phone'), deviceFile(2, 'Phone')];
  const opening = openVault(s);
  await settle(s.net, s.a, s.b);
  await byAction(topModal(s), 'from-devices').click();
  await settle(s.net, s.a, s.b);
  const listedIds = () => topModal(s).querySelectorAll('[data-action="device-file"]').map((b) => b.getAttribute('data-id'));
  const open = async (id) => {
    await byAction(topModal(s), 'device-file', id).click();
    await settle(s.net, s.a, s.b);
  };
  const press = async (action, id) => {
    await byAction(topModal(s), action, id).click();
    await settle(s.net, s.a, s.b);
  };
  const [one, two] = ['1'.repeat(32), '2'.repeat(32)];

  s.fromDevices.acceptCode = 'VAULT_FULL';
  await open(one);
  await press('device-file-accept', one);
  await press('confirm');
  assert.deepEqual(listedIds(), [one, two]);

  s.fromDevices.acceptCode = null;
  await open(one);
  await press('device-file-accept', one);
  assert.deepEqual(listedIds(), [two]);

  await open(two);
  await press('device-file-discard', two);
  await press('cancel');
  assert.deepEqual(listedIds(), [two], 'a cancelled confirm discards nothing');
  await open(two);
  await press('device-file-discard', two);
  await press('confirm');
  assert.deepEqual(listedIds(), []);
  assert.deepEqual(s.fromDevices.calls, [['accept', one], ['accept', one], ['discard', two]]);
  await press('cancel');
  await closeVault(s, opening);
});

test('the send sheet is built from sendChoices: a blocked device has data-blocked and no send action, a device with no kind has one, and names with markup stay text', async (t) => {
  const s = await imageChat(t, { native: true });
  await keepExportable(s);
  s.fromDevices.choices = [
    {
      contactId: 'free', name: '<b>One</b>', keyChangePending: false, kind: null, blocked: null,
    },
    {
      contactId: 'large', name: '<b>Two</b>', keyChangePending: false, kind: 'messenger', blocked: 'TOO_LARGE',
    },
    {
      contactId: 'carrier', name: '<b>Three</b>', keyChangePending: false, kind: 'vault', blocked: 'NO_CARRIER',
    },
  ];
  const opening = openVault(s);
  const sheet = await vaultFileDialog(s, exportableFile);
  const send = byAction(sheet, 'vault-send-own', 'free');
  assert.ok(send.textContent.includes('<b>One</b>'));
  for (const [id, code] of [['large', 'TOO_LARGE'], ['carrier', 'NO_CARRIER']]) {
    assert.equal(byAction(sheet, 'vault-send-own', id), null, id);
    const row = sheet.querySelector(`[data-blocked="${code}"]`);
    assert.equal(row.getAttribute('data-id'), id);
  }
  assert.ok(sheet.querySelector('[data-blocked="TOO_LARGE"]').textContent.includes('<b>Two</b>'));
  assert.equal(sheet.querySelector('b'), null);
  await byAction(topModal(s), 'cancel').click();
  await closeVault(s, opening);
  assert.deepEqual(s.ownSends, []);
});

test('Unpair in My other devices, after its confirm, drops the mark: waiting files from the device are gone, it can neither send nor receive device files, and its contact loses the own-device tag', async (t) => {
  const s = await imageChat(t, { native: true });
  const sentId = await receiveLoaded(s, { expiring: false });
  await value(s.b.api.allowExport({ contactId: s.aliceId, imageId: sentId }));
  await settle(s.net, s.a, s.b);
  const bobOnA = await ownDeviceOn(s);
  const { digits } = await value(s.b.api.safetyNumber({ contactId: s.aliceId }));
  await value(s.b.api.markOwnDevice({ contactId: s.aliceId, digits }));
  const bVault = await value(s.b.api.keepInVault({ contactId: s.aliceId, imageId: sentId }));
  const aVault = await value(s.a.api.keepInVault({ contactId: bobOnA.id, imageId: sentId }));
  const sent = s.b.api.sendVaultFileToDevice({ vaultId: bVault, contactId: s.aliceId });
  await settle(s.net, s.a, s.b);
  await sent;
  assert.equal((await value(s.a.api.deviceFiles())).length, 1);
  await value(s.b.api.send({ contactId: s.aliceId, text: 'refresh' }));
  await settle(s.net, s.a, s.b);
  assert.notEqual(s.root.querySelector('[data-own-device]'), null);

  const opening = openVault(s);
  await settle(s.net, s.a, s.b);
  await byAction(topModal(s), 'own-devices').click();
  await settle(s.net, s.a, s.b);
  await byAction(topModal(s), 'own-device-unpair', bobOnA.id).click();
  await settle(s.net, s.a, s.b);
  await byAction(topModal(s), 'cancel').click();
  await settle(s.net, s.a, s.b);
  assert.equal((await value(s.a.api.ownDevices())).length, 1, 'Cancel keeps the pairing');
  await byAction(topModal(s), 'own-device-unpair', bobOnA.id).click();
  await settle(s.net, s.a, s.b);
  await byAction(topModal(s), 'own-device-unpair-confirm').click();
  await settle(s.net, s.a, s.b);
  assert.equal(byAction(topModal(s), 'own-device-unpair', bobOnA.id), null);
  await byAction(topModal(s), 'cancel').click();
  await closeVault(s, opening);

  assert.deepEqual(await value(s.a.api.ownDevices()), []);
  assert.deepEqual(await value(s.a.api.deviceFiles()), []);
  assert.equal(s.root.querySelector('[data-own-device]'), null);
  assert.deepEqual(await value(s.a.api.sendVaultFileToDevice({ vaultId: aVault, contactId: bobOnA.id })), { outcome: 'NOT_OWN_DEVICE' });
  const again = s.b.api.sendVaultFileToDevice({ vaultId: bVault, contactId: s.aliceId });
  await settle(s.net, s.a, s.b);
  assert.deepEqual(await value(s.a.api.deviceFiles()), []);
  await again;
});
