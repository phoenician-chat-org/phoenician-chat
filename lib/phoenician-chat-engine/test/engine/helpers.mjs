import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { startEngine, HISTORY_SAVE_DELAY_MS } from '../../src/engine/engine.js';
import {
  createContactRecord, applyHandshakePayload, shareHandshakeTexts, shareHandshakeRecords,
} from '../../lib/phoenician-core/js/core/contact.js';
import { tempDir } from '../helpers.mjs';
import { openProfiles } from '../fast-kdf.mjs';

export const MODES = {
  'tox-like': (options = {}) => createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, ...options }),
  'simplex-like': (options = {}) => createFakeDriverNetwork({
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', ...options,
  }),
};

export const DRIVER_DEPENDENT = Object.freeze([
  'presence', 'addById', 'invite', 'address', 'reactions', 'storeAndForward', 'maxTextBytes', 'media', 'handshake',
  'groupIntroduction', 'reassemblyTimeoutMs', 'recordBytes',
]);

export const DEFAULT_MODE = 'simplex-like';

export function entriesFor(table, capabilities) {
  const unknown = capabilities.filter((name) => !DRIVER_DEPENDENT.includes(name));
  if (unknown.length) throw new Error(`not a driver-dependent capability: ${unknown.join(', ')}`);
  return capabilities.length ? Object.entries(table) : [[DEFAULT_MODE, table[DEFAULT_MODE]]];
}

export function modesFor(...capabilities) {
  return entriesFor(MODES, capabilities);
}

export const WAYS = ['request', 'invitation'];

const EVENTS = ['online', 'request', 'presence', 'connected', 'ready', 'handshake', 'keyChanged', 'warning', 'message', 'sent', 'receipt', 'reaction',
  'group', 'groupMessage', 'groupEnded', 'groupReceipt', 'groupProposal',
  'imageAnnounced', 'imageProgress', 'imageFailed', 'imageData', 'storeTransfer', 'imageExportable', 'imageExportAsked', 'deviceFiles'];

export function record(engine) {
  const events = {};
  for (const name of EVENTS) {
    events[name] = [];
    engine.on(name, (e) => events[name].push(e));
  }
  return events;
}

export async function settle(net, engines = []) {
  let quiet = 0;
  for (let round = 0; round < 200 && quiet < 2; round += 1) {
    const before = net.wire.length;
    await net.settle();
    await Promise.all(engines.map((e) => e.idle()));
    quiet = net.wire.length === before ? quiet + 1 : 0;
  }
  if (quiet < 2) throw new Error('network did not settle');
}

async function startUser(t, net, dataDir, pin, {
  create = null, wrapSession = (s) => s, drivers = [net.driver], now, retentionDefault, acceptSimplexOffer, firstFallback, routePolicyDefault,
  half = null, containerBlocks = null, acceptTransfer, rooms = false, mintLater = false,
} = {}) {
  const profiles = await openProfiles(dataDir, {
    drivers, rooms, ...(half ? { halves: ['direct', 'tor'] } : {}), ...(now ? { now } : {}), ...(containerBlocks ? { containerBlocks } : {}),
  });
  const unlocked = create ? { outcome: 'created', session: await profiles.create(create) } : await profiles.unlock(pin);
  const { outcome, session } = unlocked;
  let engine;
  try {
    engine = await startEngine({
      session: wrapSession(half ? session.forHalf(half) : session), drivers, ...(now ? { now } : {}), ...(retentionDefault === undefined ? {} : { retentionDefault }),
      ...(acceptSimplexOffer === undefined ? {} : { acceptSimplexOffer }),
      ...(firstFallback === undefined ? {} : { firstFallback }),
      ...(routePolicyDefault === undefined ? {} : { routePolicyDefault }),
      ...(acceptTransfer === undefined ? {} : { acceptTransfer }),
      mintLater,
    });
  } catch (err) {
    await session.lock();
    await profiles.close();
    throw err;
  }
  const events = record(engine);
  const user = {
    dataDir, profiles, session, engine, events, outcome,
    async shutdown() {
      if (user.closed) return;
      user.closed = true;
      await engine.stop().catch(() => {});
      await session.lock();
      await profiles.close();
    },
  };
  t.after(() => user.shutdown());
  return user;
}

