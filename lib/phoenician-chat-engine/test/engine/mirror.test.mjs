import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODES, holdTimers, advance, settle, connect, changeOf,
} from './helpers.mjs';
import {
  OWN_DEVICES_MAX, MIRROR_WINDOW_MS, STORE_QUARANTINE_MAX, storeTitle,
} from '../../src/engine/engine.js';
import { createContactRecord } from '../../lib/phoenician-core/js/core/contact.js';
import { createHash } from 'node:crypto';
import { MIRROR_REMOVED_MAX, MIRROR_FRAME_PREFIX, MIRROR_LIST_MAX_BYTES } from '../../lib/phoenician-core/js/core/mirror.js';
import { newChunkedFile, createChunkSealer } from '../../lib/phoenician-core/js/lib/vault.js';
import { concatBytes, toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { patterned } from '../helpers/containerFiles.mjs';
import { FAKE_MAX_STREAM_BYTES } from '../../src/driver/fake.js';
import { MESSAGE_LIFETIMES } from '../../lib/phoenician-core/js/lib/envelope.js';
import { streamIdOf } from '../../src/engine/transfer.js';
import {
  CONTAINER, pdf, containerContent, vault, reopen, callsOf, said, marks, pairUp, vaults, stored, kindsSent, framesSent, inject, injectList, injectBody,
  addFrameOf, ids, indexOf, HELLO, SOURCE, sync,
} from './mirror-helpers.mjs';

test('pairing: wrong digits mark nothing, the fifth device is refused, and marking sends nothing', async (t) => {
  const net = MODES['tox-like']();
  const alice = await vault(t, net);
  const bob = await vault(t, net);
  const { aId } = await connect(net, alice, bob);
  const [mark] = marks(alice);
  const { digits } = await alice.engine.safetyNumber(aId);
  const wrong = `${digits.slice(0, -1)}${digits.endsWith('0') ? '1' : '0'}`;
  await assert.rejects(alice.engine.markOwnDevice(aId, wrong), { code: 'WRONG_DIGITS' });
  await assert.rejects(alice.engine.markOwnDevice(aId), { code: 'WRONG_DIGITS' });
  assert.deepEqual(await alice.engine.ownDevices(), []);
  for (let i = 0; i < OWN_DEVICES_MAX; i += 1) {
    await alice.session.store.addContact({ ...(await createContactRecord(`Spare ${i}`)), ownDevice: true, transport: 'tox', half: 'direct' });
  }
  await assert.rejects(alice.engine.markOwnDevice(aId, digits), { code: 'OWN_DEVICES_FULL' });
  for (const spare of (await alice.session.store.getContacts()).filter((c) => c.name.startsWith('Spare')).slice(1)) {
    await alice.session.store.updateContact(spare.id, { ownDevice: undefined });
  }
  const devices = await alice.engine.markOwnDevice(aId, digits);
  assert.deepEqual(devices.map((device) => device.contactId).includes(aId), true);
  assert.deepEqual(devices.find((device) => device.contactId === aId), { contactId: aId, name: 'Bob', keyChangePending: false });
  await settle(net, [alice.engine, bob.engine]);
  assert.deepEqual(said(alice, mark), []);
  assert.equal(alice.engine.exchange(), null);
});

test('no press: reachable again and again, and a lock and unlock, send no text and no file control', async (t) => {
  const {
    net, alice, bob, aId, run,
  } = await vaults(t);
  await stored(alice, pdf(50_000));
  await stored(bob, pdf(60_000, 9));
  const bobBefore = await containerContent(bob.dataDir);
  const [a, b] = marks(alice, bob);
  for (let i = 0; i < 3; i += 1) {
    net.setOnline(alice.pub, false);
    await run();
    net.setOnline(alice.pub, true);
    await run();
  }
  assert.deepEqual(said(alice, a), []);
  assert.deepEqual(said(bob, b), []);
  const normal = await reopen(t, net, alice);
  await settle(net, [normal.engine, bob.engine]);
  assert.deepEqual(said(normal, a), []);
  assert.deepEqual(said(bob, b), []);
  const duress = await reopen(t, net, normal, normal.duressPin);
  await settle(net, [duress.engine, bob.engine]);
  assert.deepEqual(said(duress, a), []);
  assert.deepEqual(said(bob, b), []);
  assert.deepEqual(await duress.engine.ownDevices(), []);
  await assert.rejects(duress.engine.startExchange(aId), { code: 'NOT_OWN_DEVICE' });
  await settle(net, [duress.engine, bob.engine]);
  assert.deepEqual(said(duress, a), []);
  assert.deepEqual(await containerContent(bob.dataDir), bobBefore);
});

test('both pressed within the window: files cross both ways, one manifest each, the list touches no block, both end done', async (t) => {
  const {
    alice, bob, aId, bId, run,
  } = await vaults(t);
  const fromAlice = pdf(300_000, 1);
  const fromBob = pdf(120_000, 2);
  const aliceFile = await stored(alice, fromAlice, 'From Alice');
  const bobFile = await stored(bob, fromBob, 'From Bob');
  const [a, b] = marks(alice, bob);
  const changes = [];
  alice.engine.on('mirrorChanged', (event) => changes.push(event));
  await sync(run, [alice, aId], [bob, bId]);
  assert.deepEqual(await alice.engine.storeFile(bobFile), fromBob);
  assert.deepEqual(await bob.engine.storeFile(aliceFile), fromAlice);
  assert.deepEqual(await kindsSent(alice, bob, bId, a), ['hello', 'manifest', 'add']);
  assert.deepEqual(await kindsSent(bob, alice, aId, b), ['hello', 'manifest', 'add']);
  assert.deepEqual(alice.engine.exchange(), { contactId: aId, state: 'ended', ended: 'done' });
  assert.deepEqual(bob.engine.exchange(), { contactId: bId, state: 'ended', ended: 'done' });
  assert.ok(changes.every((event) => event.contactId === aId) && changes.length > 0);
  for (const user of [alice, bob]) {
    const index = await indexOf(user);
    assert.equal(index.files.length, 2);
    assert.deepEqual(index.quarantine, []);
    assert.deepEqual(index.transfers, []);
    assert.equal(Object.hasOwn(index, 'acks'), false);
    assert.deepEqual(index.files.filter((file) => file.at !== 0).length, 1, 'only the file added here keeps a time');
    assert.ok((await user.engine.contacts()).every((contact) => contact.queued === 0));
  }
});

test('with equal lists each list offer is cancelled and nothing else is sent', async (t) => {
  const {
    alice, bob, aId, bId, run,
  } = await vaults(t);
  await sync(run, [alice, aId], [bob, bId]);
  const [a, b] = marks(alice, bob);
  await sync(run, [alice, aId], [bob, bId]);
  assert.deepEqual(await kindsSent(alice, bob, bId, a), ['hello', 'manifest']);
  assert.deepEqual(await kindsSent(bob, alice, aId, b), ['hello', 'manifest']);
  assert.deepEqual(callsOf(alice, ['fileControl'], a).map((call) => call.args[2]), ['cancel']);
  assert.deepEqual(callsOf(bob, ['fileControl'], b).map((call) => call.args[2]), ['cancel']);
  assert.deepEqual(callsOf(alice, ['fileSendStream'], a).length, 1);
  assert.equal(alice.engine.exchange().ended, 'done');
  assert.equal(bob.engine.exchange().ended, 'done');
});

test('one side pressed: one hello and nothing else, both stores unchanged, no-answer after the window, and a late press changes nothing', async (t) => {
  const {
    alice, bob, aId, bId, run,
  } = await vaults(t);
  await stored(alice, pdf(40_000, 3));
  holdTimers(t);
  const before = [await containerContent(alice.dataDir), await containerContent(bob.dataDir)];
  const [a, b] = marks(alice, bob);
  await sync(run, [alice, aId]);
  assert.deepEqual(alice.engine.exchange(), { contactId: aId, state: 'waiting' });
  assert.deepEqual(await kindsSent(alice, bob, bId, a), ['hello']);
  assert.deepEqual(said(bob, b), []);
  await advance(t, MIRROR_WINDOW_MS, alice, bob);
  await run();
  assert.deepEqual(alice.engine.exchange(), { contactId: aId, state: 'ended', ended: 'no-answer' });
  await sync(run, [bob, bId]);
  await advance(t, MIRROR_WINDOW_MS, alice, bob);
  await run();
  assert.deepEqual(bob.engine.exchange(), { contactId: bId, state: 'ended', ended: 'no-answer' });
  assert.equal(callsOf(alice, ['sendText'], a).length, (await kindsSent(alice, bob, bId, a)).length);
  assert.deepEqual(await kindsSent(alice, bob, bId, a), ['hello']);
  assert.deepEqual(await kindsSent(bob, alice, aId, b), ['hello']);
  assert.deepEqual(callsOf(alice, ['fileControl', 'fileSendStream'], a), []);
  assert.deepEqual(callsOf(bob, ['fileControl', 'fileSendStream'], b), []);
  assert.deepEqual([await containerContent(alice.dataDir), await containerContent(bob.dataDir)], before);
});

async function assertUntouched(user, mark, before) {
  assert.deepEqual(said(user, mark), []);
  assert.deepEqual(await containerContent(user.dataDir), before);
  assert.deepEqual(user.events.message, []);
}

test('not an own device: frames from an ordinary contact, an unmarked one or one whose key change waits change nothing and draw nothing', async (t) => {
  const net = MODES['tox-like']();
  const alice = await vault(t, net);
  const bob = await vault(t, net);
  const { aId, bId } = await connect(net, alice, bob);
  const run = () => settle(net, [alice.engine, bob.engine]);
  const file = await stored(alice, pdf(60_000, 4));
  await stored(bob, pdf(30_000, 5));
  const add = await addFrameOf(alice, file);
  const sendAll = async () => {
    await inject(net, alice, aId, bob, HELLO);
    await injectList(net, alice, aId, bob, { live: [{ id: file, h: add.h }], removed: [] });
    await inject(net, alice, aId, bob, add);
    await injectBody(net, alice, bob, file);
    await run();
  };
  const unmarkedChecks = async (mark, before) => {
    assert.deepEqual(callsOf(bob, ['sendText'], mark), []);
    assert.ok(callsOf(bob, ['fileControl'], mark).every((call) => call.args[2] === 'cancel'));
    assert.deepEqual(await containerContent(bob.dataDir), before);
    assert.deepEqual(bob.events.message, []);
  };
  let before = await containerContent(bob.dataDir);
  let [mark] = marks(bob);
  await sendAll();
  await unmarkedChecks(mark, before);

  const { digits } = await bob.engine.safetyNumber(bId);
  await bob.engine.markOwnDevice(bId, digits);
  await bob.engine.unmarkOwnDevice(bId);
  before = await containerContent(bob.dataDir);
  [mark] = marks(bob);
  await sendAll();
  await unmarkedChecks(mark, before);

  await bob.engine.markOwnDevice(bId, digits);
  const oldKeys = await alice.session.store.getContact(aId);
  await alice.engine.rotateKey(aId);
  await run();
  await alice.session.store.updateContact(aId, oldKeys);
  assert.equal((await bob.engine.ownDevices())[0].keyChangePending, true);
  before = await containerContent(bob.dataDir);
  [mark] = marks(bob);
  await sendAll();
  await assertUntouched(bob, mark, before);
});

test('outside a window: a hello, a manifest, a list offer, an add and a file offer from an own device change nothing and get no reply', async (t) => {
  const {
    net, alice, bob, aId, run,
  } = await vaults(t);
  const file = await stored(alice, pdf(80_000, 6));
  const add = await addFrameOf(alice, file);
  const before = await containerContent(bob.dataDir);
  const [mark] = marks(bob);
  await inject(net, alice, aId, bob, HELLO);
  await injectList(net, alice, aId, bob, { live: [{ id: file, h: add.h }], removed: [] });
  await inject(net, alice, aId, bob, add);
  await injectBody(net, alice, bob, file);
  await run();
  await assertUntouched(bob, mark, before);
  assert.equal(bob.engine.exchange(), null);
});

test('a press is refused with the right code and sends nothing; an undelivered hello is not sent later and no mirror frame stays queued', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  const carol = await vault(t, net);
  const { aId: carolId } = await connect(net, alice, carol);
  const [mark] = marks(alice);
  await assert.rejects(alice.engine.startExchange(carolId), { code: 'NOT_OWN_DEVICE' });
  await assert.rejects(alice.engine.startExchange('no-such-contact'), { code: 'NOT_OWN_DEVICE' });
  net.setOnline(bob.pub, false);
  await run();
  await assert.rejects(alice.engine.startExchange(aId), { code: 'DEVICE_UNREACHABLE' });
  net.setOnline(bob.pub, true);
  await run();
  await bob.engine.rotateKey(bId);
  await run();
  await assert.rejects(alice.engine.startExchange(aId), { code: 'KEY_CHANGE_PENDING' });
  assert.deepEqual(callsOf(alice, ['sendText', 'fileControl'], mark), []);
  await alice.engine.acceptKeyChange(aId, await changeOf(alice, aId));
  await run();
  await assert.rejects(alice.engine.startExchange(aId), { code: 'NOT_OWN_DEVICE' });
  await alice.engine.markOwnDevice(aId, (await alice.engine.safetyNumber(aId)).digits);

  holdTimers(t);
  net.refuse(alice.pub, true);
  await alice.engine.startExchange(aId);
  await assert.rejects(alice.engine.startExchange(aId), { code: 'EXCHANGE_OPEN' });
  net.setOnline(bob.pub, false);
  await run();
  assert.equal(alice.engine.exchange().ended, 'cut');
  net.refuse(alice.pub, false);
  const [held] = marks(alice);
  net.setOnline(bob.pub, true);
  await run();
  assert.deepEqual(callsOf(alice, ['sendText'], held), []);
  assert.equal((await alice.engine.contacts()).find((c) => c.id === aId).queued, 0);

  net.refuse(alice.pub, true);
  await alice.engine.startExchange(aId);
  assert.equal((await alice.engine.contacts()).find((c) => c.id === aId).queued, 1);
  await advance(t, MIRROR_WINDOW_MS, alice, bob);
  await run();
  assert.equal(alice.engine.exchange().ended, 'no-answer');
  assert.equal((await alice.engine.contacts()).find((c) => c.id === aId).queued, 0);
  net.refuse(alice.pub, false);
});

