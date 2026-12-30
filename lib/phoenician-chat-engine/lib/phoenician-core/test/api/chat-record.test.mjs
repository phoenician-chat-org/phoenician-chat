import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { describe, test } from 'node:test';
import { createContact, loadContact } from '../../js/api/chat.js';
import { applyHandshakePayload, createContactRecord, shareHandshakePayload, upgradeLegacyContact } from '../../js/core/contact.js';
import { decodeMessageWire } from '../../js/core/message.js';
import { fromBase64, toBase64 } from '../../js/lib/bytes.js';
import { decodeHandshakePayload, encodeOfferRecord } from '../../js/lib/keyExchange.js';
import { createRing, tendRing } from '../../js/lib/ring.js';
import { fakeDeadlineKeys } from '../helpers/deadlineKeys.mjs';
import { pairContactsAt } from '../helpers/handshake.mjs';
import {
  assertRecordsCanTalk, clockAt, DAY, disk, halfDonePair, HOUR, load, MINUTE, offerTextOf, pair, person, replyTextOf, sendKeys, START, textOf,
  withCode, WRONG_TAG,
} from '../helpers/api-people.mjs';

test('createContact and loadContact refuse a missing or wrong save', async () => {
  const record = (await person()).store.record();
  for (const options of [undefined, null, {}, 'save', { save: 'disk' }]) {
    await assert.rejects(createContact(options), withCode('BAD_ARGUMENT'));
    await assert.rejects(loadContact(record, options), withCode('BAD_ARGUMENT'));
  }
});

test('what is not a contact record is refused', async () => {
  const record = (await person()).store.record();
  const { contact } = await load(record);
  const wrongRecords = [
    null, undefined, 'x', 7, [], {}, { id: 'x' }, structuredClone(contact), JSON.parse(JSON.stringify(contact)),
    { ...record, id: '' }, { ...record, format: '6' }, { ...record, format: 5.5 }, { ...record, format: undefined, myPublicKey: null }, { ...record, save() {} },
  ];
  for (const wrong of wrongRecords) await assert.rejects(load(wrong), withCode('BAD_RECORD'), inspect(wrong, { depth: 0 }));
});

test('records of newer and older formats are refused, not changed', async () => {
  const record = (await person()).store.record();
  const store = disk();
  await assert.rejects(loadContact({ ...record, format: 7 }, store), withCode('NEWER_VERSION'));
  await assert.rejects(loadContact({ ...record, format: 5 }, store), withCode('OLDER_VERSION'));
  const { format, ...withoutFormat } = record;
  assert.equal(format, 6);
  await assert.rejects(loadContact(withoutFormat, store), withCode('OLDER_VERSION'));
  assert.equal(store.saves.length, 0);
});

test('every damaged field is refused, in a finished and in a half-finished record', async () => {
  const [complete] = await pair();
  const [, offered] = await halfDonePair();
  const mayHoldAnything = new Set(['name', 'createdAt', 'pseudonym', 'needsIdentity', 'verified', 'peerConfirmed']);
  const damaged = [];
  for (const { store } of [complete, offered]) {
    const record = store.record();
    for (const [field, value] of Object.entries(record)) {
      if (mayHoldAnything.has(field)) continue;
      const wrongValues = value === null ? [{ wrong: true }] : [{ wrong: true }, null];
      for (const wrong of wrongValues) {
        await assert.rejects(load({ ...record, [field]: wrong }), withCode(field === 'pendingSeed' ? 'OTHER_DEVICE' : 'BAD_RECORD'), `${field}: ${inspect(wrong)}`);
        damaged.push(field);
      }
    }
  }
  assert.ok(damaged.length > 40);
});

test('a chain that was cut, or keys of someone else, are refused', async () => {
  const [a, b] = await pair();
  const record = a.store.record();
  const half = (await person()).store.record();
  const other = b.store.record();
  const { h } = record.fsReceive;
  const withHourChain = (changes) => ({ ...record, fsReceive: { ...record.fsReceive, h: { ...h, ...changes } } });
  const damagedRecords = [
    withHourChain({ held: toBase64(fromBase64(h.held).slice(32)) }), withHourChain({ held: '', first: h.epoch + 72 }), withHourChain({ epoch: 0 }),
    withHourChain({ chainKey: 'AA==' }), withHourChain({ periodKey: undefined }), { ...record, fsReceive: null },
    { ...record, theirPublicKey: null, theirKemKeyHash: null }, { ...record, myKemKeyHash: other.myKemKeyHash }, { ...record, myKemSeed: half.myKemSeed },
    { ...half, myPublicKey: other.myPublicKey }, { ...half, myKemSeed: (await person()).store.record().myKemSeed },
    { ...record, replacedPeerKeys: 'AAAA' }, { ...record, pendingTheirOffer: await replyTextOf(b) }, { ...record, replayCache: [{ key: 1, ts: 1 }] },
  ];
  for (const [at, damaged] of damagedRecords.entries()) await assert.rejects(load(damaged), withCode('BAD_RECORD'), `case ${at}`);
});

