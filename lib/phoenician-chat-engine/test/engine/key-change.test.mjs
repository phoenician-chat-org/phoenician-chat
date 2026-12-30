import test from 'node:test';
import assert from 'node:assert/strict';
import { regenerateContactIdentity, contactSafetyNumber } from '../../lib/phoenician-core/js/core/contact.js';
import { KEY_CHANGE_WAITING_TEXT } from '../../src/engine/engine.js';
import {
  MODES, modesFor, makeUser, restart, pair, connect, settle, pubOf, shareFor, absorb, befriendRaw, completeRaw, changeOf,
} from './helpers.mjs';
import {
  vault, vaults, messenger, reopen, stored, addFrameOf, containerContent, said, inject, injectList, injectBody, pdf, HELLO, SOURCE,
} from './mirror-helpers.mjs';
import { png } from '../desktop/helpers.mjs';
import { chunkedBodyBytes } from '../../lib/phoenician-core/js/lib/vault.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';

const KEY_FIELDS = ['theirPublicKey', 'theirKemKeyHash', 'theirKemSecret', 'theirKemCiphertextHash', 'myKemCiphertext', 'myKemSecret'];

const keysOf = (contact) => Object.fromEntries(KEY_FIELDS.map((name) => [name, contact[name]]));

async function settledRaw(t, net, { verified = false } = {}) {
  const bob = await makeUser(t, net);
  const peer = await befriendRaw(t, net, bob);
  await completeRaw(net, peer);
  if (verified) await bob.engine.verify(peer.contactId);
  const settled = await bob.session.store.getContact(peer.contactId);
  const safety = await bob.engine.safetyNumber(peer.contactId);
  const rotated = { ...peer.raw.contact, ...(await regenerateContactIdentity()) };
  return {
    bob, peer, settled, safety, rotated,
  };
}

