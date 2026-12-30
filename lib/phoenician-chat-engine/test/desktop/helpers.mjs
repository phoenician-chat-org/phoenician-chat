import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { MODES, modesFor } from '../engine/helpers.mjs';
import { tempDir, acceptAnyPassphrase } from '../helpers.mjs';
import { createDesktopHost } from '../fast-kdf.mjs';

export { MODES, modesFor };

export const ROUTE_METHODS = Object.freeze({
  offerRoute: 'chat:offer-route',
  acceptRoute: 'chat:accept-route',
  declineRoute: 'chat:decline-route',
  withdrawRoute: 'chat:withdraw-route',
  setRoutePolicy: 'chat:route-policy',
});
export const ROUTE_CHANNELS = Object.freeze(Object.values(ROUTE_METHODS));

export function withCapabilities(driver, patch) {
  return Object.freeze({ ...driver, capabilities: Object.freeze({ ...driver.capabilities, ...patch }) });
}

export function withConnection(driver, adapt) {
  return Object.freeze({ ...driver, open: (context) => adapt(driver.open(context)) });
}

export function withSendGate(driver) {
  const gate = { held: false, waiting: [] };
  gate.step = () => gate.waiting.shift()?.();
  gate.release = () => {
    gate.held = false;
    for (const resume of gate.waiting.splice(0)) resume();
  };
  const gated = withConnection(driver, (conn) => {
    const sendText = conn.sendText.bind(conn);
    conn.sendText = async (...args) => {
      if (gate.held) await new Promise((resume) => { gate.waiting.push(resume); });
      return sendText(...args);
    };
    return conn;
  });
  return { gate, driver: gated };
}

export function heldStarts(driver, { skipped = 0 } = {}) {
  const calls = [];
  let release;
  let markStarting;
  const held = new Promise((resolve) => { release = resolve; });
  const starting = new Promise((resolve) => { markStarting = resolve; });
  let running = 0;
  let starts = 0;
  let stops = 0;
  return {
    calls,
    starting,
    release: () => release(),
    get running() { return running; },
    get stops() { return stops; },
    driver: Object.freeze({
      ...driver,
      async mintIdentity(...args) {
        calls.push('mint');
        return driver.mintIdentity(...args);
      },
      open(context) {
        calls.push('open');
        const connection = driver.open(context);
        const start = connection.start.bind(connection);
        const stop = connection.stop.bind(connection);
        connection.start = async () => {
          starts += 1;
          if (starts > skipped) {
            markStarting();
            await held;
          }
          await start();
          running += 1;
        };
        connection.stop = async () => {
          stops += 1;
          await stop();
          running -= 1;
        };
        return connection;
      },
    }),
  };
}

export async function until(check, what = 'condition', ms = 10_000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resume) => { setTimeout(resume, 5); });
  assert.ok(check(), `${what} never became true`);
}

export function twoDriverNets() {
  const tox = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  const simplex = createFakeDriverNetwork({
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
  });
  return {
    tox,
    simplex,
    settle: async () => {
      await tox.settle();
      await simplex.settle();
    },
  };
}

export async function makeHost(t, net, { dataDir, drivers = [net.driver], ...options } = {}) {
  const dir = dataDir ?? await tempDir();
  const events = [];
  const host = createDesktopHost({
    dataDir: dir, drivers, send: (event) => events.push(event), unlockFailureDelayMs: 0, scorePassphrase: acceptAnyPassphrase, ...options,
  });
  t.after(() => host.close());
  const call = async (channel, arg) => host.handlers[channel](arg);
  const value = async (channel, arg) => {
    const result = await call(channel, arg);
    assert.equal(result.ok, true, `${channel}: ${result.error}`);
    return result.value;
  };
  const failure = async (channel, arg) => {
    const result = await call(channel, arg);
    assert.equal(result.ok, false, `${channel} accepted ${JSON.stringify(arg)?.slice(0, 60)}`);
    return result.error;
  };
  return {
    host, events, dataDir: dir, call, value, failure,
  };
}

export async function quiet(net, ...hosts) {
  let still = 0;
  for (let round = 0; round < 200 && still < 2; round += 1) {
    const before = net.wire.length;
    await net.settle();
    await Promise.all(hosts.map((h) => h.host.idle()));
    still = net.wire.length === before ? still + 1 : 0;
  }
  if (still < 2) throw new Error('network did not settle');
}

export const pubOf = (address) => address.slice('fake:'.length);

export async function addressOf(h) {
  return h.value('chat:address');
}

export async function befriend(net, a, b, how = 'request', { aName = 'Bob', bName = 'Alice' } = {}) {
  if (how === 'invitation') {
    const invited = await a.value('chat:invite', { name: aName });
    const connected = await b.value('chat:connect', { link: invited.link, name: bName });
    await quiet(net, a, b);
    return { aId: invited.contact.id, bId: connected.id };
  }
  const added = await a.value('chat:add', { toxId: await addressOf(b), name: aName });
  await quiet(net, a, b);
  const request = (await b.value('chat:overview')).requests.at(-1);
  const accepted = await b.value('chat:accept', { publicKey: request.requester, name: bName });
  await quiet(net, a, b);
  return { aId: added.id, bId: accepted.id };
}

export async function pair(t, makeNet, how = 'request', options = {}) {
  const net = makeNet();
  const a = await makeHost(t, net, options);
  const b = await makeHost(t, net, options);
  await a.value('profile:create', { pin: 'alice-pin-1', confirm: 'alice-pin-1' });
  await b.value('profile:create', { pin: 'bob-pin-1', confirm: 'bob-pin-1' });
  const { aId, bId } = await befriend(net, a, b, how);
  return {
    net, a, b, bobId: aId, aliceId: bId,
  };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_FIXED_BYTES = PNG_SIGNATURE.length + 25 + 12 + 12;

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'latin1');
  data.copy(chunk, 8);
  return chunk;
}

export function png(totalBytes, { w = 40, h = 30 } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 2;
  const data = Buffer.alloc(totalBytes - PNG_FIXED_BYTES);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 7) % 251;
  return new Uint8Array(Buffer.concat([
    PNG_SIGNATURE, pngChunk('IHDR', header), pngChunk('IDAT', data), pngChunk('IEND', Buffer.alloc(0)),
  ]));
}

export async function ownDevicePair(t, makeNet, { phoneName = 'Phone', homeName = 'Home' } = {}) {
  const net = makeNet();
  const phone = await makeHost(t, net);
  const home = await makeHost(t, net);
  await phone.value('profile:create', { pin: 'phone-pin-1', confirm: 'phone-pin-1' });
  await home.value('profile:create', { pin: 'home-pin-1', confirm: 'home-pin-1' });
  const { aId: homeId, bId: phoneId } = await befriend(net, phone, home, 'request', { aName: homeName, bName: phoneName });
  const bytes = png(9000);
  const { id: imageId } = await phone.value('image:send', { contactId: homeId, bytes, expiring: false });
  await quiet(net, phone, home);
  await home.value('image:fetch', { contactId: phoneId, id: imageId });
  await quiet(net, phone, home);
  const vaultId = await phone.value('vault:keep', { contactId: homeId, imageId });
  const { digits } = await phone.value('chat:safety', { contactId: homeId });
  await phone.value('vault:mark-own', { contactId: homeId, digits });
  await home.value('vault:mark-own', { contactId: phoneId, digits });
  const send = async () => {
    const outcome = phone.value('vault:send-own', { vaultId, contactId: homeId });
    await quiet(net, phone, home);
    return outcome;
  };
  return {
    net, phone, home, homeId, phoneId, vaultId, imageId, bytes, send,
  };
}
