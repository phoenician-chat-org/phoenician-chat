import net from 'node:net';

const SOCKS_VERSION = 5;
const NO_AUTHENTICATION = 0;
const CONNECT = 1;
const ATYP_IPV4 = 1;
const ATYP_DOMAIN = 3;
const ATYP_IPV6 = 4;
const SUCCEEDED = 0;
const MAX_HOST_BYTES = 255;

export const tcpConnect = (host, port) => net.connect({ host, port });

export function parseProxy(proxy) {
  const match = typeof proxy === 'string' ? /^(?:\[([^\]]+)\]|([^:\[\]]+)):([0-9]{1,5})$/.exec(proxy) : null;
  const host = match ? match[1] ?? match[2] : null;
  const port = match ? Number(match[3]) : 0;
  if (!host || !net.isIP(host) || port < 1 || port > 65535) throw new TypeError('socks: the proxy must be an IP address and a port');
  return { host, port };
}

function connectRequest(host, port) {
  const name = Buffer.from(host, 'utf8');
  if (name.length < 1 || name.length > MAX_HOST_BYTES) throw new TypeError('socks: bad host name');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('socks: bad port');
  return Buffer.concat([
    Buffer.from([SOCKS_VERSION, CONNECT, 0, ATYP_DOMAIN, name.length]),
    name,
    Buffer.from([port >> 8, port & 0xff]),
  ]);
}

function replyLength(buffered) {
  if (buffered.length < 5) return null;
  const atyp = buffered[3];
  if (atyp === ATYP_IPV4) return 4 + 4 + 2;
  if (atyp === ATYP_IPV6) return 4 + 16 + 2;
  if (atyp === ATYP_DOMAIN) return 4 + 1 + buffered[4] + 2;
  return -1;
}

export function socksConnect({ proxy, host, port, timeoutMs, connect = tcpConnect }) {
  return new Promise((resolve, reject) => {
    let socket;
    let settled = false;
    let buffered = Buffer.alloc(0);
    let stage = 'greeting';
    let timer = null;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      reject(error instanceof Error ? error : new Error(`socks: ${error}`));
    };
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (stage === 'greeting') {
        if (buffered.length < 2) return;
        if (buffered[0] !== SOCKS_VERSION || buffered[1] !== NO_AUTHENTICATION) return fail('the proxy wants authentication');
        if (buffered.length > 2) return fail('unexpected bytes from the proxy');
        buffered = Buffer.alloc(0);
        stage = 'reply';
        socket.write(request);
        return;
      }
      if (buffered.length >= 2 && (buffered[0] !== SOCKS_VERSION || buffered[1] !== SUCCEEDED)) return fail('the proxy refused the connection');
      const length = replyLength(buffered);
      if (length === null || (length > 0 && buffered.length < length)) return;
      if (length < 0 || buffered[2] !== 0) return fail('bad reply from the proxy');
      if (buffered.length > length) return fail('unexpected bytes from the proxy');
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', fail);
      socket.off('close', onClose);
      socket.pause();
      resolve(socket);
    };
    const onClose = () => fail('the proxy closed the connection');
    let request;
    try {
      request = connectRequest(host, port);
      const target = parseProxy(proxy);
      timer = setTimeout(() => fail('timed out'), timeoutMs);
      socket = connect(target.host, target.port);
    } catch (error) {
      fail(error);
      return;
    }
    socket.on('data', onData);
    socket.on('error', fail);
    socket.on('close', onClose);
    const greet = () => socket.write(Buffer.from([SOCKS_VERSION, 1, NO_AUTHENTICATION]));
    if (socket.connecting) socket.once('connect', greet);
    else greet();
  });
}
