import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODES, restart, connect, settle, holdTimers, advance,
} from './helpers.mjs';
import { MIRROR_WINDOW_MS, STORE_QUARANTINE_MAX } from '../../src/engine/engine.js';
import { isMediaFrameText } from '../../src/engine/media.js';
import { deviceFileMediaId as mediaIdOf } from '../../src/engine/deviceFiles.js';
import { decodeAnnounce, mediaFrameKind } from '../../lib/phoenician-core/js/core/media.js';
import { chunkedBodyBytes } from '../../lib/phoenician-core/js/lib/vault.js';
import { png } from '../desktop/helpers.mjs';
import {
  vault, messenger as messengerOn, callsOf, marks, framesSent, textsSent, inject, pdf, stored,
} from './mirror-helpers.mjs';

const BODY_CALLS = ['sendText', 'fileControl', 'fileSendStream'];

async function pairOf(t, {
  mode = 'tox-like', home: homeKind = 'vault', markOnHome = true, answers = true, capabilities,
} = {}) {
  const net = MODES[mode]();
  const phone = await messengerOn(t, net, { capabilities });
  const home = homeKind === 'vault' ? await vault(t, net) : await messengerOn(t, net);
  const { aId, bId } = await connect(net, phone, home);
  const { digits } = await phone.engine.safetyNumber(aId);
  await phone.engine.markOwnDevice(aId, digits);
  if (markOnHome) await home.engine.markOwnDevice(bId, digits);
  if (!answers) await home.session.store.updateContact(bId, { verified: false });
  const run = () => settle(net, [phone.engine, home.engine]);
  const keep = (bytes, { exportable = true } = {}) => phone.session.vault.add({
    mime: 'image/png', bytes, w: 40, h: 30, at: Date.now(), exportable,
  });
  const p = {
    net, phone, home, aId, bId, run, keep,
  };
  p.begin = (vaultId) => phone.engine.sendVaultFileToDevice(vaultId, aId).then((value) => ({ value }), (error) => ({ code: error?.code ?? error }));
  p.addSent = async (mark) => (await framesSent(phone, home, bId, mark)).find((frame) => frame.k === 'add');
  p.answer = (id, code, kind) => inject(net, home, bId, phone, {
    k: 'answer', id, code, kind,
  });
  p.kindOnPhone = async () => (await phone.session.store.getContact(aId)).ownKind;
  return p;
}

const phoneAndVault = (t, options = {}) => pairOf(t, options);

const sending = (p, vaultId) => {
  const outcome = p.begin(vaultId);
  return p.run().then(() => outcome);
};

async function waitingSend(p, vaultId) {
  const [mark] = marks(p.phone);
  const outcome = p.begin(vaultId);
  await p.run();
  const add = await p.addSent(mark);
  return {
    outcome, add, mark, afterAdd: marks(p.phone)[0],
  };
}

const waitingOn = (user) => user.engine.quarantined();

async function saidByHome(p, mark) {
  return {
    frames: (await framesSent(p.home, p.phone, p.aId, mark)).map(({ k, code, kind }) => ({ k, code, kind })),
    calls: callsOf(p.home, ['sendText', 'fileControl'], mark).map((call) => (call.name === 'fileControl' ? call.args[2] : 'text')),
  };
}

test('a phone sends an exportable Vault image to a paired vault with no press there: the call ends accepted and the file waits there for Accept, not among the files', async (t) => {
  const p = await phoneAndVault(t);
  const bytes = png(7000);
  const vaultId = await p.keep(bytes);
  const [mark] = marks(p.home);
  const [sent] = marks(p.phone);
  assert.deepEqual(await sending(p, vaultId), { value: 'accepted' });
  assert.deepEqual(await p.home.engine.storeFiles(), []);
  const waiting = await waitingOn(p.home);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].at, 0);
  const add = await p.addSent(sent);
  assert.equal(waiting[0].id, add.id);
  assert.equal(add.o, 1);
  assert.equal(add.n, chunkedBodyBytes({ mime: 'image/png', size: bytes.length }));
  assert.deepEqual(await framesSent(p.home, p.phone, p.aId, mark), [{
    k: 'answer', id: add.id, code: 'ok', kind: 'vault',
  }]);
  assert.equal(await p.kindOnPhone(), 'vault');
  assert.equal(p.home.engine.exchange(), null);
  const [beforeAccept] = marks(p.home);
  await p.home.engine.acceptQuarantined(add.id);
  await p.run();
  assert.deepEqual(await waitingOn(p.home), []);
  assert.deepEqual(await p.home.engine.storeFile(add.id), bytes);
  assert.deepEqual(callsOf(p.home, BODY_CALLS, beforeAccept), []);
});