test('a peer that sends its list and then nothing ends stalled, and the next press is accepted', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  const file = await stored(bob, pdf(70_000, 7));
  const add = await addFrameOf(bob, file);
  holdTimers(t);
  await alice.engine.startExchange(aId);
  await inject(net, bob, bId, alice, HELLO);
  await injectList(net, bob, bId, alice, { live: [{ id: file, h: add.h }], removed: [] });
  await run();
  assert.equal(alice.engine.exchange().state, 'running');
  await advance(t, MIRROR_WINDOW_MS, alice, bob);
  await run();
  assert.deepEqual(alice.engine.exchange(), { contactId: aId, state: 'ended', ended: 'stalled' });
  assert.deepEqual(await alice.engine.storeFiles(), []);
  assert.equal((await alice.engine.startExchange(aId)).state, 'waiting');
});

test('a transfer that keeps moving for longer than the window is not ended', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  const doc = pdf(1_500_000, 8);
  const file = await stored(alice, doc);
  holdTimers(t);
  let ticked = 0;
  net.beforeStreamChunk(() => {
    ticked += MIRROR_WINDOW_MS / 50;
    t.mock.timers.tick(MIRROR_WINDOW_MS / 50);
  });
  await sync(run, [alice, aId], [bob, bId]);
  net.beforeStreamChunk(null);
  assert.ok(ticked > 4 * MIRROR_WINDOW_MS);
  assert.deepEqual(await bob.engine.storeFile(file), doc);
  assert.equal(alice.engine.exchange().ended, 'done');
  assert.equal(bob.engine.exchange().ended, 'done');
});