test('bad key data is a bad record, and a crypto fault is INTERNAL', async (t) => {
  const record = (await person()).store.record();
  const other = (await person()).store.record();
  const { x, d } = record.myPrivateKey;
  const badCoordinates = [other.myPublicKey.x, x.slice(4), `${x}AAAA`, '', '!!', 'A'.repeat(64), '_'.repeat(64), null, undefined, 5, {}, { toString: 1 }];
  const withPoint = (bad) => ({ ...record, myPublicKey: { ...record.myPublicKey, x: bad }, myPrivateKey: { ...record.myPrivateKey, x: bad } });
  const badSecrets = [other.myPrivateKey.d, d.slice(4), `${d}AAAA`, '', '!!', 'A'.repeat(64), '_'.repeat(64), null, undefined, 5, {}, { toString: 1 }];
  const damaged = [...badCoordinates.map(withPoint), ...badSecrets.map((bad) => ({ ...record, myPrivateKey: { ...record.myPrivateKey, d: bad } }))];
  for (const [at, wrong] of damaged.entries()) await assert.rejects(load(wrong), withCode('BAD_RECORD'), `case ${at}`);

  for (const method of ['importKey', 'digest']) {
    for (const fault of [new DOMException('broken', 'OperationError'), new Error('broken')]) {
      const broken = t.mock.method(crypto.subtle, method, async () => { throw fault; });
      await assert.rejects(load(record), withCode('INTERNAL'), method);
      broken.mock.restore();
    }
  }
  assert.equal((await (await load(record)).contact.info()).state, 'new');
});

test('a record without a replay cache loads, and unknown fields and the name are saved back', async () => {
  const [a] = await pair();
  const { replayCache, ...backup } = a.store.record();
  assert.deepEqual(replayCache, []);
  const { store, contact } = await load({ ...backup, name: 'Given by the app', routes: [{ tox: 1 }], later: 'field' });
  assert.equal(store.saves.length, 0);
  await contact.markVerified((await contact.safetyNumber()).digits);
  assert.deepEqual(store.record(), { ...backup, name: 'Given by the app', routes: [{ tox: 1 }], later: 'field', replayCache: [], verified: true });
});

test('a record that needs an identity gets new keys, saved before it is given out', async () => {
  const [a] = await pair();
  const upgraded = await upgradeLegacyContact({ ...a.store.record(), format: 5, pendingTheirOffer: '{"old":true}', keyChangeAccepted: true });
  const { store, contact } = await load(upgraded);
  assert.equal(store.saves.length, 1);
  const { state, keyChange, verified } = await contact.info();
  assert.deepEqual([state, keyChange, verified], ['new', null, false]);
  assert.equal((await contact.receiveHandshake(await textOf(await person()))).status, 'applied');
  const failing = disk();
  failing.failing = true;
  await assert.rejects(loadContact(upgraded, failing), withCode('SAVE_FAILED'));
});

test('records locked to a device are refused', async () => {
  const ring = createRing();
  const now = Date.now();
  tendRing(ring, Math.floor(now / 1000));
  const ringed = await pairContactsAt(now, 'A', 'B', { rings: [ring, ring] });

  async function completedUnder(keys) {
    const [a, b] = [await createContactRecord('B'), await createContactRecord('A')];
    Object.assign(b, (await applyHandshakePayload(b, await shareHandshakePayload(a))).patch);
    return { ...a, ...(await applyHandshakePayload(a, await shareHandshakePayload(b), { keys })).patch };
  }
  const deviceKeys = fakeDeadlineKeys({ nowSeconds: Math.floor(now / 1000) });
  deviceKeys.makeAround(Math.floor(now / 1000));
  const sealed = await completedUnder(deviceKeys.keys);
  deviceKeys.blockAll();
  const pendingSeed = await completedUnder(deviceKeys.keys);
  assert.ok(pendingSeed.pendingSeed);
  for (const record of [...ringed, sealed, pendingSeed]) await assert.rejects(load(record), withCode('OTHER_DEVICE'));
});

