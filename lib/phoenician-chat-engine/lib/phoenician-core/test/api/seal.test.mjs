import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { describe, test } from 'node:test';
import {
  commandMatches, createIdentity, loadIdentity, openSeal, PhoenicianError, readRecipient, readSeal, sealFor,
} from '../../js/api/seal.js';
import { PhoenicianError as ChatError } from '../../js/api/chat.js';
import { fromBase45, toBase45, utf8Bytes, utf8Text } from '../../js/lib/bytes.js';
import { QR_RECORD_PREFIX } from '../../js/lib/keyExchange.js';
import {
  decodeSealText, encodeSealText, MAX_SEAL_RECORD_BYTES, MAX_SEAL_SECRET_BYTES, parseSealRecipient, sealSecret, SEAL_PREFIX,
} from '../../js/lib/seal.js';
import { withCode } from '../helpers/api-people.mjs';

const fixture = (name) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url)));
const sealV1 = fixture('seal-v1.json');
const compat = fixture('compat-1.0.0.json');
const MAX_TEXT_CHARS = SEAL_PREFIX.length + 4 * Math.ceil(MAX_SEAL_RECORD_BYTES / 3);
const SECRET = utf8Bytes('hunter2');
const HOUR = 3_600_000;
const compactForm = ({ version, publicKey, privateKey, kemSeed }) => ({ version, publicKey, d: privateKey.d, kemSeed });

async function sealedTo(options, secret = SECRET) {
  const identity = await createIdentity();
  const recipient = await readRecipient(identity.recipient);
  return { identity, text: await sealFor(recipient, secret, { label: 'TOKEN', ...options }) };
}

async function opensFor(identity, text, command) {
  try {
    await openSeal(identity, text, { command });
    return true;
  } catch (error) {
    if (error.code !== 'WRONG_COMMAND') throw error;
    return false;
  }
}

describe('an identity', () => {
  test('gives a recipient text, and a secret sealed for it opens', async () => {
    const identity = await createIdentity();
    assert.equal(typeof identity.recipient, 'string');
    const recipient = await readRecipient(identity.recipient);
    assert.equal(recipient.text, identity.recipient);
    assert.match(recipient.fingerprint, /^[0-9a-f]+$/);
    assert.equal(recipient.outdated, false);
    const text = await sealFor(recipient, SECRET, { label: 'TOKEN', command: ['node', 'x.js'] });
    const opened = await openSeal(identity, text, { command: ['node', 'x.js'] });
    assert.deepEqual(opened, { label: 'TOKEN', kind: 'value', command: ['node', 'x.js'], expiresAt: null, secret: SECRET });
  });

  test('its secret record loads again and opens what the first one opened', async () => {
    const { identity, text } = await sealedTo({ anyCommand: true });
    const saved = identity.secretRecord();
    assert.ok(saved instanceof Promise);
    const record = await saved;
    record.version = 99;
    const again = await loadIdentity(await identity.secretRecord());
    assert.equal(again.recipient, identity.recipient);
    assert.deepEqual((await openSeal(again, text)).secret, SECRET);
  });

  test('holds no key where a program could print, copy or clone it', async () => {
    const identity = await createIdentity();
    const { privateKey, kemSeed } = await identity.secretRecord();
    const recipient = await readRecipient(identity.recipient);
    for (const value of [identity, recipient]) {
      for (const shown of [inspect(value, { depth: 9, showHidden: true }), JSON.stringify(value), JSON.stringify(structuredClone(value))]) {
        assert.ok(!shown.includes(privateKey.d) && !shown.includes(kemSeed), shown);
      }
    }
    assert.ok(Object.isFrozen(identity) && Object.isFrozen(recipient));
  });

  test('is the one error class of both entry files', () => {
    assert.equal(PhoenicianError, ChatError);
  });
});