test('an offer that arrives before its add is taken when the add follows, and left unanswered when none follows', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  const first = pdf(90_000, 10);
  const one = await stored(alice, first, 'One');
  const two = await stored(alice, pdf(50_000, 11), 'Two');
  const adds = [await addFrameOf(alice, one), await addFrameOf(alice, two)];
  holdTimers(t);
  await bob.engine.startExchange(bId);
  await inject(net, alice, aId, bob, HELLO);
  await injectList(net, alice, aId, bob, { live: adds.map(({ id, h }) => ({ id, h })), removed: [] });
  await run();
  const [mark] = marks(bob);
  await injectBody(net, alice, bob, one);
  await run();
  assert.deepEqual(callsOf(bob, ['fileControl'], mark), []);
  await inject(net, alice, aId, bob, adds[0]);
  await run();
  assert.deepEqual(await bob.engine.storeFile(one), first);
  const [later] = marks(bob);
  await injectBody(net, alice, bob, two);
  await run();
  await advance(t, MIRROR_WINDOW_MS, alice, bob);
  await run();
  assert.deepEqual(callsOf(bob, ['fileControl'], later).filter((call) => call.args[2] === 'resume'), []);
  assert.deepEqual(await ids(bob), [one]);
});

test('a delete reaches the other vault only at the next two-sided exchange', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  const doc = pdf(60_000, 12);
  const file = await stored(alice, doc);
  await sync(run, [alice, aId], [bob, bId]);
  assert.deepEqual(await bob.engine.storeFile(file), doc);
  await alice.engine.removeFromStore(file);
  assert.deepEqual((await indexOf(alice)).removed, [file]);
  net.setOnline(bob.pub, false);
  await run();
  net.setOnline(bob.pub, true);
  await run();
  holdTimers(t);
  await alice.engine.startExchange(aId);
  await advance(t, MIRROR_WINDOW_MS, alice, bob);
  await run();
  assert.deepEqual(await ids(bob), [file]);
  assert.deepEqual(await bob.engine.storeFile(file), doc);
  await sync(run, [alice, aId], [bob, bId]);
  assert.deepEqual(await ids(bob), []);
  assert.deepEqual((await indexOf(bob)).removed, [file]);
  assert.equal(bob.engine.exchange().ended, 'done');
});