test('a waiting change stored as a binary record is the same change', async () => {
  const [a, b] = await pair();
  const { keyChange } = await sendKeys(await person(), a);
  const record = a.store.record();
  const { offer } = decodeHandshakePayload(record.pendingTheirOffer);
  const { contact } = await load({ ...record, pendingTheirOffer: toBase64(encodeOfferRecord(offer)) });
  assert.equal((await contact.info()).keyChange, keyChange);
  assert.deepEqual(await contact.answerKeyChange(keyChange, 'accept'), { reply: true });
  assert.equal((await b.contact.info()).state, 'complete');
});

describe('contacts written by 1.0.0', () => {
  const { contacts, messages, now, safetyNumber } = JSON.parse(readFileSync(new URL('../fixtures/compat-1.0.0.json', import.meta.url)));

  test('load without a save and keep their state', async (t) => {
    clockAt(t, now);
    for (const [kind, { record, state }] of Object.entries(contacts)) {
      const { store, contact } = await load(record);
      const info = await contact.info();
      const expected = { new: 'new', complete: 'complete' }[state] ?? 'in-progress';
      assert.deepEqual([info.state, info.verified, info.handshakeOwed, store.saves.length], [expected, kind === 'verified', true, 0], kind);
    }
    assert.equal((await (await load(contacts.complete.record)).contact.safetyNumber()).digits, safetyNumber);
  });

  test('finish a half-done exchange from a text and from parts', async (t) => {
    clockAt(t, now);
    for (const kind of ['new', 'offered', 'awaitingOffer', 'startedOver', 'keyChanged']) {
      const { record, next } = contacts[kind];
      assert.equal((await (await load(record)).contact.receiveHandshake(next.text)).status, 'complete', kind);
      const { contact } = await load(record);
      for (const part of next.parts) await contact.receiveHandshake(part);
      assert.equal((await contact.info()).state, 'complete', kind);
    }
  });

  test('confirm to each other, still talk, and open old messages', async (t) => {
    clockAt(t, now + MINUTE);
    const [a, b] = [await load(contacts.complete.record), await load(contacts.verified.record)];
    assert.equal((await sendKeys(a, b)).status, 'complete');
    assert.equal((await sendKeys(b, a)).status, 'complete');
    await assertRecordsCanTalk(a.store.record(), b.store.record());
    for (const { text, wire } of messages.fromComplete) {
      assert.equal((await decodeMessageWire({ contact: b.store.record(), wire: fromBase64(wire) })).plaintext, text);
    }
  });
});

