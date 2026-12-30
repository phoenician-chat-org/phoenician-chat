import net from 'node:net';
import tls from 'node:tls';
import {
  X509Certificate, createHash, generateKeyPairSync, randomBytes, sign, timingSafeEqual,
} from 'node:crypto';

export const SMP_BLOCK_BYTES = 16384;
export const SMP_NOTIFIER_VERSION = 15;
export const SMP_DEFAULT_PORT = 5223;
export const NOTICE_RETRY_FIRST_MS = 2_000;
export const NOTICE_RETRY_MAX_MS = 5 * 60_000;

const CONNECT_TIMEOUT_MS = 30_000;
const CORRELATION_BYTES = 24;
const KEY_HASH_BYTES = 32;

function relayError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

const shortString = (bytes) => {
  if (bytes.length > 255) throw relayError('SMP_ENCODE');
  return Buffer.concat([Buffer.from([bytes.length]), bytes]);
};

function paddedBlock(content) {
  if (content.length > SMP_BLOCK_BYTES - 2) throw relayError('SMP_ENCODE');
  const block = Buffer.alloc(SMP_BLOCK_BYTES, '#');
  block.writeUInt16BE(content.length, 0);
  content.copy(block, 2);
  return block;
}

function blockContent(block) {
  if (!Buffer.isBuffer(block) || block.length !== SMP_BLOCK_BYTES) throw relayError('SMP_BLOCK');
  const length = block.readUInt16BE(0);
  if (length > SMP_BLOCK_BYTES - 2) throw relayError('SMP_BLOCK');
  return block.subarray(2, 2 + length);
}

function takeShort(bytes, at) {
  if (at >= bytes.length) throw relayError('SMP_BLOCK');
  const end = at + 1 + bytes[at];
  if (end > bytes.length) throw relayError('SMP_BLOCK');
  return [bytes.subarray(at + 1, end), end];
}

export function parseRelayHello(block) {
  const content = blockContent(block);
  if (content.length < 5) throw relayError('SMP_BLOCK');
  const [sessionId] = takeShort(content, 4);
  return { min: content.readUInt16BE(0), max: content.readUInt16BE(2), sessionId: Buffer.from(sessionId) };
}

export function parseTransmissions(block) {
  const content = blockContent(block);
  if (content.length < 1 || content[0] < 1) throw relayError('SMP_BLOCK');
  const transmissions = [];
  let at = 1;
  for (let i = 0; i < content[0]; i += 1) {
    if (at + 2 > content.length) throw relayError('SMP_BLOCK');
    const end = at + 2 + content.readUInt16BE(at);
    if (end > content.length) throw relayError('SMP_BLOCK');
    const transmission = content.subarray(at + 2, end);
    at = end;
    let p;
    let corrId;
    let entityId;
    [, p] = takeShort(transmission, 0);
    [corrId, p] = takeShort(transmission, p);
    [entityId, p] = takeShort(transmission, p);
    transmissions.push({
      corrId: corrId.toString('hex'), entityId: Buffer.from(entityId), command: Buffer.from(transmission.subarray(p)),
    });
  }
  return transmissions;
}