for (const [mode, makeNet] of modesFor('handshake')) {
  test(`${mode}: a key rotation must be accepted before either side can send`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net);
    const oldSafety = await bob.engine.safetyNumber(bId);

    const rotated = await alice.engine.rotateKey(aId);
    assert.equal(rotated.handshake, 'pending');
    assert.equal(rotated.verified, false);
    await run();

    assert.deepEqual(bob.events.keyChanged, [{ contactId: bId }]);
    assert.equal((await bob.engine.contacts())[0].keyChangePending, true);
    await assert.rejects(bob.engine.send(bId, 'hello?'), /new key/);
    assert.equal((await alice.engine.contacts())[0].handshake, 'pending', 'Bob holds back his reply to the new key until he accepts it');

    await assert.rejects(bob.engine.safetyNumber(bId), { message: KEY_CHANGE_WAITING_TEXT });
    await bob.engine.acceptKeyChange(bId, await changeOf(bob, bId));
    await run();
    assert.equal((await alice.engine.contacts())[0].handshake, 'complete');
    assert.equal((await bob.engine.contacts())[0].handshake, 'complete');
    const view = (await bob.engine.contacts())[0];
    assert.equal(view.keyChangePending, false);
    assert.equal(view.verified, false);
    assert.notDeepEqual(await bob.engine.safetyNumber(bId), oldSafety);
    assert.deepEqual(await alice.engine.safetyNumber(aId), await bob.engine.safetyNumber(bId));

    await bob.engine.send(bId, 'new keys work');
    await alice.engine.send(aId, 'both ways');
    await run();
    assert.equal(alice.events.message.at(-1).text, 'new keys work');
    assert.equal(bob.events.message.at(-1).text, 'both ways');
    assert.equal(bob.events.keyChanged.length, 1);
    assert.deepEqual(alice.events.keyChanged, [], 'one prompt for one rotation');
    assert.deepEqual(bob.events.warning, []);
    assert.deepEqual(alice.events.warning, []);
  });

  test(`${mode}: a key change cannot be accepted unless it is the one the user was asked about`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net);
    await alice.engine.rotateKey(aId);
    await run();
    const shown = await changeOf(bob, bId);
    assert.match(shown, /^[0-9a-f]{32}$/);
    const before = keysOf(await bob.session.store.getContact(bId));

    await alice.engine.rotateKey(aId);
    await run();
    assert.equal(bob.events.keyChanged.length, 2);
    await assert.rejects(bob.engine.acceptKeyChange(bId, shown), /changed since/);
    await assert.rejects(bob.engine.acceptKeyChange(bId), /which key change/);
    await assert.rejects(bob.engine.acceptKeyChange(bId, ''), /changed since/);
    assert.equal((await bob.engine.contacts())[0].keyChangePending, true);
    assert.deepEqual(keysOf(await bob.session.store.getContact(bId)), before, 'a refused accept writes no key');

    await bob.engine.acceptKeyChange(bId, await changeOf(bob, bId));
    assert.equal((await bob.engine.contacts())[0].keyChangePending, false);
  });

  test(`${mode}: a rejected key change keeps the old key and the old safety number`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net);
    await bob.engine.verify(bId);
    const before = await bob.engine.safetyNumber(bId);
    const keys = keysOf(await bob.session.store.getContact(bId));
    await alice.engine.rotateKey(aId);
    await run();
    const view = await bob.engine.rejectKeyChange(bId);
    assert.equal(view.keyChangePending, false);
    assert.equal(view.verified, true);
    assert.deepEqual(await bob.engine.safetyNumber(bId), before);
    assert.equal(before.pending, false);
    assert.deepEqual(keysOf(await bob.session.store.getContact(bId)), keys);
  });

  for (const verified of [false, true]) {
    test(`${mode}: a repeated old key leaves a pending one waiting on a ${verified ? 'verified' : 'unverified'} contact`, async (t) => {
      const net = makeNet();
      const { bob, peer, rotated } = await settledRaw(t, net, { verified });
      await peer.send(await shareFor(net, rotated));
      const waiting = await changeOf(bob, peer.contactId);
      const shown = (await bob.engine.contacts())[0];

      await peer.send(await shareFor(net, peer.raw.contact));
      const view = (await bob.engine.contacts())[0];
      assert.equal(view.keyChangePending, true);
      assert.equal(view.keyChangeId, waiting);
      assert.equal(view.verified, shown.verified);
      assert.equal(view.verified, verified);
      await assert.rejects(bob.engine.send(peer.contactId, 'to whom?'), /new key/);
      await assert.rejects(bob.engine.safetyNumber(peer.contactId), { message: KEY_CHANGE_WAITING_TEXT });
      assert.deepEqual(bob.events.keyChanged, [{ contactId: peer.contactId }]);
    });
  }

  test(`${mode}: after a repeated old key, rejecting the waiting change keeps the old key`, async (t) => {
    const net = makeNet();
    const { bob, peer, safety, rotated } = await settledRaw(t, net);
    await peer.send(await shareFor(net, rotated));
    await peer.send(await shareFor(net, peer.raw.contact));
    const view = await bob.engine.rejectKeyChange(peer.contactId);
    assert.equal(view.keyChangePending, false);
    assert.deepEqual(await bob.engine.safetyNumber(peer.contactId), safety);
  });

  test(`${mode}: after a repeated old key, accepting the waiting change takes the new key`, async (t) => {
    const net = makeNet();
    const { bob, peer, rotated } = await settledRaw(t, net);
    await peer.send(await shareFor(net, rotated));
    await peer.send(await shareFor(net, peer.raw.contact));
    const view = await bob.engine.acceptKeyChange(peer.contactId, await changeOf(bob, peer.contactId));
    assert.equal(view.keyChangePending, false);
    assert.equal((await bob.session.store.getContact(peer.contactId)).theirPublicKey.x, rotated.myPublicKey.x);
  });

  test(`${mode}: a newer key replaces a waiting change that an old key did not clear`, async (t) => {
    const net = makeNet();
    const { bob, peer, rotated } = await settledRaw(t, net);
    await peer.send(await shareFor(net, rotated));
    const first = await changeOf(bob, peer.contactId);
    await peer.send(await shareFor(net, peer.raw.contact));
    const newer = { ...peer.raw.contact, ...(await regenerateContactIdentity()) };
    await peer.send(await shareFor(net, newer));
    const second = await changeOf(bob, peer.contactId);
    assert.notEqual(second, first);
    assert.equal(bob.events.keyChanged.length, 2);
    await bob.engine.acceptKeyChange(peer.contactId, second);
    assert.equal((await bob.session.store.getContact(peer.contactId)).theirPublicKey.x, newer.myPublicKey.x);
  });

  test(`${mode}: acceptKeyChange and rotateKey refuse without a waiting change or a contact`, async (t) => {
    const net = makeNet();
    const { alice, aId } = await pair(t, net);
    await assert.rejects(alice.engine.verify(aId).then(() => alice.engine.acceptKeyChange(aId, '')), /no key change/);
    await assert.rejects(alice.engine.acceptKeyChange('no-such-id', '1'), /No such contact/);
    await assert.rejects(alice.engine.rejectKeyChange('no-such-id'), /No such contact/);
    await assert.rejects(alice.engine.rotateKey('no-such-id'), /No such contact/);
  });

  for (const verified of [false, true]) {
    test(`${mode}: an attacker's key on a ${verified ? 'verified' : 'unverified'} contact waits for the user`, async (t) => {
      const net = makeNet();
      const {
        bob, peer, settled, safety, rotated,
      } = await settledRaw(t, net, { verified });
      peer.raw.handshakes.length = 0;
      await peer.send(await shareFor(net, rotated));

      const after = await bob.session.store.getContact(peer.contactId);
      assert.deepEqual(keysOf(after), keysOf(settled));
      assert.equal(after.verified, verified);
      assert.deepEqual(bob.events.keyChanged, [{ contactId: peer.contactId }]);
      assert.deepEqual(bob.events.warning, []);
      await assert.rejects(bob.engine.safetyNumber(peer.contactId), { message: KEY_CHANGE_WAITING_TEXT });
      await assert.rejects(bob.engine.verify(peer.contactId), /no settled key/);
      await assert.rejects(bob.engine.send(peer.contactId, 'to whom?'), /new key/);
      assert.equal(peer.raw.handshakes.length, 0, 'no key goes out while a change waits: accepting makes a new one');

      const accepted = await bob.engine.acceptKeyChange(peer.contactId, await changeOf(bob, peer.contactId));
      assert.equal(accepted.verified, false);
      assert.equal(accepted.keyChangePending, false);
      const stored = await bob.session.store.getContact(peer.contactId);
      assert.deepEqual([stored.theirPublicKey.x, stored.theirPublicKey.y], [rotated.myPublicKey.x, rotated.myPublicKey.y]);
      peer.raw.contact = rotated;
      await completeRaw(net, peer);
      assert.equal((await bob.engine.contacts())[0].handshake, 'complete');
      const shown = await bob.engine.safetyNumber(peer.contactId);
      assert.equal(shown.digits, (await contactSafetyNumber(peer.raw.contact)).digits);
      assert.match(shown.digits, /^\d{5}( \d{5}){11}$/);
      assert.notEqual(shown.digits, safety.digits);
    });
  }

  test(`${mode}: a later handshake with the same new key neither applies it nor announces it again`, async (t) => {
    const net = makeNet();
    const {
      bob, peer, settled, rotated,
    } = await settledRaw(t, net);
    await peer.send(await shareFor(net, rotated));
    const waiting = (await bob.session.store.getContact(peer.contactId)).pendingTheirOffer;

    peer.raw.contact = rotated;
    await absorb(peer.raw);
    await peer.send(await shareFor(net, peer.raw.contact));
    await peer.send(await shareFor(net, { ...peer.raw.contact, theirKemSecret: 'AAAA' }));
    await peer.send(await shareFor(net, rotated));

    const after = await bob.session.store.getContact(peer.contactId);
    assert.deepEqual(keysOf(after), keysOf(settled));
    assert.equal(after.pendingTheirOffer, waiting, 'the same key in other bytes writes nothing');
    assert.deepEqual(bob.events.keyChanged, [{ contactId: peer.contactId }]);
    assert.deepEqual(bob.events.handshake, [{ contactId: peer.contactId }]);
    assert.equal((await bob.engine.contacts())[0].keyChangePending, true);
  });

  test(`${mode}: keyChanged carries only the contact id, never key material or peer text`, async (t) => {
    const net = makeNet();
    const { bob, peer, rotated } = await settledRaw(t, net);
    await peer.send(await shareFor(net, rotated));
    const [event] = bob.events.keyChanged;
    assert.deepEqual(Object.keys(event), ['contactId']);
    assert.equal(event.contactId, peer.contactId);
    const view = (await bob.engine.contacts())[0];
    assert.equal('pendingTheirOffer' in view, false);
    assert.equal('theirPublicKey' in view, false);
  });

  test(`${mode}: a waiting key change survives a restart and is still not applied`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net);
    const keys = keysOf(await bob.session.store.getContact(bId));
    await alice.engine.rotateKey(aId);
    await run();
    const shown = await changeOf(bob, bId);

    const again = await restart(t, net, bob);
    await settle(net, [alice.engine, again.engine]);
    const [view] = await again.engine.contacts();
    assert.equal(view.keyChangePending, true);
    assert.deepEqual(keysOf(await again.session.store.getContact(bId)), keys);
    assert.equal(await changeOf(again, bId), shown);
    assert.deepEqual(again.events.keyChanged, []);
    assert.equal((await alice.engine.contacts())[0].handshake, 'pending');
    await assert.rejects(again.engine.send(bId, 'after restart'), /new key/);

    await again.engine.acceptKeyChange(bId, shown);
    await settle(net, [alice.engine, again.engine]);
    assert.equal((await alice.engine.contacts())[0].handshake, 'complete');
  });

  test(`${mode}: rotating drops what was queued under the old keys`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net);
    const alicePub = pubOf(await alice.engine.myAddress());
    net.refuse(alicePub, true);
    assert.equal((await alice.engine.send(aId, 'sealed to the old keys')).status, 'queued');
    await alice.engine.rotateKey(aId);
    assert.equal((await alice.engine.contacts())[0].queued, 0);
    net.refuse(alicePub, false);
    await run();
    await bob.engine.acceptKeyChange(bId, await changeOf(bob, bId));
    await run();
    await alice.engine.send(aId, 'new keys');
    await run();
    assert.deepEqual(bob.events.message.map((m) => m.text), ['new keys']);
    assert.deepEqual(bob.events.warning, []);
  });

  test(`${mode}: accepting the peer's new key drops what was queued under the old keys`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net);
    const alicePub = pubOf(await alice.engine.myAddress());
    net.refuse(alicePub, true);
    const queued = await alice.engine.send(aId, 'sealed to the old keys');
    assert.equal(queued.status, 'queued');
    net.refuse(alicePub, false);
    await bob.engine.rotateKey(bId);
    await run();
    await alice.engine.acceptKeyChange(aId, await changeOf(alice, aId));
    assert.equal((await alice.engine.contacts())[0].queued, 0);
    await run();
    assert.equal((await alice.engine.contacts())[0].handshake, 'complete');
    assert.equal(alice.events.sent.some((s) => s.localId === queued.localId), false);
    await alice.engine.send(aId, 'new keys');
    await run();
    assert.deepEqual(bob.events.message.map((m) => m.text), ['new keys']);
    assert.deepEqual(bob.events.warning, []);
  });
}

