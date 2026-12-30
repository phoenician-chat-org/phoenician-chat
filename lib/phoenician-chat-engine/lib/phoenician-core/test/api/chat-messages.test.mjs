import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { loadContact } from '../../js/api/chat.js';
import { decodeMessageWire, encodeMessageWire } from '../../js/core/message.js';
import { fromBase64 } from '../../js/lib/bytes.js';
import { buildPayload, MAX_MESSAGE_BYTES, MAX_WIRE_BYTES } from '../../js/lib/envelope.js';
import {
  clockAt, DAY, disk, halfDonePair, HOUR, load, MINUTE, pair, person, sendKeys, START, withCode,
} from '../helpers/api-people.mjs';
import { sealRawPayload } from '../helpers/seal-raw.mjs';

const LIFETIMES = [null, '1h', '1d', '1w'];
const LIFETIME_MS = { '1h': HOUR, '1d': DAY, '1w': 7 * DAY };
const MESSAGE_KEYS = ['expiresAt', 'id', 'lifetime', 'repeated', 'sentAt', 'text', 'type', 'warnings'];
const clockFor = (t, now = START) => {
  clockAt(t, now);
  return t.mock.timers;
};
const inWholeSeconds = (ms) => Math.floor(ms / 1000) * 1000;

function failingAt(store, failingCalls) {
  let calls = 0;
  const save = store.save;
  store.save = async (record, extra) => {
    calls += 1;
    if (failingCalls.includes(calls)) throw new Error('disk full');
    return save(record, extra);
  };
  return store;
}

describe('sealing and opening', () => {
  test('a text sealed at every lifetime opens on the other side, both ways', async (t) => {
    clockAt(t);
    const [a, b] = await pair();
    for (const [from, to] of [[a, b], [b, a]]) {
      for (const lifetime of LIFETIMES) {
        const sealed = await from.contact.seal(`hello ${lifetime}`, { lifetime });
        assert.deepEqual(Object.keys(sealed).sort(), ['bytes', 'expiresAt', 'id']);
        assert.ok(sealed.bytes instanceof Uint8Array);
        assert.equal(sealed.expiresAt, lifetime === null ? null : inWholeSeconds(START) + LIFETIME_MS[lifetime]);
        const opened = await to.contact.open(sealed.bytes);
        assert.deepEqual(Object.keys(opened).sort(), MESSAGE_KEYS);
        assert.deepEqual(opened, {
          repeated: false, type: 'text', id: sealed.id, text: `hello ${lifetime}`, lifetime, expiresAt: sealed.expiresAt, sentAt: inWholeSeconds(START), warnings: [],
        });
        assert.ok(Object.isFrozen(opened) && Object.isFrozen(opened.warnings));
      }
    }
  });

  test('seal leaves out the lifetime option and takes none', async () => {
    const [a, b] = await pair();
    assert.equal((await b.contact.open((await a.contact.seal('no options')).bytes)).lifetime, null);
    assert.equal((await b.contact.open((await a.contact.seal('null', { lifetime: null })).bytes)).expiresAt, null);
  });

  test('the bytes are copied when open is called', async () => {
    const [a, b] = await pair();
    const { bytes } = await a.contact.seal('copied');
    const opening = b.contact.open(bytes);
    bytes.fill(0);
    assert.equal((await opening).text, 'copied');
  });

  test('a message tells the peer is done with the exchange', async () => {
    const [a, b] = await halfDonePair();
    await sendKeys(b, a);
    assert.equal((await a.contact.info()).state, 'complete');
    await sendKeys(a, b);
    const owed = { ...a.store.record(), peerConfirmed: false };
    const { contact, store } = await load(owed);
    assert.equal((await contact.info()).handshakeOwed, true);
    await contact.open((await b.contact.seal('done')).bytes);
    assert.equal((await contact.info()).handshakeOwed, false);
    assert.equal(store.record().peerConfirmed, true);
  });
});

