import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODES, DEFAULT_MODE, restart, connect, settle, holdTimers, advance,
} from './helpers.mjs';
import { readSlotFile } from '../helpers.mjs';
import { contentOf } from '../helpers/containerFiles.mjs';
import {
  MIRROR_WINDOW_MS, DEVICE_FILES_PER_DEVICE, DEVICE_FILES_MAX,
} from '../../src/engine/engine.js';
import { createDeviceFiles, deviceFileMediaId as mediaIdOf } from '../../src/engine/deviceFiles.js';
import {
  imageFrames, isMediaFrameText, createMediaSession, textPieceBytes,
} from '../../src/engine/media.js';
import {
  MEDIA_MAX_BYTES, encodeAnnounce, generateMediaKey, mediaFrameKind, readImageHeader, sealMedia, newMediaId,
} from '../../lib/phoenician-core/js/core/media.js';
import { encodeMirrorFrame, decodeMirrorFrame, isMirrorFrame } from '../../lib/phoenician-core/js/core/mirror.js';
import { chunkedBodyBytes } from '../../lib/phoenician-core/js/lib/vault.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { png } from '../desktop/helpers.mjs';
import {
  messenger, callsOf, marks, textsSent, inject, pdf, SOURCE,
} from './mirror-helpers.mjs';

const SENT = ['sendText', 'fileControl', 'fileSendStream'];
const MARKUP = '<img src=x onerror=alert(1)>';
const addIdOf = (n) => n.toString(16).padStart(32, '0');
const sizeOf = (mime, size) => chunkedBodyBytes({ mime, size });

function addOf(id, bytes, {
  mime = 'image/png', n = sizeOf(mime, bytes.length), title, o,
} = {}) {
  return {
    k: 'add', id, h: 'ab'.repeat(32), n, mime, key: toBase64(new Uint8Array(32)), ...(title ? { title } : {}), ...(o ? { o: 1 } : {}),
  };
}

async function pairWith(d, phone) {
  const { aId, bId } = await connect(d.net, phone, d.home, 'request', { aName: 'Home', bName: `Phone ${d.phones.length + 1}` });
  const { digits } = await phone.engine.safetyNumber(aId);
  await phone.engine.markOwnDevice(aId, digits);
  if (d.markOnHome) await d.home.engine.markOwnDevice(bId, digits);
  const from = { phone, aId, bId };
  d.phones.push(from);
  return from;
}

async function devices(t, mode, { markOnHome = true } = {}) {
  const net = MODES[mode]();
  const home = await messenger(t, net);
  const d = {
    net, home, markOnHome, phones: [], fileLane: net.driver.capabilities.media === 'file',
  };
  d.run = () => settle(net, [d.home.engine, ...d.phones.map((from) => from.phone.engine)]);
  Object.assign(d, await pairWith(d, await messenger(t, net)));
  d.send = async (bytes, { from = d, exportable = true } = {}) => {
    const vaultId = await from.phone.session.vault.add({
      mime: 'image/png', bytes, w: 40, h: 30, at: Date.now(), exportable,
    });
    const outcome = from.phone.engine.sendVaultFileToDevice(vaultId, from.aId).then((value) => ({ value }), (error) => ({ code: error?.code ?? error }));
    await d.run();
    return outcome;
  };
  d.say = async (frame, { from = d, ...options } = {}) => {
    await inject(net, from.phone, from.aId, d.home, frame, options);
    await d.run();
  };
  d.bodySteps = async (id, bytes, { from = d } = {}) => {
    const mediaId = mediaIdOf(id);
    if (!d.fileLane) {
      const { announce, pieces } = imageFrames(bytes, bytes.length, { id: mediaId, pieceBytes: textPieceBytes(net.driver.id) });
      return [announce, ...pieces].map((text) => () => d.say(text, { from, raw: true }));
    }
    const { mime, width, height } = readImageHeader(bytes);
    const k = generateMediaKey();
    const announce = encodeAnnounce({
      id: mediaId, mime, bytes: bytes.length, w: width, h: height, k,
    });
    const blob = await sealMedia(k, { mime, bytes });
    return [
      () => d.say(announce, { from, raw: true }),
      async () => {
        net.injectFile(from.phone.pub, d.home.pub, mediaId, blob);
        await d.run();
      },
    ];
  };
  d.body = async (id, bytes, options) => {
    for (const step of await d.bodySteps(id, bytes, options)) await step();
  };
  d.answers = async (mark, { from = d } = {}) => (await textsSent(d.home, from.phone, from.aId, mark)).filter(isMirrorFrame).map(decodeMirrorFrame);
  d.list = () => d.home.engine.deviceFiles();
  return d;
}