test('tox-like: accepting the peer\'s new key drops sends still waiting for a receipt', async (t) => {
  const net = MODES['tox-like']();
  const {
    alice, bob, aId, bId, run,
  } = await pair(t, net);
  const bobPub = pubOf(await bob.engine.myAddress());
  net.lose(bobPub, 'messages');
  await alice.engine.send(aId, 'lost under the old keys');
  await run();
  await bob.engine.rotateKey(bId);
  net.lose(bobPub, null);
  await run();
  await alice.engine.acceptKeyChange(aId, await changeOf(alice, aId));
  net.setOnline(bobPub, false);
  await run();
  net.setOnline(bobPub, true);
  await run();
  assert.equal((await alice.engine.contacts())[0].handshake, 'complete');
  assert.deepEqual(bob.events.message, []);
  assert.deepEqual(alice.events.receipt, []);
  assert.deepEqual(bob.events.warning, []);
});

test('tox-like: rotating drops sends still waiting for a receipt', async (t) => {
  const net = MODES['tox-like']();
  const {
    alice, bob, aId, bId, run,
  } = await pair(t, net);
  const bobPub = pubOf(await bob.engine.myAddress());
  net.lose(bobPub, 'messages');
  await alice.engine.send(aId, 'lost under the old keys');
  await run();
  await alice.engine.rotateKey(aId);
  net.lose(bobPub, null);
  net.setOnline(bobPub, false);
  await run();
  net.setOnline(bobPub, true);
  await run();
  assert.equal((await alice.engine.contacts())[0].queued, 0);
  await bob.engine.acceptKeyChange(bId, await changeOf(bob, bId));
  await run();
  assert.deepEqual(bob.events.message, []);
  assert.deepEqual(alice.events.receipt, []);
});

