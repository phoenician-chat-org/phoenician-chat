import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  connectableLink, isReadyContact, parseReceiveQueueRow, resolvedLinks, shownLink,
} from '../../src/simplex/binding.js';

const contact = (contactStatus, connStatus) => ({ contactStatus, activeConn: { connStatus } });

test('a contact is ready when active with a ready connection, in either connStatus shape', () => {
  for (const status of ['ready', 'sndReady']) {
    assert.equal(isReadyContact(contact('active', status)), true, status);
    assert.equal(isReadyContact(contact('active', { type: status })), true, `{ type: ${status} }`);
  }
});

test('a contact is not ready while connecting, deleted, or without a connection', () => {
  for (const status of ['new', 'joined', 'requested', 'accepted', 'deleted', { type: 'joined' }, undefined, null, 42]) {
    assert.equal(isReadyContact(contact('active', status)), false, JSON.stringify(status));
  }
  assert.equal(isReadyContact(contact('deleted', { type: 'ready' })), false);
  assert.equal(isReadyContact({ contactStatus: 'active' }), false);
  assert.equal(isReadyContact(null), false);
});

const FULL_INVITATION = `https://simplex.chat/invitation#/?v=2-7&smp=smp%3A%2F%2F${'x'.repeat(1900)}`;
const SHORT_INVITATION = `https://smp12.simplex.im/i#${'k'.repeat(76)}`;
const FULL_ADDRESS = `https://simplex.chat/contact#/?v=2-7&smp=smp%3A%2F%2F${'y'.repeat(250)}`;
const SHORT_ADDRESS = `https://smp12.simplex.im/a#${'q'.repeat(43)}`;

const plan = (connLink, connectionPlan) => ({ type: 'connectionPlan', connLink, connectionPlan });

test('shownLink picks the short link, falls back to the full one, and throws on neither', () => {
  assert.equal(shownLink({ connFullLink: FULL_INVITATION, connShortLink: SHORT_INVITATION }), SHORT_INVITATION);
  assert.equal(shownLink({ connFullLink: FULL_ADDRESS }), FULL_ADDRESS);
  for (const short of [undefined, null, '', 42, {}, 'has space']) {
    assert.equal(shownLink({ connFullLink: FULL_ADDRESS, connShortLink: short }), FULL_ADDRESS, JSON.stringify(short));
  }
  for (const connLink of [{}, null, undefined, { connFullLink: '' }, { connFullLink: 7 }, { connShortLink: null }]) {
    assert.throws(() => shownLink(connLink), (err) => err.code === 'badLink', JSON.stringify(connLink));
  }
});

test('resolvedLinks reads the measured invitation and own-address plans', () => {
  assert.deepEqual(
    resolvedLinks(plan(
      { connFullLink: FULL_INVITATION, connShortLink: SHORT_INVITATION },
      { type: 'invitationLink', invitationLinkPlan: { type: 'ok' } },
    )),
    { full: FULL_INVITATION, short: SHORT_INVITATION, ownAddress: false },
  );
  assert.deepEqual(
    resolvedLinks(plan(
      { connFullLink: FULL_ADDRESS, connShortLink: SHORT_ADDRESS },
      { type: 'contactAddress', contactAddressPlan: { type: 'ownLink' } },
    )),
    { full: FULL_ADDRESS, short: SHORT_ADDRESS, ownAddress: true },
  );
  assert.deepEqual(
    resolvedLinks(plan({ connFullLink: FULL_ADDRESS }, { type: 'contactAddress', contactAddressPlan: { type: 'ok' } })),
    { full: FULL_ADDRESS, short: null, ownAddress: false },
  );
});

test('resolvedLinks drops a short link that is not a plain string', () => {
  for (const short of [42, {}, [], '', 'a b', null]) {
    assert.equal(resolvedLinks(plan({ connFullLink: FULL_ADDRESS, connShortLink: short }, {})).short, null, JSON.stringify(short));
  }
});

test('resolvedLinks throws badPlan without a full link or for another response type', () => {
  const bad = [
    plan({ connShortLink: SHORT_INVITATION }, {}),
    plan({ connFullLink: 42, connShortLink: SHORT_INVITATION }, {}),
    plan({ connFullLink: '' }, {}),
    plan({ connFullLink: `${FULL_ADDRESS} /_delete @1` }, {}),
    plan(undefined, {}),
    { type: 'sentConfirmation', connLink: { connFullLink: FULL_INVITATION } },
    null,
    undefined,
  ];
  for (const result of bad) {
    assert.throws(() => resolvedLinks(result), (err) => err.code === 'badPlan', JSON.stringify(result));
  }
});

const SHORT_LINK = 'https://smp4.simplex.im/a#lrdvu2d8A1GumSmoKb2krQmtKhWXq-tyGpHuM7aMwsw';

test('connectableLink passes a link of printable ASCII, trimmed', () => {
  assert.equal(connectableLink(SHORT_LINK), SHORT_LINK);
  assert.equal(connectableLink(` ${SHORT_LINK}\n`), SHORT_LINK);
});

test('connectableLink refuses an empty link and any character outside printable ASCII', () => {
  const splice = (character) => `${SHORT_LINK.slice(0, 12)}${character}${SHORT_LINK.slice(12)}`;
  for (const character of ['\u0000', '\u0007', '\u007f', '\u0085', '\u200f', '\u202e', 'é', ' ', '\u0009']) {
    assert.throws(() => connectableLink(splice(character)), (err) => err.code === undefined);
  }
  assert.throws(() => connectableLink(''));
  assert.throws(() => connectableLink('   '));
});

test('a receive queue row gives the relay address, its fingerprint and the queue key, or null', () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const keyHex = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('hex').toUpperCase();
  const fingerprint = Buffer.alloc(32, 7);
  const hashHex = Buffer.from(fingerprint.toString('base64'), 'latin1').toString('hex').toUpperCase();
  const row = (host, port, hash = hashHex, id = 'AABB', key = keyHex) => [host, port, hash, id, key].join('|');

  const queue = parseReceiveQueueRow(row('relay.example,abcdefabcdef.onion', ''));
  assert.equal(queue.host, 'relay.example');
  assert.equal(queue.onionHost, 'abcdefabcdef.onion');
  assert.equal(queue.port, 5223);
  assert.deepEqual(queue.keyHash, fingerprint);
  assert.deepEqual(queue.rcvId, Buffer.from('aabb', 'hex'));
  assert.equal(queue.rcvPrivateKey.asymmetricKeyType, 'ed25519');
  assert.equal(parseReceiveQueueRow(row('relay.example', '443')).port, 443);
  assert.equal(parseReceiveQueueRow(row('relay.example', '443')).onionHost, null);

  const x25519 = generateKeyPairSync('x25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('hex').toUpperCase();
  for (const bad of [
    undefined, null, 42, '', 'a|b', row('', ''), row('relay.example', '0'), row('relay.example', '70000'), row('relay.example', 'x'),
    row('relay.example', '', 'ZZ'), row('relay.example', '', '41'), row('relay.example', '', hashHex, 'xyz'),
    row('relay.example', '', hashHex, 'AABB', 'AABB'), row('relay.example', '', hashHex, 'AABB', x25519), `${row('relay.example', '')}|extra`,
  ]) {
    assert.equal(parseReceiveQueueRow(bad), null, String(bad).slice(0, 40));
  }
});