test('with three vaults a removal on the first reaches the third through the second', async (t) => {
  const { users: [a, b, c], links: [ab, bc], run } = await vaults(t, 3);
  const file = await stored(a, pdf(40_000, 13));
  await sync(run, [a, ab.aId], [b, ab.bId]);
  await sync(run, [b, bc.aId], [c, bc.bId]);
  assert.deepEqual(await ids(c), [file]);
  await a.engine.removeFromStore(file);
  await sync(run, [a, ab.aId], [b, ab.bId]);
  assert.deepEqual(await ids(b), []);
  await sync(run, [b, bc.aId], [c, bc.bId]);
  assert.deepEqual(await ids(c), []);
  assert.deepEqual((await indexOf(c)).removed, [file]);
});

test('a removed id is never taken back from a list or an add, removed is bounded, and unpairing the last device empties it', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  const file = await stored(bob, pdf(50_000, 14));
  const add = await addFrameOf(bob, file);
  await alice.session.container.saveIndex((doc) => ({ ...doc, removed: [file] }));
  holdTimers(t);
  await alice.engine.startExchange(aId);
  await inject(net, bob, bId, alice, HELLO);
  await injectList(net, bob, bId, alice, { live: [{ id: file, h: add.h }], removed: [] });
  await inject(net, bob, bId, alice, add);
  await injectBody(net, bob, alice, file);
  await run();
  assert.deepEqual(await ids(alice), []);
  assert.deepEqual((await indexOf(alice)).removed, [file]);
  await advance(t, MIRROR_WINDOW_MS, alice, bob);
  await run();

  const many = Array.from({ length: MIRROR_REMOVED_MAX }, (_, i) => i.toString(16).padStart(32, '0'));
  await alice.session.container.saveIndex((doc) => ({ ...doc, removed: many }));
  const own = await stored(alice, pdf(20_000, 15));
  await alice.engine.removeFromStore(own);
  const { removed } = await indexOf(alice);
  assert.equal(removed.length, MIRROR_REMOVED_MAX);
  assert.deepEqual([removed[0], removed.at(-1)], [many[1], own]);
  await alice.engine.unmarkOwnDevice(aId);
  assert.deepEqual((await indexOf(alice)).removed, []);
  assert.deepEqual(await alice.engine.ownDevices(), []);
});

test('the same id with another hash, a second manifest, an add the lists do not name and an offer with another second half are dropped', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  const mine = await stored(alice, pdf(40_000, 16));
  const theirs = await stored(bob, pdf(45_000, 17));
  const theirAdd = await addFrameOf(bob, theirs);
  const myHash = (await addFrameOf(alice, mine)).h;
  const otherHash = 'ab'.repeat(32);
  holdTimers(t);
  await alice.engine.startExchange(aId);
  await inject(net, bob, bId, alice, HELLO);
  await injectList(net, bob, bId, alice, { live: [{ id: mine, h: otherHash }], removed: [] });
  await injectList(net, bob, bId, alice, { live: [{ id: theirs, h: theirAdd.h }], removed: [] });
  await run();
  const [mark] = marks(alice);
  await inject(net, bob, bId, alice, theirAdd);
  await inject(net, bob, bId, alice, { ...(await addFrameOf(alice, mine)), h: otherHash });
  await injectBody(net, bob, alice, theirs);
  const otherHalf = streamIdOf(theirs);
  otherHalf[31] = 7;
  await injectBody(net, bob, alice, theirs, { streamId: otherHalf });
  await run();
  assert.deepEqual(callsOf(alice, ['fileControl'], mark), []);
  assert.deepEqual(await ids(alice), [mine]);
  assert.equal((await indexOf(alice)).files[0].h, myHash);
});

test('a body whose chunk 0 gives another type than its add is not admitted and its blocks are free again', async (t) => {
  const {
    alice, bob, aId, bId, run,
  } = await vaults(t);
  await stored(alice, pdf(150_000, 18));
  await alice.session.container.saveIndex((doc) => ({ ...doc, files: doc.files.map((entry) => ({ ...entry, mime: 'image/png' })) }));
  await bob.session.container.saveIndex(() => {});
  const free = await bob.session.container.free();
  await sync(run, [alice, aId], [bob, bId]);
  assert.deepEqual(await ids(bob), []);
  assert.deepEqual((await indexOf(bob)).transfers, []);
  assert.equal(await bob.session.container.free(), free);
});

test('a file added after the lists were exchanged waits for the next press on both, however long the two stay connected', async (t) => {
  const {
    alice, bob, aId, bId, run,
  } = await vaults(t);
  await stored(alice, pdf(30_000, 19));
  await sync(run, [alice, aId], [bob, bId]);
  holdTimers(t);
  const late = await stored(alice, pdf(35_000, 20), 'Late');
  const [a, b] = marks(alice, bob);
  for (let hour = 0; hour < 5; hour += 1) await advance(t, 60 * 60 * 1000, alice, bob);
  await run();
  assert.deepEqual(said(alice, a), []);
  assert.deepEqual(said(bob, b), []);
  assert.equal((await ids(bob)).includes(late), false);
  await sync(run, [alice, aId], [bob, bId]);
  assert.equal((await ids(bob)).includes(late), true);
});

test('a hello with another version inside a window ends it as version with nothing sent', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  await alice.engine.startExchange(aId);
  await run();
  const [mark] = marks(alice);
  await inject(net, bob, bId, alice, { ...HELLO, v: 2 });
  await run();
  assert.deepEqual(alice.engine.exchange(), { contactId: aId, state: 'ended', ended: 'version' });
  assert.deepEqual(said(alice, mark), []);
});