test('an own device whose key changed: a press is refused and its frames, lists and source sends change nothing; accepting unpairs it until it is paired again', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  const file = await stored(alice, pdf(40_000, 1));
  const add = await addFrameOf(alice, file);
  const before = await alice.session.store.getContact(aId);
  await alice.engine.rotateKey(aId);
  await run();
  const rotated = await alice.session.store.getContact(aId);
  await alice.session.store.updateContact(aId, before);
  await assert.rejects(bob.engine.startExchange(bId), { code: 'KEY_CHANGE_PENDING' });
  const content = await containerContent(bob.dataDir);
  const mark = bob.calls.length;
  await inject(net, alice, aId, bob, HELLO);
  await injectList(net, alice, aId, bob, { live: [{ id: file, h: add.h }], removed: [] });
  await inject(net, alice, aId, bob, SOURCE);
  await inject(net, alice, aId, bob, add);
  await injectBody(net, alice, bob, file);
  await run();
  assert.deepEqual(said(bob, mark), []);
  assert.deepEqual(await containerContent(bob.dataDir), content);
  assert.deepEqual(await bob.engine.storeFiles(), []);
  assert.deepEqual(await bob.engine.quarantined(), []);

  await alice.session.store.updateContact(aId, rotated);
  await bob.engine.acceptKeyChange(bId, await changeOf(bob, bId));
  await run();
  assert.deepEqual(await bob.engine.ownDevices(), []);
  assert.equal((await bob.engine.contacts())[0].ownDevice, false);
  await inject(net, alice, aId, bob, SOURCE);
  await inject(net, alice, aId, bob, add);
  await injectBody(net, alice, bob, file);
  await run();
  assert.deepEqual(await bob.engine.quarantined(), []);
  await bob.engine.markOwnDevice(bId, (await bob.engine.safetyNumber(bId)).digits);
  await inject(net, alice, aId, bob, SOURCE);
  await inject(net, alice, aId, bob, add);
  await injectBody(net, alice, bob, file);
  await run();
  assert.deepEqual((await bob.engine.quarantined()).map((entry) => entry.id), [file]);
  assert.deepEqual(await bob.engine.storeFiles(), []);
});