describe('the command a secret is sealed for (Review Focus 5)', () => {
  test('a star in a command is a plain character', async () => {
    const { identity, text } = await sealedTo({ command: ['deploy', '*', '*-'] });
    assert.equal(await opensFor(identity, text, ['deploy', '*', '*-']), true);
    assert.equal(await opensFor(identity, text, ['deploy', 'production', '--force']), false);
    assert.equal(await opensFor(identity, text, ['deploy', 'production', '*-']), false);
  });

  test('a word that starts with a backslash is matched as it is', async () => {
    const { identity, text } = await sealedTo({ command: ['copy', '\\\\srv\\x', '\\*'] });
    assert.equal(await opensFor(identity, text, ['copy', '\\\\srv\\x', '\\*']), true);
    assert.equal(await opensFor(identity, text, ['copy', '\\srv\\x', '*']), false);
  });

  test('an empty word is sealed and matched as an empty word', async () => {
    const { identity, text } = await sealedTo({ command: ['echo', ''] });
    assert.equal(await opensFor(identity, text, ['echo', '']), true);
    assert.equal(await opensFor(identity, text, ['echo', 'x']), false);
    assert.equal(await opensFor(identity, text, ['echo']), false);
  });

  test('the command in a result is stored as a pattern that commandMatches takes', async () => {
    const words = ['deploy', '*', '\\x', 'y'];
    const { identity, text } = await sealedTo({ command: words });
    const opened = await openSeal(identity, text, { command: words });
    assert.deepEqual(opened.command, ['deploy', '\\*', '\\\\x', 'y']);
    assert.deepEqual((await readSeal(text)).command, opened.command);
    assert.equal(commandMatches(opened.command, words), true);
    assert.equal(commandMatches(opened.command, ['deploy', 'z', '\\x', 'y']), false);
  });

  test('commandPattern keeps the wildcards', async () => {
    const { identity, text } = await sealedTo({ commandPattern: ['deploy', '*', '*-'] });
    assert.equal(await opensFor(identity, text, ['deploy', 'production', '--force']), true);
    assert.equal(await opensFor(identity, text, ['deploy', '--production', '--force']), false);
    assert.deepEqual((await readSeal(text)).command, ['deploy', '*', '*-']);
  });

  test('anyCommand opens for any command or none, and says so', async () => {
    const { identity, text } = await sealedTo({ anyCommand: true });
    assert.equal((await openSeal(identity, text)).command, null);
    assert.deepEqual((await openSeal(identity, text, { command: ['anything'] })).secret, SECRET);
    assert.equal((await readSeal(text)).command, null);
  });

  test('exactly one of command, commandPattern and anyCommand is taken', async () => {
    const identity = await createIdentity();
    const recipient = await readRecipient(identity.recipient);
    const wrongChoices = [
      {}, { anyCommand: false }, { anyCommand: 'yes' }, { command: ['a'], commandPattern: ['a'] }, { command: ['a'], anyCommand: true },
      { commandPattern: ['a'], anyCommand: true }, { command: 'node x.js' }, { command: ['node', 7] }, { commandPattern: [null] }, { command: null },
    ];
    for (const choice of wrongChoices) {
      await assert.rejects(sealFor(recipient, SECRET, { label: 'TOKEN', ...choice }), withCode('BAD_ARGUMENT'), inspect(choice));
    }
    const opened = await openSeal(identity, await sealFor(recipient, SECRET, { label: 'TOKEN', command: ['a'], anyCommand: false }), { command: ['a'] });
    assert.deepEqual(opened.command, ['a']);
  });
});