test('a file without the export permission is refused with NOT_EXPORTABLE and no frame is sent', async (t) => {
  const p = await phoneAndVault(t);
  const vaultId = await p.keep(png(3000), { exportable: false });
  const [mark] = marks(p.phone);
  assert.deepEqual(await sending(p, vaultId), { code: 'NOT_EXPORTABLE' });
  assert.deepEqual(callsOf(p.phone, BODY_CALLS, mark), []);
  assert.deepEqual(await p.home.engine.storeFiles(), []);
  assert.deepEqual(await waitingOn(p.home), []);
});

test('two sends of one image wait as two files', async (t) => {
  const p = await phoneAndVault(t);
  const vaultId = await p.keep(png(3000));
  assert.deepEqual(await sending(p, vaultId), { value: 'accepted' });
  assert.deepEqual(await sending(p, vaultId), { value: 'accepted' });
  assert.equal((await waitingOn(p.home)).length, 2);
  assert.deepEqual(await p.home.engine.storeFiles(), []);
});

test('the body is not offered before the answer, and an unmark after the offer ends the call with SEND_CUT', async (t) => {
  const p = await phoneAndVault(t, { answers: false });
  const vaultId = await p.keep(png(3000));
  const { outcome, add, mark } = await waitingSend(p, vaultId);
  assert.deepEqual((await framesSent(p.phone, p.home, p.bId, mark)).map((frame) => frame.k), ['hello', 'add']);
  assert.deepEqual(callsOf(p.phone, ['fileSendStream'], mark), []);
  await p.answer(add.id, 'ok', 'vault');
  await p.run();
  assert.equal(callsOf(p.phone, ['fileSendStream'], mark).length, 1);
  await p.phone.engine.unmarkOwnDevice(p.aId);
  await p.run();
  assert.deepEqual(await outcome, { code: 'SEND_CUT' });
});

test('an answer for another id, or from another paired device, changes nothing', async (t) => {
  const p = await phoneAndVault(t, { answers: false });
  const other = await messengerOn(t, p.net);
  const { aId: otherOnPhone, bId: phoneOnOther } = await connect(p.net, p.phone, other, 'request', { aName: 'Other', bName: 'Phone' });
  const { digits } = await p.phone.engine.safetyNumber(otherOnPhone);
  await p.phone.engine.markOwnDevice(otherOnPhone, digits);
  await other.engine.markOwnDevice(phoneOnOther, digits);
  const run = () => settle(p.net, [p.phone.engine, p.home.engine, other.engine]);
  const vaultId = await p.keep(png(3000));
  const { outcome, add, afterAdd } = await waitingSend(p, vaultId);
  await p.answer('ab'.repeat(16), 'type', 'messenger');
  await inject(p.net, other, phoneOnOther, p.phone, {
    k: 'answer', id: add.id, code: 'type', kind: 'messenger',
  });
  await run();
  assert.deepEqual(callsOf(p.phone, BODY_CALLS, afterAdd), []);
  assert.equal(await p.kindOnPhone(), undefined);
  assert.equal((await p.phone.session.store.getContact(otherOnPhone)).ownKind, undefined);
  await assert.rejects(p.phone.engine.sendVaultFileToDevice(vaultId, p.aId), { code: 'SEND_OPEN' });
  await p.answer(add.id, 'unsupported', 'messenger');
  await run();
  assert.deepEqual(await outcome, { code: 'CANNOT_RECEIVE' });
});