async function openSend(t) {
  const net = MODES['tox-like']();
  const phone = await makeUser(t, net);
  const home = await vault(t, net);
  const { aId, bId } = await connect(net, phone, home);
  await phone.engine.markOwnDevice(aId, (await phone.engine.safetyNumber(aId)).digits);
  const run = () => settle(net, [phone.engine, home.engine]);
  const vaultId = await phone.session.vault.add({
    mime: 'image/png', bytes: png(3000), w: 40, h: 30, at: Date.now(), exportable: true,
  });
  const outcome = phone.engine.sendVaultFileToDevice(vaultId, aId).then((value) => ({ value }), (error) => ({ code: error?.code }));
  await run();
  return {
    phone, home, aId, bId, run, outcome, vaultId,
  };
}

test('a key change that arrives from the device during a send to it ends the send with KEY_CHANGE_PENDING', async (t) => {
  const s = await openSend(t);
  await s.home.engine.rotateKey(s.bId);
  await s.run();
  assert.deepEqual(await s.outcome, { code: 'KEY_CHANGE_PENDING' });
  assert.equal((await s.phone.engine.ownDevices())[0].keyChangePending, true);
  await assert.rejects(s.phone.engine.sendVaultFileToDevice(s.vaultId, s.aId), { code: 'KEY_CHANGE_PENDING' });
});