describe('time limits and kinds', () => {
  test('a time limit is kept to the second, and one in the past is refused', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 27, 9) });
    const expiresAt = Date.now() + HOUR + 999;
    const { identity, text } = await sealedTo({ anyCommand: true, expiresAt });
    assert.equal((await openSeal(identity, text)).expiresAt, Date.now() + HOUR);
    assert.equal((await readSeal(text)).expiresAt, Date.now() + HOUR);
    t.mock.timers.setTime(Date.now() + HOUR + 1000);
    await assert.rejects(openSeal(identity, text), withCode('EXPIRED'));
    const recipient = await readRecipient(identity.recipient);
    for (const wrong of [Date.now(), Date.now() - 1, 0, -1, Number.NaN, Infinity, '2030-01-01', 2 ** 32 * 1000]) {
      await assert.rejects(sealFor(recipient, SECRET, { label: 'TOKEN', anyCommand: true, expiresAt: wrong }), withCode('BAD_ARGUMENT'), String(wrong));
    }
  });

  test('a file is sealed as a file; a file key or another kind is refused', async () => {
    const { identity, text } = await sealedTo({ anyCommand: true, kind: 'file' });
    assert.equal((await openSeal(identity, text)).kind, 'file');
    const recipient = await readRecipient(identity.recipient);
    for (const kind of ['file-key', 'env', 1, null]) {
      await assert.rejects(sealFor(recipient, new Uint8Array(32), { label: 'TOKEN', anyCommand: true, kind }), withCode('BAD_ARGUMENT'));
    }
  });

  test('readSeal tells the recipient without opening anything', async () => {
    const identity = await createIdentity();
    const recipient = await readRecipient(identity.recipient);
    const first = await readSeal(await sealFor(recipient, SECRET, { label: 'A', anyCommand: true }));
    const second = await readSeal(await sealFor(recipient, SECRET, { label: 'B', command: ['x'] }));
    const other = await readSeal((await sealedTo({ anyCommand: true })).text);
    assert.deepEqual(Object.keys(first).sort(), ['command', 'expiresAt', 'kind', 'label', 'recipientId']);
    assert.equal(first.recipientId, second.recipientId);
    assert.notEqual(first.recipientId, other.recipientId);
    assert.deepEqual({ ...second, recipientId: null }, { label: 'B', kind: 'value', command: ['x'], expiresAt: null, recipientId: null });
  });

  test('the sealing leaves the caller\'s secret as it was', async () => {
    const secret = utf8Bytes('do not touch');
    await sealedTo({ anyCommand: true }, secret);
    assert.equal(utf8Text(secret), 'do not touch');
  });
});

describe('the longest sealed text', () => {
  test('opens, and the text limit is exactly its length', async () => {
    const label = `L${'A'.repeat(63)}`;
    const command = ['a'.repeat(4092)];
    const secret = new Uint8Array(MAX_SEAL_SECRET_BYTES).fill(7);
    const identity = await createIdentity();
    const text = await sealFor(await readRecipient(identity.recipient), secret, { label, command, expiresAt: Date.now() + HOUR });
    assert.equal(decodeSealText(text).length, MAX_SEAL_RECORD_BYTES);
    assert.equal(text.length, MAX_TEXT_CHARS);
    assert.deepEqual((await openSeal(identity, text, { command })).secret, secret);
    assert.equal((await readSeal(text)).label, label);
    const tooLong = `${text}AAAA`;
    await assert.rejects(openSeal(identity, tooLong, { command }), withCode('TOO_LARGE'));
    await assert.rejects(readSeal(tooLong), withCode('TOO_LARGE'));
  });
});