async function vaultOnDisk(user) {
  const files = Object.entries(await contentOf(user.dataDir)).filter(([file]) => file.startsWith('vault/'));
  return { cells: Object.fromEntries(files), record: JSON.parse(await readSlotFile(user.dataDir, user.session.slotId)).vault };
}

async function keptOnDisk(user) {
  return Object.fromEntries(Object.entries(await contentOf(user.dataDir)).filter(([file]) => file.startsWith('media/')));
}

const IMAGE_EVENTS = ['imageAnnounced', 'imageProgress', 'imageFailed', 'imageData'];
const imageEvents = (user) => IMAGE_EVENTS.flatMap((name) => user.events[name]);

async function chatImageArrives(d, bytes) {
  const { id } = await d.phone.engine.sendImage(d.aId, bytes);
  await d.run();
  assert.deepEqual(d.home.events.imageAnnounced.map((event) => event.id), [id]);
  await d.home.engine.fetchImage(d.bId, id);
  await d.run();
  assert.deepEqual(d.home.events.imageData.map((event) => [event.id, event.bytes]), [[id, bytes]]);
  assert.deepEqual((await d.home.engine.history(d.bId)).map((line) => line.image?.id), [id]);
}

async function nothingCameOf(d, before) {
  assert.deepEqual(imageEvents(d.home), []);
  assert.deepEqual(d.home.events.message, []);
  assert.deepEqual(d.home.events.deviceFiles, []);
  assert.deepEqual(await d.home.engine.history(d.bId), []);
  assert.deepEqual(await d.list(), []);
  assert.deepEqual(await d.home.engine.vaultFiles(), []);
  assert.deepEqual({ vault: await vaultOnDisk(d.home), kept: await keptOnDisk(d.home) }, before);
}

async function saidForASend(d, mark) {
  const texts = await textsSent(d.home, d.phone, d.aId, mark);
  return {
    texts: texts.map((text) => {
      if (isMediaFrameText(text)) return mediaFrameKind(text);
      const { k, code, kind } = decodeMirrorFrame(text);
      return { k, code, kind };
    }),
    calls: callsOf(d.home, SENT, mark).map((call) => (call.name === 'fileControl' ? [call.name, call.args[2]] : [call.name])),
  };
}