test('the index after an exchange holds no acks, ids only in removed, at 0 for mirrored files and no time in removed or transfers', async (t) => {
  const {
    alice, bob, aId, bId, run,
  } = await vaults(t);
  const gone = await stored(alice, pdf(20_000, 21));
  const kept = await stored(alice, pdf(25_000, 22));
  const own = await stored(bob, pdf(26_000, 23));
  await sync(run, [alice, aId], [bob, bId]);
  await alice.engine.removeFromStore(gone);
  await sync(run, [alice, aId], [bob, bId]);
  for (const user of [alice, bob]) {
    const index = await indexOf(user);
    assert.equal(Object.hasOwn(index, 'acks'), false);
    assert.deepEqual(index.removed, [gone]);
    assert.ok(index.transfers.every((entry) => !Object.hasOwn(entry, 'at')));
  }
  const atOf = async (user, id) => (await indexOf(user)).files.find((file) => file.id === id).at;
  assert.equal(await atOf(bob, kept), 0);
  assert.equal(await atOf(alice, own), 0);
  assert.notEqual(await atOf(bob, own), 0);
});

test('a transfer cut by a disconnect ends the window cut, does not continue on reachable, and continues from its stored offset after a new press', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  const doc = pdf(900_000, 24);
  const file = await stored(alice, doc);
  net.pauseStreamAt(500_000);
  await sync(run, [alice, aId], [bob, bId]);
  net.setOnline(bob.pub, false);
  await run();
  assert.equal(alice.engine.exchange().ended, 'cut');
  assert.equal(bob.engine.exchange().ended, 'cut');
  const [entry] = (await indexOf(bob)).transfers;
  assert.ok(entry.got > 0 && entry.got <= 500_000);
  const [a, b] = marks(alice, bob);
  net.setOnline(bob.pub, true);
  await run();
  assert.deepEqual(said(alice, a), []);
  assert.deepEqual(said(bob, b), []);
  await sync(run, [alice, aId], [bob, bId]);
  assert.deepEqual(callsOf(bob, ['fileControl'], b).filter((call) => call.args[2] === 'resume').map((call) => call.args[3]?.position ?? 0).filter((p) => p > 0), [entry.got]);
  assert.deepEqual(await bob.engine.storeFile(file), doc);
  assert.deepEqual((await indexOf(bob)).transfers, []);
});

test('a cut transfer entry goes when a later list no longer names its id, and when its sender is unmarked', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  const first = await stored(alice, pdf(700_000, 25));
  net.pauseStreamAt(300_000);
  await sync(run, [alice, aId], [bob, bId]);
  net.setOnline(bob.pub, false);
  await run();
  net.setOnline(bob.pub, true);
  await run();
  assert.equal((await indexOf(bob)).transfers.length, 1);
  await alice.session.container.saveIndex((doc) => ({ ...doc, files: doc.files.filter((f) => f.id !== first) }));
  await sync(run, [alice, aId], [bob, bId]);
  assert.deepEqual((await indexOf(bob)).transfers, []);

  await stored(alice, pdf(700_000, 26));
  net.pauseStreamAt(300_000);
  await sync(run, [alice, aId], [bob, bId]);
  net.setOnline(bob.pub, false);
  await run();
  assert.equal((await indexOf(bob)).transfers.length, 1);
  await bob.engine.unmarkOwnDevice(bId);
  assert.deepEqual((await indexOf(bob)).transfers, []);
});

test('an awaited file that does not fit is cancelled, evicts nothing, ends full, and is named again at the next exchange', async (t) => {
  const {
    alice, bob, aId, bId, run,
  } = await vaults(t);
  const filler = await stored(bob, pdf(8_000_000, 27), 'Mine');
  const big = await stored(alice, pdf(14_000_000, 28));
  await sync(run, [alice, aId], [bob, bId]);
  assert.equal(bob.engine.exchange().ended, 'full');
  assert.deepEqual(await ids(bob), [filler]);
  assert.deepEqual((await indexOf(bob)).transfers, []);
  await bob.session.container.remove(filler);
  await sync(run, [alice, aId], [bob, bId]);
  assert.deepEqual(await ids(bob), [big]);
  assert.equal(bob.engine.exchange().ended, 'done');
});

for (const [name, act] of [
  ['unmarking', (user, id) => user.engine.unmarkOwnDevice(id)],
  ['removing the contact', (user, id) => user.engine.removeContact(id)],
]) {
  test(`${name} during an exchange ends it cut, cancels this side's offers and keeps admitted files`, async (t) => {
    const {
      net, alice, bob, aId, bId, run,
    } = await vaults(t);
    holdTimers(t);
    const small = await stored(alice, pdf(20_000, 29), 'Small');
    await sync(run, [alice, aId], [bob, bId]);
    await stored(alice, pdf(900_000, 30), 'Big');
    net.pauseStreamAt(400_000);
    await sync(run, [alice, aId], [bob, bId]);
    const [a] = marks(alice);
    await act(alice, aId);
    await run();
    assert.equal(alice.engine.exchange().ended, 'cut');
    assert.deepEqual(callsOf(alice, ['sendText'], a), []);
    assert.deepEqual(await ids(bob), [small].sort());
    if (name === 'unmarking') {
      await advance(t, MIRROR_WINDOW_MS, alice, bob);
      await run();
      await bob.engine.startExchange(bId);
      await advance(t, MIRROR_WINDOW_MS, alice, bob);
      await run();
      assert.equal(bob.engine.exchange().ended, 'no-answer');
    }
  });
}

test('a key change during an exchange ends it cut', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  await stored(alice, pdf(900_000, 31));
  net.pauseStreamAt(400_000);
  await sync(run, [alice, aId], [bob, bId]);
  await alice.engine.rotateKey(aId);
  await run();
  assert.equal(bob.engine.exchange().ended, 'cut');
  assert.deepEqual((await indexOf(bob)).transfers, []);
  await assert.rejects(bob.engine.startExchange(bId), { code: 'KEY_CHANGE_PENDING' });
});