export async function makeUser(t, net, {
  pin = 'normal-pin-1', duressPin = 'duress-pin-1', containerBytes, ...options
} = {}) {
  const dataDir = await tempDir();
  const create = {
    normalPin: pin, duressPin, name: 'Me', ...(containerBytes ? { containerBytes } : {}),
  };
  const user = await startUser(t, net, dataDir, pin, { create, ...options });
  return Object.assign(user, { pin, duressPin });
}

export async function restart(t, net, user, pin = user.pin, options = {}) {
  await user.shutdown();
  const again = await startUser(t, net, user.dataDir, pin, options);
  return Object.assign(again, { pin: user.pin, duressPin: user.duressPin });
}

export async function connect(net, a, b, how = 'request', { aName = 'Bob', bName = 'Alice' } = {}) {
  const engines = [a.engine, b.engine];
  if (how === 'invitation') {
    const { contact, link } = await a.engine.createInvitation(aName);
    const bContact = await b.engine.addContact(link, bName);
    await settle(net, engines);
    return { aId: contact.id, bId: bContact.id };
  }
  const aContact = await a.engine.addFriend(await b.engine.myAddress(), aName);
  await settle(net, engines);
  const [request] = b.engine.pendingRequests();
  const bContact = await b.engine.acceptRequest(request.requester, bName);
  await settle(net, engines);
  return { aId: aContact.id, bId: bContact.id };
}

export async function pair(t, net, how = 'request', options = {}) {
  const alice = await makeUser(t, net, options);
  const bob = await makeUser(t, net, options);
  const ids = await connect(net, alice, bob, how);
  const run = () => settle(net, [alice.engine, bob.engine]);
  return {
    alice, bob, ...ids, run,
  };
}

export const pubOf = (address) => address.slice('fake:'.length);

export function sentBy(net, address) {
  return net.wire.filter((w) => w.from === pubOf(address));
}

export async function rawPeer(t, net) {
  const identity = await net.driver.mintIdentity();
  const conn = net.driver.open({
    identity, fresh: false, dataDir: 'unused', slotId: 'raw',
  });
  const handshakes = [];
  conn.on('handshake', (e) => handshakes.push(e));
  await conn.start();
  await conn.reconcile([]);
  t.after(() => conn.stop());
  return {
    conn, handshakes, address: await conn.address(), contact: null,
  };
}

export async function shareFor(net, contact) {
  const share = net.driver.capabilities.handshake === 'records' ? shareHandshakeRecords : shareHandshakeTexts;
  const { offer, ciphertext } = await share(contact);
  return ciphertext ? [ciphertext, offer] : [offer];
}

export async function absorb(raw) {
  for (const { payload } of raw.handshakes.splice(0)) {
    const { patch } = await applyHandshakePayload(raw.contact, payload);
    raw.contact = { ...raw.contact, ...patch };
  }
}

export async function befriendRaw(t, net, bob) {
  const raw = await rawPeer(t, net);
  raw.contact = await createContactRecord('Bob');
  const run = () => settle(net, [bob.engine]);
  const bobAddress = await bob.engine.myAddress();
  const { ref: bobRef } = await raw.conn.addById(bobAddress);
  await run();
  const view = await bob.engine.acceptRequest(bob.engine.pendingRequests().at(-1).requester, 'Raw');
  await run();
  const send = async (items) => {
    await raw.conn.sendHandshake(bobRef, items);
    await run();
  };
  return {
    raw, bobRef, contactId: view.id, send, run,
  };
}

export async function completeRaw(net, peer) {
  await absorb(peer.raw);
  await peer.send(await shareFor(net, peer.raw.contact));
  await absorb(peer.raw);
}

export async function changeOf(user, contactId) {
  return (await user.engine.contacts()).find((c) => c.id === contactId)?.keyChangeId ?? null;
}

export function holdTimers(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
}

export async function advance(t, ms, ...users) {
  t.mock.timers.tick(ms);
  await Promise.all(users.map((u) => u.engine.idle()));
}

export const runSaves = (t, ...users) => advance(t, HISTORY_SAVE_DELAY_MS, ...users);
