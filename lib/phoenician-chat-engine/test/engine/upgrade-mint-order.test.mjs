import test from 'node:test';
import assert from 'node:assert/strict';
import { createContactRecord } from '../../lib/phoenician-core/js/core/contact.js';
import {
  modesFor, makeUser, pair, restart, settle, befriendRaw, completeRaw, shareFor, record, sentBy,
} from './helpers.mjs';
import { ENGINE_LAYOUT, ROOM_PIN_TEXT, roomPair } from '../helpers/roomEngine.mjs';
import { roomsOf } from '../helpers/roomProfilesWorld.mjs';
import { manualTimers } from '../helpers/roomSessionWorld.mjs';
import { openProfiles } from '../fast-kdf.mjs';
import { startEngine } from '../../src/engine/engine.js';

const pinBytes = (text) => new TextEncoder().encode(text);
const publicKeyOf = ({ kty, crv, x, y }) => ({ kty, crv, x, y });

async function upgradedAndRestarted(t, net) {
  const bob = await makeUser(t, net);
  const peer = await befriendRaw(t, net, bob);
  await completeRaw(net, peer);
  await bob.session.store.updateContact(peer.contactId, { format: 5 });
  const again = await restart(t, net, bob, bob.pin, { mintLater: true });
  return { again, peer };
}

for (const [mode, makeNet] of modesFor('handshake')) {
  test(`${mode}: an offer from an upgraded contact that arrives before the mint waits for it and is taken against the minted identity`, async (t) => {
    const net = makeNet();
    const { again, peer } = await upgradedAndRestarted(t, net);
    peer.raw.handshakes.length = 0;
    peer.raw.contact = await createContactRecord('Bob');
    await peer.raw.conn.sendHandshake(peer.bobRef, await shareFor(net, peer.raw.contact));
    await net.settle();
    await again.engine.idle();
    const waiting = await again.session.store.getContact(peer.contactId);
    assert.equal(waiting.needsIdentity, true);
    assert.equal(waiting.theirPublicKey ?? null, null);
    assert.equal(peer.raw.handshakes.length, 0, 'no key went out before the mint');

    await again.engine.mintUpgraded();
    await settle(net, [again.engine]);
    const minted = await again.session.store.getContact(peer.contactId);
    assert.notEqual(minted.needsIdentity, true);
    assert.equal(minted.myPublicKey.crv, 'P-384');
    assert.equal(minted.pendingTheirOffer ?? null, null);
    assert.deepEqual(publicKeyOf(minted.theirPublicKey), publicKeyOf(peer.raw.contact.myPublicKey));
    assert.ok(peer.raw.handshakes.length > 0, 'the minted key went out');
    assert.deepEqual(again.events.warning, []);
  });

  test(`${mode}: a mint that fails warns MINT_FAILED, not an internal error, and the contact keeps waiting for the next unlock`, async (t) => {
    const net = makeNet();
    const { again, peer } = await upgradedAndRestarted(t, net);
    const { store } = again.session;
    const updateContacts = store.updateContacts;
    store.updateContacts = async () => { throw new Error(`disk full: contact ${peer.contactId}`); };
    t.after(() => { store.updateContacts = updateContacts; });
    await again.engine.mintUpgraded();
    await again.engine.idle();
    assert.deepEqual(again.events.warning, [{ code: 'MINT_FAILED' }]);
    assert.equal((await store.getContact(peer.contactId)).needsIdentity, true);
  });

  test(`${mode}: an engine started to mint later mints nothing and sends nothing until asked`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    await completeRaw(net, peer);
    await bob.session.store.updateContact(peer.contactId, { format: 5 });
    await bob.shutdown();
    const bobSent = () => net.wire.length - sentBy(net, peer.raw.address).length;
    const sentBefore = bobSent();
    peer.raw.handshakes.length = 0;
    const again = await restart(t, net, bob, bob.pin, { mintLater: true });
    await settle(net, [again.engine]);
    assert.equal((await again.session.store.getContact(peer.contactId)).needsIdentity, true);
    assert.equal(peer.raw.handshakes.length, 0);
    assert.equal(bobSent(), sentBefore);
    await again.engine.mintUpgraded();
    await again.engine.mintUpgraded();
    await settle(net, [again.engine]);
    assert.equal((await again.session.store.getContact(peer.contactId)).myPublicKey.crv, 'P-384');
    assert.ok(peer.raw.handshakes.length > 0);
  });
}

for (const [mode, makeNet] of modesFor('handshake')) {
  test(`${mode}: a room contact still in format 5 does not fail the start, keeps its format until the mint, and is minted after`, async (t) => {
    const net = makeNet();
    const { alice, aId } = await roomPair(t, net, `legacy room ${mode}`);
    await alice.session.store.updateContact(aId, { format: 5 });
    await alice.shutdown();
    alice.w.newProcess();
    const profiles = await openProfiles(alice.dataDir, { drivers: [net.driver], rooms: roomsOf(alice.w, { timers: manualTimers(), deadlines: alice.deadlines, layout: ENGINE_LAYOUT }) });
    t.after(() => profiles.close());
    await alice.deadlines.tend({ headExists: true });
    const { session } = await profiles.unlock(pinBytes(ROOM_PIN_TEXT));
    t.after(() => session.lock());
    const engine = await startEngine({ session, drivers: [net.driver], now: () => alice.clock.s * 1000, mintLater: true });
    t.after(() => engine.stop().catch(() => {}));
    const events = record(engine);
    assert.equal((await session.store.getContact(aId)).format, 5);
    await engine.mintUpgraded();
    await engine.idle();
    assert.equal((await session.store.getContact(aId)).myPublicKey.crv, 'P-384');
    assert.deepEqual(events.warning, []);
  });
}

for (const [mode, makeNet] of modesFor('handshake')) {
  test(`${mode}: a text received before the mint is kept when the engine stops before the mint`, async (t) => {
    const net = makeNet();
    const { alice, bob, aId, bId, run } = await pair(t, net);
    await run();
    const held = await restart(t, net, bob, bob.pin, { mintLater: true });
    await settle(net, [alice.engine]);
    await alice.engine.send(aId, 'sent while the mint waits');
    await settle(net, [alice.engine]);
    assert.equal(held.events.message.length, 0);
    await held.engine.stop();
    assert.equal(held.events.message.length, 1);
    const again = await restart(t, net, held, bob.pin);
    assert.deepEqual((await again.engine.history(bId)).map((line) => line.text), ['sent while the mint waits']);
  });
}

for (const [mode, makeNet] of modesFor('handshake')) {
  test(`${mode}: calls on an upgraded contact before the mint is asked for are refused as pending, and work after it`, async (t) => {
    const net = makeNet();
    const { again, peer } = await upgradedAndRestarted(t, net);
    const pending = { code: 'IDENTITY_PENDING' };
    await assert.rejects(again.engine.send(peer.contactId, 'too early'), pending);
    await assert.rejects(again.engine.acceptKeyChange(peer.contactId, 'any'), pending);
    await assert.rejects(again.engine.rotateKey(peer.contactId), pending);
    again.engine.mintUpgraded();
    const rotated = again.engine.rotateKey(peer.contactId);
    await assert.doesNotReject(rotated);
    assert.equal((await again.session.store.getContact(peer.contactId)).myPublicKey.crv, 'P-384');
  });
}
