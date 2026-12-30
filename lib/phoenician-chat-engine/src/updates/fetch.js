import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { socksConnect, tcpConnect } from './socks.js';

const DEFAULT_PORT = 443;

function targetOf(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) throw new TypeError('fetch: https only');
  const host = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
  return { host, port: parsed.port ? Number(parsed.port) : DEFAULT_PORT, path: `${parsed.pathname}${parsed.search}`, hostHeader: parsed.host };
}

function waitConnected(socket) {
  return new Promise((resolve, reject) => {
    if (!socket.connecting) return resolve(socket);
    socket.once('connect', () => { socket.off('error', reject); resolve(socket); });
    socket.once('error', reject);
  });
}

function tcpFor(route, target, timeoutMs, connect, hold) {
  if (route?.mode === 'tor') return socksConnect({ proxy: route.proxy, host: target.host, port: target.port, timeoutMs, connect });
  if (route?.mode === 'direct') return waitConnected(hold(connect(target.host, target.port)));
  throw new TypeError('fetch: unknown route');
}

function secure(socket, target, ca) {
  return new Promise((resolve, reject) => {
    const options = { socket, host: target.host, ...(net.isIP(target.host) ? {} : { servername: target.host }), ...(ca ? { ca } : {}) };
    const secured = tls.connect(options);
    secured.once('secureConnect', () => { secured.off('error', reject); resolve(secured); });
    secured.once('error', reject);
  });
}

function readCapped(secured, target, maxBytes, onProgress, idleMs) {
  return new Promise((resolve) => {
    const request = https.request({
      method: 'GET',
      path: target.path,
      headers: { Host: target.hostHeader, Accept: '*/*', 'Accept-Encoding': 'identity', Connection: 'close' },
      createConnection: () => secured,
    });
    let idle = null;
    const done = (value) => { clearTimeout(idle); request.destroy(); resolve(value); };
    const stillMoving = () => {
      if (!idleMs) return;
      clearTimeout(idle);
      idle = setTimeout(() => done(null), idleMs);
    };
    request.once('error', () => done(null));
    request.once('response', (response) => {
      const declared = Number(response.headers['content-length']);
      if (response.statusCode !== 200 || declared > maxBytes) return done(null);
      const chunks = [];
      let total = 0;
      stillMoving();
      response.on('data', (chunk) => {
        stillMoving();
        total += chunk.length;
        if (total > maxBytes) return done(null);
        chunks.push(chunk);
        onProgress?.(total, Number.isSafeInteger(declared) ? declared : maxBytes);
      });
      response.once('end', () => {
        clearTimeout(idle);
        if (!response.complete || total > maxBytes) return done(null);
        resolve(Buffer.concat(chunks, total));
      });
      response.once('aborted', () => done(null));
      response.once('error', () => done(null));
    });
    stillMoving();
    request.end();
  });
}

export async function fetchCapped(url, {
  route, maxBytes, timeoutMs, connect = tcpConnect, ca, signal, onProgress, idleMs,
} = {}) {
  if (signal?.aborted) return null;
  let socket = null;
  let timer = null;
  let onAbort = null;
  const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  const aborted = new Promise((resolve) => {
    onAbort = () => resolve(null);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  const attempt = (async () => {
    const target = targetOf(url);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new TypeError('fetch: bad maxBytes');
    socket = await tcpFor(route, target, timeoutMs, connect, (raw) => (socket = raw));
    socket = await secure(socket, target, ca);
    return readCapped(socket, target, maxBytes, onProgress, idleMs);
  })().catch(() => null);
  try {
    return await Promise.race([attempt, timedOut, aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    socket?.destroy();
  }
}
