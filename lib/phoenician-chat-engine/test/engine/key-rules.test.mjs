import test from 'node:test';
import assert from 'node:assert/strict';
import {
  regenerateContactIdentity, createContactRecord, applyHandshakePayload, isHandshakeComplete,
} from '../../lib/phoenician-core/js/core/contact.js';
import { fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import {
  decodeHandshakePayload, encodeHandshakeJson, encodeOfferRecord, encodeCiphertextRecord,
} from '../../lib/phoenician-core/js/lib/keyExchange.js';
import {
  REPLACED_PEER_KEYS_MAX, REPLACED_BY, REPLACED_KEY_ENTRY_BYTES, SILENT_NEW_KEY_WINDOW_MS,
} from '../../src/engine/engine.js';
import {
  modesFor, makeUser, restart, settle, befriendRaw, completeRaw, absorb, shareFor, changeOf, sentBy, pair,
} from './helpers.mjs';

const TEXT_LIMIT = 4096;
const byRecords = (net) => net.driver.capabilities.handshake === 'records';
const badCodeOf = (net) => (byRecords(net) ? 'BAD_KEY_PACKET' : 'BAD_KEY_MESSAGE');
const encodeOffer = (net, offer) => (byRecords(net) ? encodeOfferRecord(offer) : encodeHandshakeJson({ offer }));
const encodeCiphertext = (net, ciphertext) => (byRecords(net) ? encodeCiphertextRecord(ciphertext) : encodeHandshakeJson({ ciphertext }));
const codes = (user) => user.events.warning.map((w) => w.code);

async function settledRaw(t, net) {
  const bob = await makeUser(t, net);
  const peer = await befriendRaw(t, net, bob);
  await completeRaw(net, peer);
  return { bob, peer };
}

const offerOf = async (net, contact) => (await shareFor(net, contact)).at(-1);
const viewOf = async (user, contactId) => (await user.engine.contacts()).find((c) => c.id === contactId);

async function rotateRaw(net, peer, bob) {
  const rotated = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
  peer.raw.handshakes.length = 0;
  await peer.send([await offerOf(net, rotated)]);
  await bob.engine.acceptKeyChange(peer.contactId, await changeOf(bob, peer.contactId));
  await peer.run();
  peer.raw.contact = rotated;
  await completeRaw(net, peer);
}

for (const [mode, makeNet] of modesFor('handshake')) {
  test(`${mode}: a replaced key of the contact is refused while no offer is awaited, with one STALE_KEY warning and a stronger one at the third`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const replaced = await offerOf(net, peer.raw.contact);
    await rotateRaw(net, peer, bob);
    assert.equal((await viewOf(bob, peer.contactId)).handshake, 'complete');
    const before = await bob.session.store.getContact(peer.contactId);

    await peer.send([replaced]);
    await peer.send([replaced]);
    assert.deepEqual(bob.events.warning, [{ code: 'STALE_KEY', contactId: peer.contactId }]);
    for (let i = 0; i < 3; i += 1) await peer.send([replaced]);
    assert.deepEqual(codes(bob), ['STALE_KEY', 'STALE_KEY_AGAIN']);
    assert.deepEqual(bob.events.keyChanged, [{ contactId: peer.contactId }]);
    assert.deepEqual(await bob.session.store.getContact(peer.contactId), before);

    await bob.engine.rotateKey(peer.contactId);
    await peer.run();
    await peer.send([replaced]);
    const after = await bob.session.store.getContact(peer.contactId);
    assert.equal(after.theirPublicKey ?? null, null, 'the replaced key was not taken after the rotation');
    assert.equal(bob.events.keyChanged.length, 1);
  });

  test(`${mode}: a second key change after an unanswered accept is not prompted; the contact shows that keys keep changing until a new key`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const first = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
    await peer.send([await offerOf(net, first)]);
    await bob.engine.acceptKeyChange(peer.contactId, await changeOf(bob, peer.contactId));
    assert.equal((await viewOf(bob, peer.contactId)).handshake, 'pending');

    const second = { ...first, ...(await regenerateContactIdentity(first)) };
    await peer.send([await offerOf(net, second)]);
    await peer.send([await offerOf(net, { ...second, ...(await regenerateContactIdentity(second)) })]);
    const view = await viewOf(bob, peer.contactId);
    assert.equal(view.keysKeepChanging, true);
    assert.equal(view.keyChangePending, false, 'no second prompt');
    assert.equal(view.keyChangeId, null);
    assert.equal(bob.events.keyChanged.length, 2, 'one prompt, then one notice');
    await assert.rejects(bob.engine.acceptKeyChange(peer.contactId, 'anything'));

    peer.raw.handshakes.length = 0;
    await bob.engine.rotateKey(peer.contactId);
    assert.equal((await viewOf(bob, peer.contactId)).keysKeepChanging, false);
    await peer.run();
    peer.raw.contact = await createContactRecord('Bob');
    await completeRaw(net, peer);
    assert.equal((await viewOf(bob, peer.contactId)).handshake, 'complete');
    assert.deepEqual(bob.events.warning, []);
  });

  test(`${mode}: a completed exchange after an accept ends the keys-keep-changing window`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    await rotateRaw(net, peer, bob);
    const next = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
    await peer.send([await offerOf(net, next)]);
    const view = await viewOf(bob, peer.contactId);
    assert.equal(view.keyChangePending, true, 'a later key change is prompted again');
    assert.equal(view.keysKeepChanging, false);
  });

  test(`${mode}: a forged first ciphertext makes one silent new key a day, with one notice; later ones count as corrupt replies`, async (t) => {
    const net = makeNet();
    let now = Date.now();
    const bob = await makeUser(t, net, { now: () => now });
    const peer = await befriendRaw(t, net, bob);
    const bobsOffer = async () => offerOf(net, await bob.session.store.getContact(peer.contactId));
    const bobsKey = async () => (await bob.session.store.getContact(peer.contactId)).myPublicKey;
    const forgeThenAnswer = async () => {
      const current = await bobsOffer();
      const key = await bobsKey();
      const forger = await createContactRecord('Mallory');
      const forged = { ...forger, ...(await applyHandshakePayload(forger, current)).patch };
      await peer.send((await shareFor(net, forged)).slice(0, 1));
      const raw = await createContactRecord('Bob');
      peer.raw.contact = { ...raw, ...(await applyHandshakePayload(raw, current)).patch };
      await peer.send(await shareFor(net, peer.raw.contact));
      return key;
    };
    const first = await forgeThenAnswer();
    assert.notDeepEqual(await bobsKey(), first);
    assert.deepEqual(codes(bob), ['NEW_KEY_MADE']);
    const second = await forgeThenAnswer();
    assert.deepEqual(await bobsKey(), second, 'no second silent key the same day');
    assert.deepEqual(codes(bob), ['NEW_KEY_MADE', badCodeOf(net)]);

    now += SILENT_NEW_KEY_WINDOW_MS;
    const third = await forgeThenAnswer();
    assert.notDeepEqual(await bobsKey(), third);
    assert.deepEqual(codes(bob), ['NEW_KEY_MADE', badCodeOf(net), 'NEW_KEY_MADE']);
    const raw = await createContactRecord('Bob');
    peer.raw.contact = { ...raw, ...(await applyHandshakePayload(raw, await bobsOffer())).patch };
    await peer.send(await shareFor(net, peer.raw.contact));
    assert.equal((await viewOf(bob, peer.contactId)).handshake, 'complete');
    assert.deepEqual(bob.events.keyChanged, []);
  });

  test(`${mode}: a key this side replaced by its own new key is taken while it awaits an offer after a ciphertext to that new key`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    peer.raw.handshakes.length = 0;
    await peer.send([await offerOf(net, peer.raw.contact)]);
    assert.ok((await bob.session.store.getContact(peer.contactId)).theirPublicKey, 'Bob took the key; his answer is lost');
    peer.raw.handshakes.length = 0;
    await bob.engine.rotateKey(peer.contactId);
    await peer.run();
    const bobsNewOffer = peer.raw.handshakes.at(-1).payload;
    peer.raw.contact = { ...peer.raw.contact, ...(await applyHandshakePayload(peer.raw.contact, bobsNewOffer)).patch };
    await peer.send(await shareFor(net, peer.raw.contact));
    assert.equal((await viewOf(bob, peer.contactId)).handshake, 'complete');
    assert.deepEqual(bob.events.warning, []);
    assert.deepEqual(bob.events.keyChanged, []);
  });

  test(`${mode}: after a new key, a replay of the replaced key is refused alone and fails the held reply tag after a forged ciphertext`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    const replaced = await offerOf(net, peer.raw.contact);
    peer.raw.handshakes.length = 0;
    await peer.send([replaced]);
    await bob.engine.rotateKey(peer.contactId);
    await peer.run();

    await peer.send([replaced]);
    assert.equal((await bob.session.store.getContact(peer.contactId)).theirPublicKey ?? null, null);
    assert.deepEqual(codes(bob), ['OLD_KEY_IGNORED']);

    const current = offerOf(net, await bob.session.store.getContact(peer.contactId));
    const forger = await createContactRecord('Mallory');
    const forged = { ...forger, ...(await applyHandshakePayload(forger, await current)).patch };
    await peer.send((await shareFor(net, forged)).slice(0, 1));
    await peer.send([replaced]);
    const after = await bob.session.store.getContact(peer.contactId);
    assert.equal(after.theirPublicKey ?? null, null, 'the replay was not taken');
    assert.notDeepEqual(await offerOf(net, after), await current);
    assert.deepEqual(codes(bob), ['OLD_KEY_IGNORED', 'NEW_KEY_MADE']);
    assert.deepEqual(bob.events.keyChanged, []);
  });

  test(`${mode}: after this side makes a new key, the peer's resend of its settled key is ignored with one calm notice`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    await bob.engine.rotateKey(peer.contactId);
    await peer.run();
    await peer.send(await shareFor(net, peer.raw.contact));
    await peer.send(await shareFor(net, peer.raw.contact));
    assert.deepEqual(codes(bob), ['OLD_KEY_IGNORED']);
    assert.deepEqual(bob.events.keyChanged, []);
  });

  test(`${mode}: an offer core refuses by its marker after a new key gets the calm notice, not STALE_KEY`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    await bob.engine.rotateKey(peer.contactId);
    await peer.run();
    const { offer } = decodeHandshakePayload(await offerOf(net, await createContactRecord('Other')));
    await peer.send([encodeOffer(net, { ...offer, replyWanted: false })]);
    assert.equal((await bob.session.store.getContact(peer.contactId)).theirPublicKey ?? null, null);
    assert.deepEqual(codes(bob), ['OLD_KEY_IGNORED']);
  });

  test(`${mode}: a key replaced by this side's own new key stays refused after an exchange with a newer key, without a prompt`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const replaced = await offerOf(net, peer.raw.contact);
    peer.raw.handshakes.length = 0;
    await bob.engine.rotateKey(peer.contactId);
    await peer.run();
    const raw = await createContactRecord('Bob');
    peer.raw.contact = { ...raw, ...(await applyHandshakePayload(raw, peer.raw.handshakes.at(-1).payload)).patch };
    await peer.send(await shareFor(net, peer.raw.contact));
    assert.equal((await viewOf(bob, peer.contactId)).handshake, 'complete');

    await peer.send([replaced]);
    const view = await viewOf(bob, peer.contactId);
    assert.equal(view.keyChangePending, false);
    assert.deepEqual(bob.events.keyChanged, []);
    assert.deepEqual(codes(bob), ['OLD_KEY_IGNORED']);
  });

  test(`${mode}: an offer matching either half of a replaced key is refused`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const { offer: replaced } = decodeHandshakePayload(await offerOf(net, peer.raw.contact));
    await rotateRaw(net, peer, bob);
    const { offer: fresh } = decodeHandshakePayload(await offerOf(net, await createContactRecord('Other')));
    await peer.send([encodeOffer(net, { ...replaced, kemPublicKey: fresh.kemPublicKey })]);
    await peer.send([encodeOffer(net, { ...fresh, kemPublicKey: replaced.kemPublicKey })]);
    assert.equal((await viewOf(bob, peer.contactId)).keyChangePending, false);
    assert.equal(bob.events.keyChanged.length, 1, 'only the accepted change was prompted');
    assert.deepEqual(codes(bob), ['STALE_KEY']);
  });

  test(`${mode}: the list keeps the last REPLACED_PEER_KEYS_MAX replaced keys; an older one is prompted as a key change`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const replaced = [await offerOf(net, peer.raw.contact)];
    for (let i = 0; i <= REPLACED_PEER_KEYS_MAX; i += 1) {
      await rotateRaw(net, peer, bob);
      replaced.push(await offerOf(net, peer.raw.contact));
    }
    const prompts = bob.events.keyChanged.length;
    await peer.send([replaced[1]]);
    assert.equal((await viewOf(bob, peer.contactId)).keyChangePending, false);
    assert.deepEqual(codes(bob), ['STALE_KEY']);
    await peer.send([replaced[0]]);
    assert.equal((await viewOf(bob, peer.contactId)).keyChangePending, true);
    assert.equal(bob.events.keyChanged.length, prompts + 1);
  });

  test(`${mode}: a key change the user refused stays refused after the user makes a new key`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    await bob.engine.verify(peer.contactId);
    const refused = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
    await peer.send([await offerOf(net, refused)]);
    assert.ok(await changeOf(bob, peer.contactId));
    await bob.engine.rejectKeyChange(peer.contactId);
    const prompts = bob.events.keyChanged.length;
    peer.raw.handshakes.length = 0;
    await bob.engine.rotateKey(peer.contactId);
    await peer.run();
    const bobsNewOffer = peer.raw.handshakes.at(-1).payload;

    await peer.send([await offerOf(net, refused)]);
    const refusedKeyHeld = async () => (await bob.session.store.getContact(peer.contactId)).theirPublicKey?.x === refused.myPublicKey.x;
    assert.equal(await refusedKeyHeld(), false);
    assert.equal((await viewOf(bob, peer.contactId)).keyChangePending, false);

    peer.raw.contact = { ...refused, ...(await applyHandshakePayload(refused, bobsNewOffer)).patch };
    await peer.send(await shareFor(net, peer.raw.contact));
    assert.equal(await refusedKeyHeld(), false);
    assert.notEqual((await viewOf(bob, peer.contactId)).handshake, 'complete');
    assert.equal(bob.events.keyChanged.length, prompts);
    assert.deepEqual(codes(bob), ['REFUSED_KEY']);
  });

  test(`${mode}: a key change the user refused is refused when offered again`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const refused = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
    await peer.send([await offerOf(net, refused)]);
    await bob.engine.rejectKeyChange(peer.contactId);
    const prompts = bob.events.keyChanged.length;
    await peer.send([await offerOf(net, refused)]);
    assert.equal((await viewOf(bob, peer.contactId)).keyChangePending, false);
    assert.equal(bob.events.keyChanged.length, prompts);
    assert.deepEqual(bob.events.warning, [{ code: 'REFUSED_KEY', contactId: peer.contactId }]);
    await peer.send([await offerOf(net, refused)]);
    assert.deepEqual(codes(bob), ['REFUSED_KEY']);
    await peer.send([await offerOf(net, refused)]);
    assert.deepEqual(codes(bob), ['REFUSED_KEY', 'REFUSED_KEY_AGAIN']);
    for (let i = 0; i < 3; i += 1) await peer.send([await offerOf(net, refused)]);
    assert.deepEqual(codes(bob), ['REFUSED_KEY', 'REFUSED_KEY_AGAIN']);
  });

  test(`${mode}: a refused key that shares a half with the held key does not block the held key`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const { offer: held } = decodeHandshakePayload(await offerOf(net, peer.raw.contact));
    const { offer: forger } = decodeHandshakePayload(await offerOf(net, await createContactRecord('Forger')));
    await peer.send([encodeOffer(net, { ...held, kemPublicKey: forger.kemPublicKey })]);
    assert.ok(await changeOf(bob, peer.contactId));
    await bob.engine.rejectKeyChange(peer.contactId);

    await peer.send(await shareFor(net, peer.raw.contact));
    assert.deepEqual(codes(bob), []);
    const view = await viewOf(bob, peer.contactId);
    assert.equal(view.handshake, 'complete');
    assert.equal(view.keyChangePending, false);
    assert.equal(view.keyRefused, true);
  });

  test(`${mode}: a refused forgery of half of the contact's new key does not block the real new key`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const renewed = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
    const { offer: real } = decodeHandshakePayload(await offerOf(net, renewed));
    const { offer: forger } = decodeHandshakePayload(await offerOf(net, await createContactRecord('Forger')));
    await peer.send([encodeOffer(net, { ...real, kemPublicKey: forger.kemPublicKey })]);
    await bob.engine.rejectKeyChange(peer.contactId);
    const prompts = bob.events.keyChanged.length;

    await peer.send([await offerOf(net, renewed)]);
    assert.deepEqual(codes(bob), []);
    assert.equal((await viewOf(bob, peer.contactId)).keyChangePending, true);
    assert.equal(bob.events.keyChanged.length, prompts + 1);
    await bob.engine.acceptKeyChange(peer.contactId, await changeOf(bob, peer.contactId));
    const stored = await bob.session.store.getContact(peer.contactId);
    assert.equal(stored.theirPublicKey.x, renewed.myPublicKey.x);
  });

  test(`${mode}: refused keys give way to each other before a key replaced by an accepted change`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const replaced = await offerOf(net, peer.raw.contact);
    await rotateRaw(net, peer, bob);
    let refused;
    for (let i = 0; i <= REPLACED_PEER_KEYS_MAX; i += 1) {
      refused = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
      await peer.send([await offerOf(net, refused)]);
      await bob.engine.rejectKeyChange(peer.contactId);
    }
    const prompts = bob.events.keyChanged.length;
    const packed = fromBase64((await bob.session.store.getContact(peer.contactId)).replacedPeerKeys);
    assert.equal(packed.length, REPLACED_PEER_KEYS_MAX * REPLACED_KEY_ENTRY_BYTES);
    assert.equal(packed[0], REPLACED_BY.ACCEPTED_CHANGE);

    await peer.send([replaced]);
    await peer.send([await offerOf(net, refused)]);
    assert.equal((await viewOf(bob, peer.contactId)).keyChangePending, false);
    assert.equal(bob.events.keyChanged.length, prompts);
    assert.deepEqual(codes(bob), ['STALE_KEY', 'REFUSED_KEY']);
  });

  if (byRecords(makeNet())) {
    const changeStoredAsJson = async (t, net) => {
      const { bob, peer } = await settledRaw(t, net);
      const renewed = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
      const { offer } = decodeHandshakePayload(await offerOf(net, renewed));
      await bob.session.store.updateContact(peer.contactId, { pendingTheirOffer: encodeHandshakeJson({ offer }) });
      const again = await restart(t, net, bob);
      await settle(net, [again.engine]);
      const run = () => settle(net, [again.engine]);
      const send = async (items) => {
        await peer.raw.conn.sendHandshake(peer.bobRef, items);
        await run();
      };
      return { bob: again, peer: { ...peer, run, send }, renewed };
    };

    test(`${mode}: a key change stored as JSON can be accepted on a lane that carries records`, async (t) => {
      const net = makeNet();
      const { bob, peer, renewed } = await changeStoredAsJson(t, net);
      const view = await viewOf(bob, peer.contactId);
      assert.equal(view.keyChangePending, true);
      assert.match(view.keyChangeId, /^[0-9a-f]{32}$/);
      const accepted = await bob.engine.acceptKeyChange(peer.contactId, view.keyChangeId);
      assert.equal(accepted.keyChangePending, false);
      assert.equal((await bob.session.store.getContact(peer.contactId)).theirPublicKey.x, renewed.myPublicKey.x);
    });

    test(`${mode}: a key change stored as JSON can be rejected on a lane that carries records`, async (t) => {
      const net = makeNet();
      const { bob, peer, renewed } = await changeStoredAsJson(t, net);
      const view = await bob.engine.rejectKeyChange(peer.contactId);
      assert.equal(view.keyChangePending, false);
      assert.equal(view.keyRefused, true);
      await peer.send([await offerOf(net, renewed)]);
      assert.deepEqual(codes(bob), ['REFUSED_KEY']);
    });
  }

  test(`${mode}: a contact that reinstalls and first gets a handshake from the old exchange settles after one accept, with no new key`, async (t) => {
    const net = makeNet();
    const { alice, bob, aId, bId } = await pair(t, net);
    assert.equal((await viewOf(bob, bId)).handshake, 'complete');
    await alice.session.store.updateContact(aId, {
      ...(await regenerateContactIdentity()), regeneratedFrom: null, verified: false, peerConfirmed: false, replacedPeerKeys: null,
    });
    await bob.session.store.updateContact(bId, { peerConfirmed: false });
    const reinstalled = await restart(t, net, alice);
    const sides = [['Alice', reinstalled, aId], ['Bob', bob, bId]];
    const engines = sides.map(([, user]) => user.engine);
    const log = [];
    for (let round = 0; round < 6; round += 1) {
      await settle(net, engines);
      const before = log.length;
      for (const [name, user, id] of sides) {
        const view = await viewOf(user, id);
        if (view.keyChangePending) {
          log.push(`${name} accepts a key change`);
          await user.engine.acceptKeyChange(id, view.keyChangeId);
        }
        if (view.keysKeepChanging) {
          log.push(`${name} makes a new key`);
          await user.engine.rotateKey(id);
        }
      }
      if (log.length === before) break;
    }
    assert.deepEqual(log, ['Bob accepts a key change']);
    for (const [, user, id] of sides) {
      const view = await viewOf(user, id);
      assert.equal(view.handshake, 'complete');
      assert.equal(view.keyChangePending, false);
      assert.equal(view.keysKeepChanging, false);
      assert.equal(view.verified, false);
      assert.deepEqual(codes(user), []);
    }
    assert.deepEqual(await bob.engine.safetyNumber(bId), await reinstalled.engine.safetyNumber(aId));
  });

  test(`${mode}: a contact whose app takes the old exchange's key and then accepts the new one shows that keys keep changing until a new key`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const inFlight = await shareFor(net, await bob.session.store.getContact(peer.contactId));
    peer.raw.handshakes.length = 0;
    peer.raw.contact = await createContactRecord('Bob');
    const log = [];
    const takeIn = async (payloads, from) => {
      for (const payload of payloads) {
        try {
          let result = await applyHandshakePayload(peer.raw.contact, payload);
          if (result.keyChange) {
            log.push(`${from}: contact accepts a key change`);
            result = await applyHandshakePayload(peer.raw.contact, payload, { acceptKeyChange: true });
          }
          peer.raw.contact = { ...peer.raw.contact, ...result.patch };
        } catch (error) {
          log.push(`${from}: contact refuses ${error.code ?? error.message}`);
        }
      }
    };
    await takeIn(inFlight, 'old exchange');
    let texts = 0;
    const done = async () => isHandshakeComplete(peer.raw.contact) && (await viewOf(bob, peer.contactId)).handshake === 'complete'
      && !(await viewOf(bob, peer.contactId)).keyChangePending;
    while (texts < 12 && !(await done())) {
      await peer.send(await shareFor(net, peer.raw.contact));
      texts += 1;
      const view = await viewOf(bob, peer.contactId);
      if (view.keyChangePending) {
        log.push('Bob accepts a key change');
        await bob.engine.acceptKeyChange(peer.contactId, view.keyChangeId);
      }
      if (view.keysKeepChanging) {
        log.push('Bob makes a new key');
        await bob.engine.rotateKey(peer.contactId);
      }
      await peer.run();
      const fromBob = peer.raw.handshakes.splice(0).map((h) => h.payload);
      texts += fromBob.length;
      await takeIn(fromBob, 'Bob');
    }
    t.diagnostic(`${texts} texts: ${log.join('; ')}`);
    assert.equal(await done(), true);
    assert.deepEqual(log.filter((line) => line.startsWith('Bob ')), ['Bob accepts a key change', 'Bob makes a new key']);
    assert.deepEqual(codes(bob), [badCodeOf(net)]);
  });

  test(`${mode}: a refused key and a key replaced by an accepted change are counted apart`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const replaced = await offerOf(net, peer.raw.contact);
    await rotateRaw(net, peer, bob);
    const refused = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
    await peer.send([await offerOf(net, refused)]);
    await bob.engine.rejectKeyChange(peer.contactId);
    await peer.send([await offerOf(net, refused)]);
    await peer.send([replaced]);
    assert.deepEqual(codes(bob), ['REFUSED_KEY', 'STALE_KEY']);
  });

  test(`${mode}: an undone refusal starts the refused-key notices over if the key is refused again`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const refused = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
    await peer.send([await offerOf(net, refused)]);
    await bob.engine.rejectKeyChange(peer.contactId);
    await peer.send([await offerOf(net, refused)]);
    await bob.engine.undoRefusal(peer.contactId);
    await peer.send([await offerOf(net, refused)]);
    await bob.engine.rejectKeyChange(peer.contactId);
    await peer.send([await offerOf(net, refused)]);
    assert.deepEqual(codes(bob), ['REFUSED_KEY', 'REFUSED_KEY']);
  });

  test(`${mode}: an undone refusal lets the refused key prompt again as a key change, unverified, without taking it`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    await bob.engine.verify(peer.contactId);
    const refused = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
    await peer.send([await offerOf(net, refused)]);
    await bob.engine.rejectKeyChange(peer.contactId);
    assert.equal((await viewOf(bob, peer.contactId)).keyRefused, true);
    const prompts = bob.events.keyChanged.length;
    const refusedKeyHeld = async () => (await bob.session.store.getContact(peer.contactId)).theirPublicKey?.x === refused.myPublicKey.x;

    const undone = await bob.engine.undoRefusal(peer.contactId);
    assert.equal(undone.keyRefused, false);
    assert.equal(undone.keyChangePending, false);
    assert.equal(await refusedKeyHeld(), false);
    assert.equal(bob.events.keyChanged.length, prompts);

    await peer.send([await offerOf(net, refused)]);
    const prompted = await viewOf(bob, peer.contactId);
    assert.equal(prompted.keyChangePending, true);
    assert.equal(bob.events.keyChanged.length, prompts + 1);
    assert.equal(await refusedKeyHeld(), false);
    assert.deepEqual(codes(bob), []);

    const accepted = await bob.engine.acceptKeyChange(peer.contactId, prompted.keyChangeId);
    assert.equal(accepted.verified, false);
    assert.equal(await refusedKeyHeld(), true);
  });

  test(`${mode}: undoing a refusal keeps keys replaced for other reasons refused`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const replaced = await offerOf(net, peer.raw.contact);
    await rotateRaw(net, peer, bob);
    const refused = { ...peer.raw.contact, ...(await regenerateContactIdentity(peer.raw.contact)) };
    await peer.send([await offerOf(net, refused)]);
    await bob.engine.rejectKeyChange(peer.contactId);
    const before = (await bob.session.store.getContact(peer.contactId)).replacedPeerKeys;

    await bob.engine.undoRefusal(peer.contactId);
    const after = (await bob.session.store.getContact(peer.contactId)).replacedPeerKeys;
    assert.equal(fromBase64(after).length, fromBase64(before).length / 2);
    assert.equal(fromBase64(after)[0], REPLACED_BY.ACCEPTED_CHANGE);
    const prompts = bob.events.keyChanged.length;
    await peer.send([replaced]);
    assert.equal((await viewOf(bob, peer.contactId)).keyChangePending, false);
    assert.equal(bob.events.keyChanged.length, prompts);
    assert.deepEqual(codes(bob), ['STALE_KEY']);
  });

  test(`${mode}: undoing a refusal on a contact without one changes nothing`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const before = await bob.session.store.getContact(peer.contactId);
    assert.equal((await bob.engine.undoRefusal(peer.contactId)).keyRefused, false);
    assert.deepEqual(await bob.session.store.getContact(peer.contactId), before);
  });

  test(`${mode}: a confirmation tag that does not match warns KEY_CONFIRMATION_MISMATCH`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const { ciphertext } = decodeHandshakePayload((await shareFor(net, peer.raw.contact))[0]);
    assert.equal(ciphertext.confirmation, true);
    const tag = Uint8Array.from(ciphertext.tag);
    tag[0] ^= 1;
    await peer.send([encodeCiphertext(net, { ...ciphertext, tag })]);
    assert.deepEqual(codes(bob), ['KEY_CONFIRMATION_MISMATCH']);
  });

  test(`${mode}: a confirmation tag that does not match is not the peer's confirmation, so the last transfer goes again`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    await absorb(peer.raw);
    await peer.send(await shareFor(net, peer.raw.contact));
    assert.equal((await viewOf(bob, peer.contactId)).handshake, 'complete');
    peer.raw.handshakes.length = 0;
    await peer.send([encodeCiphertext(net, {
      to: fromBase64(peer.raw.contact.theirKemKeyHash).slice(0, 8),
      tag: new Uint8Array(48).fill(7),
      confirmation: true,
      kemCiphertext: new Uint8Array(1568).fill(9),
    })]);
    assert.deepEqual(codes(bob), ['KEY_CONFIRMATION_MISMATCH']);
    assert.notEqual((await bob.session.store.getContact(peer.contactId)).peerConfirmed, true);
    peer.raw.handshakes.length = 0;
    const again = await restart(t, net, bob);
    await settle(net, [again.engine]);
    assert.equal(peer.raw.handshakes.length, 2);
  });

  test(`${mode}: after a new key and its accept, both sides confirm, and restarts send no handshake`, async (t) => {
    const net = makeNet();
    const paired = await pair(t, net);
    const { aId, bId } = paired;
    let { alice, bob } = paired;
    await alice.engine.rotateKey(aId);
    await settle(net, [alice.engine, bob.engine]);
    await bob.engine.acceptKeyChange(bId, await changeOf(bob, bId));
    await settle(net, [alice.engine, bob.engine]);
    assert.equal((await viewOf(alice, aId)).handshake, 'complete');
    assert.equal((await viewOf(bob, bId)).handshake, 'complete');
    assert.equal((await alice.session.store.getContact(aId)).peerConfirmed, true);
    assert.equal((await bob.session.store.getContact(bId)).peerConfirmed, true);
    const handshakesAfter = (from) => net.wire.slice(from).filter((w) => w.kind === 'handshake').length;
    let from = net.wire.length;
    alice = await restart(t, net, alice);
    await settle(net, [alice.engine, bob.engine]);
    assert.equal(handshakesAfter(from), 0);
    from = net.wire.length;
    bob = await restart(t, net, bob);
    await settle(net, [alice.engine, bob.engine]);
    assert.equal(handshakesAfter(from), 0);
  });

  test(`${mode}: a contact from before v6 with a key change waiting loses the waiting change when it gets its new identity`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    await bob.session.store.updateContact(peer.contactId, { format: 5, pendingTheirOffer: 'eyJvbGQiOnRydWV9' });
    const again = await restart(t, net, bob);
    await settle(net, [again.engine]);
    const view = await viewOf(again, peer.contactId);
    assert.equal(view.keyChangePending, false);
    assert.equal(view.keyChangeId, null);
    assert.equal((await again.session.store.getContact(peer.contactId)).pendingTheirOffer, null);
  });

  test(`${mode}: each handshake item goes in its own message`, async (t) => {
    const net = makeNet();
    const {
      alice, bob,
    } = await pair(t, net);
    for (const user of [alice, bob]) {
      const sent = sentBy(net, await user.engine.myAddress()).filter((w) => w.kind === 'handshake');
      assert.ok(sent.length >= 2);
      for (const { payload } of sent) {
        if (typeof payload === 'string') {
          assert.ok(payload.length < TEXT_LIMIT);
          assert.ok(['public-key', 'ciphertext'].includes(JSON.parse(payload).type));
        } else {
          assert.ok(payload instanceof Uint8Array);
        }
      }
    }
  });

  test(`${mode}: a contact from before v6 gets a new identity at start and offers it; a v6 contact is not written`, async (t) => {
    const net = makeNet();
    const { bob, peer } = await settledRaw(t, net);
    const old = await bob.session.store.getContact(peer.contactId);
    await bob.session.store.updateContact(peer.contactId, { format: 5 });
    peer.raw.handshakes.length = 0;
    const again = await restart(t, net, bob);
    await settle(net, [again.engine]);
    const minted = await again.session.store.getContact(peer.contactId);
    assert.notEqual(minted.needsIdentity, true);
    assert.equal(minted.myPublicKey.crv, 'P-384');
    assert.notDeepEqual(minted.myPublicKey, old.myPublicKey);
    assert.equal(minted.theirPublicKey ?? null, null);
    assert.equal((await viewOf(again, peer.contactId)).handshake, 'pending');
    assert.ok(peer.raw.handshakes.length > 0, 'the new key went out');
    peer.raw.contact = await createContactRecord('Bob');
    await absorb(peer.raw);
    await peer.raw.conn.sendHandshake(peer.bobRef, await shareFor(net, peer.raw.contact));
    await settle(net, [again.engine]);
    assert.equal((await viewOf(again, peer.contactId)).handshake, 'complete');

    const settled = await again.session.store.getContact(peer.contactId);
    const third = await restart(t, net, again);
    assert.deepEqual(await third.session.store.getContact(peer.contactId), settled);
  });
}