test('the answers type, size and unsupported end the call with WRONG_TYPE, TOO_LARGE and CANNOT_RECEIVE, and no body is sent', async (t) => {
  const p = await phoneAndVault(t, { answers: false });
  const vaultId = await p.keep(png(3000));
  for (const [code, refusal] of [['type', 'WRONG_TYPE'], ['size', 'TOO_LARGE'], ['unsupported', 'CANNOT_RECEIVE']]) {
    const { outcome, add, afterAdd } = await waitingSend(p, vaultId);
    await p.answer(add.id, code, 'messenger');
    await p.run();
    assert.deepEqual(await outcome, { code: refusal }, code);
    assert.deepEqual(callsOf(p.phone, BODY_CALLS, afterAdd), [], code);
  }
  assert.equal(await p.kindOnPhone(), 'messenger');
});

test('an expiring answer changes nothing', async (t) => {
  const p = await phoneAndVault(t, { answers: false });
  const vaultId = await p.keep(png(3000));
  const { add, afterAdd } = await waitingSend(p, vaultId);
  await inject(p.net, p.home, p.bId, p.phone, {
    k: 'answer', id: add.id, code: 'ok', kind: 'vault',
  }, { lifetime: 86_400 });
  await p.run();
  assert.deepEqual(callsOf(p.phone, BODY_CALLS, afterAdd), []);
  assert.equal(await p.kindOnPhone(), undefined);
  await assert.rejects(p.phone.engine.sendVaultFileToDevice(vaultId, p.aId), { code: 'SEND_OPEN' });
});

test('a vault with no room, and one with a full quarantine, cancel the offered body the same way and the call ends declined', async (t) => {
  const p = await phoneAndVault(t);
  let salt = 0;
  for (let size = 8_000_000; size >= 60_000; size = Math.floor(size / 2)) {
    for (;;) {
      salt += 1;
      const fits = await stored(p.home, pdf(size, salt), 'Filler').then(() => true, () => false);
      if (!fits) break;
    }
  }
  const bytes = png(200_000);
  assert.ok(await p.home.session.container.free() < bytes.length);
  const vaultId = await p.keep(bytes);
  const [mark] = marks(p.home);
  assert.deepEqual(await sending(p, vaultId), { value: 'declined' });
  const noRoom = await saidByHome(p, mark);
  assert.deepEqual(noRoom, { frames: [{ k: 'answer', code: 'ok', kind: 'vault' }], calls: ['text', 'cancel'] });

  const places = Array.from({ length: STORE_QUARANTINE_MAX }, (_, i) => ({ id: `place-${i}`, blocks: [] }));
  await p.home.session.container.saveIndex((doc) => ({ ...doc, files: [], quarantine: places }));
  assert.ok(await p.home.session.container.free() > bytes.length);
  const [full] = marks(p.home);
  assert.deepEqual(await sending(p, vaultId), { value: 'declined' });
  assert.deepEqual(await saidByHome(p, full), noRoom);
  assert.equal((await waitingOn(p.home)).length, STORE_QUARANTINE_MAX);

  await p.home.session.container.saveIndex((doc) => ({ ...doc, quarantine: places.slice(1) }));
  assert.deepEqual(await sending(p, vaultId), { value: 'accepted' });
  assert.equal((await waitingOn(p.home)).length, STORE_QUARANTINE_MAX);
  assert.deepEqual(await p.home.engine.storeFiles(), []);
});

test('a vault that does not know the phone answers nothing, and the call ends with NO_ANSWER', async (t) => {
  const p = await phoneAndVault(t, { markOnHome: false });
  const vaultId = await p.keep(png(3000));
  const [mark] = marks(p.home);
  holdTimers(t);
  const outcome = p.begin(vaultId);
  await p.run();
  await advance(t, MIRROR_WINDOW_MS + 1, p.phone, p.home);
  await p.run();
  assert.deepEqual(await outcome, { code: 'NO_ANSWER' });
  assert.deepEqual(callsOf(p.home, BODY_CALLS, mark), []);
  assert.deepEqual(await p.home.engine.storeFiles(), []);
  assert.deepEqual(await waitingOn(p.home), []);
});

