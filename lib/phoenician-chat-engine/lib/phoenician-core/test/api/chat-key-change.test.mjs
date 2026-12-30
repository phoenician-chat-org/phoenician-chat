import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertCanTalk, clockAt, DAY, halfDonePair, halfForgedOfferText, load, offerTextOf, pair, person, replyTextOf, sendKeys,
  START, textOf, withCode, WRONG_TAG,
} from '../helpers/api-people.mjs';

const accept = async (someone) => someone.contact.answerKeyChange((await someone.contact.info()).keyChange, 'accept');
const reject = async (someone) => someone.contact.answerKeyChange((await someone.contact.info()).keyChange, 'reject');
const heldKeyOf = ({ store }) => store.record().theirPublicKey.x;

test('a changed key waits for the user, also after a restart, and blocks the number', async () => {
  const [a, b] = await pair();
  const { digits } = await a.contact.safetyNumber();
  await b.contact.markVerified(digits);
  const change = await sendKeys(await person(), b);
  assert.deepEqual([change.status, change.reply, typeof change.keyChange], ['key-changed', false, 'string']);
  assert.equal(heldKeyOf(b), a.store.record().myPublicKey.x);
  assert.equal((await b.contact.info()).verified, false);
  await assert.rejects(b.contact.safetyNumber(), withCode('KEY_CHANGE_PENDING'));
  await assert.rejects(b.contact.markVerified(digits), withCode('KEY_CHANGE_PENDING'));
  const { contact } = await load(b.store.record());
  assert.equal((await contact.info()).keyChange, change.keyChange);
});

test('an accepted key replaces the held one, makes new own keys and is not verified', async () => {
  const [a, b] = await pair();
  await b.contact.markVerified((await a.contact.safetyNumber()).digits);
  const reinstalled = await person();
  await sendKeys(reinstalled, b);
  const ownKey = b.store.record().myPublicKey;
  assert.deepEqual(await accept(b), { reply: true });
  assert.notDeepEqual(b.store.record().myPublicKey, ownKey);
  await sendKeys(b, reinstalled);
  assert.equal((await sendKeys(reinstalled, b)).status, 'complete');
  assert.equal((await b.contact.info()).verified, false);
  await assertCanTalk(b, reinstalled);
  assert.deepEqual(await sendKeys(a, b), { status: 'ignored', reply: false, keyChange: null, reason: 'old-key' });
});

test('an answer counts only for the change that was shown', async () => {
  const [, b] = await pair();
  await assert.rejects(b.contact.answerKeyChange('any', 'accept'), withCode('NO_KEY_CHANGE'));
  const shown = await sendKeys(await person(), b);
  const newer = await sendKeys(await person(), b);
  for (const answer of ['accept', 'reject']) {
    await assert.rejects(b.contact.answerKeyChange(shown.keyChange, answer), withCode('KEY_CHANGE_REPLACED'));
  }
  for (const wrong of [[], [newer.keyChange], [newer.keyChange, true], [newer.keyChange, 'ACCEPT'], [undefined, 'accept']]) {
    await assert.rejects(b.contact.answerKeyChange(...wrong), withCode('BAD_ARGUMENT'));
  }
  await b.contact.answerKeyChange(newer.keyChange, 'accept');
  await assert.rejects(b.contact.answerKeyChange(newer.keyChange, 'accept'), withCode('NO_KEY_CHANGE'));
});

test('the same offered key again is the same change and is not saved again', async () => {
  const [, b] = await pair();
  const stranger = await person();
  const first = await sendKeys(stranger, b);
  const saves = b.store.saves.length;
  assert.deepEqual(await sendKeys(stranger, b), first);
  assert.equal(b.store.saves.length, saves);
});

test('an old text of the held key does not clear a waiting change', async () => {
  const [a, b] = await pair();
  await b.contact.markVerified((await a.contact.safetyNumber()).digits);
  const oldText = await textOf(a);
  const { keyChange } = await sendKeys(await person(), b);
  assert.equal((await b.contact.receiveHandshake(oldText)).status, 'unchanged');
  const info = await b.contact.info();
  assert.deepEqual([info.keyChange, info.verified], [keyChange, false]);
  await assert.rejects(b.contact.safetyNumber(), withCode('KEY_CHANGE_PENDING'));
});

