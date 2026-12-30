import assert from 'node:assert/strict';
import { createContact, loadContact, PhoenicianError } from '../../js/api/chat.js';
import { decodeMessageWire, encodeMessageWire } from '../../js/core/message.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const START = Date.UTC(2026, 11, 26, 9, 5);

export const clockAt = (t, now = START) => t.mock.timers.enable({ apis: ['Date'], now });

export const withCode = (expected) => (error) => {
  assert.ok(error instanceof PhoenicianError, String(error));
  assert.equal(error.code, expected);
  assert.equal(error.cause, undefined);
  assert.deepEqual(Object.keys(error).sort(), ['code', 'name']);
  return true;
};

export function disk() {
  const store = { saves: [], failing: false, isSaving: false, overlapped: false };
  store.record = () => JSON.parse(store.saves.at(-1));
  store.save = async (record) => {
    store.overlapped ||= store.isSaving;
    store.isSaving = true;
    await new Promise((resolve) => { setImmediate(resolve); });
    store.isSaving = false;
    if (store.failing) throw Object.assign(new Error('disk full'), { value: record });
    store.saves.push(JSON.stringify(record));
  };
  return store;
}

export async function person() {
  const store = disk();
  return { store, contact: await createContact({ save: store.save }) };
}

export async function load(record) {
  const store = disk();
  return { store, contact: await loadContact(record, { save: store.save }) };
}

export const textOf = async ({ contact }) => (await contact.handshakeTexts())[0];
export const sendKeys = async (from, to) => to.contact.receiveHandshake(await textOf(from));

export async function pair() {
  const [a, b] = [await person(), await person()];
  await sendKeys(a, b);
  await sendKeys(b, a);
  await sendKeys(a, b);
  await sendKeys(b, a);
  return [a, b];
}

export async function halfDonePair() {
  const [a, b] = [await person(), await person()];
  await sendKeys(a, b);
  return [a, b];
}

export async function assertRecordsCanTalk(first, second) {
  for (const [from, to] of [[first, second], [second, first]]) {
    const { wire } = await encodeMessageWire({ contact: from, message: 'hello' });
    assert.equal((await decodeMessageWire({ contact: to, wire })).plaintext, 'hello');
  }
}

export const assertCanTalk = (a, b) => assertRecordsCanTalk(a.store.record(), b.store.record());

export async function offerTextOf(someone) {
  const { phoenician, type, key, kem } = JSON.parse(await textOf(someone));
  return JSON.stringify({ phoenician, type, key, kem, reply: true });
}

export async function replyTextOf(someone, changes = {}) {
  const { phoenician, ct, to, tag, confirm } = JSON.parse(await textOf(someone));
  return JSON.stringify({ phoenician, type: 'ciphertext', ct, to, tag, confirm, ...changes });
}

export const WRONG_TAG = Buffer.alloc(48).toString('base64url');

export async function halfForgedOfferText(realPeer, attacker) {
  const { kem } = JSON.parse(await offerTextOf(attacker));
  return JSON.stringify({ ...JSON.parse(await offerTextOf(realPeer)), kem });
}