export function commandBlock({ sessionId, corrId, entityId, body, privateKey }) {
  const authorized = Buffer.concat([shortString(corrId), shortString(entityId), body]);
  const signature = sign(null, Buffer.concat([shortString(sessionId), authorized]), privateKey);
  const transmission = Buffer.concat([shortString(signature), authorized]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(transmission.length, 0);
  return paddedBlock(Buffer.concat([Buffer.from([1]), length, transmission]));
}

export function clientHelloBlock(keyHash) {
  return paddedBlock(Buffer.concat([
    Buffer.from([SMP_NOTIFIER_VERSION >> 8, SMP_NOTIFIER_VERSION & 0xff]), shortString(keyHash), Buffer.from('F'),
  ]));
}

export function relayIdentityMatches(leaf, keyHash) {
  const identity = leaf?.issuerCertificate;
  if (!leaf?.raw || !identity?.raw || identity.raw.equals(leaf.raw)) return false;
  if (!Buffer.isBuffer(keyHash) || keyHash.length !== KEY_HASH_BYTES) return false;
  if (!timingSafeEqual(createHash('sha256').update(identity.raw).digest(), keyHash)) return false;
  try {
    return new X509Certificate(leaf.raw).verify(new X509Certificate(identity.raw).publicKey);
  } catch {
    return false;
  }
}

export function newNotifierKeys() {
  const auth = generateKeyPairSync('ed25519');
  const dh = generateKeyPairSync('x25519');
  return {
    privateKey: auth.privateKey,
    publicDer: auth.publicKey.export({ format: 'der', type: 'spki' }),
    dhPublicDer: dh.publicKey.export({ format: 'der', type: 'spki' }),
  };
}

function socksConnect({ proxyHost, proxyPort }, host, port) {
  return new Promise((resolve, reject) => {
    const name = Buffer.from(host, 'latin1');
    if (name.length < 1 || name.length > 255) return reject(relayError('SMP_PROXY'));
    const socket = net.connect({ host: proxyHost, port: proxyPort });
    let held = Buffer.alloc(0);
    let greeted = false;
    const fail = () => { socket.destroy(); reject(relayError('SMP_PROXY')); };
    socket.setTimeout(CONNECT_TIMEOUT_MS, fail);
    socket.once('error', fail);
    socket.once('close', fail);
    socket.once('connect', () => socket.write(Buffer.from([5, 1, 0])));
    const onData = (chunk) => {
      held = Buffer.concat([held, chunk]);
      if (!greeted) {
        if (held.length < 2) return;
        if (held[0] !== 5 || held[1] !== 0) return fail();
        greeted = true;
        held = held.subarray(2);
        const request = Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 0xff])]);
        socket.write(request);
      }
      if (held.length < 5) return;
      if (held[0] !== 5 || held[1] !== 0) return fail();
      const addressBytes = held[3] === 1 ? 4 : held[3] === 4 ? 16 : held[3] === 3 ? 1 + held[4] : -1;
      if (addressBytes < 0) return fail();
      const replyBytes = 4 + addressBytes + 2;
      if (held.length < replyBytes) return;
      if (held.length > replyBytes) return fail();
      socket.off('data', onData);
      socket.off('error', fail);
      socket.off('close', fail);
      socket.setTimeout(0);
      resolve(socket);
    };
    socket.on('data', onData);
    return undefined;
  });
}

export async function connectRelay({ host, onionHost = null, port = SMP_DEFAULT_PORT, keyHash, proxy = null }) {
  const target = proxy && onionHost ? onionHost : host;
  const tunnel = proxy ? await socksConnect(proxy, target, port) : null;
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      ...(tunnel ? { socket: tunnel } : { host: target, port }),
      // The chain is checked against the address fingerprint in relayIdentityMatches (docs/DESIGN.md, "The notifier client").
      rejectUnauthorized: false,
      ALPNProtocols: ['smp/1'],
      minVersion: 'TLSv1.3',
    });
    let held = Buffer.alloc(0);
    let sessionId = null;
    let closed = false;
    let pushListener = null;
    let closeListener = null;
    const waiting = new Map();

    const close = (err = relayError('SMP_CLOSED')) => {
      if (closed) return;
      closed = true;
      socket.destroy();
      for (const pending of waiting.values()) pending.reject(err);
      waiting.clear();
      reject(err);
      closeListener?.();
    };

    socket.setTimeout(CONNECT_TIMEOUT_MS, () => { if (!sessionId) close(relayError('SMP_TIMEOUT')); });
    socket.once('error', () => close());
    socket.once('close', () => close());
    socket.once('secureConnect', () => {
      if (socket.alpnProtocol !== 'smp/1' || !relayIdentityMatches(socket.getPeerCertificate(true), keyHash)) {
        close(relayError('SMP_IDENTITY'));
      }
    });
    socket.on('data', (chunk) => {
      if (closed) return;
      held = Buffer.concat([held, chunk]);
      try {
        while (held.length >= SMP_BLOCK_BYTES) {
          const block = held.subarray(0, SMP_BLOCK_BYTES);
          held = held.subarray(SMP_BLOCK_BYTES);
          if (!sessionId) {
            const hello = parseRelayHello(block);
            if (hello.min > SMP_NOTIFIER_VERSION || hello.max < SMP_NOTIFIER_VERSION) throw relayError('SMP_VERSION');
            sessionId = hello.sessionId;
            socket.setTimeout(0);
            socket.write(clientHelloBlock(keyHash));
            resolve({ command, onPush, onClose, close: () => close() });
            continue;
          }
          for (const transmission of parseTransmissions(block)) {
            const pending = waiting.get(transmission.corrId);
            if (pending) {
              waiting.delete(transmission.corrId);
              pending.resolve(transmission);
            } else if (transmission.corrId === '') {
              pushListener?.(transmission);
            }
          }
        }
      } catch (err) {
        close(err.code ? err : relayError('SMP_BLOCK'));
      }
    });

    function command(entityId, privateKey, body) {
      if (closed) return Promise.reject(relayError('SMP_CLOSED'));
      const corrId = randomBytes(CORRELATION_BYTES);
      const sent = new Promise((res, rej) => waiting.set(corrId.toString('hex'), { resolve: res, reject: rej }));
      socket.write(commandBlock({ sessionId, corrId, entityId, body, privateKey }));
      return sent;
    }
    function onPush(listener) { pushListener = listener; }
    function onClose(listener) { closeListener = listener; }
  });
}

