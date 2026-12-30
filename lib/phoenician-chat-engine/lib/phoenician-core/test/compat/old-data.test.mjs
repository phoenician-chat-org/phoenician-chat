import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  applyHandshakePayload, contactSafetyNumber, handshakeState, isHandshakeComplete, shareHandshakePayload, HANDSHAKE_STATES,
} from '../../js/core/contact.js';
import { decodeMessage, decodeMessageWire, encodeMessage, keyLifeEnd, openSentMessageWire } from '../../js/core/message.js';
import { fromBase64, utf8Bytes, utf8Text } from '../../js/lib/bytes.js';
import { createPartJoiner } from '../../js/lib/parts.js';
import { decodeSealText, openSecret, parseDeviceCard } from '../../js/lib/seal.js';
import { createStore } from '../../js/lib/store.js';
import { createMemoryBackend } from '../../js/lib/backends/memory.js';
import { openVaultFile, openVaultFileWith } from '../../js/lib/vault.js';
import { openSession } from '../../node/profiles.js';

const RELEASES = ['1.0.0'];

const UNFINISHED = {
  new: HANDSHAKE_STATES.NEW,
  offered: HANDSHAKE_STATES.OFFERED,
  awaitingOffer: HANDSHAKE_STATES.AWAITING_OFFER,
  startedOver: HANDSHAKE_STATES.NEW,
  keyChanged: HANDSHAKE_STATES.OFFERED,
};
const FINISHED = ['complete', 'verified', 'seen'];
const MINUTE_MS = 60_000;

const fixtureFile = (name) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url));

async function takeAll(contact, texts, now) {
  let current = contact;
  for (const text of texts) {
    const { patch, keyChange } = await applyHandshakePayload(current, text, { now });
    assert.equal(keyChange, null);
    current = { ...current, ...patch };
  }
  return current;
}

async function joinParts(parts) {
  const joiner = createPartJoiner({ now: () => 0 });
  const joined = [];
  for (const part of parts) {
    const { text } = await joiner.add(part);
    if (text) joined.push(text);
  }
  return joined;
}

async function assertTheyCanTalk(a, b, now) {
  for (const [from, to] of [[a, b], [b, a]]) {
    const { glyphs } = await encodeMessage({ contact: from, message: 'hello', now });
    assert.equal((await decodeMessage({ contact: to, text: glyphs, now })).plaintext, 'hello');
  }
  assert.equal((await contactSafetyNumber(a)).digits, (await contactSafetyNumber(b)).digits);
}