describe('a message opened again', () => {
  test('gives repeated and its id, no text, and saves nothing', async (t) => {
    clockAt(t);
    const [a, b] = await pair();
    const { bytes, id } = await a.contact.seal('once');
    await b.contact.open(bytes);
    const saves = b.store.saves.length;
    const again = await b.contact.open(bytes);
    assert.deepEqual(again, { repeated: true, id });
    assert.ok(Object.isFrozen(again));
    assert.equal(b.store.saves.length, saves);
    const { contact } = await load(b.store.record());
    assert.deepEqual(await contact.open(bytes), { repeated: true, id });
  });

  test('is still a repeat after the old seven-day window, until its key is dropped', async (t) => {
    const clock = clockFor(t);
    const [a, b] = await pair();
    const { bytes, id } = await a.contact.seal('kept a week');
    await b.contact.open(bytes);
    clock.setTime(START + 7 * DAY + 14 * HOUR);
    await b.contact.open((await a.contact.seal('later')).bytes);
    assert.ok(b.store.record().replayCache.some((entry) => entry.key === id));
    assert.deepEqual(await b.contact.open(bytes), { repeated: true, id });
    clock.setTime(START + 9 * DAY);
    await assert.rejects(b.contact.open(bytes), withCode('UNREADABLE'));
    await b.contact.open((await a.contact.seal('after the window')).bytes);
    assert.ok(!b.store.record().replayCache.some((entry) => entry.key === id));
  });

  test('is still a repeat after the clock was set ahead and back', async (t) => {
    const clock = clockFor(t);
    const [a, b] = await pair();
    const { bytes, id } = await a.contact.seal('before the jump');
    await b.contact.open(bytes);
    clock.setTime(START + 7 * DAY + 14 * HOUR);
    await b.contact.open((await a.contact.seal('while ahead')).bytes);
    clock.setTime(START + HOUR);
    assert.deepEqual(await b.contact.open(bytes), { repeated: true, id });
    clock.setTime(START + 40 * DAY);
    const saves = b.store.saves.length;
    await assert.rejects(b.contact.open(bytes), withCode('CLOCK_JUMPED'));
    await assert.rejects(a.contact.seal('far ahead'), withCode('CLOCK_JUMPED'));
    assert.equal(b.store.saves.length, saves);
    clock.setTime(START + 2 * HOUR);
    assert.deepEqual(await b.contact.open(bytes), { repeated: true, id });
  });
});

describe('saving', () => {
  test('open saves the dropped keys first, then the record with the message, which save also gets', async (t) => {
    const clock = clockFor(t);
    const [a, b] = await pair();
    const { bytes } = await a.contact.seal('to keep', { lifetime: '1d' });
    const extras = [];
    const records = [];
    const watched = await loadContact(b.store.record(), {
      save: async (record, extra) => {
        records.push(record);
        extras.push(extra);
      },
    });
    assert.equal(records.length, 0);
    clock.setTime(START + 11 * MINUTE);
    const opened = await watched.open(bytes);
    assert.equal(records.length, 2);
    assert.deepEqual(extras, [{}, { message: opened }]);
    assert.ok(!records[0].replayCache.some((entry) => entry.key === opened.id));
    assert.ok(records[1].replayCache.some((entry) => entry.key === opened.id));
  });

  test('a save that fails at either save of open gives nothing out and loses nothing', async (t) => {
    for (const failingCall of [1, 2]) {
      const clock = clockFor(t);
      const [a, b] = await pair();
      const { bytes, id } = await a.contact.seal('kept safe');
      const store = failingAt(disk(), [failingCall]);
      const contact = await loadContact(b.store.record(), { save: (record, extra) => store.save(record, extra) });
      clock.setTime(START + 11 * MINUTE);
      await assert.rejects(contact.open(bytes), withCode('SAVE_FAILED'), `save ${failingCall}`);
      assert.equal(store.saves.length, failingCall - 1);
      assert.ok(!(store.saves.at(-1) ?? '').includes(id));
      const opened = await contact.open(bytes);
      assert.deepEqual([opened.repeated, opened.text], [false, 'kept safe']);
      assert.deepEqual(await contact.open(bytes), { repeated: true, id });
      const { contact: reloaded } = await load(store.record());
      assert.deepEqual(await reloaded.open(bytes), { repeated: true, id });
      clock.reset();
    }
  });

  test('seal saves dropped keys before it seals, and a failed save gives no bytes', async (t) => {
    const clock = clockFor(t);
    const [a, b] = await pair();
    clock.setTime(START + 11 * MINUTE);
    a.store.failing = true;
    const saves = a.store.saves.length;
    await assert.rejects(a.contact.seal('not sent'), withCode('SAVE_FAILED'));
    a.store.failing = false;
    const { bytes } = await a.contact.seal('sent');
    assert.equal(a.store.saves.length, saves + 1);
    await a.contact.seal('same slot');
    assert.equal(a.store.saves.length, saves + 1);
    assert.equal((await b.contact.open(bytes)).text, 'sent');
  });
});

describe('warnings', () => {
  test('a message sent long ago, from the future, or with hidden characters is opened with a warning', async (t) => {
    const clock = clockFor(t);
    const [a, b] = await pair();
    const old = await a.contact.seal('a week old');
    clock.setTime(START + 2 * HOUR);
    const future = await a.contact.seal('from later');
    const hidden = await a.contact.seal('left\u202eright');
    clock.setTime(START + HOUR);
    assert.deepEqual((await b.contact.open(future.bytes)).warnings, ['sent-in-future']);
    const replaced = await b.contact.open(hidden.bytes);
    assert.deepEqual(replaced.warnings, ['sent-in-future', 'characters-replaced']);
    assert.ok(!replaced.text.includes('\u202e'));
    clock.setTime(START + 7 * DAY + 12 * HOUR);
    assert.deepEqual((await b.contact.open(old.bytes)).warnings, ['sent-long-ago']);
  });
});