async function sourcePair(t) {
  const setup = await vaults(t);
  const { alice } = setup;
  const send = async (doc, frames, { body = true, lifetime } = {}) => {
    const id = await stored(alice, doc);
    const add = await addFrameOf(alice, id);
    for (const frame of frames(add)) await inject(setup.net, alice, setup.aId, setup.bob, frame, lifetime ? { lifetime } : {});
    if (body) await injectBody(setup.net, alice, setup.bob, id);
    await setup.run();
    return { id, add };
  };
  return { ...setup, send };
}

const answers = (user, mark) => callsOf(user, ['sendText', 'fileControl'], mark).map((call) => (call.name === 'sendText' ? 'text' : call.args[2]));

const waitingIds = async (user) => (await user.engine.quarantined()).map((entry) => entry.id);

test('a source: an add and its body with no window open wait in the quarantine at 0, not among the files, with one ok answer and a resume; Accept moves the same bytes to the files', async (t) => {
  const {
    alice, aId, bob, send,
  } = await sourcePair(t);
  const doc = pdf(120_000, 32);
  const [mark] = marks(bob);
  const { id } = await send(doc, (add) => [SOURCE, add]);
  assert.deepEqual(await waitingIds(bob), [id]);
  assert.deepEqual(await ids(bob), []);
  assert.equal((await indexOf(bob)).quarantine.find((entry) => entry.id === id).at, 0);
  assert.deepEqual(answers(bob, mark), ['text', 'resume']);
  assert.deepEqual(await framesSent(bob, alice, aId, mark), [{
    k: 'answer', id, code: 'ok', kind: 'vault',
  }]);
  assert.equal(bob.engine.exchange(), null);
  const [afterArrival] = marks(bob);
  await bob.engine.acceptQuarantined(id);
  assert.deepEqual(await waitingIds(bob), []);
  assert.deepEqual(await ids(bob), [id]);
  assert.deepEqual(await bob.engine.storeFile(id), doc);
  assert.deepEqual(answers(bob, afterArrival), []);
});

const sendWatched = async (setup, salt) => {
  const [mark] = marks(setup.bob);
  const { id } = await setup.send(pdf(40_000, salt), (add) => [SOURCE, add]);
  const frames = await framesSent(setup.bob, setup.alice, setup.aId, mark);
  return { id, said: { calls: answers(setup.bob, mark), frames: frames.map(({ k, code, kind }) => ({ k, code, kind })) } };
};

test('what a source receives for a send that fits is the same with files waiting, after an Accept and after a Discard, and neither sends anything', async (t) => {
  const setup = await sourcePair(t);
  const { bob } = setup;
  const first = await sendWatched(setup, 60);
  assert.deepEqual(first.said, { calls: ['text', 'resume'], frames: [{ k: 'answer', code: 'ok', kind: 'vault' }] });
  const second = await sendWatched(setup, 61);
  assert.deepEqual(second.said, first.said);
  const [beforeAccept] = marks(bob);
  await bob.engine.acceptQuarantined(first.id);
  await setup.run();
  assert.deepEqual(answers(bob, beforeAccept), []);
  const third = await sendWatched(setup, 62);
  assert.deepEqual(third.said, first.said);
  const [beforeDiscard] = marks(bob);
  await bob.engine.discardQuarantined(second.id);
  await setup.run();
  assert.deepEqual(answers(bob, beforeDiscard), []);
  const fourth = await sendWatched(setup, 63);
  assert.deepEqual(fourth.said, first.said);
  assert.deepEqual(await ids(bob), [first.id]);
  assert.deepEqual((await waitingIds(bob)).sort(), [third.id, fourth.id].sort());
});

test('a file accepted from a source crosses to another vault at the next exchange, and one still waiting does not', async (t) => {
  const setup = await sourcePair(t);
  const {
    net, alice, bob, aId, bId, run,
  } = setup;
  const accepted = await sendWatched(setup, 64);
  const waiting = await sendWatched(setup, 65);
  await alice.session.container.saveIndex((doc) => ({ ...doc, files: [] }));
  await bob.engine.acceptQuarantined(accepted.id);
  net.setOnline(alice.pub, false);
  await run();
  net.setOnline(alice.pub, true);
  await run();
  await sync(run, [alice, aId], [bob, bId]);
  assert.deepEqual(await ids(alice), [accepted.id]);
  assert.deepEqual(await ids(bob), [accepted.id]);
  assert.deepEqual(await waitingIds(bob), [waiting.id]);
});