test('a second send while one runs is refused with SEND_OPEN', async (t) => {
  const p = await phoneAndVault(t);
  const vaultId = await p.keep(png(3000));
  const first = p.phone.engine.sendVaultFileToDevice(vaultId, p.aId);
  await assert.rejects(p.phone.engine.sendVaultFileToDevice(vaultId, p.aId), { code: 'SEND_OPEN' });
  await p.run();
  assert.equal(await first, 'accepted');
});

test('a contact that is not a verified own device is refused before anything is sent', async (t) => {
  const net = MODES['tox-like']();
  const phone = await messengerOn(t, net);
  const home = await vault(t, net);
  const { aId } = await connect(net, phone, home);
  const vaultId = await phone.session.vault.add({
    mime: 'image/png', bytes: png(2000), w: 40, h: 30, at: Date.now(), exportable: true,
  });
  const [mark] = marks(phone);
  await assert.rejects(phone.engine.sendVaultFileToDevice(vaultId, aId), { code: 'NOT_OWN_DEVICE' });
  assert.deepEqual(callsOf(phone, BODY_CALLS, mark), []);
});

test('a contact introduced through a group is refused with INTRODUCED and nothing is marked', async (t) => {
  const net = MODES['tox-like']();
  const phone = await messengerOn(t, net);
  const home = await vault(t, net);
  const { aId } = await connect(net, phone, home);
  await phone.session.store.updateContact(aId, { introducedBy: 'a-group' });
  const { digits } = await phone.engine.safetyNumber(aId);
  await assert.rejects(phone.engine.markOwnDevice(aId, digits), { code: 'INTRODUCED' });
  assert.deepEqual(await phone.engine.ownDevices(), []);
  assert.equal((await phone.session.store.getContact(aId)).ownDevice, undefined);
});

test('a device that answers nothing ends the call with NO_ANSWER after the window', async (t) => {
  const p = await phoneAndVault(t, { answers: false });
  const vaultId = await p.keep(png(3000));
  holdTimers(t);
  const outcome = p.begin(vaultId);
  await p.run();
  await advance(t, MIRROR_WINDOW_MS + 1, p.phone, p.home);
  await p.run();
  assert.deepEqual(await outcome, { code: 'NO_ANSWER' });
  assert.deepEqual(await p.home.engine.storeFiles(), []);
});

test('startExchange on a phone with no store rejects with NO_CONTAINER', async (t) => {
  const p = await phoneAndVault(t);
  await assert.rejects(p.phone.engine.startExchange(p.aId), { code: 'NO_CONTAINER' });
});

test('an unreachable device is refused with DEVICE_UNREACHABLE before anything is sent', async (t) => {
  const p = await phoneAndVault(t);
  const vaultId = await p.keep(png(3000));
  p.net.setOnline(p.home.pub, false);
  await p.run();
  const [mark] = marks(p.phone);
  await assert.rejects(p.phone.engine.sendVaultFileToDevice(vaultId, p.aId), { code: 'DEVICE_UNREACHABLE' });
  assert.deepEqual(callsOf(p.phone, BODY_CALLS, mark), []);
});

test('a send cut by a disconnect ends with SEND_CUT, and a later reconnect sends nothing more', async (t) => {
  const p = await phoneAndVault(t, { answers: false });
  const vaultId = await p.keep(png(3000));
  const outcome = p.begin(vaultId);
  await p.run();
  p.net.setOnline(p.home.pub, false);
  await p.run();
  assert.deepEqual(await outcome, { code: 'SEND_CUT' });
  const [mark] = marks(p.phone);
  p.net.setOnline(p.home.pub, true);
  await p.run();
  assert.deepEqual(callsOf(p.phone, BODY_CALLS, mark), []);
  assert.deepEqual(await p.home.engine.storeFiles(), []);
  assert.deepEqual(await waitingOn(p.home), []);
});

test('a lane with no stream and no image path refuses with NO_CARRIER before anything is sent', async (t) => {
  const { capabilities } = MODES['tox-like']().driver;
  const { fileStream, ...rest } = capabilities;
  assert.ok(fileStream);
  const p = await pairOf(t, { home: 'messenger', capabilities: { ...rest, images: false } });
  const vaultId = await p.keep(png(3000));
  const [mark] = marks(p.phone);
  assert.deepEqual(await sending(p, vaultId), { code: 'NO_CARRIER' });
  assert.deepEqual(callsOf(p.phone, BODY_CALLS, mark), []);
});