describe('failing and overlapping calls', () => {
  test('a failed save changes nothing at every step, and the same call works after it', async (t) => {
    clockAt(t);
    const failing = disk();
    failing.failing = true;
    await assert.rejects(createContact(failing), withCode('SAVE_FAILED'));

    const [a, b] = [await person(), await person()];
    const step = async (who, call) => {
      const before = [await who.contact.info(), await textOf(who), who.store.saves.length];
      who.store.failing = true;
      await assert.rejects(call(), withCode('SAVE_FAILED'));
      who.store.failing = false;
      assert.deepEqual([await who.contact.info(), await textOf(who), who.store.saves.length], before);
      return call();
    };
    const receive = async (from, to) => {
      const text = await textOf(from);
      return step(to, () => to.contact.receiveHandshake(text));
    };
    await receive(a, b);
    await receive(b, a);
    await receive(a, b);
    await receive(b, a);
    const { digits } = await a.contact.safetyNumber();
    assert.equal(await step(b, () => b.contact.markVerified(digits)), true);
    t.mock.timers.setTime(START + 2 * HOUR);
    await step(b, () => b.contact.dropOldKeys());
    t.mock.timers.setTime(START + 40 * DAY);
    await step(b, () => b.contact.confirmClock());

    const { keyChange } = await receive(await person(), b);
    await step(b, () => b.contact.answerKeyChange(keyChange, 'reject'));
    const second = await receive(await person(), b);
    await step(b, () => b.contact.answerKeyChange(second.keyChange, 'accept'));
    assert.equal((await receive(await person(), b)).status, 'keys-keep-changing');
    await step(b, () => b.contact.replaceMyKeys());

    const other = await person();
    await sendKeys(b, other);
    await b.contact.receiveHandshake(await replyTextOf(other, { tag: WRONG_TAG }));
    assert.equal((await receive(other, b)).status, 'started-over');
  });

  test('a failed save after the last part keeps the joined text for that part', async () => {
    const [a, b] = [await person(), await person()];
    const parts = await a.contact.handshakeTexts({ maxChars: 700 });
    for (const part of parts.slice(0, -1)) await b.contact.receiveHandshake(part);
    b.store.failing = true;
    await assert.rejects(b.contact.receiveHandshake(parts.at(-1)), withCode('SAVE_FAILED'));
    b.store.failing = false;
    assert.equal((await b.contact.receiveHandshake(parts.at(-1))).status, 'applied');
  });

  test('overlapping calls run one at a time', async () => {
    const [a, b] = [await person(), await person()];
    const text = await textOf(a);
    const results = await Promise.all([1, 2, 3].map(() => b.contact.receiveHandshake(text)));
    assert.deepEqual(results.map(({ status }) => status), ['applied', 'unchanged', 'unchanged']);
    assert.equal(b.store.overlapped, false);
  });

  test('changing the record that save received does not reach the contact', async () => {
    const received = [];
    const contact = await createContact({ save: (record, extra) => { received.push(record); assert.deepEqual(extra, {}); } });
    const text = await textOf({ contact });
    received[0].myKemPublicKey = 'changed';
    received[0].myPublicKey.x = 'changed';
    assert.equal(await textOf({ contact }), text);
  });

  test('a closed contact finishes its calls, then refuses every call and saves nothing', async () => {
    const [a, b] = await pair();
    const text = await textOf(await person());
    const running = b.contact.receiveHandshake(text);
    await b.contact.close();
    const { keyChange } = await running;
    const saves = b.store.saves.length;
    const calls = {
      info: [], handshakeTexts: [], receiveHandshake: [await textOf(a)], answerKeyChange: [keyChange, 'accept'], replaceMyKeys: [],
      safetyNumber: [], markVerified: ['1'], dropOldKeys: [], confirmClock: [],
    };
    for (const [method, args] of Object.entries(calls)) await assert.rejects(b.contact[method](...args), withCode('CLOSED'), method);
    await b.contact.close();
    assert.equal(b.store.saves.length, saves);
  });

  test('an unexpected error is INTERNAL and leaves the contact as it was', async (t) => {
    const [a, b] = [await person(), await person()];
    const text = await textOf(a);
    const broken = t.mock.method(crypto.subtle, 'importKey', async () => { throw new Error(`broken: ${text}`); });
    const digest = t.mock.method(crypto.subtle, 'digest', async () => { throw new Error(`broken: ${text}`); });
    await assert.rejects(b.contact.receiveHandshake(text), withCode('INTERNAL'));
    await assert.rejects(createContact(disk()), withCode('INTERNAL'));
    broken.mock.restore();
    digest.mock.restore();
    assert.equal(b.store.saves.length, 1);
    assert.equal((await b.contact.receiveHandshake(text)).status, 'applied');
  });
});