test('an exchange can complete while a change waits, and the change still waits', async () => {
  const [a, b] = await halfDonePair();
  const { keyChange } = await sendKeys(await person(), b);
  await sendKeys(b, a);
  assert.equal((await sendKeys(a, b)).status, 'complete');
  assert.equal((await b.contact.info()).keyChange, keyChange);
  assert.deepEqual(await reject(b), { reply: false });
  await assertCanTalk(a, b);
});

test('a rejected key stays rejected until replaceMyKeys', async () => {
  const [a, b] = await pair();
  const stranger = await person();
  await sendKeys(stranger, b);
  await reject(b);
  assert.deepEqual(await sendKeys(stranger, b), { status: 'ignored', reply: false, keyChange: null, reason: 'rejected-key' });
  assert.equal((await (await load(b.store.record())).contact.receiveHandshake(await textOf(stranger))).reason, 'rejected-key');
  await assertCanTalk(a, b);
  assert.deepEqual(await b.contact.replaceMyKeys(), { reply: true });
  assert.equal((await sendKeys(stranger, b)).status, 'applied');
});

test('rejecting a key forged from half of the real one does not block the real peer', async () => {
  const [a, b] = await halfDonePair();
  await a.contact.receiveHandshake(await offerTextOf(b));
  const forged = await halfForgedOfferText(b, await person());
  assert.equal((await a.contact.receiveHandshake(forged)).status, 'key-changed');
  await reject(a);
  assert.equal((await a.contact.receiveHandshake(forged)).reason, 'rejected-key');
  assert.equal((await sendKeys(b, a)).status, 'complete');
  assert.equal((await sendKeys(a, b)).status, 'complete');
  await assertCanTalk(a, b);
});

test('rejected keys do not push an older replaced key out of the history', async () => {
  const [a, b] = await pair();
  const oldText = await textOf(a);
  const reinstalled = await person();
  await sendKeys(reinstalled, b);
  await accept(b);
  await sendKeys(b, reinstalled);
  await sendKeys(reinstalled, b);
  const strangers = [];
  for (let i = 0; i < 9; i += 1) {
    strangers.push(await person());
    await sendKeys(strangers.at(-1), b);
    await reject(b);
  }
  assert.equal((await b.contact.receiveHandshake(oldText)).reason, 'old-key');
  assert.equal((await sendKeys(strangers.at(-1), b)).reason, 'rejected-key');
  assert.equal((await sendKeys(strangers[0], b)).status, 'key-changed');
});

test('a second change before the first one completed asks for new keys on both sides', async () => {
  const [, b] = await pair();
  const [second, third] = [await person(), await person()];
  await sendKeys(second, b);
  await accept(b);
  const held = heldKeyOf(b);
  assert.deepEqual(await sendKeys(third, b), { status: 'keys-keep-changing', reply: false, keyChange: null });
  const saves = b.store.saves.length;
  await sendKeys(third, b);
  assert.equal(b.store.saves.length, saves);
  assert.equal(heldKeyOf(b), held);
  const info = await b.contact.info();
  assert.deepEqual([info.needsNewKeys, info.keyChange], [true, null]);
  await b.contact.replaceMyKeys();
  assert.equal((await b.contact.info()).needsNewKeys, false);
  await sendKeys(third, b);
  await sendKeys(b, third);
  assert.equal((await sendKeys(third, b)).status, 'complete');
});

test('new own keys refuse texts for the old ones and complete again', async () => {
  const [a, b] = await pair();
  const staleText = await textOf(b);
  await a.contact.replaceMyKeys();
  assert.equal((await a.contact.info()).state, 'new');
  assert.equal((await a.contact.receiveHandshake(staleText)).reason, 'old-key');
  await sendKeys(a, b);
  await accept(b);
  await sendKeys(b, a);
  await sendKeys(a, b);
  await assertCanTalk(a, b);
});