for (const mode of Object.keys(MODES)) {
  test(`${mode}: a sent file waits in the list and reaches no conversation, history, kept cell or Vault, and nothing is written for it`, async (t) => {
    const d = await devices(t, mode);
    const bytes = png(9000, { w: 64, h: 48 });
    const before = { vault: await vaultOnDisk(d.home), kept: await keptOnDisk(d.home) };
    assert.deepEqual(await d.send(bytes), { value: 'accepted' });
    const list = await d.list();
    assert.deepEqual(list.map(({ id, ...rest }) => rest), [{
      contactId: d.bId, name: 'Phone 1', mime: 'image/png', bytes: bytes.length,
    }]);
    assert.equal(typeof list[0].id, 'string');
    assert.deepEqual(d.home.events.deviceFiles, [{ contactId: d.bId, taken: true }]);
    assert.deepEqual(imageEvents(d.home), []);
    assert.deepEqual(d.home.events.message, []);
    assert.deepEqual(await d.home.engine.history(d.bId), []);
    assert.deepEqual(await d.home.engine.vaultFiles(), []);
    assert.deepEqual({ vault: await vaultOnDisk(d.home), kept: await keptOnDisk(d.home) }, before);
    assert.deepEqual(d.phone.events.imageProgress, []);
  });

  test(`${mode}: a chat image sent during an arrival reaches the conversation and not the list`, async (t) => {
    const d = await devices(t, mode);
    const file = png(7000, { w: 64, h: 48 });
    const chat = png(5000);
    const vaultId = await d.phone.session.vault.add({
      mime: 'image/png', bytes: file, w: 64, h: 48, at: Date.now(), exportable: true,
    });
    const outcome = d.phone.engine.sendVaultFileToDevice(vaultId, d.aId);
    const { id } = await d.phone.engine.sendImage(d.aId, chat);
    await d.run();
    assert.equal(await outcome, 'accepted');
    assert.deepEqual(d.home.events.imageAnnounced.map((event) => event.id), [id]);
    await d.home.engine.fetchImage(d.bId, id);
    await d.run();
    assert.deepEqual(d.home.events.imageData.map((event) => [event.id, event.bytes]), [[id, chat]]);
    assert.deepEqual((await d.home.engine.history(d.bId)).map((line) => line.image?.id), [id]);
    assert.deepEqual((await d.list()).map((entry) => entry.bytes), [file.length]);
  });

  test(`${mode}: Accept adds one exportable Vault file with the header's width and height, and Discard writes nothing`, async (t) => {
    const d = await devices(t, mode);
    const bytes = png(9000, { w: 64, h: 48 });
    await d.send(bytes);
    await d.send(png(4000));
    const [first, second] = await d.list();
    const before = await contentOf(d.home.dataDir);
    await d.home.engine.discardDeviceFile(second.id);
    assert.deepEqual(await contentOf(d.home.dataDir), before);
    assert.deepEqual((await d.list()).map((entry) => entry.id), [first.id]);
    const [mark] = marks(d.home);
    const vaultId = await d.home.engine.acceptDeviceFile(first.id);
    assert.deepEqual((await d.home.engine.vaultFiles()).map(({ at, ...file }) => file), [{
      id: vaultId, mime: 'image/png', bytes: bytes.length, w: 64, h: 48, exportable: true,
    }]);
    assert.deepEqual((await d.home.engine.vaultImage(vaultId)).bytes, bytes);
    assert.deepEqual(await d.list(), []);
    await d.run();
    assert.deepEqual(callsOf(d.home, SENT, mark), []);
    await assert.rejects(d.home.engine.acceptDeviceFile(first.id), { code: 'NOT_AVAILABLE' });
    await assert.rejects(d.home.engine.acceptDeviceFile(second.id), { code: 'NOT_AVAILABLE' });
  });

  test(`${mode}: the frames a source receives are the same with the list empty, full, and after an Accept and a Discard; the file over the cap is not listed`, async (t) => {
    const d = await devices(t, mode);
    const sendAndWatch = async () => {
      const [mark] = marks(d.home);
      assert.deepEqual(await d.send(png(6000)), { value: 'accepted' });
      return saidForASend(d, mark);
    };
    const empty = await sendAndWatch();
    assert.deepEqual(empty.texts[0], { k: 'answer', code: 'ok', kind: 'messenger' });
    for (let i = 1; i < DEVICE_FILES_PER_DEVICE; i += 1) await d.send(png(6000));
    assert.equal((await d.list()).length, DEVICE_FILES_PER_DEVICE);
    assert.deepEqual(await sendAndWatch(), empty);
    assert.equal((await d.list()).length, DEVICE_FILES_PER_DEVICE);
    assert.deepEqual(d.home.events.deviceFiles.at(-1), { contactId: d.bId, taken: false });
    await d.home.engine.acceptDeviceFile((await d.list())[0].id);
    assert.deepEqual(await sendAndWatch(), empty);
    await d.home.engine.discardDeviceFile((await d.list())[0].id);
    assert.deepEqual(await sendAndWatch(), empty);
    assert.equal((await d.list()).length, DEVICE_FILES_PER_DEVICE);
    assert.equal((await d.home.engine.vaultFiles()).length, 1);
  });

  test(`${mode}: a PDF add gets type, an n over the lane's limit gets size, and neither opens an arrival`, async (t) => {
    const d = await devices(t, mode);
    const limit = d.fileLane ? MEDIA_MAX_BYTES.tox : 65_536;
    const bytes = png(3000);
    const [mark] = marks(d.home);
    await d.say(SOURCE);
    await d.say(addOf(addIdOf(1), pdf(3000), { mime: 'application/pdf' }));
    await d.say(addOf(addIdOf(2), bytes, { n: sizeOf('image/png', limit) + 1 }));
    await d.say(addOf(addIdOf(3), bytes, { n: sizeOf('image/png', limit) }));
    assert.deepEqual((await d.answers(mark)).map(({ id, code, kind }) => [id, code, kind]), [
      [addIdOf(1), 'type', 'messenger'], [addIdOf(2), 'size', 'messenger'], [addIdOf(3), 'ok', 'messenger'],
    ]);
    await d.body(addIdOf(1), bytes);
    await d.body(addIdOf(2), bytes);
    assert.deepEqual(await d.list(), []);
  });

  test(`${mode}: a second add during an arrival gets no answer until the arrival ends or its window passes`, async (t) => {
    const d = await devices(t, mode);
    const bytes = png(3000);
    holdTimers(t);
    const [mark] = marks(d.home);
    await d.say(SOURCE);
    await d.say(addOf(addIdOf(1), bytes));
    await d.say(addOf(addIdOf(2), bytes));
    assert.deepEqual((await d.answers(mark)).map((frame) => frame.id), [addIdOf(1)]);
    await d.body(addIdOf(2), bytes);
    assert.deepEqual(await d.list(), []);
    await advance(t, MIRROR_WINDOW_MS + 1, d.home, d.phone);
    await d.body(addIdOf(1), bytes);
    assert.deepEqual(await d.list(), []);
    await d.say(addOf(addIdOf(3), bytes));
    assert.deepEqual((await d.answers(mark)).map((frame) => frame.id), [addIdOf(1), addIdOf(3)]);
    await d.body(addIdOf(3), bytes);
    await d.say(addOf(addIdOf(4), bytes));
    assert.deepEqual((await d.answers(mark)).map((frame) => frame.id), [addIdOf(1), addIdOf(3), addIdOf(4)]);
    assert.equal((await d.list()).length, 1);
  });

  test(`${mode}: an add with a title of markup and no export mark yields an entry and, after Accept, a Vault file with no title that is not exportable`, async (t) => {
    const d = await devices(t, mode);
    const bytes = png(3000, { w: 50, h: 20 });
    await d.say(SOURCE);
    await d.say(addOf(addIdOf(7), bytes, { title: MARKUP }));
    await d.body(addIdOf(7), bytes);
    const list = await d.list();
    assert.deepEqual(list.map((entry) => Object.keys(entry).sort()), [['bytes', 'contactId', 'id', 'mime', 'name']]);
    assert.ok(!JSON.stringify(list).includes('onerror'));
    assert.notEqual(list[0].id, addIdOf(7));
    assert.deepEqual(imageEvents(d.home), []);
    const vaultId = await d.home.engine.acceptDeviceFile(list[0].id);
    const [file] = await d.home.engine.vaultFiles();
    assert.deepEqual(Object.keys(file).sort(), ['at', 'bytes', 'exportable', 'h', 'id', 'mime', 'w']);
    assert.deepEqual([file.id, file.w, file.h, file.exportable], [vaultId, 50, 20, false]);
    await assert.rejects(d.home.engine.exportVaultImage(vaultId), { code: 'NOT_EXPORTABLE' });
  });

  test(`${mode}: an image whose type or size disagrees with its add is taken off the wire and not listed`, async (t) => {
    const d = await devices(t, mode);
    const bytes = png(3000);
    await d.say(SOURCE);
    await d.say(addOf(addIdOf(1), bytes, { mime: 'image/jpeg' }));
    await d.body(addIdOf(1), bytes);
    await d.say(addOf(addIdOf(2), png(40_000)));
    await d.body(addIdOf(2), bytes);
    assert.deepEqual(await d.list(), []);
    assert.deepEqual(d.home.events.deviceFiles, [{ contactId: d.bId, taken: false }, { contactId: d.bId, taken: false }]);
    assert.deepEqual(imageEvents(d.home), []);
    assert.deepEqual(await d.home.engine.history(d.bId), []);
  });

  test(`${mode}: a body that arrives after a lock and an unlock reaches no conversation, history, kept cell, Vault or list`, async (t) => {
    const d = await devices(t, mode);
    const bytes = png(9000);
    const [mark] = marks(d.home);
    await d.say(SOURCE);
    await d.say(addOf(addIdOf(1), bytes));
    assert.deepEqual((await d.answers(mark)).map((frame) => frame.code), ['ok']);
    const { pub } = d.home;
    d.home = Object.assign(await restart(t, d.net, d.home, d.home.pin, { drivers: [d.home.recorder.driver] }), { pub });
    await d.run();
    const before = { vault: await vaultOnDisk(d.home), kept: await keptOnDisk(d.home) };
    await d.body(addIdOf(1), bytes);
    await nothingCameOf(d, before);
    await chatImageArrives(d, png(5000));
    assert.deepEqual(await d.list(), []);
  });

  test(`${mode}: a body that arrives after the arrival's window reaches no conversation, history, kept cell, Vault or list, and a chat image still arrives`, async (t) => {
    const d = await devices(t, mode);
    const bytes = png(9000);
    const before = { vault: await vaultOnDisk(d.home), kept: await keptOnDisk(d.home) };
    holdTimers(t);
    await d.say(SOURCE);
    await d.say(addOf(addIdOf(1), bytes));
    await advance(t, MIRROR_WINDOW_MS + 1, d.home, d.phone);
    await d.body(addIdOf(1), bytes);
    await nothingCameOf(d, before);
    await d.body(addIdOf(1), bytes);
    await nothingCameOf(d, before);
    await chatImageArrives(d, png(5000));
    assert.deepEqual(await d.list(), []);
  });

  test(`${mode}: a body under the id of an add that was not the open arrival's, or sent with a lifetime, reaches no conversation and no list`, async (t) => {
    const d = await devices(t, mode);
    const bytes = png(3000);
    const before = { vault: await vaultOnDisk(d.home), kept: await keptOnDisk(d.home) };
    await d.body(addIdOf(7), bytes);
    await d.say(SOURCE);
    await d.say(addOf(addIdOf(1), bytes));
    await d.body(addIdOf(2), bytes);
    const { announce: expiring } = imageFrames(bytes, bytes.length, { id: mediaIdOf(addIdOf(1)) });
    await d.say(expiring, { raw: true, lifetime: 3600 });
    await nothingCameOf(d, before);
  });

  test(`${mode}: a body that keeps moving past the window is still taken`, async (t) => {
    const d = await devices(t, mode);
    const bytes = png(9000);
    holdTimers(t);
    await d.say(SOURCE);
    await d.say(addOf(addIdOf(1), bytes));
    const almost = MIRROR_WINDOW_MS - 1000;
    await advance(t, almost, d.home, d.phone);
    for (const step of await d.bodySteps(addIdOf(1), bytes)) {
      await step();
      await advance(t, almost, d.home, d.phone);
    }
    assert.deepEqual(d.home.events.deviceFiles, [{ contactId: d.bId, taken: true }]);
    assert.deepEqual((await d.list()).map((entry) => entry.bytes), [bytes.length]);
    assert.deepEqual(imageEvents(d.home), []);
  });

  test(`${mode}: a body that stops moving for the window is not taken, the device says so once, and its late end changes nothing`, async (t) => {
    const d = await devices(t, mode);
    const bytes = png(9000);
    holdTimers(t);
    await d.say(SOURCE);
    await d.say(addOf(addIdOf(1), bytes));
    const [announce, ...rest] = await d.bodySteps(addIdOf(1), bytes);
    await announce();
    assert.deepEqual(d.home.events.deviceFiles, []);
    await advance(t, MIRROR_WINDOW_MS + 1, d.home, d.phone);
    assert.deepEqual(d.home.events.deviceFiles, [{ contactId: d.bId, taken: false }]);
    for (const step of rest) await step();
    assert.deepEqual(d.home.events.deviceFiles, [{ contactId: d.bId, taken: false }]);
    assert.deepEqual(await d.list(), []);
    assert.deepEqual(imageEvents(d.home), []);
    assert.deepEqual(await d.home.engine.history(d.bId), []);
  });

  test(`${mode}: after a lock and an unlock the list is empty and the Vault is as it was`, async (t) => {
    const d = await devices(t, mode);
    await d.send(png(5000));
    assert.equal((await d.list()).length, 1);
    const again = await restart(t, d.net, d.home, d.home.pin, { drivers: [d.home.recorder.driver] });
    assert.deepEqual(await again.engine.deviceFiles(), []);
    assert.deepEqual(await again.engine.vaultFiles(), []);
  });

  test(`${mode}: a session without an own device lists no waiting file and sends nothing for a send it gets`, async (t) => {
    const d = await devices(t, mode);
    await d.send(png(5000));
    const duress = await restart(t, d.net, d.home, d.home.duressPin, { drivers: [d.home.recorder.driver] });
    const run = () => settle(d.net, [duress.engine, d.phone.engine]);
    await run();
    assert.deepEqual(await duress.engine.ownDevices(), []);
    assert.deepEqual(await duress.engine.deviceFiles(), []);
    holdTimers(t);
    const [mark] = marks(d.home);
    const vaultId = await d.phone.session.vault.add({
      mime: 'image/png', bytes: png(5000), w: 40, h: 30, at: Date.now(), exportable: true,
    });
    const outcome = d.phone.engine.sendVaultFileToDevice(vaultId, d.aId).then((value) => ({ value }), (error) => ({ code: error?.code }));
    await run();
    await advance(t, MIRROR_WINDOW_MS + 1, d.phone, duress);
    await run();
    assert.deepEqual(await outcome, { code: d.fileLane ? 'DEVICE_UNREACHABLE' : 'NO_ANSWER' });
    assert.deepEqual(callsOf(d.home, SENT, mark), []);
    assert.deepEqual(await duress.engine.deviceFiles(), []);
  });
}

