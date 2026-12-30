import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  connectRelay, enableNotifications, subscribeNotifications, newNotifierKeys, createNoticeWatcher,
  parseTransmissions, parseRelayHello, SMP_BLOCK_BYTES, SMP_NOTIFIER_VERSION,
} from '../../src/simplex/notifier.js';
import {
  startFakeRelay, startFakeSocks, RELAY_KEY_HASH, OTHER_KEY_HASH,
} from '../helpers/fakeRelay.mjs';

function queueOn(relay) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rcvId = randomBytes(24);
  relay.addQueue(rcvId, publicKey);
  return { rcvId, rcvPrivateKey: privateKey };
}

async function registered(relay, queue = queueOn(relay)) {
  const notifier = newNotifierKeys();
  const connection = await connectRelay(relay.address);
  const { notifierId } = await enableNotifications(connection, { ...queue, notifier });
  connection.close();
  return { ...relay.address, notifierId, notifier, rcvId: queue.rcvId };
}

async function until(what, predicate) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('the client hello names SMP 15, the relay fingerprint and no session key', async (t) => {
  const relay = await startFakeRelay(t);
  const connection = await connectRelay(relay.address);
  await until('the hello at the relay', () => relay.log.hellos.length === 1);
  const expected = Buffer.concat([Buffer.from([0, SMP_NOTIFIER_VERSION, 32]), RELAY_KEY_HASH, Buffer.from('F')]);
  assert.deepEqual(relay.log.hellos[0], expected);
  connection.close();
});

test('a relay whose identity does not match the address is refused before any command', async (t) => {
  const relay = await startFakeRelay(t);
  await assert.rejects(connectRelay({ ...relay.address, keyHash: OTHER_KEY_HASH }), { code: 'SMP_IDENTITY' });
  const selfSigned = await startFakeRelay(t, { selfSigned: true });
  await assert.rejects(connectRelay(selfSigned.address), { code: 'SMP_IDENTITY' });
  const noAlpn = await startFakeRelay(t, { alpn: ['other'] });
  await assert.rejects(connectRelay(noAlpn.address));
  assert.equal(relay.log.commands.length + selfSigned.log.commands.length + noAlpn.log.commands.length, 0);
  assert.equal(relay.log.hellos.length + selfSigned.log.hellos.length, 0);
});

test('a relay that does not offer SMP 15 is refused', async (t) => {
  const hello = Buffer.alloc(SMP_BLOCK_BYTES, '#');
  hello.writeUInt16BE(6, 0);
  Buffer.from([0, 16, 0, 23, 1, 7]).copy(hello, 2);
  const relay = await startFakeRelay(t, { hello });
  await assert.rejects(connectRelay(relay.address), { code: 'SMP_VERSION' });
});

test('NKEY signed with the queue key gives a notifier id, and NSUB signed with the notifier key subscribes', async (t) => {
  const relay = await startFakeRelay(t);
  const queue = queueOn(relay);
  const notifier = newNotifierKeys();
  const connection = await connectRelay(relay.address);
  const { notifierId } = await enableNotifications(connection, { ...queue, notifier });
  assert.deepEqual(notifierId, relay.notifierIdOf(queue.rcvId));
  await subscribeNotifications(connection, { notifierId, notifier });
  assert.equal(relay.subscriptions(), 1);
  assert.deepEqual(relay.log.commands.map((c) => c.name), ['NKEY', 'NSUB']);
  assert.deepEqual(relay.log.commands[0].entityId, queue.rcvId);
  assert.deepEqual(relay.log.commands[1].entityId, notifierId);
  connection.close();
});

test('a wrong queue key and a wrong notifier key are refused with SMP_AUTH', async (t) => {
  const relay = await startFakeRelay(t);
  const queue = queueOn(relay);
  const notifier = newNotifierKeys();
  const connection = await connectRelay(relay.address);
  const stranger = generateKeyPairSync('ed25519').privateKey;
  await assert.rejects(enableNotifications(connection, { rcvId: queue.rcvId, rcvPrivateKey: stranger, notifier }), { code: 'SMP_AUTH' });
  const { notifierId } = await enableNotifications(connection, { ...queue, notifier });
  await assert.rejects(subscribeNotifications(connection, { notifierId, notifier: newNotifierKeys() }), { code: 'SMP_AUTH' });
  connection.close();
});

test('a second NKEY replaces the first notifier', async (t) => {
  const relay = await startFakeRelay(t);
  const queue = queueOn(relay);
  const first = await registered(relay, queue);
  const second = await registered(relay, queue);
  const connection = await connectRelay(relay.address);
  await assert.rejects(subscribeNotifications(connection, first), { code: 'SMP_AUTH' });
  await subscribeNotifications(connection, second);
  connection.close();
});

test('a watcher reports activity once, then holds no connection', async (t) => {
  const relay = await startFakeRelay(t);
  const entries = [await registered(relay), await registered(relay), await registered(relay)];
  let activity = 0;
  const watcher = createNoticeWatcher({ entries, onActivity: () => { activity += 1; } });
  watcher.start();
  await until('three subscriptions on one connection', () => relay.subscriptions() === 3);
  assert.equal(relay.openSockets(), 1);
  for (const entry of entries) relay.message(entry.rcvId);
  await until('the activity', () => activity > 0);
  await until('the connection to close', () => relay.openSockets() === 0);
  assert.equal(activity, 1);
});