test('a peer that had not answered yet keeps its key when the other side makes new ones', async () => {
  const [a, b] = await halfDonePair();
  await b.contact.replaceMyKeys();
  await sendKeys(b, a);
  assert.equal((await sendKeys(a, b)).status, 'complete');
  await sendKeys(b, a);
  await assertCanTalk(a, b);
});

test('a replayed old key with a made-up reply to the new key is not taken', async () => {
  const [a, b] = await pair();
  const old = JSON.parse(await textOf(a));
  await b.contact.replaceMyKeys();
  const helper = await person();
  await sendKeys(b, helper);
  const { ct, to, tag } = JSON.parse(await textOf(helper));
  const { phoenician, type, key, kem } = old;
  const replay = JSON.stringify({ phoenician, type, key, kem, ct, to, tag, reply: true });
  for (let i = 0; i < 3; i += 1) await assert.rejects(b.contact.receiveHandshake(replay), withCode('CORRUPT_REPLY'));
  assert.equal((await b.contact.receiveHandshake(replay)).reason, 'old-key');
  assert.equal((await b.contact.info()).state, 'new');
});

test('a reinstalled peer that first gets a text of the old exchange still completes', async () => {
  const [a] = await pair();
  const inFlight = await textOf(a);
  const reinstalled = await person();
  await reinstalled.contact.receiveHandshake(inFlight);
  const isSettled = async ({ contact }) => {
    const { state, keyChange } = await contact.info();
    return state === 'complete' && keyChange === null;
  };
  for (let i = 0; i < 12 && !(await isSettled(a) && await isSettled(reinstalled)); i += 1) {
    const [from, to] = i % 2 === 0 ? [reinstalled, a] : [a, reinstalled];
    await sendKeys(from, to);
    const { keyChange, needsNewKeys } = await to.contact.info();
    if (keyChange !== null) await accept(to);
    if (needsNewKeys) await to.contact.replaceMyKeys();
  }
  await assertCanTalk(a, reinstalled);
});

async function peerAnswersNewKeysAfterAStranger() {
  const [b, a] = await halfDonePair();
  const oldText = await textOf(b);
  await a.contact.replaceMyKeys();
  const stranger = await person();
  assert.equal((await sendKeys(stranger, a)).status, 'applied');
  await sendKeys(a, b);
  return { a, b, stranger, oldText };
}

test('a replaced key with a valid reply to the new own key asks the user while a stranger key is held', async () => {
  const { a, b, stranger, oldText } = await peerAnswersNewKeysAfterAStranger();
  const held = heldKeyOf(a);
  assert.equal((await a.contact.receiveHandshake(oldText)).reason, 'old-key');
  assert.equal((await a.contact.receiveHandshake(await offerTextOf(b))).reason, 'old-key');
  const change = await sendKeys(b, a);
  assert.deepEqual([change.status, change.reply, typeof change.keyChange], ['key-changed', false, 'string']);
  assert.equal(heldKeyOf(a), held);
  assert.equal(heldKeyOf(a), stranger.store.record().myPublicKey.x);
  await sendKeys(a, stranger);
  assert.equal((await sendKeys(stranger, a)).status, 'complete');
  assert.deepEqual(await sendKeys(b, a), change);
  assert.deepEqual(await reject(a), { reply: false });
  assert.equal((await sendKeys(b, a)).reason, 'rejected-key');
  await assertCanTalk(a, stranger);
});

test('a replaced key accepted again still leads to a complete exchange', async () => {
  const { a, b } = await peerAnswersNewKeysAfterAStranger();
  await sendKeys(b, a);
  await accept(a);
  const isSettled = async ({ contact }) => {
    const { state, keyChange } = await contact.info();
    return state === 'complete' && keyChange === null;
  };
  for (let i = 0; i < 12 && !(await isSettled(a) && await isSettled(b)); i += 1) {
    const [from, to] = i % 2 === 0 ? [a, b] : [b, a];
    await sendKeys(from, to);
    const { keyChange, needsNewKeys } = await to.contact.info();
    if (keyChange !== null) await accept(to);
    if (needsNewKeys) await to.contact.replaceMyKeys();
  }
  await assertCanTalk(a, b);
});