test('the ninth file overall is not listed while its source still resolves accepted', async (t) => {
  const d = await devices(t, DEFAULT_MODE);
  const second = await pairWith(d, await messenger(t, d.net));
  const third = await pairWith(d, await messenger(t, d.net));
  for (const from of [d, second]) {
    for (let i = 0; i < DEVICE_FILES_PER_DEVICE; i += 1) assert.deepEqual(await d.send(png(3000 + i), { from }), { value: 'accepted' });
  }
  assert.equal((await d.list()).length, DEVICE_FILES_MAX);
  const [mark] = marks(d.home);
  assert.deepEqual(await d.send(png(3500), { from: third }), { value: 'accepted' });
  assert.deepEqual((await d.answers(mark, { from: third })).map((frame) => [frame.code, frame.kind]), [['ok', 'messenger']]);
  assert.equal((await d.list()).length, DEVICE_FILES_MAX);
  assert.ok((await d.list()).every((entry) => entry.contactId !== third.bId));
  assert.deepEqual(d.home.events.deviceFiles.at(-1), { contactId: third.bId, taken: false });
});

test('an add with no source hello before it gets no answer and holds nothing', async (t) => {
  const d = await devices(t, DEFAULT_MODE);
  const bytes = png(3000);
  const [mark] = marks(d.home);
  await d.say(addOf(addIdOf(1), bytes));
  await d.body(addIdOf(1), bytes);
  await d.say({ k: 'hello', v: 1, role: 'vault' });
  await d.say(addOf(addIdOf(2), bytes));
  await d.say(SOURCE, { lifetime: 86_400 });
  await d.say(addOf(addIdOf(3), bytes));
  await d.say(SOURCE);
  await d.say(addOf(addIdOf(4), bytes), { lifetime: 86_400 });
  assert.deepEqual(await d.answers(mark), []);
  assert.deepEqual(await d.list(), []);
});