for (const [what, cut] of [
  ['an unmark', (s) => s.phone.engine.unmarkOwnDevice(s.aId)],
  ['a rotate', (s) => s.phone.engine.rotateKey(s.aId)],
  ['a remove', (s) => s.phone.engine.removeContact(s.aId)],
]) {
  test(`${what} during a send to the device ends the send with SEND_CUT`, async (t) => {
    const s = await openSend(t);
    await cut(s);
    await s.run();
    assert.deepEqual(await s.outcome, { code: 'SEND_CUT' });
  });
}

test('accepting a key change of an own device forgets its kind, and so does an unmark', async (t) => {
  const {
    alice, bob, aId, bId, run,
  } = await vaults(t);
  const kind = async () => (await bob.session.store.getContact(bId)).ownKind;
  await bob.session.store.updateContact(bId, { ownKind: 'vault' });
  await alice.engine.rotateKey(aId);
  await run();
  assert.equal(await kind(), 'vault');
  await bob.engine.acceptKeyChange(bId, await changeOf(bob, bId));
  await run();
  assert.equal(await kind(), undefined);
  await bob.engine.markOwnDevice(bId, (await bob.engine.safetyNumber(bId)).digits);
  await bob.session.store.updateContact(bId, { ownKind: 'vault' });
  await bob.engine.unmarkOwnDevice(bId);
  assert.equal(await kind(), undefined);
});

async function waitingFiles(t) {
  const net = MODES['tox-like']();
  const phone = await messenger(t, net);
  const home = await messenger(t, net);
  const { aId, bId } = await connect(net, phone, home);
  const { digits } = await phone.engine.safetyNumber(aId);
  await phone.engine.markOwnDevice(aId, digits);
  await home.engine.markOwnDevice(bId, digits);
  const run = () => settle(net, [phone.engine, home.engine]);
  const send = async () => {
    const vaultId = await phone.session.vault.add({
      mime: 'image/png', bytes: png(3000), w: 40, h: 30, at: Date.now(), exportable: true,
    });
    const outcome = phone.engine.sendVaultFileToDevice(vaultId, aId).then((value) => ({ value }), (error) => ({ code: error?.code }));
    await run();
    return outcome;
  };
  await send();
  await send();
  const accepted = await home.engine.acceptDeviceFile((await home.engine.deviceFiles())[0].id);
  await inject(net, phone, aId, home, SOURCE);
  await inject(net, phone, aId, home, {
    k: 'add', id: 'cd'.repeat(16), h: 'ab'.repeat(32), n: chunkedBodyBytes({ mime: 'image/png', size: 3000 }), mime: 'image/png', key: toBase64(new Uint8Array(32)),
  });
  await run();
  return {
    net, phone, home, aId, bId, run, send, accepted, kindOnPhone: async () => (await phone.session.store.getContact(aId)).ownKind,
  };
}