test('stop() closes every connection and no activity follows', async (t) => {
  const relay = await startFakeRelay(t);
  const entry = await registered(relay);
  let activity = 0;
  const watcher = createNoticeWatcher({ entries: [entry], onActivity: () => { activity += 1; } });
  watcher.start();
  await until('the subscription', () => relay.subscriptions() === 1);
  watcher.stop();
  await until('the connection to close', () => relay.openSockets() === 0);
  assert.equal(activity, 0);
  watcher.start();
  assert.equal(relay.openSockets(), 0);
});

test('a watcher with no entries connects to nothing', async (t) => {
  const relay = await startFakeRelay(t);
  const watcher = createNoticeWatcher({ entries: [], onActivity: () => assert.fail('no activity') });
  watcher.start();
  watcher.stop();
  assert.equal(relay.log.connections, 0);
});

test('a dropped connection is made again after the retry delay, and the watcher still reports', async (t) => {
  const relay = await startFakeRelay(t);
  const entry = await registered(relay);
  const timers = [];
  let activity = 0;
  const watcher = createNoticeWatcher({
    entries: [entry],
    onActivity: () => { activity += 1; },
    later: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    cancel: () => {},
    random: () => 1,
  });
  watcher.start();
  await until('the subscription', () => relay.subscriptions() === 1);
  relay.dropConnections();
  await until('a retry to be scheduled', () => timers.length === 1);
  assert.equal(timers[0].ms, 2_000);
  timers[0].fn();
  await until('the second subscription', () => relay.subscriptions() === 1);
  relay.message(entry.rcvId);
  await until('the activity', () => activity === 1);
});

test('a malformed block from the relay closes the connection and reports nothing', async (t) => {
  const relay = await startFakeRelay(t);
  const entry = await registered(relay);
  const timers = [];
  const watcher = createNoticeWatcher({
    entries: [entry],
    onActivity: () => assert.fail('no activity'),
    later: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    cancel: () => {},
  });
  watcher.start();
  await until('the subscription', () => relay.subscriptions() === 1);
  const bad = Buffer.alloc(SMP_BLOCK_BYTES, 0xff);
  relay.send(bad);
  await until('the connection to close', () => relay.openSockets() === 0);
  await until('a retry to be scheduled', () => timers.length === 1);
  watcher.stop();
});

test('an entry the relay refuses is dropped and the others are kept', async (t) => {
  const relay = await startFakeRelay(t);
  const good = await registered(relay);
  const refused = { ...(await registered(relay)), notifier: newNotifierKeys() };
  let activity = 0;
  const watcher = createNoticeWatcher({ entries: [refused, good], onActivity: () => { activity += 1; } });
  watcher.start();
  await until('the good subscription', () => relay.subscriptions() === 1);
  relay.message(refused.rcvId);
  relay.message(good.rcvId);
  await until('the activity', () => activity === 1);
});

test('with a proxy every connection goes through it, to the onion host when the address has one', async (t) => {
  const relay = await startFakeRelay(t);
  const socks = await startFakeSocks(t);
  const entry = { ...(await registered(relay)), onionHost: 'exampleonionhostexampleonionhostexampleonionhostexample.onion' };
  const direct = relay.log.connections;
  let activity = 0;
  const watcher = createNoticeWatcher({ entries: [entry], proxy: socks.proxy, onActivity: () => { activity += 1; } });
  watcher.start();
  await until('the subscription through the proxy', () => relay.subscriptions() === 1);
  assert.deepEqual(socks.targets, [{ host: entry.onionHost, port: relay.address.port }]);
  assert.equal(relay.log.connections, direct + 1);
  relay.message(entry.rcvId);
  await until('the activity', () => activity === 1);
});

test('with the proxy down nothing connects to the relay', async (t) => {
  const relay = await startFakeRelay(t);
  const entry = await registered(relay);
  const before = relay.log.connections;
  const timers = [];
  const watcher = createNoticeWatcher({
    entries: [entry],
    proxy: { proxyHost: '127.0.0.1', proxyPort: await closedPort() },
    onActivity: () => assert.fail('no activity'),
    later: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    cancel: () => {},
  });
  watcher.start();
  await until('a retry to be scheduled', () => timers.length === 1);
  assert.equal(relay.log.connections, before);
  watcher.stop();
});

test('the block parsers refuse short, long and inconsistent blocks', () => {
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(SMP_BLOCK_BYTES - 1), Buffer.alloc(SMP_BLOCK_BYTES + 1), 'text']) {
    assert.throws(() => parseTransmissions(bytes), { code: 'SMP_BLOCK' });
    assert.throws(() => parseRelayHello(bytes), { code: 'SMP_BLOCK' });
  }
  const block = (content) => {
    const b = Buffer.alloc(SMP_BLOCK_BYTES, '#');
    b.writeUInt16BE(content.length, 0);
    Buffer.from(content).copy(b, 2);
    return b;
  };
  assert.throws(() => parseTransmissions(block([])), { code: 'SMP_BLOCK' });
  assert.throws(() => parseTransmissions(block([0])), { code: 'SMP_BLOCK' });
  assert.throws(() => parseTransmissions(block([1, 0, 9, 0, 0, 0])), { code: 'SMP_BLOCK' });
  assert.throws(() => parseTransmissions(block([1, 0, 3, 5, 0, 0])), { code: 'SMP_BLOCK' });
  assert.throws(() => parseRelayHello(block([0, 15, 0, 23, 9, 1])), { code: 'SMP_BLOCK' });
  assert.deepEqual(parseTransmissions(block([1, 0, 5, 0, 0, 0, 79, 75])), [{ corrId: '', entityId: Buffer.alloc(0), command: Buffer.from('OK') }]);
});
