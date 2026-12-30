import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertCanTalk, clockAt, DAY, halfDonePair, HOUR, load, MINUTE, offerTextOf, pair, person, replyTextOf, sendKeys, START, textOf, withCode, WRONG_TAG,
} from '../helpers/api-people.mjs';

const result = (status, fields) => ({ status, reply: false, keyChange: null, ...fields });

test('a new contact is saved once, with an empty name, and owes its key', async () => {
  const a = await person();
  assert.equal(a.store.saves.length, 1);
  assert.equal(a.store.record().name, '');
  assert.deepEqual(await a.contact.info(), {
    id: a.store.record().id, state: 'new', verified: false, keyChange: null, needsNewKeys: false, handshakeOwed: true,
  });
});

test('four texts complete the exchange, and each result says when to reply', async () => {
  const [a, b] = [await person(), await person()];
  assert.deepEqual(await sendKeys(a, b), result('applied', { reply: true }));
  assert.equal((await b.contact.info()).state, 'in-progress');
  assert.deepEqual(await sendKeys(b, a), result('complete', { reply: true }));
  assert.deepEqual(await sendKeys(a, b), result('complete', { reply: true }));
  assert.equal((await a.contact.info()).handshakeOwed, true);
  assert.deepEqual(await sendKeys(b, a), result('complete'));
  for (const { contact } of [a, b]) {
    const { state, handshakeOwed } = await contact.info();
    assert.deepEqual([state, handshakeOwed], ['complete', false]);
  }
  await assertCanTalk(a, b);
});

test('the reply is in the saved record before it is given out', async () => {
  const [, b] = await halfDonePair();
  assert.equal(await textOf(await load(b.store.record())), await textOf(b));
});

test('a peer that repeats its confirmation is answered at most once an hour', async (t) => {
  clockAt(t);
  const [a, b] = [await person(), await person()];
  await sendKeys(a, b);
  await sendKeys(b, a);
  await sendKeys(a, b);
  assert.deepEqual(await sendKeys(a, b), result('unchanged', { reply: true }));
  assert.deepEqual(await sendKeys(a, b), result('unchanged'));
  t.mock.timers.setTime(START + HOUR);
  assert.deepEqual(await sendKeys(a, b), result('unchanged', { reply: true }));
  assert.equal((await sendKeys(b, a)).status, 'complete');
  assert.equal((await a.contact.info()).handshakeOwed, false);
});

test('handshakeTexts gives the reply first, in parts that fit, and changes nothing', async () => {
  const [a, b] = await halfDonePair();
  const saves = b.store.saves.length;
  const parts = await b.contact.handshakeTexts({ maxChars: 700 });
  assert.ok(parts.length > 2 && parts.every((part) => part.length <= 700));
  assert.equal(b.store.saves.length, saves);
  const statuses = [];
  for (const part of parts) statuses.push(await a.contact.receiveHandshake(part));
  assert.deepEqual(statuses[0], result('need-parts', { have: 1, need: 4 }));
  assert.equal(statuses.filter(({ status }) => status === 'applied').length, 1);
  assert.deepEqual(statuses.at(-1), result('complete', { reply: true }));
  assert.equal((await b.contact.handshakeTexts({ maxChars: 5000 })).length, 2);
  for (const maxChars of [0, -1, 40, 100, 1.5, '700', null]) await assert.rejects(b.contact.handshakeTexts({ maxChars }), withCode('BAD_ARGUMENT'));
  for (const options of [null, 700]) await assert.rejects(b.contact.handshakeTexts(options), withCode('BAD_ARGUMENT'));
});

test('parts that do not join into a record are refused, and the real parts still complete', async () => {
  const [a, b] = [await person(), await person()];
  const parts = await a.contact.handshakeTexts({ maxChars: 1500 });
  const [, header] = /^(PH4P:[0-9a-f]{6}\.)/.exec(parts[0]);
  await b.contact.receiveHandshake(`${header}1.${parts.length}:AAAA`);
  for (const part of parts.slice(1, -1)) await b.contact.receiveHandshake(part);
  await assert.rejects(b.contact.receiveHandshake(parts.at(-1)), withCode('NOT_PARSEABLE'));
  assert.equal((await b.contact.receiveHandshake(parts[0])).status, 'applied');
});