for (const release of RELEASES) {
  describe(`data written by ${release}`, () => {
    const fixture = JSON.parse(fixtureFile(`compat-${release}.json`));
    const { contacts, messages, now, passphrases } = fixture;
    const recordOf = (kind) => contacts[kind].record;
    const directions = [
      { sent: messages.fromComplete, sender: recordOf('complete'), receiver: recordOf('verified') },
      { sent: messages.fromVerified, sender: recordOf('verified'), receiver: recordOf('complete') },
    ];

    const folders = [];
    after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

    function unpackProfile() {
      const folder = mkdtempSync(join(tmpdir(), 'core-old-data-'));
      folders.push(folder);
      const files = JSON.parse(gunzipSync(fixtureFile(`compat-${release}.profile.gz`)));
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(folder, name)), { recursive: true });
        writeFileSync(join(folder, name), text);
      }
      return folder;
    }

    test('the file is marked as test data and names its source', () => {
      assert.equal(fixture.seed, 'TEST ONLY');
      assert.equal(fixture.source.release, release);
      assert.match(fixture.source.commit, /^[0-9a-f]{40}$/);
    });

    test('every contact is in the state it was written in', () => {
      assert.deepEqual(Object.keys(contacts).sort(), [...Object.keys(UNFINISHED), ...FINISHED].sort());
      for (const [kind, { record, state }] of Object.entries(contacts)) {
        assert.equal(handshakeState(record), UNFINISHED[kind] ?? HANDSHAKE_STATES.COMPLETE, kind);
        assert.equal(handshakeState(record), state, kind);
        assert.equal(isHandshakeComplete(record), FINISHED.includes(kind), kind);
        assert.equal(record.verified, kind === 'verified', kind);
      }
    });

    for (const kind of Object.keys(UNFINISHED)) {
      test(`the ${kind} contact completes with the next handshake as text, QR records and parts`, async () => {
        const { record, next, now: writtenAt } = contacts[kind];
        assert.ok(next.parts.length > next.qr.length);
        assert.deepEqual(await joinParts(next.parts), next.qr);
        for (const texts of [[next.text], next.qr]) {
          assert.ok(isHandshakeComplete(await takeAll(record, texts, writtenAt)));
        }
      });
    }

    for (const [first, second] of [['new', 'offered'], ['startedOver', 'keyChanged']]) {
      test(`the ${first} and ${second} contacts finish their exchange with each other and can talk`, async () => {
        const one = await takeAll(recordOf(first), [contacts[first].next.text], now);
        const other = await takeAll(recordOf(second), [await shareHandshakePayload(one)], now);
        await assertTheyCanTalk(one, other, now);
      });
    }

    test('the offered contact, once complete, opens what the other side had already sent', async () => {
      const contact = await takeAll(recordOf('offered'), [contacts.offered.next.text], now);
      for (const { text, glyphs } of messages.fromComplete) {
        assert.equal((await decodeMessage({ contact, text: glyphs, now })).plaintext, text);
      }
    });

    test('finished contacts keep their safety number and can still talk', async () => {
      assert.equal((await contactSafetyNumber(recordOf('complete'))).digits, fixture.safetyNumber);
      await assertTheyCanTalk(recordOf('complete'), recordOf('verified'), now + MINUTE_MS);
    });

    test('messages of every lifetime open both ways, as wire and glyphs, and for their sender', async () => {
      for (const { sent, sender, receiver } of directions) {
        assert.deepEqual(sent.map(({ lifetime }) => lifetime), [0, 3_600, 86_400, 604_800]);
        for (const { lifetime, text, wire, glyphs } of sent) {
          const later = now + MINUTE_MS;
          const opened = await decodeMessageWire({ contact: receiver, wire: fromBase64(wire), now: later });
          assert.equal(opened.plaintext, text);
          assert.equal(opened.lifetime, lifetime);
          assert.deepEqual(opened.warnings, []);
          assert.equal((await decodeMessage({ contact: receiver, text: glyphs, now: later })).plaintext, text);
          assert.equal((await openSentMessageWire({ contact: sender, wire: fromBase64(wire), now: later })).plaintext, text);
        }
      }
    });

    test('expired messages are refused, and none opens once its key is deleted', async () => {
      for (const { sent, receiver } of directions) {
        for (const { lifetime, wire } of sent) {
          const openAt = (at) => decodeMessageWire({ contact: receiver, wire: fromBase64(wire), now: at });
          if (lifetime) await assert.rejects(openAt(now + (lifetime + 1) * 1000), { code: 'EXPIRED' });
          await assert.rejects(openAt((keyLifeEnd(now / 1000, lifetime) + 1) * 1000), { code: 'MESSAGE_UNREADABLE' });
        }
      }
    });

    test('the profile opens with its contacts, name, history key and seen message', async () => {
      const { outcome, store } = await openSession(unpackProfile(), utf8Bytes(passphrases.normal));
      assert.equal(outcome, 'normal');
      assert.equal(await store.getProfileName(), 'Test profile');
      assert.deepEqual(await store.getContacts(), Object.values(contacts).map(({ record }) => record));

      const { vaultFile } = fixture;
      const opened = await openVaultFile({ historyKey: await store.getHistoryKey(), file: fromBase64(vaultFile.file), now });
      assert.equal(opened.mime, vaultFile.mime);
      assert.deepEqual(opened.bytes, fromBase64(vaultFile.plain));

      const contact = await store.getContact(recordOf('seen').id);
      const replay = (key, windowSeconds) => store.checkAndRecordReplay(contact.id, key, windowSeconds, now / 1000);
      const warningsFor = async ({ wire }) => (await decodeMessageWire({ contact, wire: fromBase64(wire), now, replay })).warnings;
      const [seenMessage, unseenMessage] = messages.fromComplete;
      assert.deepEqual(await warningsFor(seenMessage), [{ code: 'REPLAY' }]);
      assert.deepEqual(await warningsFor(unseenMessage), []);
    });

    test('the profile opens with its duress passphrase, and no other', async () => {
      const folder = unpackProfile();
      assert.equal((await openSession(folder, utf8Bytes('test only wrong'))).outcome, 'reject');
      const { outcome, store } = await openSession(folder, utf8Bytes(passphrases.duress));
      assert.equal(outcome, 'duress');
      assert.deepEqual(await store.getContacts(), []);
    });

    test('the backup restores every contact', async () => {
      const store = createStore();
      store.setBackend(createMemoryBackend());
      assert.equal(await store.importEncryptedBackup(passphrases.backup, fixture.backup, { now }), Object.keys(contacts).length);
      const withoutLocalFields = ({ id, replayCache, ...rest }) => rest;
      assert.deepEqual(
        (await store.getContacts()).map(withoutLocalFields),
        Object.values(contacts).map(({ record }) => withoutLocalFields(record)),
      );
    });

    test('the sealed secret opens for its command and no other', async () => {
      const { identity, seal } = fixture;
      const open = (argv) => openSecret({ identity, record: decodeSealText(seal.text), argv, now });
      const opened = await open(seal.command);
      assert.equal(opened.label, seal.label);
      assert.equal(utf8Text(opened.secret), seal.secret);
      await assert.rejects(open(['node', 'other.js']), { name: 'SealError' });
    });

    test('the device card reads, and the file sealed for it opens', async () => {
      const { identity, deviceFile } = fixture;
      const card = parseDeviceCard(deviceFile.card);
      assert.equal(card.label, deviceFile.label);
      assert.deepEqual(card.purpose, deviceFile.command);
      const opened = await openVaultFileWith({ identity, file: fromBase64(deviceFile.file), argv: deviceFile.command, now });
      assert.equal(opened.mime, deviceFile.mime);
      assert.deepEqual(opened.bytes, fromBase64(deviceFile.plain));
    });
  });
}
