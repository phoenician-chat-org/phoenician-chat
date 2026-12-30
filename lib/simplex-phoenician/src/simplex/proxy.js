import net from 'node:net';

export const TOR_DEFAULT = '127.0.0.1:9050';

const PROXY_SHAPE = 'It takes IP:PORT (a SOCKS5 proxy, e.g. 127.0.0.1:9050 or [::1]:9050).';

function proxySpec({ tor = false, proxy } = {}) {
  const proxyGiven = proxy !== undefined && proxy !== null && proxy !== false;
  if (tor && proxyGiven) throw new Error('--tor and --proxy cannot be used together. Pick one.');
  if (tor) return { mode: 'tor', spec: TOR_DEFAULT };
  if (!proxyGiven) return { mode: 'direct', spec: null };
  const spec = typeof proxy === 'string' ? proxy.trim() : '';
  if (!spec) throw new Error(`--proxy is empty. ${PROXY_SHAPE}`);
  return { mode: 'proxy', spec };
}

export function networkMode(flags = {}) {
  const { mode, spec } = proxySpec(flags);
  if (spec) proxyOptions(flags);
  return { mode, proxy: spec };
}

export function proxyOptions(flags = {}) {
  const { spec } = proxySpec(flags);
  if (!spec) return {};
  const match = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(spec);
  const host = match?.[1] ?? match?.[2];
  const port = match ? Number(match[3]) : 0;
  const family = match?.[1] ? 6 : 4;
  if (!match || net.isIP(host) !== family || port < 1 || port > 65535) {
    throw new Error(`--proxy is not a SOCKS5 address. ${PROXY_SHAPE}`);
  }
  return { proxyHost: host, proxyPort: port };
}

export function checkNetwork(network) {
  if (network === undefined || network === null) return null;
  if (typeof network !== 'object' || Array.isArray(network)) throw new TypeError('network must be an object');
  const keys = Object.keys(network);
  if (keys.length === 0) return null;
  const unknown = keys.filter((k) => k !== 'proxyHost' && k !== 'proxyPort');
  if (unknown.length > 0) throw new TypeError(`unknown network option: ${unknown.join(', ')}`);
  const { proxyHost, proxyPort } = network;
  if (typeof proxyHost !== 'string' || net.isIP(proxyHost) === 0
    || !Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
    throw new TypeError('network needs proxyHost (an IP address) and proxyPort (1-65535)');
  }
  return { proxyHost, proxyPort };
}

export function socksAddress({ proxyHost, proxyPort }) {
  return net.isIPv6(proxyHost) ? `[${proxyHost}]:${proxyPort}` : `${proxyHost}:${proxyPort}`;
}

// Only connects; sends nothing.
export function probeProxy(options, { timeoutMs = 1500 } = {}) {
  if (!options?.proxyHost) return Promise.resolve(true);
  return new Promise((resolve) => {
    const socket = net.connect({ host: options.proxyHost, port: options.proxyPort });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}