test('a paired device that carries a group introduction gets no answer, holds nothing, cannot be sent to and is refused a new mark', async (t) => {
  const d = await devices(t, DEFAULT_MODE);
  const bytes = png(3000);
  await d.home.session.store.updateContact(d.bId, { introducedBy: 'a-group' });
  await d.phone.session.store.updateContact(d.aId, { introducedBy: 'a-group' });
  const [homeMark, phoneMark] = marks(d.home, d.phone);
  await d.say(SOURCE);
  await d.say(addOf(addIdOf(1), bytes));
  await d.body(addIdOf(1), bytes);
  assert.deepEqual(await d.answers(homeMark), []);
  assert.deepEqual(await d.list(), []);
  assert.deepEqual(d.home.events.deviceFiles, []);
  assert.deepEqual(await d.send(bytes), { code: 'NOT_OWN_DEVICE' });
  assert.deepEqual(callsOf(d.phone, SENT, phoneMark), []);
  const { digits } = await d.home.engine.safetyNumber(d.bId);
  await assert.rejects(d.home.engine.markOwnDevice(d.bId, digits), { code: 'INTRODUCED' });
});

test('an add from a device that is not verified gets no answer and holds nothing', async (t) => {
  const d = await devices(t, DEFAULT_MODE, { markOnHome: false });
  const bytes = png(3000);
  const [mark] = marks(d.home);
  await d.say(SOURCE);
  await d.say(addOf(addIdOf(1), bytes));
  await d.body(addIdOf(1), bytes);
  assert.deepEqual(await d.answers(mark), []);
  assert.deepEqual(await d.list(), []);
});