describe('data written before', () => {
  test('a version 1 secret opens with its version 1 identity', async () => {
    const identity = await loadIdentity(sealV1.identity);
    const opened = await openSeal(identity, sealV1.sealText, { command: sealV1.argv });
    assert.equal(utf8Text(opened.secret), sealV1.secret);
    await assert.rejects(openSeal(identity, sealV1.sealText, { command: ['phoenician-release'] }), withCode('WRONG_COMMAND'));
    assert.equal((await readRecipient(identity.recipient)).outdated, true);
  });

  test('a secret sealed by 1.0.0 opens', async () => {
    const identity = await loadIdentity(compat.identity);
    const opened = await openSeal(identity, compat.seal.text, { command: compat.seal.command });
    assert.equal(utf8Text(opened.secret), compat.seal.secret);
    assert.equal(opened.label, compat.seal.label);
    assert.deepEqual(opened.command, compat.seal.command);
  });

  test('the CLI\'s compact identity with an earlier identity inside loads and opens both versions', async () => {
    const current = await (await createIdentity()).secretRecord();
    const saved = { ...compactForm(current), priorIdentity: compactForm(sealV1.identity) };
    const identity = await loadIdentity(saved);
    assert.equal(utf8Text((await openSeal(identity, sealV1.sealText, { command: sealV1.argv })).secret), sealV1.secret);
    const text = await sealFor(await readRecipient(identity.recipient), SECRET, { label: 'TOKEN', anyCommand: true });
    assert.deepEqual((await openSeal(identity, text)).secret, SECRET);
    assert.deepEqual(await identity.secretRecord(), { ...current, priorIdentity: sealV1.identity });
  });
});

