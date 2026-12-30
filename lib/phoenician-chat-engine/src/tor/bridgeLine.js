import net from 'node:net';

export const PASTED_BRIDGE_KINDS = Object.freeze(['obfs4', 'webtunnel', 'snowflake']);
export const MAX_PASTED_BRIDGES = 4;
export const MAX_BRIDGE_LINE_CHARS = 2048;

const MAX_TEXT_CHARS = 4 * MAX_PASTED_BRIDGES * (MAX_BRIDGE_LINE_CHARS + 2);
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const IPV4_OCTET = /^(0|[1-9][0-9]{0,2})$/;
const PORT = /^[1-9][0-9]{0,4}$/;
const FINGERPRINT = /^[0-9A-Fa-f]{40}$/;
const ARGUMENT = /^[A-Za-z0-9-]+=[\x21-\x7e]*$/;
const NO_LINES = Object.freeze([]);

function refuse(what) {
  throw new TypeError(`not a bridge line: ${what}`);
}

function isPort(text) {
  return PORT.test(text) && Number(text) <= 65535;
}

function isIpv4(text) {
  const octets = text.split('.');
  return octets.length === 4 && octets.every((octet) => IPV4_OCTET.test(octet) && Number(octet) <= 255);
}

function isAddress(token) {
  const bracketed = /^\[([^\]]+)\]:([^:]+)$/.exec(token);
  if (bracketed) return net.isIPv6(bracketed[1]) && isPort(bracketed[2]);
  const plain = /^([0-9.]+):([^:]+)$/.exec(token);
  return plain !== null && isIpv4(plain[1]) && isPort(plain[2]);
}

function parseLine(raw) {
  if (raw.length > MAX_BRIDGE_LINE_CHARS) refuse('a line is too long');
  if (!PRINTABLE_ASCII.test(raw)) refuse('a line has a character other than printable ASCII');
  const tokens = raw.split(' ').filter((token) => token !== '');
  if (tokens[0]?.toLowerCase() === 'bridge') tokens.shift();
  const [kind, address, ...rest] = tokens;
  if (!PASTED_BRIDGE_KINDS.includes(kind)) refuse('the kind is not one of obfs4, webtunnel, snowflake');
  if (address === undefined || !isAddress(address)) refuse('the address is not an IP address and port');
  const fingerprint = rest.length > 0 && FINGERPRINT.test(rest[0]) ? [rest[0]] : [];
  const args = rest.slice(fingerprint.length);
  if (!args.every((token) => ARGUMENT.test(token))) refuse('a word after the address is not key=value');
  return Object.freeze({ kind, line: [kind, address, ...fingerprint, ...args].join(' ') });
}

export function parseBridgeLines(text) {
  if (typeof text !== 'string') refuse('not text');
  if (text.length > MAX_TEXT_CHARS) refuse('the text is too long');
  const lines = text.split(/\r?\n/)
    .map((line) => line.replace(/^ +| +$/g, ''))
    .filter((line) => line !== '');
  if (lines.length === 0) refuse('no line');
  if (lines.length > MAX_PASTED_BRIDGES) refuse(`more than ${MAX_PASTED_BRIDGES} lines`);
  return Object.freeze(lines.map(parseLine));
}

export function createPastedBridges() {
  let held = NO_LINES;
  return Object.freeze({
    set(text) {
      held = parseBridgeLines(text);
    },
    clear() {
      held = NO_LINES;
    },
    lines: () => held,
    view: () => Object.freeze({
      count: held.length,
      kinds: Object.freeze([...new Set(held.map(({ kind }) => kind))].sort()),
    }),
  });
}