test('an add from a device with a key change waiting gets no answer and holds nothing', async (t) => {
  const d = await devices(t, DEFAULT_MODE);
  await d.say(SOURCE);
  await d.home.session.store.updateContact(d.bId, { pendingTheirOffer: 'a-waiting-offer' });
  const bytes = png(3000);
  const [mark] = marks(d.home);
  await d.say(addOf(addIdOf(1), bytes));
  await d.body(addIdOf(1), bytes);
  assert.deepEqual(callsOf(d.home, SENT, mark), []);
  assert.deepEqual(await d.list(), []);
});

test('the size an add names does not decrease as the image grows, over every size a lane carries', () => {
  for (const mime of ['image/png', 'image/jpeg']) {
    let last = 0;
    for (let size = 1; size <= MEDIA_MAX_BYTES.tox; size += 1) {
      const n = sizeOf(mime, size);
      assert.ok(n >= last, `${mime} ${size}`);
      last = n;
    }
  }
});

function listOnly({ hasVault = true } = {}) {
  const sent = [];
  const events = [];
  const fetched = [];
  let ids = 0;
  const files = createDeviceFiles({
    vault: () => (hasVault ? {} : null),
    queueFrame: async (contactId, text) => {
      sent.push({ contactId, ...decodeMirrorFrame(text) });
      return true;
    },
    fetch: async (contactId, mediaId, laneId) => {
      fetched.push({ contactId, mediaId, laneId });
      return true;
    },
    later: (fn) => fn(),
    emit: (event) => events.push(event),
    newId: () => {
      ids += 1;
      return `file-${ids}`;
    },
  });
  const frame = (contactId, value, maxBytes = MEDIA_MAX_BYTES.tox) => files.frame(contactId, encodeMirrorFrame(value), { expiring: false, maxBytes });
  const arrive = async (contactId, n, bytes, add = {}) => {
    await frame(contactId, SOURCE);
    await frame(contactId, addOf(addIdOf(n), bytes, add));
    const sink = files.divert(contactId, mediaIdOf(addIdOf(n)));
    sink?.done({ mime: 'image/png', bytes: bytes.slice() });
    return sink;
  };
  return {
    files, sent, events, fetched, frame, arrive,
  };
}