test('a source is declined with one cancel for a waiting id, a stored id, a removed id, a file that does not fit, a full quarantine, an expiring add, a malformed add and a hello of another version, and only a well-formed add is answered', async (t) => {
  const {
    net, alice, bob, aId, run, send,
  } = await sourcePair(t);
  const cases = [];
  const stored1 = await send(pdf(20_000, 33), (add) => [SOURCE, add]);
  let [mark] = marks(bob);
  await inject(net, alice, aId, bob, SOURCE);
  await inject(net, alice, aId, bob, stored1.add);
  await injectBody(net, alice, bob, stored1.id);
  await run();
  cases.push(['waiting', answers(bob, mark)]);

  [mark] = marks(bob);
  await bob.engine.acceptQuarantined(stored1.id);
  await inject(net, alice, aId, bob, SOURCE);
  await inject(net, alice, aId, bob, stored1.add);
  await injectBody(net, alice, bob, stored1.id);
  await run();
  cases.push(['stored', answers(bob, mark)]);

  [mark] = marks(bob);
  const removedId = await stored(alice, pdf(21_000, 34));
  await bob.session.container.saveIndex((doc) => ({ ...doc, removed: [removedId] }));
  await inject(net, alice, aId, bob, SOURCE);
  await inject(net, alice, aId, bob, await addFrameOf(alice, removedId));
  await injectBody(net, alice, bob, removedId);
  await run();
  cases.push(['removed', answers(bob, mark)]);

  [mark] = marks(bob);
  await stored(bob, pdf(15_000_000, 35), 'Filler');
  await send(pdf(8_000_000, 36), (add) => [SOURCE, add]);
  cases.push(['full', answers(bob, mark)]);
  await bob.session.container.saveIndex((doc) => ({ ...doc, files: doc.files.filter((f) => f.title !== 'Filler') }));

  [mark] = marks(bob);
  const places = Array.from({ length: STORE_QUARANTINE_MAX - 1 }, (_, i) => ({ id: `place-${i}`, blocks: [] }));
  await bob.session.container.saveIndex((doc) => ({ ...doc, quarantine: places }));
  const last = await send(pdf(25_000, 50), (add) => [SOURCE, add]);
  assert.deepEqual(answers(bob, mark), ['text', 'resume']);
  assert.equal((await waitingIds(bob)).length, STORE_QUARANTINE_MAX);
  [mark] = marks(bob);
  const over = await send(pdf(26_000, 51), (add) => [SOURCE, add]);
  cases.push(['quarantine full', answers(bob, mark)]);
  assert.equal((await waitingIds(bob)).includes(over.id), false);
  await bob.session.container.saveIndex((doc) => ({ ...doc, quarantine: doc.quarantine.filter((entry) => entry.id === last.id) }));

  [mark] = marks(bob);
  await send(pdf(22_000, 37), (add) => [SOURCE, add], { lifetime: MESSAGE_LIFETIMES['1d'] });
  cases.push(['expiring', answers(bob, mark)]);

  [mark] = marks(bob);
  const malformed = await stored(alice, pdf(23_000, 38));
  await inject(net, alice, aId, bob, SOURCE);
  await inject(net, alice, aId, bob, `${MIRROR_FRAME_PREFIX}{"k":"add","id":"${malformed}"}`, { raw: true });
  await injectBody(net, alice, bob, malformed);
  await run();
  cases.push(['malformed', answers(bob, mark)]);

  [mark] = marks(bob);
  await send(pdf(24_000, 39), (add) => [{ ...SOURCE, v: 2 }, add]);
  cases.push(['version', answers(bob, mark)]);

  const answered = ['waiting', 'stored', 'removed', 'full', 'quarantine full'];
  for (const [what, said] of cases) assert.deepEqual(said, answered.includes(what) ? ['text', 'cancel'] : ['cancel'], what);
  assert.equal(cases.length, 8);
  assert.deepEqual(await ids(bob), [stored1.id]);
  assert.deepEqual(await waitingIds(bob), [last.id]);
});

test('a second send from a source while one is arriving is declined with one cancel and no answer', async (t) => {
  const {
    net, alice, bob, aId, run,
  } = await sourcePair(t);
  const first = await stored(alice, pdf(600_000, 40));
  const second = await stored(alice, pdf(30_000, 41));
  net.pauseStreamAt(200_000);
  await inject(net, alice, aId, bob, SOURCE);
  await inject(net, alice, aId, bob, await addFrameOf(alice, first));
  await injectBody(net, alice, bob, first);
  await run();
  const [mark] = marks(bob);
  await inject(net, alice, aId, bob, await addFrameOf(alice, second));
  await injectBody(net, alice, bob, second);
  await run();
  assert.deepEqual(answers(bob, mark), ['cancel']);
});

test('with one place left in the quarantine, a send from a second device while the first is arriving is declined with one cancel', async (t) => {
  const { net, users: [a, b, c], links: [ab, bc], run } = await vaults(t, 3);
  const places = Array.from({ length: STORE_QUARANTINE_MAX - 1 }, (_, i) => ({ id: `place-${i}`, blocks: [] }));
  await b.session.container.saveIndex((doc) => ({ ...doc, quarantine: places }));
  const first = await stored(a, pdf(600_000, 52));
  const second = await stored(c, pdf(30_000, 53));
  net.pauseStreamAt(200_000);
  await inject(net, a, ab.aId, b, SOURCE);
  await inject(net, a, ab.aId, b, await addFrameOf(a, first));
  await injectBody(net, a, b, first);
  await run();
  const [mark] = marks(b);
  await inject(net, c, bc.bId, b, SOURCE);
  await inject(net, c, bc.bId, b, await addFrameOf(c, second));
  await injectBody(net, c, b, second);
  await run();
  assert.deepEqual(answers(b, mark), ['text', 'cancel']);
  assert.equal((await waitingIds(b)).includes(second), false);
});

test('an answer the network does not take is not queued and not sent later, and a body offered for it is cancelled', async (t) => {
  const {
    net, alice, bob, aId, bId, run,
  } = await vaults(t);
  holdTimers(t);
  const id = await stored(alice, pdf(30_000, 54));
  net.refuse(bob.pub, true);
  await inject(net, alice, aId, bob, SOURCE);
  await inject(net, alice, aId, bob, await addFrameOf(alice, id));
  await run();
  assert.equal((await bob.engine.contacts()).find((contact) => contact.id === bId).queued, 0);
  net.refuse(bob.pub, false);
  const [mark] = marks(bob);
  await run();
  assert.deepEqual(answers(bob, mark), []);
  await injectBody(net, alice, bob, id);
  await run();
  await advance(t, MIRROR_WINDOW_MS, alice, bob);
  await run();
  assert.deepEqual(answers(bob, mark), ['cancel']);
  assert.deepEqual(await waitingIds(bob), []);
  assert.deepEqual((await indexOf(bob)).transfers, []);
});

test('a source that goes away in mid-send, and a source body whose hash fails, leave no transfer and no used block', async (t) => {
  const {
    net, alice, bob, run, send,
  } = await sourcePair(t);
  await bob.session.container.saveIndex(() => {});
  const free = await bob.session.container.free();
  net.pauseStreamAt(200_000);
  await send(pdf(600_000, 42), (add) => [SOURCE, add]);
  net.setOnline(alice.pub, false);
  await run();
  assert.deepEqual((await indexOf(bob)).transfers, []);
  assert.equal(await bob.session.container.free(), free);
  net.setOnline(alice.pub, true);
  await run();
  net.alterStreamAt(100_000);
  const [mark] = marks(bob);
  await send(pdf(300_000, 43), (add) => [SOURCE, add]);
  assert.deepEqual(answers(bob, mark), ['text', 'resume']);
  assert.deepEqual((await indexOf(bob)).transfers, []);
  assert.deepEqual(await ids(bob), []);
  assert.deepEqual(await waitingIds(bob), []);
  assert.equal(await bob.session.container.free(), free);
});

