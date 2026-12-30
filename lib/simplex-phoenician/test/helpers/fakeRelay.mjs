import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import {
  X509Certificate, createHash, createPublicKey, randomBytes, verify,
} from 'node:crypto';
import { SMP_BLOCK_BYTES } from '../../src/simplex/notifier.js';

const fixture = (name) => fs.readFileSync(new URL(`../fixtures/relay/${name}`, import.meta.url));
const identityHash = (pem) => createHash('sha256').update(new X509Certificate(pem).raw).digest();

export const RELAY_KEY_HASH = identityHash(fixture('ca.pem'));
export const OTHER_KEY_HASH = identityHash(fixture('other-ca.pem'));

const shortString = (bytes) => Buffer.concat([Buffer.from([bytes.length]), bytes]);

function padded(content) {
  const block = Buffer.alloc(SMP_BLOCK_BYTES, '#');
  block.writeUInt16BE(content.length, 0);
  content.copy(block, 2);
  return block;
}

function transmissionBlock(corrId, entityId, command) {
  const t = Buffer.concat([shortString(Buffer.alloc(0)), shortString(corrId), shortString(entityId), command]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(t.length, 0);
  return padded(Buffer.concat([Buffer.from([1]), length, t]));
}

function take(bytes, at) {
  return [bytes.subarray(at + 1, at + 1 + bytes[at]), at + 1 + bytes[at]];
}

export async function startFakeRelay(t, { hello = null, alpn = ['smp/1'], selfSigned = false } = {}) {
  const queues = new Map();
  const notifiers = new Map();
  const sockets = new Set();
  const log = { hellos: [], commands: [], connections: 0 };

  const server = tls.createServer({
    key: fixture('leaf.key'),
    cert: selfSigned ? fixture('leaf.pem') : Buffer.concat([fixture('leaf.pem'), fixture('ca.pem')]),
    ALPNProtocols: alpn,
    minVersion: 'TLSv1.3',
  }, (socket) => {
    log.connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const sessionId = randomBytes(32);
    socket.write(hello ?? padded(Buffer.concat([Buffer.from([0, 15, 0, 23]), shortString(sessionId), Buffer.from('ignored')])));
    let held = Buffer.alloc(0);
    let greeted = false;
    socket.subscribed = new Set();
    socket.on('data', (chunk) => {
      held = Buffer.concat([held, chunk]);
      while (held.length >= SMP_BLOCK_BYTES) {
        const block = held.subarray(0, SMP_BLOCK_BYTES);
        held = held.subarray(SMP_BLOCK_BYTES);
        const content = block.subarray(2, 2 + block.readUInt16BE(0));
        if (!greeted) {
          greeted = true;
          log.hellos.push(Buffer.from(content));
          continue;
        }
        const t0 = content.subarray(3, 3 + content.readUInt16BE(1));
        let p;
        let signature;
        let corrId;
        let entityId;
        [signature, p] = take(t0, 0);
        const authorized = t0.subarray(p);
        [corrId, p] = take(t0, p);
        [entityId, p] = take(t0, p);
        const command = t0.subarray(p);
        const signed = Buffer.concat([shortString(sessionId), authorized]);
        const name = command.subarray(0, 4).toString('latin1');
        log.commands.push({ name, entityId: Buffer.from(entityId), bytes: Buffer.from(command) });
        const reply = (text) => socket.write(transmissionBlock(corrId, entityId, Buffer.isBuffer(text) ? text : Buffer.from(text)));
        if (name === 'NKEY') {
          const queue = queues.get(entityId.toString('hex'));
          if (!queue || !verify(null, signed, queue.publicKey, signature)) { reply('ERR AUTH'); continue; }
          let q = 5;
          let notifierDer;
          [notifierDer, q] = take(command, q);
          const notifierId = randomBytes(24);
          if (queue.notifierId) notifiers.delete(queue.notifierId.toString('hex'));
          queue.notifierId = notifierId;
          notifiers.set(notifierId.toString('hex'), { publicKey: createPublicKey({ key: notifierDer, format: 'der', type: 'spki' }) });
          reply(Buffer.concat([Buffer.from('NID '), shortString(notifierId), shortString(Buffer.from('relay-dh-key'))]));
        } else if (name === 'NSUB') {
          const notifier = notifiers.get(entityId.toString('hex'));
          if (!notifier || !verify(null, signed, notifier.publicKey, signature)) { reply('ERR AUTH'); continue; }
          socket.subscribed.add(entityId.toString('hex'));
          reply('OK');
        } else {
          reply('ERR CMD SYNTAX');
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });

  return {
    log,
    address: { host: '127.0.0.1', port: server.address().port, keyHash: RELAY_KEY_HASH },
    addQueue(rcvId, publicKey) { queues.set(rcvId.toString('hex'), { publicKey, notifierId: null }); },
    notifierIdOf(rcvId) { return queues.get(rcvId.toString('hex')).notifierId; },
    openSockets: () => sockets.size,
    subscriptions: () => [...sockets].reduce((n, s) => n + s.subscribed.size, 0),
    message(rcvId) {
      const id = queues.get(rcvId.toString('hex')).notifierId;
      for (const s of sockets) {
        if (s.subscribed.has(id.toString('hex'))) {
          s.write(transmissionBlock(Buffer.alloc(0), id, Buffer.concat([Buffer.from('NMSG '), randomBytes(24), randomBytes(40)])));
        }
      }
    },
    send(block) { for (const s of sockets) s.write(block); },
    dropConnections() { for (const s of sockets) s.destroy(); },
  };
}

export async function startFakeSocks(t) {
  const targets = [];
  const sockets = new Set();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('error', () => {});
    client.once('data', () => {
      client.write(Buffer.from([5, 0]));
      client.once('data', (request) => {
        const host = request.subarray(5, 5 + request[4]).toString('latin1');
        const port = request.readUInt16BE(5 + request[4]);
        targets.push({ host, port });
        const upstream = net.connect({ host: '127.0.0.1', port }, () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          client.pipe(upstream);
          upstream.pipe(client);
        });
        sockets.add(upstream);
        upstream.on('error', () => client.destroy());
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
  return { targets, proxy: { proxyHost: '127.0.0.1', proxyPort: server.address().port } };
}
