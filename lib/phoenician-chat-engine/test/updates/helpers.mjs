import crypto from 'node:crypto';
import https from 'node:https';
import net from 'node:net';

export const UPDATE_HOST = 'updates.test';

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  const length = body.length < 0x80 ? Buffer.from([body.length])
    : body.length < 0x100 ? Buffer.from([0x81, body.length]) : Buffer.from([0x82, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([Buffer.from([tag]), length, body]);
}

const sequence = (...parts) => der(0x30, ...parts);
const oid = (...bytes) => der(0x06, Buffer.from(bytes));
const ED25519 = sequence(oid(0x2b, 0x65, 0x70));
const name = (common) => sequence(der(0x31, sequence(oid(0x55, 0x04, 0x03), der(0x0c, Buffer.from(common)))));

export function selfSignedCert(host = UPDATE_HOST) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, crypto.randomBytes(8).fill(0x01, 0, 1)),
    ED25519,
    name(host),
    sequence(der(0x17, Buffer.from('250101000000Z')), der(0x18, Buffer.from('20991231000000Z'))),
    name(host),
    publicKey.export({ format: 'der', type: 'spki' }),
    der(0xa3, sequence(
      sequence(oid(0x55, 0x1d, 0x11), der(0x04, sequence(der(0x82, Buffer.from(host))))),
      sequence(oid(0x55, 0x1d, 0x13), der(0x04, sequence())),
    )),
  );
  const signature = crypto.sign(null, tbs, privateKey);
  const certificate = sequence(tbs, ED25519, der(0x03, Buffer.from([0]), signature));
  const lines = certificate.toString('base64').match(/.{1,64}/g).join('\n');
  return { cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`, key: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

export async function startHttpsServer(t, handler) {
  const { cert, key } = selfSignedCert();
  const server = https.createServer({ cert, key }, handler);
  const port = await listen(server);
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { port, ca: cert };
}

export function loopbackConnector(port) {
  const calls = [];
  const connect = (host, targetPort) => {
    calls.push(`${host}:${targetPort}`);
    return net.connect({ host: '127.0.0.1', port });
  };
  return { connect, calls };
}

export async function startSocksServer(t, { forwardPort, reply = 0 } = {}) {
  const requests = [];
  const sockets = new Set();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    let buffered = Buffer.alloc(0);
    let stage = 'greeting';
    client.on('data', function onData(chunk) {
      buffered = Buffer.concat([buffered, chunk]);
      if (stage === 'greeting') {
        if (buffered.length < 2 || buffered.length < 2 + buffered[1]) return;
        requests.push({ greeting: [...buffered.subarray(0, 2 + buffered[1])] });
        buffered = buffered.subarray(2 + buffered[1]);
        stage = 'request';
        client.write(Buffer.from([5, 0]));
      }
      if (stage === 'request') {
        if (buffered.length < 5 || buffered.length < 7 + buffered[4]) return;
        const length = buffered[4];
        const request = {
          version: buffered[0],
          command: buffered[1],
          atyp: buffered[3],
          host: buffered.subarray(5, 5 + length).toString('utf8'),
          port: buffered.readUInt16BE(5 + length),
        };
        requests.at(-1).request = request;
        client.off('data', onData);
        if (reply !== 0 || forwardPort === undefined) {
          client.end(Buffer.from([5, reply || 1, 0, 1, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const upstream = net.connect({ host: '127.0.0.1', port: forwardPort }, () => {
          client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          client.pipe(upstream);
          upstream.pipe(client);
        });
        sockets.add(upstream);
        upstream.on('close', () => sockets.delete(upstream));
        upstream.on('error', () => client.destroy());
      }
    });
  });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }));
  return { proxy: `127.0.0.1:${port}`, port, requests };
}