test('a profile with 64 contacts of which 4 are own devices keeps a contacts record of one size', async (t) => {
  const net = MODES['tox-like']();
  const user = await vault(t, net);
  const slotSize = async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const dir = path.join(user.dataDir, 'slots');
    const [name] = await fs.readdir(dir);
    const text = await fs.readFile(path.join(dir, name), 'utf8');
    return text.length - String(JSON.parse(text).seq).length;
  };
  const empty = await slotSize();
  for (let i = 0; i < 64; i += 1) {
    await user.session.store.addContact({
      ...(await createContactRecord(`Device ${i}`)), transport: 'tox', half: 'direct', bulk: 'k'.repeat(10_000), ...(i < OWN_DEVICES_MAX ? { ownDevice: true } : {}),
    });
  }
  assert.equal((await user.engine.ownDevices()).length, OWN_DEVICES_MAX);
  assert.equal(await slotSize(), empty);
});

test('a source add whose title holds control and bidi characters is stored with the title cleaned', async (t) => {
  const { net, alice, aId, bob, run } = await vaults(t);
  const doc = pdf(30_000, 44);
  const id = await stored(alice, doc, 'Plain');
  const title = 'Lease‮\u0007 2026⁦';
  await inject(net, alice, aId, bob, SOURCE);
  await inject(net, alice, aId, bob, { ...(await addFrameOf(alice, id)), title });
  await injectBody(net, alice, bob, id);
  await run();
  await bob.engine.acceptQuarantined(id);
  const [entry] = await bob.engine.storeFiles();
  assert.equal(entry.title, storeTitle(title));
  assert.notEqual(entry.title, title);
});

test('an add and body from a paired device with no source hello before it get no text and no file control', async (t) => {
  const { net, alice, aId, bob, run } = await vaults(t);
  const id = await stored(alice, pdf(30_000, 45));
  const before = await containerContent(bob.dataDir);
  const [mark] = marks(bob);
  await inject(net, alice, aId, bob, await addFrameOf(alice, id));
  await injectBody(net, alice, bob, id);
  await run();
  await assertUntouched(bob, mark, before);
});

test('an oversize streamed offer or one with a short id from a paired device outside a window draws no file control', async (t) => {
  const { net, alice, bob, run } = await vaults(t);
  const [mark] = marks(bob);
  net.injectStream(alice.pub, bob.pub, { id: streamIdOf('ab'.repeat(16)), bytes: new Uint8Array(10), size: FAKE_MAX_STREAM_BYTES + 1 });
  net.injectStream(alice.pub, bob.pub, { id: new Uint8Array(31), bytes: new Uint8Array(10) });
  await run();
  assert.deepEqual(said(bob, mark), []);
});

test('a manifest that names a list over the largest size is dropped and nothing is sent', async (t) => {
  const { net, alice, aId, bob, bId, run } = await vaults(t);
  await alice.engine.startExchange(aId);
  await run();
  const [mark] = marks(alice);
  const frame = JSON.stringify({
    k: 'manifest', digest: 'ab'.repeat(32), list: { id: 'cd'.repeat(16), h: 'ef'.repeat(32), n: MIRROR_LIST_MAX_BYTES + 1, key: 'A'.repeat(43) + '=' },
  });
  await inject(net, bob, bId, alice, `${MIRROR_FRAME_PREFIX}${frame}`, { raw: true });
  await run();
  assert.deepEqual(said(alice, mark), []);
  assert.equal(alice.engine.exchange().state, 'waiting');
});

test('a body whose chunk 0 claims a smaller size than its add is not admitted and its blocks are free again', async (t) => {
  const { net, alice, aId, bob, run } = await vaults(t);
  const { fileKey, fileId } = newChunkedFile();
  const plain = pdf(1000, 46);
  const sealer = createChunkSealer({
    fileKey, fileId, mime: 'application/pdf', size: plain.length,
  });
  const body = concatBytes(await sealer.next(plain), await sealer.end(), patterned(70_000, 47));
  const id = Buffer.from(fileId).toString('hex');
  await bob.session.container.saveIndex(() => {});
  const free = await bob.session.container.free();
  await inject(net, alice, aId, bob, SOURCE);
  await inject(net, alice, aId, bob, {
    k: 'add', id, h: createHash('sha256').update(body).digest('hex'), n: body.length, mime: 'application/pdf', key: toBase64(fileKey),
  });
  net.injectStream(alice.pub, bob.pub, { id: streamIdOf(id), bytes: body });
  await run();
  assert.deepEqual(await ids(bob), []);
  assert.deepEqual(await waitingIds(bob), []);
  assert.deepEqual((await indexOf(bob)).transfers, []);
  assert.equal(await bob.session.container.free(), free);
});

test('rotating the key of an own device ends its exchange cut, and the mirror waits until it is verified again', async (t) => {
  const { net, alice, aId, bob, bId, run } = await vaults(t);
  await alice.engine.startExchange(aId);
  await alice.engine.rotateKey(aId);
  await run();
  assert.equal(alice.engine.exchange().ended, 'cut');
  await bob.engine.acceptKeyChange(bId, await changeOf(bob, bId));
  await run();
  await assert.rejects(alice.engine.startExchange(aId), { code: 'NOT_OWN_DEVICE' });
  const [mark] = marks(alice);
  const id = await stored(bob, pdf(20_000, 48));
  await inject(net, bob, bId, alice, SOURCE);
  await inject(net, bob, bId, alice, await addFrameOf(bob, id));
  await injectBody(net, bob, alice, id);
  await run();
  assert.deepEqual(said(alice, mark), []);
  assert.deepEqual(await ids(alice), []);
  await alice.engine.markOwnDevice(aId, (await alice.engine.safetyNumber(aId)).digits);
  assert.equal((await alice.engine.startExchange(aId)).state, 'waiting');
});
