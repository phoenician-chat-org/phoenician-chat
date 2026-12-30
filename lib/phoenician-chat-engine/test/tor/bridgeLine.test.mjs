import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPastedBridges, MAX_BRIDGE_LINE_CHARS, MAX_PASTED_BRIDGES, parseBridgeLines, PASTED_BRIDGE_KINDS,
} from '../../src/tor/bridgeLine.js';

const FINGERPRINT = '0123456789ABCDEF0123456789ABCDEF01234567';
const EXAMPLES = Object.freeze({
  obfs4: `obfs4 192.0.2.10:443 ${FINGERPRINT} cert=c2VjcmV0LWNlcnQtdmFsdWU iat-mode=0`,
  webtunnel: `webtunnel [2001:db8::5]:443 ${FINGERPRINT} url=https://bridge.example.invalid/secret-path ver=0.0.1`,
  snowflake: `snowflake 192.0.2.3:80 ${FINGERPRINT} fingerprint=${FINGERPRINT} url=https://snowflake.example.invalid/ fronts=a.example.invalid,b.example.invalid ice=stun:stun.example.invalid:3478 utls-imitate=hellorandomizedalpn`,
});

test('the pasted kinds and limits are the planned ones', () => {
  assert.deepEqual([...PASTED_BRIDGE_KINDS], ['obfs4', 'webtunnel', 'snowflake']);
  assert.equal(MAX_PASTED_BRIDGES, 4);
  assert.equal(MAX_BRIDGE_LINE_CHARS, 2048);
});

test('each kind\'s example line parses to its kind and the same line', () => {
  for (const kind of PASTED_BRIDGE_KINDS) {
    assert.deepEqual(parseBridgeLines(EXAMPLES[kind]), [{ kind, line: EXAMPLES[kind] }], kind);
  }
});

test('a line without a fingerprint or arguments parses', () => {
  assert.deepEqual(parseBridgeLines('obfs4 192.0.2.10:443'), [{ kind: 'obfs4', line: 'obfs4 192.0.2.10:443' }]);
});

test('a leading Bridge is dropped, blank lines are skipped, and spaces are normalised', () => {
  const text = `\n  Bridge ${EXAMPLES.obfs4}  \r\n\r\n   \nbridge   ${EXAMPLES.webtunnel.replaceAll(' ', '  ')}\n`;
  assert.deepEqual(parseBridgeLines(text), [
    { kind: 'obfs4', line: EXAMPLES.obfs4 },
    { kind: 'webtunnel', line: EXAMPLES.webtunnel },
  ]);
});

test('up to four lines are accepted, and the result cannot be changed', () => {
  const four = [EXAMPLES.obfs4, EXAMPLES.webtunnel, EXAMPLES.snowflake, 'obfs4 192.0.2.11:9001'].join('\n');
  const parsed = parseBridgeLines(four);
  assert.equal(parsed.length, 4);
  assert.ok(Object.isFrozen(parsed));
  assert.ok(parsed.every(Object.isFrozen));
});

test('a line of exactly the limit parses', () => {
  const head = `obfs4 192.0.2.10:443 ${FINGERPRINT} cert=`;
  const line = head + 'a'.repeat(MAX_BRIDGE_LINE_CHARS - head.length);
  assert.equal(parseBridgeLines(line)[0].line.length, MAX_BRIDGE_LINE_CHARS);
});