test('the id of a device file is told from the id of a chat image', () => {
  const sink = listOnly().files;
  for (let i = 0; i < 64; i += 1) assert.equal(sink.divert('phone', newMediaId()), null);
  assert.equal(sink.divert('phone', mediaIdOf(addIdOf(1))).ignored, true);
});

test('the fetch goes only on the lane the body was announced on, and an image frame on another lane leaves the arrival open', async () => {
  const {
    files, events, fetched, frame,
  } = listOnly();
  const bytes = png(3000);
  const mediaId = mediaIdOf(addIdOf(1));
  await frame('phone', SOURCE);
  await frame('phone', addOf(addIdOf(1), bytes));
  await files.announced('phone', 'tox');
  const sink = files.divert('phone', mediaId, { laneId: 'simplex' });
  await files.announced('phone', 'tox');
  assert.deepEqual(fetched, []);
  assert.deepEqual(events, []);
  sink.done({ mime: 'image/png', bytes: bytes.slice() });
  assert.deepEqual(events, [{ contactId: 'phone', taken: true }]);
  await frame('phone', addOf(addIdOf(2), bytes));
  files.divert('phone', mediaIdOf(addIdOf(2)), { laneId: 'tox' });
  await files.announced('phone', 'simplex');
  assert.deepEqual(fetched, []);
  await files.announced('phone', 'tox');
  await files.announced('phone', 'tox');
  assert.deepEqual(fetched, [{ contactId: 'phone', mediaId: mediaIdOf(addIdOf(2)), laneId: 'tox' }]);
});