test('a file over the image limit of a lane with no stream is refused with TOO_LARGE before any frame', async (t) => {
  const p = await pairOf(t, { mode: 'simplex-like', home: 'messenger' });
  const vaultId = await p.keep(png(70_000));
  const [mark] = marks(p.phone);
  assert.deepEqual(await sending(p, vaultId), { code: 'TOO_LARGE' });
  assert.deepEqual(callsOf(p.phone, BODY_CALLS, mark), []);
});

test('a vault answer on a lane with no stream ends the call with NO_CARRIER and no body is sent', async (t) => {
  const p = await pairOf(t, { mode: 'simplex-like', home: 'messenger', answers: false });
  const vaultId = await p.keep(png(3000));
  const { outcome, add, afterAdd } = await waitingSend(p, vaultId);
  await p.answer(add.id, 'ok', 'vault');
  await p.run();
  assert.deepEqual(await outcome, { code: 'NO_CARRIER' });
  assert.deepEqual(callsOf(p.phone, BODY_CALLS, afterAdd), []);
  const [mark] = marks(p.phone);
  assert.deepEqual(await sending(p, vaultId), { code: 'NO_CARRIER' });
  assert.deepEqual(callsOf(p.phone, BODY_CALLS, mark), []);
});

for (const mode of Object.keys(MODES)) {
  test(`${mode}: after a messenger answer the body goes on the image path under the add's id, not as a stream`, async (t) => {
    const p = await pairOf(t, { mode, home: 'messenger' });
    const bytes = png(9000);
    const vaultId = await p.keep(bytes);
    const { outcome, add, mark } = await waitingSend(p, vaultId);
    const id = mediaIdOf(add.id);
    const media = (await textsSent(p.phone, p.home, p.bId, mark)).filter(isMediaFrameText);
    const announces = media.filter((text) => mediaFrameKind(text) === 'announce').map((text) => decodeAnnounce(text));
    assert.deepEqual(announces.map((frame) => [frame.id, frame.mime, frame.bytes]), [[id, 'image/png', bytes.length]]);
    assert.deepEqual(await outcome, { value: 'accepted' });
    assert.deepEqual(callsOf(p.phone, ['fileSendStream'], mark), []);
    const [waiting] = await p.home.engine.deviceFiles();
    const kept = await p.home.engine.acceptDeviceFile(waiting.id);
    assert.deepEqual((await p.home.engine.vaultImage(kept)).bytes, bytes);
    assert.deepEqual(p.home.events.imageData, []);
    assert.deepEqual(p.phone.events.imageProgress, []);
    assert.equal(await p.kindOnPhone(), 'messenger');
  });
}

test('with a messenger kind remembered, a send on a lane with a stream still waits for the answer and then uses the image path', async (t) => {
  const p = await pairOf(t, { home: 'messenger', answers: false });
  await p.phone.session.store.updateContact(p.aId, { ownKind: 'messenger' });
  const vaultId = await p.keep(png(4000));
  const { outcome, add, mark, afterAdd } = await waitingSend(p, vaultId);
  assert.deepEqual(callsOf(p.phone, BODY_CALLS, afterAdd), []);
  await p.answer(add.id, 'ok', 'messenger');
  await p.run();
  const media = (await textsSent(p.phone, p.home, p.bId, mark)).filter(isMediaFrameText);
  assert.deepEqual(media.map((text) => decodeAnnounce(text).id), [mediaIdOf(add.id)]);
  assert.deepEqual(callsOf(p.phone, ['fileSendStream'], mark), []);
  assert.deepEqual(p.home.events.imageAnnounced, []);
  await p.phone.engine.unmarkOwnDevice(p.aId);
  assert.deepEqual(await outcome, { code: 'SEND_CUT' });
});

