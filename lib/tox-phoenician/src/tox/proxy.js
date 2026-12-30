// Through a proxy: TCP relays only. UDP and hole punching would bypass it.

import net from 'node:net';

export const TOR_DEFAULT = '127.0.0.1:9050';

function proxySpec({ tor = false, proxy } = {}) {
  const proxyGiven = proxy !== undefined && proxy !== null && proxy !== false;
  if (tor && proxyGiven) throw new Error('--tor and --proxy cannot be used together. Pick one.');
  if (tor) return { mode: 'tor', spec: TOR_DEFAULT };
  if (!proxyGiven) return { mode: 'direct', spec: null };
  const spec = typeof proxy === 'string' ? proxy.trim() : '';
  if (!spec) throw new Error('--proxy is empty. It takes IP:PORT (a SOCKS5 proxy).');
  return { mode: 'proxy', spec };
}

export function networkMode(flags = {}) {
  proxyOptions(flags);
  const { mode, spec } = proxySpec(flags);
  return { mode, proxy: spec };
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

function ipLiteral(host) {
  if (host.toLowerCase() === 'localhost') return '127.0.0.1';
  if (net.isIP(host) === 0) {
    throw new Error(`--proxy takes IP:PORT, not a host name ("${host}"), so nothing is looked up outside the proxy.`);
  }
  return host;
}

export function proxyOptions(flags = {}) {
  const { spec } = proxySpec(flags);
  if (!spec) return {};
  const match = /^(.+):(\d{1,5})$/.exec(spec);
  const port = match ? Number(match[2]) : 0;
  if (!match || port < 1 || port > 65535) throw new Error('--proxy takes IP:PORT (a SOCKS5 proxy).');
  const host = ipLiteral(match[1].replace(/^\[(.*)\]$/, '$1'));
  return {
    udp: false, holePunching: false, proxyType: 'socks5', proxyHost: host, proxyPort: port,
  };
}