test('a diverted arrival stays open while its sink reports progress and says not taken once when progress stops', async (t) => {
  const { files, events, frame } = listOnly();
  const bytes = png(3000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await frame('phone', SOURCE);
  await frame('phone', addOf(addIdOf(1), bytes));
  const moving = files.divert('phone', mediaIdOf(addIdOf(1)));
  for (let i = 0; i < 5; i += 1) {
    t.mock.timers.tick(MIRROR_WINDOW_MS - 1);
    moving.progress();
  }
  moving.done({ mime: 'image/png', bytes: bytes.slice() });
  assert.deepEqual(events, [{ contactId: 'phone', taken: true }]);
  await frame('phone', addOf(addIdOf(2), bytes));
  const stopped = files.divert('phone', mediaIdOf(addIdOf(2)));
  stopped.progress();
  t.mock.timers.tick(MIRROR_WINDOW_MS + 1);
  assert.deepEqual(events, [{ contactId: 'phone', taken: true }, { contactId: 'phone', taken: false }]);
  const late = bytes.slice();
  stopped.progress();
  stopped.done({ mime: 'image/png', bytes: late });
  assert.deepEqual(events.length, 2);
  assert.equal(files.list().length, 1);
  assert.ok(late.every((byte) => byte === 0));
  await frame('phone', addOf(addIdOf(3), bytes));
  t.mock.timers.tick(MIRROR_WINDOW_MS + 1);
  assert.deepEqual(events.length, 2);
});

test('a diverted arrival that a disconnect or a cut closes says not taken once', async () => {
  for (const close of ['unreachable', 'cut']) {
    const { files, events, frame } = listOnly();
    await frame('phone', SOURCE);
    await frame('phone', addOf(addIdOf(1), png(3000)));
    files.divert('phone', mediaIdOf(addIdOf(1)));
    files[close]('phone');
    files[close]('phone');
    assert.deepEqual(events, [{ contactId: 'phone', taken: false }], close);
  }
});

test('on a file lane the chunks of a diverted body report progress to its sink and raise no image event', async () => {
  const bytes = png(9000);
  const { mime, width, height } = readImageHeader(bytes);
  const k = generateMediaKey();
  const id = mediaIdOf(addIdOf(1));
  const blob = await sealMedia(k, { mime, bytes });
  const emitted = [];
  const sunk = [];
  const sink = {
    done: (image) => sunk.push(['done', image.bytes]),
    failed: (reason) => sunk.push(['failed', reason]),
    progress: () => sunk.push(['progress']),
  };
  const media = createMediaSession({
    emit: (name, event) => emitted.push([name, event]),
    warn: () => {},
    connection: () => ({ fileControl: async () => {} }),
    maxBytes: MEDIA_MAX_BYTES.tox,
    divert: (contactId, mediaId) => (mediaId === id ? sink : null),
  });
  const contact = { id: 'phone' };
  await media.receive(contact, 'ref', encodeAnnounce({
    id, mime, bytes: bytes.length, w: width, h: height, k,
  }), 'key-1', {});
  media.fetchFrame('phone', id);
  media.requested('phone', id);
  await media.fileOffer(contact, {
    ref: 'ref', file: 1, size: blob.length, name: id,
  });
  const half = Math.floor(blob.length / 2);
  media.fileChunk(contact, { file: 1, position: 0, data: blob.subarray(0, half) });
  media.fileChunk(contact, { file: 1, position: half, data: blob.subarray(half) });
  await media.fileDone(contact, { file: 1 });
  assert.deepEqual(sunk, [['progress'], ['progress'], ['done', bytes]]);
  assert.deepEqual(emitted, []);
});

test('an image over the pixel cap is not listed', async () => {
  const { files, events, arrive } = listOnly();
  for (const [n, size] of [[1, { w: 1601, h: 10 }], [2, { w: 1600, h: 1600 }]]) await arrive('phone', n, png(3000, size));
  await arrive('phone', 3, png(3000, { w: 1600, h: 1250 }));
  assert.deepEqual(files.list().map((entry) => entry.id), ['file-1']);
  assert.deepEqual(events.map((event) => event.taken), [false, false, true]);
});

test('an image is diverted once, only for the open arrival of that device, and only under the id of its add', async () => {
  const { files, frame } = listOnly();
  const bytes = png(3000);
  await frame('phone', SOURCE);
  await frame('phone', addOf(addIdOf(1), bytes));
  assert.equal(files.divert('phone', mediaIdOf(addIdOf(2))).ignored, true);
  assert.equal(files.divert('tablet', mediaIdOf(addIdOf(1))).ignored, true);
  assert.equal(files.divert('phone', mediaIdOf(addIdOf(1)), { expiring: true }).ignored, true);
  const sink = files.divert('phone', mediaIdOf(addIdOf(1)));
  assert.equal(sink.ignored, undefined);
  assert.equal(files.divert('phone', mediaIdOf(addIdOf(1))).ignored, true);
  sink.done({ mime: 'image/png', bytes: bytes.slice() });
  assert.equal(files.divert('phone', mediaIdOf(addIdOf(1))).ignored, true);
  assert.equal(files.list().length, 1);
});

test('a profile with no Vault, or a lane with no image path, answers unsupported and opens no arrival', async () => {
  for (const [options, maxBytes] of [[{ hasVault: false }, MEDIA_MAX_BYTES.tox], [{}, null]]) {
    const { files, sent, frame } = listOnly(options);
    await frame('phone', SOURCE, maxBytes);
    await frame('phone', addOf(addIdOf(1), png(3000)), maxBytes);
    assert.deepEqual(sent.map(({ code, kind }) => [code, kind]), [['unsupported', 'messenger']]);
    assert.equal(files.divert('phone', mediaIdOf(addIdOf(1))).ignored, true);
  }
});

test('a cut drops that device\'s arrival and entries and keeps the others; a stop drops all', async () => {
  const { files, events, arrive, frame } = listOnly();
  await arrive('phone', 1, png(3000));
  await arrive('tablet', 2, png(3100));
  await frame('phone', addOf(addIdOf(3), png(3000)));
  events.length = 0;
  files.cut('phone');
  assert.equal(files.divert('phone', mediaIdOf(addIdOf(3))).ignored, true);
  assert.deepEqual(files.list().map((entry) => entry.contactId), ['tablet']);
  assert.deepEqual(events, [{ contactId: 'phone' }]);
  files.stop();
  assert.deepEqual(files.list(), []);
});