describe('the clock', () => {
  test('dropOldKeys removes due keys and gives a time at most a day ahead', async (t) => {
    clockAt(t);
    const [, b] = await pair();
    assert.equal(await (await person()).contact.dropOldKeys(), null);
    const before = b.store.record().fsReceive.h.first;
    const saves = b.store.saves.length;
    const next = await b.contact.dropOldKeys();
    assert.ok(next > START && next <= START + DAY);
    assert.equal(b.store.saves.length, saves);
    t.mock.timers.setTime(next);
    assert.ok(await b.contact.dropOldKeys() > next);
    assert.ok(b.store.record().fsReceive.h.first > before);
    t.mock.timers.setTime(START - 20 * DAY);
    assert.equal(await b.contact.dropOldKeys(), Date.now() + DAY);
  });

  test('loading drops due keys with one save', async (t) => {
    clockAt(t);
    const [a] = await pair();
    t.mock.timers.setTime(START + DAY);
    const { store } = await load(a.store.record());
    assert.equal(store.saves.length, 1);
    assert.equal((await load(store.record())).store.saves.length, 0);
  });

  test('a clock a year ahead saves nothing, and the contact works again once it is right', async (t) => {
    clockAt(t);
    const [a, b] = await pair();
    const { digits } = await b.contact.safetyNumber();
    const { keyChange } = await sendKeys(await person(), a);
    const saves = a.store.saves.length;
    const peerText = await textOf(b);
    t.mock.timers.setTime(START + 365 * DAY);
    const reloaded = await load(a.store.record());
    for (const { contact } of [a, reloaded]) {
      const refused = [
        () => contact.receiveHandshake(peerText), () => contact.answerKeyChange(keyChange, 'reject'), () => contact.replaceMyKeys(),
        () => contact.markVerified(digits), () => contact.dropOldKeys(),
      ];
      for (const call of refused) await assert.rejects(call, withCode('CLOCK_JUMPED'));
      assert.equal((await contact.info()).keyChange, keyChange);
      assert.equal((await contact.handshakeTexts()).length, 1);
    }
    assert.equal((await b.contact.safetyNumber()).digits, digits);
    assert.deepEqual([a.store.saves.length - saves, reloaded.store.saves.length], [0, 0]);
    t.mock.timers.setTime(START + HOUR);
    await a.contact.answerKeyChange(keyChange, 'reject');
    await assertRecordsCanTalk(a.store.record(), b.store.record());
  });

  test('confirmClock ends the guard after a real break', async (t) => {
    clockAt(t);
    const [a, b] = await pair();
    t.mock.timers.setTime(START + 30 * DAY);
    const saves = a.store.saves.length;
    await a.contact.dropOldKeys();
    assert.equal(a.store.saves.length, saves + 1);
    t.mock.timers.setTime(START + 61 * DAY);
    for (const { contact } of [a, b]) {
      await assert.rejects(contact.dropOldKeys(), withCode('CLOCK_JUMPED'));
      assert.equal(await contact.confirmClock(), undefined);
      assert.ok(await contact.dropOldKeys() > Date.now());
    }
    await assertRecordsCanTalk(a.store.record(), b.store.record());
    const afterConfirm = a.store.saves.length;
    await a.contact.confirmClock();
    assert.equal(a.store.saves.length, afterConfirm);
  });

  test('an unfinished exchange is never held up by the guard', async (t) => {
    clockAt(t);
    const [a, b] = await halfDonePair();
    t.mock.timers.setTime(START + 90 * DAY);
    assert.equal((await sendKeys(b, a)).status, 'complete');
  });

  test('a clock before the first key day refuses handshakes', async (t) => {
    clockAt(t, Date.UTC(2026, 0, 1));
    const [a, b] = [await person(), await person()];
    const text = await textOf(a);
    await assert.rejects(b.contact.receiveHandshake(text), withCode('CLOCK_BEHIND'));
    t.mock.timers.setTime(START);
    assert.equal((await b.contact.receiveHandshake(text)).status, 'applied');
  });
});

test('no contact, result or error shows a key, a name or a record', async () => {
  const [a, b] = await pair();
  const offered = await person();
  const seen = [];
  const show = (value) => seen.push(inspect(value, { depth: null, showHidden: true }), JSON.stringify(value), String(value), value?.stack);
  show(await offered.contact.receiveHandshake(await offerTextOf(a)));
  const record = { ...offered.store.record(), name: 'Secretname' };
  const named = await load(record);
  const reopened = await load({ ...a.store.record(), name: 'Secretname' });
  for (const { contact } of [a, b, named, reopened]) {
    show(contact);
    show(await contact.info());
  }
  named.store.failing = true;
  const ownText = await textOf(offered);
  const failingCalls = [
    () => named.contact.replaceMyKeys(), () => named.contact.safetyNumber(), () => offered.contact.receiveHandshake(ownText),
    () => named.contact.receiveHandshake(JSON.stringify(record.myPrivateKey)), () => load({ ...record, myKemSeed: 'x' }),
    () => load({ ...record, format: 5 }), () => load({ ...record, pendingSeed: record.myKemSeed }),
  ];
  for (const call of failingCalls) show(await call().then(() => assert.fail('did not fail'), (error) => error));

  const secrets = [];
  for (const { store } of [a, b, offered]) {
    JSON.parse(store.saves.at(-1), (field, value) => {
      if (typeof value === 'string' && value.length >= 40) secrets.push(value);
      return value;
    });
  }
  const shown = seen.join('\n');
  assert.ok(secrets.length > 30);
  for (const secret of secrets) assert.equal(shown.includes(secret.slice(0, 24)), false);
  assert.equal(shown.includes('Secretname'), false);
});