test('without an own device the call is refused with nothing sent', async (t) => {
  const p = await phoneAndVault(t);
  const duress = await restart(t, p.net, p.phone, p.phone.duressPin, { drivers: [p.phone.recorder.driver] });
  const [mark] = [p.phone.calls.length];
  assert.deepEqual(await duress.engine.ownDevices(), []);
  await assert.rejects(duress.engine.sendVaultFileToDevice('AAAAAAAAAAAAAAAAAAAAAA', p.aId), { code: 'NOT_OWN_DEVICE' });
  assert.deepEqual(callsOf(p.phone, BODY_CALLS, mark), []);
});

const choicesOf = async (p, vaultId) => (await p.phone.engine.sendChoices(vaultId)).map(({ contactId, kind, blocked }) => ({ contactId, kind, blocked }));

test('sendChoices leaves out a paired device that carries a group introduction', async (t) => {
  const p = await pairOf(t, { home: 'messenger' });
  const vaultId = await p.keep(png(5000));
  await p.phone.session.store.updateContact(p.aId, { introducedBy: 'a-group' });
  assert.deepEqual(await p.phone.engine.sendChoices(vaultId), []);
  assert.equal((await p.phone.engine.ownDevices()).length, 1);
});

test('sendChoices on a stream lane offers a device with no kind remembered, then gives the kind of its first answer, and sends nothing itself', async (t) => {
  for (const home of ['vault', 'messenger']) {
    const p = await pairOf(t, { home });
    const vaultId = await p.keep(png(5000));
    const [mark] = marks(p.phone);
    const [device] = await p.phone.engine.sendChoices(vaultId);
    assert.deepEqual(device, {
      contactId: p.aId, name: (await p.phone.engine.ownDevices())[0].name, keyChangePending: false, kind: null, blocked: null,
    });
    await p.run();
    assert.deepEqual(callsOf(p.phone, BODY_CALLS, mark), []);
    assert.deepEqual(await sending(p, vaultId), { value: 'accepted' });
    assert.deepEqual(await choicesOf(p, vaultId), [{ contactId: p.aId, kind: home, blocked: null }]);
  }
});

test('sendChoices on a pieces lane blocks a file over the image limit with TOO_LARGE with no kind or a messenger kind, and with NO_CARRIER for a vault kind', async (t) => {
  const p = await pairOf(t, { mode: 'simplex-like', home: 'messenger', answers: false });
  const small = await p.keep(png(3000));
  const large = await p.keep(png(70_000));
  assert.deepEqual(await choicesOf(p, small), [{ contactId: p.aId, kind: null, blocked: null }]);
  assert.deepEqual(await choicesOf(p, large), [{ contactId: p.aId, kind: null, blocked: 'TOO_LARGE' }]);
  await p.phone.session.store.updateContact(p.aId, { ownKind: 'messenger' });
  assert.deepEqual(await choicesOf(p, large), [{ contactId: p.aId, kind: 'messenger', blocked: 'TOO_LARGE' }]);
  assert.deepEqual(await choicesOf(p, small), [{ contactId: p.aId, kind: 'messenger', blocked: null }]);
  await p.phone.session.store.updateContact(p.aId, { ownKind: 'vault' });
  assert.deepEqual(await choicesOf(p, small), [{ contactId: p.aId, kind: 'vault', blocked: 'NO_CARRIER' }]);
  assert.deepEqual(await sending(p, small), { code: 'NO_CARRIER' });
});

test('sendChoices blocks every file with NO_CARRIER on a lane with neither a stream nor an image path, and refuses an unknown Vault id', async (t) => {
  const { capabilities } = MODES['tox-like']().driver;
  const { fileStream, ...rest } = capabilities;
  assert.ok(fileStream);
  const p = await pairOf(t, { home: 'messenger', capabilities: { ...rest, images: false } });
  const vaultId = await p.keep(png(3000));
  assert.deepEqual(await choicesOf(p, vaultId), [{ contactId: p.aId, kind: null, blocked: 'NO_CARRIER' }]);
  await assert.rejects(p.phone.engine.sendChoices('AAAAAAAAAAAAAAAAAAAAAA'), { code: 'NOT_AVAILABLE' });
});