test('refused texts give their code and change nothing', async () => {
  const [a, b] = [await person(), await person()];
  const text = await textOf(a);
  const offer = JSON.parse(text);
  const changed = (fields) => JSON.stringify({ ...offer, ...fields });
  const refusals = [
    ['', 'NOT_PARSEABLE'], ['{', 'NOT_PARSEABLE'], [text.slice(0, -5), 'NOT_PARSEABLE'], ['PH4P:000000.1.2:', 'NOT_PARSEABLE'],
    [changed({ phoenician: 99 }), 'NEWER_VERSION'], [changed({ phoenician: 5 }), 'OLDER_VERSION'],
    [changed({ key: { ...offer.key, x: offer.key.y } }), 'INVALID_KEY'],
    [changed({ kem: '_'.repeat(offer.kem.length - 1) + '8' }), 'INVALID_KEY'],
    [changed({ key: { ...offer.key, d: offer.key.x } }), 'PRIVATE_KEY'], [null, 'BAD_ARGUMENT'], [undefined, 'BAD_ARGUMENT'], [{}, 'BAD_ARGUMENT'],
  ];
  for (const [input, code] of refusals) {
    await assert.rejects(b.contact.receiveHandshake(input), withCode(code), String(input).slice(0, 40));
  }
  await assert.rejects(a.contact.receiveHandshake(text), withCode('OWN_KEY'));
  assert.deepEqual([a.store.saves.length, b.store.saves.length], [1, 1]);
});

test('a text over 16,384 characters is refused before it is parsed', async () => {
  const [a, b] = [await person(), await person()];
  const text = await textOf(a);
  await assert.rejects(b.contact.receiveHandshake(text.padEnd(16_385)), withCode('NOT_PARSEABLE'));
  assert.equal((await b.contact.receiveHandshake(text.padEnd(16_384))).status, 'applied');
});

test('after three bad replies the real one is ignored for a day too, and says so', async (t) => {
  clockAt(t);
  const [a, b] = await halfDonePair();
  await a.contact.receiveHandshake(await offerTextOf(b));
  const forged = await replyTextOf(b, { tag: WRONG_TAG });
  const saves = a.store.saves.length;
  for (let i = 0; i < 3; i += 1) await assert.rejects(a.contact.receiveHandshake(forged), withCode('CORRUPT_REPLY'));
  assert.deepEqual(await a.contact.receiveHandshake(forged), result('ignored', { reason: 'too-many-bad-replies' }));
  assert.deepEqual(await sendKeys(b, a), result('ignored', { reason: 'too-many-bad-replies' }));
  assert.equal(a.store.saves.length, saves);
  t.mock.timers.setTime(START + DAY + MINUTE);
  assert.equal((await sendKeys(b, a)).status, 'complete');
});

test('a forged reply before the first key makes the contact start over once a day', async (t) => {
  clockAt(t);
  const [a, b] = await halfDonePair();
  assert.equal((await a.contact.receiveHandshake(await replyTextOf(b, { tag: WRONG_TAG }))).status, 'applied');
  assert.deepEqual(await sendKeys(b, a), result('started-over', { reply: true }));
  assert.equal((await a.contact.info()).state, 'new');

  const other = await person();
  await sendKeys(a, other);
  await a.contact.receiveHandshake(await replyTextOf(other, { tag: WRONG_TAG }));
  await assert.rejects(sendKeys(other, a), withCode('CORRUPT_REPLY'));
  t.mock.timers.setTime(START + DAY);
  assert.equal((await sendKeys(other, a)).status, 'started-over');
});

test('a reply to keys that were replaced is ignored', async () => {
  const [a, b] = await halfDonePair();
  const reply = await replyTextOf(b);
  await a.contact.replaceMyKeys();
  assert.deepEqual(await a.contact.receiveHandshake(reply), result('ignored', { reason: 'old-reply' }));
});

test('a confirmation that does not fit is reported and does not change the contact', async () => {
  const [a, b] = await pair();
  const before = await b.contact.info();
  assert.deepEqual(await b.contact.receiveHandshake(await replyTextOf(a, { tag: WRONG_TAG })), result('mismatch'));
  assert.deepEqual(await b.contact.info(), before);
});

test('both sides get the same number, and only that number marks a contact verified', async () => {
  const [a, b] = await pair();
  const number = await a.contact.safetyNumber();
  assert.deepEqual(Object.keys(number), ['digits']);
  assert.deepEqual(await b.contact.safetyNumber(), number);
  assert.equal(await b.contact.markVerified('12345'), false);
  assert.equal((await b.contact.info()).verified, false);
  await assert.rejects(b.contact.markVerified(true), withCode('BAD_ARGUMENT'));
  assert.equal(await b.contact.markVerified(number.digits.replaceAll(' ', '')), true);
  assert.equal((await b.contact.info()).verified, true);
  assert.equal((await (await load(b.store.record())).contact.info()).verified, true);
  const unfinished = await person();
  await assert.rejects(unfinished.contact.safetyNumber(), withCode('NOT_READY'));
  await assert.rejects(unfinished.contact.markVerified(number.digits), withCode('NOT_READY'));
});