test('a replaced key whose reply does not fit the new own key never asks the user', async () => {
  const { a, b } = await peerAnswersNewKeysAfterAStranger();
  const text = JSON.parse(await textOf(b));
  const forged = JSON.stringify({ ...text, tag: WRONG_TAG });
  const saves = a.store.saves.length;
  for (let i = 0; i < 3; i += 1) await assert.rejects(a.contact.receiveHandshake(forged), withCode('CORRUPT_REPLY'));
  assert.equal((await a.contact.receiveHandshake(forged)).reason, 'old-key');
  assert.equal((await a.contact.info()).keyChange, null);
  assert.equal(a.store.saves.length, saves);
});

test('a replaced key whose reply can no longer be checked stays ignored', async () => {
  const { a, b, stranger } = await peerAnswersNewKeysAfterAStranger();
  await sendKeys(a, stranger);
  assert.equal((await sendKeys(stranger, a)).status, 'complete');
  assert.equal((await sendKeys(b, a)).reason, 'old-key');
  assert.equal((await a.contact.info()).keyChange, null);
});

test('a repeated reply of a replaced key is checked against the own key once', async (t) => {
  const { a, b } = await peerAnswersNewKeysAfterAStranger();
  const change = await sendKeys(b, a);
  assert.equal(change.status, 'key-changed');
  const newer = await sendKeys(await person(), a);
  assert.notEqual(newer.keyChange, change.keyChange);
  const text = await textOf(b);
  const sharedSecrets = t.mock.method(crypto.subtle, 'deriveBits');
  assert.equal((await a.contact.receiveHandshake(text)).keyChange, change.keyChange);
  assert.equal(sharedSecrets.mock.callCount(), 0);
});

test('rejecting a key forged from half of a new one does not reject the new one', async () => {
  const [a] = await pair();
  const reinstalled = await person();
  const [first, second] = [await halfForgedOfferText(reinstalled, await person()), await halfForgedOfferText(await person(), reinstalled)];
  for (const forged of [first, second]) {
    assert.equal((await a.contact.receiveHandshake(forged)).status, 'key-changed');
    await reject(a);
    assert.equal((await a.contact.receiveHandshake(forged)).reason, 'rejected-key');
  }
  assert.equal((await sendKeys(reinstalled, a)).status, 'key-changed');
});

test('half of a replaced key in a new pair is still an old key', async () => {
  const [a, b] = await pair();
  const stranger = await person();
  const forged = [await halfForgedOfferText(a, stranger), await halfForgedOfferText(stranger, a)];
  await b.contact.replaceMyKeys();
  await b.contact.replaceMyKeys();
  for (const text of forged) assert.equal((await b.contact.receiveHandshake(text)).reason, 'old-key');
});

test('an old offer that asks for a reply stays ignored after new own keys', async () => {
  const [a, b] = await pair();
  const oldOffer = await offerTextOf(a);
  const oldText = await textOf(a);
  for (let i = 0; i < 2; i += 1) {
    if (i === 1) assert.equal((await sendKeys(await person(), b)).status, 'applied');
    await b.contact.replaceMyKeys();
    for (const text of [oldOffer, JSON.stringify({ ...JSON.parse(oldText), reply: true })]) {
      assert.equal((await b.contact.receiveHandshake(text)).reason, 'old-key');
    }
  }
  assert.equal((await b.contact.info()).state, 'new');
});

test('an earlier offer that was never answered can become the waiting change again', async () => {
  const [, b] = await pair();
  const [first, second] = [await person(), await person()];
  const shown = await sendKeys(first, b);
  const newer = await sendKeys(second, b);
  assert.deepEqual(await sendKeys(first, b), shown);
  await assert.rejects(b.contact.answerKeyChange(newer.keyChange, 'accept'), withCode('KEY_CHANGE_REPLACED'));
});

