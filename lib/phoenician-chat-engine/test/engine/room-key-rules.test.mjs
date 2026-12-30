import test from 'node:test';
import assert from 'node:assert/strict';
import { createContactRecord } from '../../lib/phoenician-core/js/core/contact.js';
import { toBase64, fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import {
  REPLACED_PEER_KEYS_MAX, REPLACED_KEY_ENTRY_BYTES, REPLACED_BY, replacedPeerKeyOf,
} from '../../src/engine/engine.js';
import { roomContactRestBytes, roomContactRestLength } from '../../src/session/roomState.js';
import { makeRoomUser, roomClock, roomPair } from '../helpers/roomEngine.mjs';
import {
  modesFor, befriendRaw, completeRaw, shareFor, changeOf,
} from './helpers.mjs';

const ROOM_MARGIN_BYTES = 768;
const LONGEST_NAME = '\u{1F600}'.repeat(64);
const fullList = () => toBase64(crypto.getRandomValues(new Uint8Array(REPLACED_PEER_KEYS_MAX * REPLACED_KEY_ENTRY_BYTES)));
const offerOf = async (net, contact) => (await shareFor(net, contact)).at(-1);
const restWithoutReplays = (contact) => roomContactRestLength({ ...contact, replayCache: [] });

async function worstCase(t, net, seed, { complete }) {
  const bob = await makeRoomUser(t, net, seed, roomClock());
  const peer = await befriendRaw(t, net, bob);
  if (complete) {
    await completeRaw(net, peer);
  } else {
    peer.raw.handshakes.length = 0;
    await peer.send([await offerOf(net, peer.raw.contact)]);
  }
  await bob.session.store.updateContact(peer.contactId, { name: LONGEST_NAME, replacedPeerKeys: fullList() });
  await peer.send([await offerOf(net, await createContactRecord('Other'))]);
  const contact = await bob.session.store.getContact(peer.contactId);
  return { bob, peer, contact };
}

for (const [mode, makeNet] of modesFor('handshake')) {
  for (const complete of [true, false]) {
    test(`${mode}: a room contact ${complete ? 'with a finished exchange' : 'that took an offer'}, a key change waiting, the longest name and a full replaced-key list fits its record with room to spare`, async (t) => {
      const net = makeNet();
      const { bob, peer, contact } = await worstCase(t, net, `key list ${mode} ${complete}`, { complete });
      const view = (await bob.engine.contacts()).find((c) => c.id === peer.contactId);
      assert.equal(view.keyChangePending, true);
      assert.equal(contact.replacedPeerKeys.length, fullList().length);
      assert.ok(restWithoutReplays(contact) + ROOM_MARGIN_BYTES <= roomContactRestBytes(), `${restWithoutReplays(contact)} + ${ROOM_MARGIN_BYTES} > ${roomContactRestBytes()}`);
      assert.deepEqual(bob.events.warning, []);
    });
  }

  test(`${mode}: a room contact that made a new key keeps its marker and a full list within its record`, async (t) => {
    const net = makeNet();
    const bob = await makeRoomUser(t, net, `key list rotate ${mode}`, roomClock());
    const peer = await befriendRaw(t, net, bob);
    await completeRaw(net, peer);
    await bob.session.store.updateContact(peer.contactId, { name: LONGEST_NAME, replacedPeerKeys: fullList() });
    await bob.engine.rotateKey(peer.contactId);
    const contact = await bob.session.store.getContact(peer.contactId);
    assert.ok(contact.regeneratedFrom?.publicKey);
    assert.ok(restWithoutReplays(contact) + ROOM_MARGIN_BYTES <= roomContactRestBytes());
  });

  test(`${mode}: in a room, a key change at a full replaced-key list is prompted, accepted and finished, and the list keeps the replaced key in place of its oldest`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, bId, run,
    } = await roomPair(t, net, `key list accept ${mode}`);
    await alice.session.store.updateContact(aId, { replacedPeerKeys: fullList() });
    const before = await bob.session.store.getContact(bId);
    await bob.engine.rotateKey(bId);
    await run();
    const changeId = await changeOf(alice, aId);
    assert.ok(changeId);
    await alice.engine.acceptKeyChange(aId, changeId);
    await run();
    assert.equal((await alice.engine.contacts()).find((c) => c.id === aId).handshake, 'complete');
    assert.equal((await bob.engine.contacts()).find((c) => c.id === bId).handshake, 'complete');
    assert.deepEqual(alice.events.warning, []);
    const settled = await alice.session.store.getContact(aId);
    assert.equal(fromBase64(settled.replacedPeerKeys).length, REPLACED_PEER_KEYS_MAX * REPLACED_KEY_ENTRY_BYTES);
    const oldOffer = { publicKey: before.myPublicKey, kemPublicKey: fromBase64(before.myKemPublicKey) };
    assert.equal(await replacedPeerKeyOf(settled, oldOffer), REPLACED_BY.ACCEPTED_CHANGE);
  });
}