const startsWith = (bytes, text) => bytes.subarray(0, text.length).toString('latin1') === text;

function refusal(command) {
  const text = command.subarray(0, 32).toString('latin1');
  return relayError(text === 'ERR AUTH' ? 'SMP_AUTH' : 'SMP_REFUSED');
}

export async function enableNotifications(relay, { rcvId, rcvPrivateKey, notifier }) {
  const reply = await relay.command(rcvId, rcvPrivateKey, Buffer.concat([
    Buffer.from('NKEY '), shortString(notifier.publicDer), shortString(notifier.dhPublicDer),
  ]));
  if (!startsWith(reply.command, 'NID ')) throw refusal(reply.command);
  const [notifierId] = takeShort(reply.command, 4);
  if (notifierId.length < 1) throw relayError('SMP_BLOCK');
  return { notifierId: Buffer.from(notifierId) };
}

export async function subscribeNotifications(relay, { notifierId, notifier }) {
  const reply = await relay.command(notifierId, notifier.privateKey, Buffer.from('NSUB'));
  if (!startsWith(reply.command, 'OK') && !startsWith(reply.command, 'SOK')) throw refusal(reply.command);
}

const relayKey = (entry) => `${entry.host}:${entry.port ?? SMP_DEFAULT_PORT}:${entry.keyHash.toString('hex')}`;

export function createNoticeWatcher({
  entries, proxy = null, onActivity, connect = connectRelay,
  later = (fn, ms) => setTimeout(fn, ms), cancel = clearTimeout, random = Math.random,
}) {
  const relays = new Map();
  for (const entry of entries) {
    const key = relayKey(entry);
    if (!relays.has(key)) relays.set(key, { address: entry, entries: [], connection: null, timer: null, failures: 0 });
    relays.get(key).entries.push(entry);
  }
  let state = 'new';

  function retryMs(failures) {
    const base = Math.min(NOTICE_RETRY_FIRST_MS * 2 ** (failures - 1), NOTICE_RETRY_MAX_MS);
    return Math.round(base * (0.5 + random() / 2));
  }

  function fire() {
    if (state !== 'running') return;
    stop();
    onActivity();
  }

  function again(relay) {
    if (state !== 'running' || relay.entries.length === 0) return;
    relay.connection = null;
    relay.failures += 1;
    relay.timer = later(() => { relay.timer = null; watch(relay); }, retryMs(relay.failures));
  }

  async function watch(relay) {
    if (state !== 'running' || relay.entries.length === 0) return;
    let connection;
    try {
      const { host, onionHost, port, keyHash } = relay.address;
      connection = await connect({ host, onionHost, port, keyHash, proxy });
    } catch {
      return again(relay);
    }
    if (state !== 'running') return connection.close();
    relay.connection = connection;
    const ids = new Set();
    connection.onPush((push) => {
      if (startsWith(push.command, 'NMSG ') && ids.has(push.entityId.toString('hex'))) fire();
    });
    connection.onClose(() => { if (relay.connection === connection) again(relay); });
    for (const entry of [...relay.entries]) {
      ids.add(entry.notifierId.toString('hex'));
      try {
        await subscribeNotifications(connection, entry);
      } catch (err) {
        ids.delete(entry.notifierId.toString('hex'));
        if (err.code !== 'SMP_AUTH' && err.code !== 'SMP_REFUSED') return undefined;
        relay.entries = relay.entries.filter((e) => e !== entry);
      }
      if (state !== 'running') return undefined;
    }
    relay.failures = 0;
    return undefined;
  }

  function start() {
    if (state !== 'new') return;
    state = 'running';
    for (const relay of relays.values()) watch(relay);
  }

  function stop() {
    if (state === 'stopped') return;
    state = 'stopped';
    for (const relay of relays.values()) {
      if (relay.timer !== null) cancel(relay.timer);
      relay.timer = null;
      relay.connection?.close();
      relay.connection = null;
      relay.entries = [];
    }
    relays.clear();
  }

  return { start, stop };
}