for (const [what, cut] of [
  ['a key change arriving from the device', (s) => s.phone.engine.rotateKey(s.aId)],
  ['a rotate', (s) => s.home.engine.rotateKey(s.bId)],
  ['an unmark', (s) => s.home.engine.unmarkOwnDevice(s.bId)],
  ['a remove', (s) => s.home.engine.removeContact(s.bId)],
]) {
  test(`${what}, with a file waiting and an arrival open, leaves no waiting file from that device and keeps the accepted one`, async (t) => {
    const s = await waitingFiles(t);
    assert.deepEqual((await s.home.engine.deviceFiles()).map((file) => file.contactId), [s.bId]);
    await cut(s);
    await s.run();
    assert.deepEqual(await s.home.engine.deviceFiles(), []);
    assert.deepEqual((await s.home.engine.vaultFiles()).map((file) => file.id), [s.accepted]);
    assert.deepEqual(s.home.events.deviceFiles.at(-1), { contactId: s.bId });
  });
}

test('a key change in mid-arrival ends the arrival: once it is accepted and the device marked again, its next send is answered and listed', async (t) => {
  const s = await waitingFiles(t);
  await s.phone.engine.rotateKey(s.aId);
  await s.run();
  assert.deepEqual(await s.home.engine.deviceFiles(), []);
  await s.home.engine.acceptKeyChange(s.bId, await changeOf(s.home, s.bId));
  await s.run();
  const { digits } = await s.home.engine.safetyNumber(s.bId);
  await s.home.engine.markOwnDevice(s.bId, digits);
  await s.phone.engine.markOwnDevice(s.aId, digits);
  assert.deepEqual(await s.send(), { value: 'accepted' });
  assert.equal((await s.home.engine.deviceFiles()).length, 1);
  assert.deepEqual((await s.home.engine.vaultFiles()).map((file) => file.id), [s.accepted]);
});

test('after the source accepts a key change of the device it knows no kind, and its next send learns it from the answer again', async (t) => {
  const s = await waitingFiles(t);
  assert.equal(await s.kindOnPhone(), 'messenger');
  await s.home.engine.rotateKey(s.bId);
  await s.run();
  await s.phone.engine.acceptKeyChange(s.aId, await changeOf(s.phone, s.aId));
  await s.run();
  const { digits } = await s.phone.engine.safetyNumber(s.aId);
  assert.equal(await s.kindOnPhone(), undefined);
  await s.phone.engine.markOwnDevice(s.aId, digits);
  await s.home.engine.markOwnDevice(s.bId, digits);
  assert.deepEqual(await s.send(), { value: 'accepted' });
  assert.equal(await s.kindOnPhone(), 'messenger');
  assert.equal((await s.home.engine.deviceFiles()).length, 1);
});

test('an own device from before v6 does not count after its new identity until it is paired again with the new digits', async (t) => {
  const {
    net, alice, bob, aId, bId,
  } = await vaults(t);
  await alice.session.store.updateContact(aId, { format: 5, ownKind: 'vault' });
  await bob.session.store.updateContact(bId, { format: 5, ownKind: 'vault' });
  const upgraded = await reopen(t, net, alice);
  const peer = await reopen(t, net, bob);
  await settle(net, [upgraded.engine, peer.engine]);
  assert.equal((await upgraded.engine.contacts())[0].handshake, 'complete');
  const minted = await upgraded.session.store.getContact(aId);
  assert.equal(minted.ownDevice, undefined);
  assert.equal(minted.ownKind, undefined);
  assert.deepEqual(await upgraded.engine.ownDevices(), []);

  await upgraded.engine.verify(aId);
  await assert.rejects(upgraded.engine.startExchange(aId), { code: 'NOT_OWN_DEVICE' });
  await upgraded.engine.markOwnDevice(aId, (await upgraded.engine.safetyNumber(aId)).digits);
  assert.deepEqual((await upgraded.engine.ownDevices()).map((d) => d.contactId), [aId]);
});