describe('every code of the seal file is reached', () => {
  test('loadIdentity', async () => {
    const current = await (await createIdentity()).secretRecord();
    const badRecords = [
      null, 'x', {}, { ...current, version: 0 }, { ...current, version: '2' }, { ...current, publicKey: sealV1.identity.publicKey },
      { ...current, kemSeed: 'AAAA' }, { ...current, kemSeed: `${current.kemSeed} ` }, { ...current, privateKey: { ...current.privateKey, d: 'AAAA' } },
      { ...current, privateKey: undefined }, { ...current, priorIdentity: current }, { ...current, priorIdentity: null },
      { ...sealV1.identity, priorIdentity: sealV1.identity }, { ...current, priorIdentity: { ...sealV1.identity, kemSeed: '' } },
    ];
    for (const record of badRecords) await assert.rejects(loadIdentity(record), withCode('BAD_RECORD'), inspect(record, { depth: 0 }));
    await assert.rejects(loadIdentity({ ...current, version: 3 }), withCode('NEWER_VERSION'));
  });

  test('readRecipient', async () => {
    const identity = await createIdentity();
    const { fingerprint } = await readRecipient(identity.recipient);
    const spaced = fingerprint.toUpperCase().replace(/(.{4})/g, '$1 ');
    assert.equal((await readRecipient(` ${identity.recipient}\n`, { expectedFingerprint: spaced })).fingerprint, fingerprint);
    const recordBytes = fromBase45(identity.recipient.slice(QR_RECORD_PREFIX.length));
    const textOf = (bytes) => QR_RECORD_PREFIX + toBase45(bytes);
    const offCurve = recordBytes.slice();
    offCurve[3 + 96] ^= 1;
    const newer = recordBytes.slice();
    newer[0] += 1;
    for (const wrong of [[7], [identity.recipient, null], [identity.recipient, { expectedFingerprint: 7 }]]) {
      await assert.rejects(readRecipient(...wrong), withCode('BAD_ARGUMENT'));
    }
    await assert.rejects(readRecipient('hello'), withCode('NOT_PARSEABLE'));
    await assert.rejects(readRecipient(textOf(recordBytes.slice(0, -1))), withCode('NOT_PARSEABLE'));
    await assert.rejects(readRecipient(textOf(offCurve)), withCode('INVALID_KEY'));
    await assert.rejects(readRecipient(textOf(newer)), withCode('NEWER_VERSION'));
    await assert.rejects(readRecipient(identity.recipient, { expectedFingerprint: '00'.repeat(16) }), withCode('WRONG_FINGERPRINT'));
  });

  test('sealFor', async (t) => {
    const identity = await createIdentity();
    const recipient = await readRecipient(identity.recipient);
    const seal = (options, secret = SECRET, to = recipient) => sealFor(to, secret, { label: 'TOKEN', anyCommand: true, ...options });
    for (const wrong of [[{ recipient: identity.recipient }], [recipient, 'hunter2'], [recipient, SECRET, null]]) {
      const [to, secret = SECRET, options = { label: 'TOKEN', anyCommand: true }] = wrong;
      await assert.rejects(sealFor(to, secret, options), withCode('BAD_ARGUMENT'));
    }
    await assert.rejects(seal({ label: 'token' }), withCode('BAD_LABEL'));
    await assert.rejects(seal({ label: undefined }), withCode('BAD_LABEL'));
    await assert.rejects(seal({ anyCommand: undefined, command: [] }), withCode('BAD_COMMAND'));
    await assert.rejects(seal({ anyCommand: undefined, commandPattern: ['x'.repeat(4093)] }), withCode('BAD_COMMAND'));
    await assert.rejects(seal({}, new Uint8Array(0)), withCode('EMPTY_SECRET'));
    await assert.rejects(seal({}, new Uint8Array(MAX_SEAL_SECRET_BYTES + 1)), withCode('TOO_LARGE'));
    const outdated = await readRecipient((await loadIdentity(sealV1.identity)).recipient);
    await assert.rejects(seal({}, SECRET, outdated), withCode('OLDER_VERSION'));
    t.mock.method(crypto.subtle, 'importKey', async () => { throw new DOMException('not a point', 'DataError'); });
    await assert.rejects(seal({}), withCode('INVALID_KEY'));
  });

  test('openSeal and readSeal', async () => {
    const { identity, text } = await sealedTo({ command: ['node', 'x.js'] });
    const record = decodeSealText(text);
    const changed = record.slice();
    changed[changed.length - 1] ^= 1;
    const cut = encodeSealText(record.slice(0, 20));
    const expired = encodeSealText(await sealSecret({
      offer: parseSealRecipient(identity.recipient), secret: SECRET, label: 'OLD', scope: 1, notAfter: 1,
    }));
    const tooLarge = `${SEAL_PREFIX}${'A'.repeat(MAX_TEXT_CHARS)}`;
    const command = ['node', 'x.js'];

    for (const wrong of [[{}, text], [identity, text, { command: 'node x.js' }], [identity, text, null], [identity.recipient, text]]) {
      await assert.rejects(openSeal(...wrong), withCode('BAD_ARGUMENT'));
    }
    await assert.rejects(openSeal(identity, 'hello', { command }), withCode('NOT_PARSEABLE'));
    await assert.rejects(openSeal(identity, 'PHS2:AAAA', { command }), withCode('NEWER_VERSION'));
    await assert.rejects(openSeal(identity, tooLarge, { command }), withCode('TOO_LARGE'));
    await assert.rejects(openSeal(await createIdentity(), text, { command }), withCode('WRONG_RECIPIENT'));
    await assert.rejects(openSeal(identity, expired), withCode('EXPIRED'));
    await assert.rejects(openSeal(identity, text, { command: ['node', 'y.js'] }), withCode('WRONG_COMMAND'));
    await assert.rejects(openSeal(identity, text), withCode('WRONG_COMMAND'));
    await assert.rejects(openSeal(identity, encodeSealText(changed), { command }), withCode('CORRUPT'));

    await assert.rejects(readSeal('hello'), withCode('NOT_PARSEABLE'));
    await assert.rejects(readSeal(7), withCode('NOT_PARSEABLE'));
    await assert.rejects(readSeal('PHS2:AAAA'), withCode('NEWER_VERSION'));
    await assert.rejects(readSeal(tooLarge), withCode('TOO_LARGE'));
    await assert.rejects(readSeal(cut), withCode('CORRUPT'));
    assert.equal((await readSeal(encodeSealText(changed))).label, 'TOKEN');
  });

  test('commandMatches answers at once and never throws', () => {
    assert.equal(commandMatches(['git', '*'], ['git', 'push']), true);
    assert.equal(commandMatches(['git', '*'], ['git', '--force']), false);
    for (const [pattern, command] of [[null, ['x']], [['x'], 'x'], [[1], [1]], [['x'], ['x', 'y']]]) {
      assert.equal(commandMatches(pattern, command), false);
    }
  });
});