test('anything that is not a bridge line of the allowed kinds is refused', () => {
  const head = `obfs4 192.0.2.10:443 ${FINGERPRINT} cert=`;
  const refused = {
    'empty text': '',
    'only blank lines': '\n  \n\r\n',
    'not text': 42,
    'an unknown kind': 'meek 192.0.2.10:443',
    'a kind in other case': 'OBFS4 192.0.2.10:443',
    'a torrc directive': '%include /etc/passwd',
    'a second option on its own line': `${EXAMPLES.obfs4}\nControlPort 9051`,
    'five lines': Array(MAX_PASTED_BRIDGES + 1).fill(EXAMPLES.obfs4).join('\n'),
    'a line one over the limit': head + 'a'.repeat(MAX_BRIDGE_LINE_CHARS - head.length + 1),
    'a 100 KB paste': `obfs4 192.0.2.10:443 cert=${'a'.repeat(100_000)}`,
    'a control character': `${EXAMPLES.obfs4}\u0007`,
    'a NUL': `obfs4 192.0.2.10:443\0 cert=x`,
    'a lone carriage return': `obfs4 192.0.2.10:443\rControlPort 9051`,
    'a tab': `obfs4\t192.0.2.10:443`,
    'a non-ASCII look-alike space': `obfs4 192.0.2.10:443`,
    'a non-ASCII letter': `obfs4 192.0.2.10:443 cert=café`,
    'no address token': 'obfs4',
    'no address, only a fingerprint': `obfs4 ${FINGERPRINT}`,
    'a host name for an address': 'obfs4 bridge.example.invalid:443',
    'an IPv4 octet over 255': 'obfs4 192.0.2.256:443',
    'an IPv4 octet with a leading zero': 'obfs4 192.0.2.010:443',
    'an unbracketed IPv6 address': 'webtunnel 2001:db8::5:443',
    'a bracketed non-address': 'webtunnel [nothing]:443',
    'port zero': 'obfs4 192.0.2.10:0',
    'a port over 65535': 'obfs4 192.0.2.10:65536',
    'no port': 'obfs4 192.0.2.10',
    'a short fingerprint': 'obfs4 192.0.2.10:443 0123456789ABCDEF cert=x',
    'a bare word after the address': 'obfs4 192.0.2.10:443 hello',
    'a fingerprint after an argument': `obfs4 192.0.2.10:443 cert=x ${FINGERPRINT}`,
    'an argument with an empty key': 'obfs4 192.0.2.10:443 =x',
    'an argument key with other characters': 'obfs4 192.0.2.10:443 ce_rt=x',
    'Bridge alone': 'Bridge',
  };
  for (const [what, text] of Object.entries(refused)) {
    assert.throws(() => parseBridgeLines(text), TypeError, what);
  }
});

test('a refusal does not repeat the text it was given', () => {
  const secret = 'cert=never-repeat-this-value';
  try {
    parseBridgeLines(`meek 192.0.2.10:443 ${secret}`);
    assert.fail('expected a refusal');
  } catch (err) {
    assert.equal(String(err.message).includes('never-repeat'), false);
  }
});

test('the holder starts empty and holds what set parsed', () => {
  const held = createPastedBridges();
  assert.deepEqual(held.lines(), []);
  assert.deepEqual(held.view(), { count: 0, kinds: [] });
  held.set(`${EXAMPLES.webtunnel}\n${EXAMPLES.obfs4}\n${EXAMPLES.webtunnel}`);
  assert.deepEqual(held.lines().map(({ kind }) => kind), ['webtunnel', 'obfs4', 'webtunnel']);
  assert.ok(Object.isFrozen(held.lines()));
});

test('set replaces what was held, and clear empties it', () => {
  const held = createPastedBridges();
  held.set(EXAMPLES.obfs4);
  held.set(EXAMPLES.snowflake);
  assert.deepEqual(held.lines(), [{ kind: 'snowflake', line: EXAMPLES.snowflake }]);
  held.clear();
  assert.deepEqual(held.lines(), []);
});

test('a refused set leaves the earlier lines held', () => {
  const held = createPastedBridges();
  held.set(EXAMPLES.obfs4);
  assert.throws(() => held.set('meek 192.0.2.10:443'), TypeError);
  assert.throws(() => held.set(''), TypeError);
  assert.deepEqual(held.lines(), [{ kind: 'obfs4', line: EXAMPLES.obfs4 }]);
});

test('the view has the count and the distinct kinds, sorted, and no line text', () => {
  const held = createPastedBridges();
  held.set([EXAMPLES.webtunnel, EXAMPLES.obfs4, EXAMPLES.webtunnel].join('\n'));
  const view = held.view();
  assert.deepEqual(view, { count: 3, kinds: ['obfs4', 'webtunnel'] });
  assert.ok(Object.isFrozen(view));
  const shown = JSON.stringify(view);
  for (const token of ['192.0.2', '2001:db8', FINGERPRINT, 'cert=', 'url=', 'secret']) assert.equal(shown.includes(token), false, token);
});