async function giveThreeBadReplies(someone, peer) {
  const forged = await replyTextOf(peer, { tag: WRONG_TAG });
  for (let i = 0; i < 3; i += 1) await assert.rejects(someone.contact.receiveHandshake(forged), withCode('CORRUPT_REPLY'));
  assert.equal((await someone.contact.receiveHandshake(forged)).reason, 'too-many-bad-replies');
}

test('new own keys start the count of bad replies again, a failed save does not', async () => {
  const [a, b] = await halfDonePair();
  await a.contact.receiveHandshake(await offerTextOf(b));
  await giveThreeBadReplies(a, b);
  a.store.failing = true;
  await assert.rejects(a.contact.replaceMyKeys(), withCode('SAVE_FAILED'));
  a.store.failing = false;
  assert.equal((await sendKeys(b, a)).reason, 'too-many-bad-replies');
  await a.contact.replaceMyKeys();
  const peer = await person();
  await sendKeys(a, peer);
  await a.contact.receiveHandshake(await offerTextOf(peer));
  await giveThreeBadReplies(a, peer);
  await a.contact.replaceMyKeys();
  const last = await person();
  await sendKeys(a, last);
  assert.equal((await sendKeys(last, a)).status, 'complete');
});

test('an accepted key change starts the count of bad replies again', async () => {
  const [a, b] = await halfDonePair();
  await a.contact.receiveHandshake(await offerTextOf(b));
  await giveThreeBadReplies(a, b);
  const reinstalled = await person();
  await sendKeys(reinstalled, a);
  await accept(a);
  await sendKeys(a, reinstalled);
  assert.equal((await sendKeys(reinstalled, a)).status, 'complete');
});

test('starting over starts the count of bad replies again', async () => {
  const [a, b] = await halfDonePair();
  const giveTwoBadConfirmations = async (peer) => {
    const forged = await replyTextOf(peer, { confirm: true });
    for (let i = 0; i < 2; i += 1) await assert.rejects(a.contact.receiveHandshake(forged), withCode('CORRUPT_REPLY'));
  };
  await giveTwoBadConfirmations(b);
  assert.equal((await a.contact.receiveHandshake(await replyTextOf(b, { tag: WRONG_TAG }))).status, 'applied');
  assert.equal((await sendKeys(b, a)).status, 'started-over');
  const peer = await person();
  await sendKeys(a, peer);
  await giveTwoBadConfirmations(peer);
  assert.equal((await sendKeys(peer, a)).status, 'complete');
});

function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) / 2 ** 24;
  };
}

test('hostile texts in any order while a change waits never replace the held key', async (t) => {
  clockAt(t);
  for (const seed of [1, 2, 7]) {
    const random = seededRandom(seed);
    const [a, b] = await pair();
    const held = heldKeyOf(b);
    const { digits } = await b.contact.safetyNumber();
    const [stranger, other] = [await person(), await person()];
    await sendKeys(b, stranger);
    const texts = [
      await textOf(a), await offerTextOf(a), await textOf(stranger), await offerTextOf(stranger), await textOf(other),
      await halfForgedOfferText(a, other), await halfForgedOfferText(other, a), '{', ...await stranger.contact.handshakeTexts({ maxChars: 1500 }),
    ];
    await sendKeys(other, b);
    for (let i = 0; i < 40; i += 1) {
      const text = texts[Math.floor(random() * texts.length)];
      await b.contact.receiveHandshake(text).catch(withCode('NOT_PARSEABLE'));
      const info = await b.contact.info();
      assert.deepEqual([info.state, info.verified, typeof info.keyChange], ['complete', false, 'string'], `seed ${seed}`);
      assert.equal(heldKeyOf(b), held);
      if (random() < 0.1) t.mock.timers.setTime(Date.now() + DAY / 24);
    }
    await reject(b);
    assert.equal((await b.contact.safetyNumber()).digits, digits);
    await assertCanTalk(a, b);
    t.mock.timers.setTime(START);
  }
});