describe('every code of seal and open is reached', () => {
  test('seal', async (t) => {
    const clock = clockFor(t);
    const [a] = await pair();
    for (const [text, options] of [[7], [''], ['x', null], ['x', { lifetime: '2h' }], ['x', { lifetime: 3600 }], ['x', { lifetime: 'toString' }]]) {
      await assert.rejects(a.contact.seal(text, options), withCode('BAD_ARGUMENT'), String(options?.lifetime));
    }
    assert.ok(await a.contact.seal('é'.repeat(MAX_MESSAGE_BYTES / 2)));
    await assert.rejects(a.contact.seal('é'.repeat(MAX_MESSAGE_BYTES / 2) + 'x'), withCode('TOO_LONG'));
    const [half] = await halfDonePair();
    await assert.rejects(half.contact.seal('too soon'), withCode('NOT_READY'));
    const [, d] = await pair();
    await sendKeys(await person(), d);
    await assert.rejects(d.contact.seal('wait'), withCode('KEY_CHANGE_PENDING'));
    clock.setTime(START - 3 * DAY);
    await assert.rejects(a.contact.seal('from the past'), withCode('CLOCK_BEHIND'));
    clock.setTime(START + 40 * DAY);
    await assert.rejects(a.contact.seal('far ahead'), withCode('CLOCK_JUMPED'));
  });

  test('open', async (t) => {
    const clock = clockFor(t);
    const [a, b] = await pair();
    const [stranger] = await pair();
    for (const wrong of ['bytes', [1, 2, 3], null, new ArrayBuffer(64)]) await assert.rejects(b.contact.open(wrong), withCode('BAD_ARGUMENT'));
    const [half] = await halfDonePair();
    await assert.rejects(half.contact.open((await a.contact.seal('x')).bytes), withCode('NOT_READY'));
    const sealed = await a.contact.seal('real');
    const changed = sealed.bytes.slice();
    changed[changed.length - 1] ^= 1;
    for (const unreadable of [new Uint8Array(0), new Uint8Array(40), changed, new Uint8Array(MAX_WIRE_BYTES + 1), (await stranger.contact.seal('other')).bytes]) {
      await assert.rejects(b.contact.open(unreadable), withCode('UNREADABLE'));
    }
    const newer = buildPayload('from a later release', Math.floor(START / 1000));
    newer[0] = 1;
    await assert.rejects(b.contact.open(await sealRawPayload(a.store.record(), newer, 'w', START)), withCode('UNSUPPORTED'));
    const hour = await a.contact.seal('an hour', { lifetime: '1h' });
    clock.setTime(START + 61 * MINUTE);
    await assert.rejects(b.contact.open(hour.bytes), withCode('EXPIRED'));
    clock.setTime(START + 40 * DAY);
    await assert.rejects(b.contact.open(sealed.bytes), withCode('CLOCK_JUMPED'));
  });
});

describe('older data and first messages', () => {
  const { contacts, messages, now } = JSON.parse(readFileSync(new URL('../fixtures/compat-1.0.0.json', import.meta.url)));

  test('messages written by 1.0.0 open, and the one seen then is a repeat', async (t) => {
    clockAt(t, now);
    const { contact } = await load(contacts.seen.record);
    const [seen, ...unseen] = messages.fromComplete;
    const repeat = await contact.open(fromBase64(seen.wire));
    assert.equal(repeat.repeated, true);
    for (const { text, wire, lifetime } of unseen) {
      const opened = await contact.open(fromBase64(wire));
      assert.deepEqual([opened.text, opened.lifetime], [text, { 3600: '1h', 86400: '1d', 604800: '1w' }[lifetime]]);
    }
  });

  test('what the API seals opens with 1.0.0\'s message functions, and the other way', async () => {
    const [a, b] = await pair();
    const { bytes } = await a.contact.seal('to core');
    assert.equal((await decodeMessageWire({ contact: b.store.record(), wire: bytes })).plaintext, 'to core');
    const { wire } = await encodeMessageWire({ contact: b.store.record(), message: 'from core' });
    assert.equal((await a.contact.open(wire)).text, 'from core');
  });

  for (const [name, gap] of [['11 minutes', 11 * MINUTE], ['61 minutes', 61 * MINUTE], ['16 hours', 16 * HOUR], ['6 days', 6 * DAY]]) {
    test(`first messages sealed ${name} before the peer completes open while their lifetime lasts`, async (t) => {
      const clock = clockFor(t, START + 13 * HOUR);
      const [a, b] = await halfDonePair();
      assert.equal((await sendKeys(b, a)).status, 'complete');
      const sealedAt = Date.now();
      const sealed = new Map();
      for (const lifetime of LIFETIMES) sealed.set(lifetime, await a.contact.seal(`first ${lifetime}`, { lifetime }));
      clock.setTime(sealedAt + gap);
      assert.equal((await sendKeys(a, b)).status, 'complete');
      for (const [lifetime, { bytes }] of sealed) {
        if (lifetime !== null && gap > LIFETIME_MS[lifetime]) {
          await assert.rejects(b.contact.open(bytes), (error) => ['EXPIRED', 'UNREADABLE'].includes(error.code), `${name} ${lifetime}`);
        } else {
          assert.equal((await b.contact.open(bytes)).text, `first ${lifetime}`, `${name} ${lifetime}`);
        }
      }
    });
  }
});
