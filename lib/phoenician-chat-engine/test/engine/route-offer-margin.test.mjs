import test from 'node:test';
import assert from 'node:assert/strict';
import { createContactRecord } from '../../lib/phoenician-core/js/core/contact.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { encodeRouteOffer, decodeRouteOffer, ROUTE_ADDRESS_MAX_BYTES } from '../../lib/phoenician-core/js/core/route.js';
import { REPLACED_PEER_KEYS_MAX, REPLACED_KEY_ENTRY_BYTES } from '../../src/engine/engine.js';
import { roomContactRestBytes, roomContactRestLength } from '../../src/session/roomState.js';
import { fitRoomContact } from '../../src/session/roomSession.js';
import { makeRoomUser, roomClock } from '../helpers/roomEngine.mjs';
import {
  modesFor, befriendRaw, completeRaw, shareFor,
} from './helpers.mjs';

const fullList = () => toBase64(crypto.getRandomValues(new Uint8Array(REPLACED_PEER_KEYS_MAX * REPLACED_KEY_ENTRY_BYTES)));
const offerOf = async (net, contact) => (await shareFor(net, contact)).at(-1);
const largestRouteOffer = () => decodeRouteOffer(encodeRouteOffer({ transport: 'simplex', address: '"'.repeat(ROUTE_ADDRESS_MAX_BYTES) }));

for (const [mode, makeNet] of modesFor('handshake')) {
  test(`${mode}: a room contact at the key rules' largest size still holds the largest route offer a peer may send`, { skip: mode === 'simplex-like' ? 'a room contact at its largest size has no room for the largest route offer' : false }, async (t) => {
    const net = makeNet();
    const bob = await makeRoomUser(t, net, `route offer margin ${mode}`, roomClock());
    const peer = await befriendRaw(t, net, bob);
    await completeRaw(net, peer);
    await bob.session.store.updateContact(peer.contactId, { name: '\u{1F600}'.repeat(64), replacedPeerKeys: fullList() });
    await peer.send([await offerOf(net, await createContactRecord('Other'))]);
    const held = largestRouteOffer();
    assert.ok(held);
    const contact = await bob.session.store.getContact(peer.contactId);
    const withOffer = roomContactRestLength({ ...contact, replayCache: [], pendingRouteOffer: held });
    assert.ok(withOffer <= roomContactRestBytes(), `${withOffer} > ${roomContactRestBytes()}`);
    await assert.doesNotReject(bob.session.store.updateContact(peer.contactId, { replayCache: [], pendingRouteOffer: held }));
  });

  test(`${mode}: a key change reaches the user of a room contact holding the largest route offer after a new own key`, { skip: 'a room contact at its largest size has no room for the largest route offer' }, async (t) => {
    const net = makeNet();
    const bob = await makeRoomUser(t, net, `route offer margin rotate ${mode}`, roomClock());
    const peer = await befriendRaw(t, net, bob);
    await completeRaw(net, peer);
    await bob.session.store.updateContact(peer.contactId, { name: 'n'.repeat(64), replacedPeerKeys: fullList(), pendingRouteOffer: largestRouteOffer() });
    await bob.engine.rotateKey(peer.contactId);
    await peer.run();
    await peer.send([await offerOf(net, await createContactRecord('Other'))]);
    assert.deepEqual(bob.events.warning, []);
    await peer.send([await offerOf(net, await createContactRecord('Other'))]);
    assert.deepEqual(bob.events.warning, []);
    assert.equal((await bob.engine.contacts()).find((c) => c.id === peer.contactId).keyChangePending, true);
  });
}

for (const [mode, makeNet] of modesFor('handshake')) {
  test(`${mode}: a write too large for a room contact holding a route offer warns ROUTE_OFFER_TOO_LARGE for that contact, with no raw id`, async (t) => {
    const net = makeNet();
    const bob = await makeRoomUser(t, net, `route offer too large ${mode}`, roomClock());
    const peer = await befriendRaw(t, net, bob);
    await completeRaw(net, peer);
    await bob.session.store.updateContact(peer.contactId, { name: 'n'.repeat(64), replacedPeerKeys: fullList(), pendingRouteOffer: largestRouteOffer() });
    await bob.engine.rotateKey(peer.contactId);
    await peer.run();
    await peer.send([await offerOf(net, await createContactRecord('Other'))]);
    await peer.send([await offerOf(net, await createContactRecord('Other'))]);
    await bob.engine.idle();
    assert.ok(bob.events.warning.length > 0, 'the failed write is told');
    for (const warning of bob.events.warning) assert.deepEqual(warning, { code: 'ROUTE_OFFER_TOO_LARGE', contactId: peer.contactId });
  });
}

test('a room contact too large for its record names the contact and whether it holds a route offer', () => {
  const huge = { id: 'c1', name: 'n', note: 'x'.repeat(roomContactRestBytes()) };
  assert.throws(() => fitRoomContact(huge), { code: 'ROOM_RECORD_TOO_LARGE', contactId: 'c1', heldRouteOffer: false });
  assert.throws(() => fitRoomContact({ ...huge, pendingRouteOffer: largestRouteOffer() }), { code: 'ROOM_RECORD_TOO_LARGE', contactId: 'c1', heldRouteOffer: true });
});
