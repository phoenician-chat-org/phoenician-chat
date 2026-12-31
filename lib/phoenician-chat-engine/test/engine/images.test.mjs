import test from 'node:test';
import assert from 'node:assert/strict';
import { readSlotFile } from '../helpers.mjs';
import { holdSlotFiles } from '../helpers/slotHolds.mjs';
import {
  MODES, makeUser, restart, connect, pair, settle, pubOf, sentBy,
} from './helpers.mjs';
import {
  MAX_HELD_PER_CONTACT, MAX_PENDING_ANNOUNCEMENTS, MAX_SERVES, sealedSizeRange, imageFrames, imageMaxBytes, isMediaFrameText,
} from '../../src/engine/media.js';
import {
  encodeAnnounce, encodeFetch, encodePiece, encodeExport, encodeExportRequest, newMediaId, generateMediaKey, MEDIA_MAX_BYTES, MEDIA_MAX_PENDING_PER_PEER,
  MEDIA_TEXT_PIECE_BYTES_FOR,
} from '../../lib/phoenician-core/js/core/media.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import fs from 'node:fs/promises';
import { imageCellsPath } from '../../src/session/imageCells.js';

const FILE_MODES = {
  'file, tox-like': () => MODES['tox-like'](),
  'file, simplex-like': () => MODES['simplex-like']({ media: 'file' }),
};
const PIECES_MODES = {
  'pieces, simplex-like': (options = {}) => MODES['simplex-like'](options),
  'pieces, tox-like': (options = {}) => MODES['tox-like']({ id: 'simplex', media: 'pieces', ...options }),
};
const ALL_MODES = { ...FILE_MODES, ...PIECES_MODES };
const ONE_PER_MEDIA = {
  'file, tox-like': FILE_MODES['file, tox-like'],
  'pieces, simplex-like': PIECES_MODES['pieces, simplex-like'],
};
const only = (table, name) => [[name, table[name]]];
const PIECE = MEDIA_TEXT_PIECE_BYTES_FOR.simplex;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_FIXED_BYTES = PNG_SIGNATURE.length + 25 + 12 + 12;

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'latin1');
  data.copy(chunk, 8);
  return chunk;
}

function png(totalBytes, { w = 40, h = 30, animated = false } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 2;
  const extra = animated ? [pngChunk('acTL', Buffer.alloc(8))] : [];
  const data = Buffer.alloc(totalBytes - PNG_FIXED_BYTES - (animated ? 20 : 0));
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 7) % 251;
  return new Uint8Array(Buffer.concat([
    PNG_SIGNATURE, pngChunk('IHDR', header), ...extra, pngChunk('IDAT', data), pngChunk('IEND', Buffer.alloc(0)),
  ]));
}

const codes = (events) => events.map((e) => e.code);
const frameText = (fields) => `m1${JSON.stringify(fields)}`;
const announceFor = (id, bytes, { w = 40, h = 30, mime = 'image/png' } = {}) => encodeAnnounce({
  id, mime, bytes, w, h, k: generateMediaKey(),
});
const ZERO_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const pubOfUser = async (user) => pubOf(await user.engine.myAddress());
const filesFrom = (net, pub) => net.wire.filter((w) => w.kind === 'file' && w.from === pub);

function assertNothingShown(user) {
  assert.deepEqual(user.events.message, []);
  assert.deepEqual(user.events.imageData, []);
  assert.ok(!codes(user.events.warning).includes('INTERNAL'), JSON.stringify(user.events.warning));
}

async function sendFrames(user, contactId, texts) {
  for (const text of texts) await user.engine.send(contactId, text);
}

async function until(check, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resume) => { setTimeout(resume, 5); });
  assert.ok(check(), 'condition never became true');
}

function gatedDriver(net) {
  const gate = {
    held: false, waiting: [], calls: 0, fail: 0,
  };
  gate.release = () => {
    gate.held = false;
    for (const resume of gate.waiting.splice(0)) resume();
  };
  const driver = Object.freeze({
    ...net.driver,
    open(context) {
      const conn = net.driver.open(context);
      const sendText = conn.sendText.bind(conn);
      conn.sendText = async (...args) => {
        gate.calls += 1;
        if (gate.held) await new Promise((resume) => { gate.waiting.push(resume); });
        if (gate.fail > 0) {
          gate.fail -= 1;
          throw new Error('relay refused');
        }
        return sendText(...args);
      };
      return conn;
    },
  });
  return { gate, driver };
}

async function gatedPair(t, net) {
  const { gate, driver } = gatedDriver(net);
  const alice = await makeUser(t, net, { drivers: [driver] });
  const bob = await makeUser(t, net);
  const ids = await connect(net, alice, bob);
  return {
    gate, alice, bob, ...ids, run: () => settle(net, [alice.engine, bob.engine]),
  };
}

for (const [mode, make] of Object.entries(ONE_PER_MEDIA)) {
  const pieces = mode.startsWith('pieces');

  test(`${mode}: an image too large, not an image, too many pixels, animated, or before the handshake is refused before anything is sent`, async (t) => {
    const net = make();
    const cap = imageMaxBytes(net.driver);
    const {
      alice, bob, aId, run,
    } = await pair(t, net);
    await assert.rejects(alice.engine.sendImage(aId, png(cap + 1)), { name: 'MediaError', code: 'TOO_LARGE' });
    await assert.rejects(alice.engine.sendImage(aId, new Uint8Array([1, 2, 3])), { name: 'MediaError', code: 'FORMAT' });
    await assert.rejects(alice.engine.sendImage(aId, 'not bytes'), { name: 'MediaError', code: 'NOT_BYTES' });
    await assert.rejects(alice.engine.sendImage(aId, png(3000, { w: 1601, h: 10 })), { name: 'MediaError', code: 'TOO_LARGE' });
    await assert.rejects(alice.engine.sendImage(aId, png(3000, { w: 1600, h: 1600 })), { name: 'MediaError', code: 'TOO_LARGE' });
    await assert.rejects(alice.engine.sendImage(aId, png(3000, { animated: true })), { name: 'MediaError', code: 'ANIMATED' });
    const carol = await makeUser(t, net);
    const cContact = await carol.engine.addFriend(await alice.engine.myAddress(), 'Alice');
    await assert.rejects(carol.engine.sendImage(cContact.id, png(3000)), /handshake/);
    await run();
    assert.deepEqual(alice.events.imageProgress, []);
    assert.deepEqual(bob.events.imageAnnounced, []);
    assert.deepEqual(bob.events.warning, []);
  });

  test(`${mode}: an oversize, unknown-type or too-many-pixels announcement is a warning, never an image`, async (t) => {
    const net = make();
    const cap = imageMaxBytes(net.driver);
    const {
      alice, bob, bId, run,
    } = await pair(t, net);
    await sendFrames(bob, bId, [
      frameText({
        t: 'a', id: newMediaId(), mime: 'image/png', bytes: cap + 1, w: 40, h: 30, k: ZERO_KEY,
      }),
      frameText({
        t: 'a', id: newMediaId(), mime: 'image/gif', bytes: 3000, w: 40, h: 30, k: ZERO_KEY,
      }),
      frameText({
        t: 'a', id: newMediaId(), mime: 'image/png', bytes: 3000, w: 5000, h: 5000, k: ZERO_KEY,
      }),
    ]);
    await run();
    const oversize = cap + 1 > Math.max(...Object.values(MEDIA_MAX_BYTES)) ? 'BAD_IMAGE_FRAME' : 'OVERSIZE_IMAGE';
    assert.deepEqual(codes(alice.events.warning), [oversize, 'BAD_IMAGE_FRAME', 'BAD_IMAGE_FRAME']);
    assert.deepEqual(alice.events.imageAnnounced, []);
    assertNothingShown(alice);
  });

  test(`${mode}: a fetch for an image never announced fails, and a fetch from no contact is refused`, async (t) => {
    const net = make();
    const { alice, aId } = await pair(t, net);
    const id = newMediaId();
    await assert.rejects(alice.engine.fetchImage(aId, id), { name: 'MediaError', code: 'NOT_AVAILABLE' });
    assert.deepEqual(alice.events.imageFailed, [{ contactId: aId, id, reason: 'not-available' }]);
    await assert.rejects(alice.engine.fetchImage('no-such-contact', id), /No such contact/);
  });

  test(`${mode}: frames of the wrong kind or malformed are warnings, never text, and never kept`, async (t) => {
    const net = make();
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net);
    const wrongKind = pieces ? encodeFetch({ id: newMediaId() }) : encodePiece({
      id: newMediaId(), i: 0, n: 1, data: new Uint8Array(10),
    });
    await sendFrames(bob, bId, [wrongKind, 'm1{not json']);
    await run();
    assert.deepEqual(codes(alice.events.warning), [pieces ? 'IMAGE_FETCH' : 'IMAGE_PIECE', 'BAD_IMAGE_FRAME']);
    assertNothingShown(alice);
    assert.deepEqual(await bob.engine.history(bId), []);
    assert.deepEqual(await alice.engine.history(aId), []);
  });

  test(`${mode}: a key rotation drops the image on the sender and the announcement on the receiver`, async (t) => {
    const net = make();
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net);
    const { id } = await alice.engine.sendImage(aId, png(3000));
    await run();
    assert.equal(bob.events.imageAnnounced.length, 1);
    await alice.engine.rotateKey(aId);
    await run();
    assert.equal(bob.events.keyChanged.length, 1);
    await assert.rejects(bob.engine.fetchImage(bId, id), { code: 'NOT_AVAILABLE' });
    assert.deepEqual(filesFrom(net, await pubOfUser(alice)), []);
    assertNothingShown(bob);
  });

  test(`${mode}: image frames that arrive while a key change waits are not shown`, async (t) => {
    const net = make();
    const {
      alice, bob, aId, run,
    } = await pair(t, net);
    const alicePub = await pubOfUser(alice);
    const bobPub = await pubOfUser(bob);
    const mark = net.wire.length;
    net.lose(bobPub, 'messages');
    await alice.engine.sendImage(aId, png(3000));
    await run();
    net.lose(bobPub, null);
    const held = net.wire.slice(mark).filter((w) => w.kind === 'text' && w.from === alicePub).map((w) => w.text);
    assert.ok(held.length > 0);
    await alice.engine.rotateKey(aId);
    await run();
    assert.equal(bob.events.keyChanged.length, 1);
    for (const text of held) net.inject(alicePub, bobPub, text);
    await run();
    assert.deepEqual(bob.events.imageAnnounced, []);
    assert.deepEqual(bob.events.imageProgress, []);
    assertNothingShown(bob);
  });

  test(`${mode}: an image frame sent by hand is never kept by its sender, and removing the contact drops its images`, async (t) => {
    const net = make();
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net);
    const handId = newMediaId();
    const sent = await bob.engine.send(bId, announceFor(handId, 3000));
    assert.equal(sent.historyId, null);
    const { id } = await bob.engine.sendImage(bId, png(3000));
    await run();
    assert.equal(alice.events.imageAnnounced.length, 2);
    assert.deepEqual((await bob.engine.history(bId)).map((l) => [l.kind, l.image.id]), [['out', id]]);
    assert.deepEqual((await alice.engine.history(aId)).map((l) => [l.kind, l.image.id]), [['in', handId], ['in', id]]);
    await alice.engine.removeContact(aId);
    assert.deepEqual(alice.session.history.messages, []);
    await assert.rejects(alice.engine.fetchImage(aId, id), /No such contact/);
    assertNothingShown(alice);
  });
}

for (const [mode, make] of Object.entries(ALL_MODES)) {
  async function exchangeImageAfterUnlock(t, pinOf) {
    const net = make();
    const first = await makeUser(t, net);
    const user = await restart(t, net, first, pinOf(first));
    const peer = await makeUser(t, net);
    const { aId, bId } = await connect(net, user, peer);
    const run = () => settle(net, [user.engine, peer.engine]);
    await run();
    const cellsBefore = (await fs.stat(imageCellsPath(user.dataDir, user.session.slotId))).size;

    const sent = await user.engine.sendImage(aId, png(9000));
    const back = await peer.engine.sendImage(bId, png(7000));
    await run();
    const fetched = await user.engine.fetchImage(aId, back.id);
    await peer.engine.fetchImage(bId, sent.id);
    await run();

    assert.equal((await fs.stat(imageCellsPath(user.dataDir, user.session.slotId))).size, cellsBefore);
    return {
      outcome: user.outcome,
      lines: (await user.engine.history(aId)).map((l) => [l.kind, l.image.state]),
      announced: user.events.imageAnnounced.length,
      sent: user.events.imageProgress.filter((e) => 'sent' in e).length,
      received: user.events.imageProgress.filter((e) => 'received' in e).length > 0,
      fetchedBytes: user.events.imageData.map((e) => e.bytes.length),
      fetchedStatus: fetched.status,
      warnings: codes(user.events.warning),
      messages: user.events.message.length,
    };
  }

  test(`${mode}: after an unlock, sending and receiving an image keeps the cell file's size and announces and fetches it once`, async (t) => {
    const normal = await exchangeImageAfterUnlock(t, (u) => u.pin);
    const duress = await exchangeImageAfterUnlock(t, (u) => u.duressPin);
    assert.equal(normal.outcome, 'normal');
    assert.equal(duress.outcome, 'duress');
    const { outcome: _n, ...normalShape } = normal;
    const { outcome: _d, ...duressShape } = duress;
    assert.deepEqual(normalShape, duressShape);
    assert.equal(normalShape.announced, 1);
    assert.equal(normalShape.received, true);
    assert.deepEqual(normalShape.fetchedBytes, [7000]);
    assert.deepEqual(normalShape.warnings, []);
    assert.equal(normalShape.messages, 0);
    assert.deepEqual(normalShape.lines, [['out', 'kept'], ['in', 'kept']]);
  });
}

test('a driver whose network has no image cap refuses images, and image frames from a peer are never text', async (t) => {
  const net = MODES['tox-like']({ id: 'other', media: 'pieces' });
  assert.equal(imageMaxBytes(net.driver), null);
  const {
    alice, bob, aId, bId, run,
  } = await pair(t, net);
  await assert.rejects(alice.engine.sendImage(aId, png(3000)), /no images/);
  await assert.rejects(alice.engine.fetchImage(aId, newMediaId()), /no images/);
  const { announce, pieces } = imageFrames(png(3000), 65_536);
  await sendFrames(bob, bId, [announce, ...pieces]);
  await run();
  assert.deepEqual(alice.events.imageAnnounced, []);
  assertNothingShown(alice);
  assert.deepEqual(alice.events.warning, []);
});

test('isMediaFrameText recognises only the m1 frame prefix', () => {
  assert.equal(isMediaFrameText('m1{"t":"a"}'), true);
  assert.equal(isMediaFrameText('m1 hello'), false);
  assert.equal(isMediaFrameText('hello m1{'), false);
  assert.equal(isMediaFrameText(null), false);
});

async function filePair(t, make) {
  const net = make();
  const users = await pair(t, net, 'request', { retentionDefault: 'off' });
  return {
    net, ...users, alicePub: await pubOfUser(users.alice), bobPub: await pubOfUser(users.bob),
  };
}

for (const [mode, make] of only(FILE_MODES, 'file, tox-like')) {
  test(`${mode}: an image is announced, sent only when the receiver taps, and opened in memory`, async (t) => {
    const {
      net, alice, bob, aId, bId, run, alicePub,
    } = await filePair(t, make);
    const bytes = png(20_000, { w: 800, h: 600 });
    const { id } = await alice.engine.sendImage(aId, bytes);
    await run();

    assert.deepEqual(bob.events.imageAnnounced, [{
      contactId: bId, id, mime: 'image/png', bytes: 20_000, w: 800, h: 600, expiring: true, route: net.driver.id,
    }]);
    assert.deepEqual(filesFrom(net, alicePub), []);
    assert.deepEqual(bob.events.imageData, []);

    assert.equal((await bob.engine.fetchImage(bId, id)).id, id);
    await run();

    const [file] = filesFrom(net, alicePub);
    assert.equal(file.name, id);
    assert.deepEqual(bob.events.imageData, [{
      contactId: bId, id, mime: 'image/png', bytes,
    }]);
    const progress = bob.events.imageProgress;
    assert.ok(progress.length > 1);
    assert.equal(progress.at(-1).received, progress.at(-1).total);
    const { min, max } = sealedSizeRange(bytes.length);
    assert.ok(progress.at(-1).total >= min && progress.at(-1).total <= max);
    assert.deepEqual(alice.events.imageProgress, [{
      contactId: aId, id, sent: progress.at(-1).total, total: progress.at(-1).total,
    }]);
    assert.deepEqual(alice.events.warning, []);
    assert.deepEqual(bob.events.warning, []);
    assert.deepEqual(bob.events.message, []);
    assert.deepEqual(await alice.engine.history(aId), []);
    assert.deepEqual(await bob.engine.history(bId), []);

    await assert.rejects(bob.engine.fetchImage(bId, id), { name: 'MediaError', code: 'NOT_AVAILABLE' });
    assert.deepEqual(bob.events.imageFailed, [{ contactId: bId, id, reason: 'not-available' }]);
  });

  test(`${mode}: a fetch is served at most ${MAX_SERVES} times; files nobody asked for are cancelled with a warning`, async (t) => {
    const {
      net, alice, bob, aId, bId, run, alicePub,
    } = await filePair(t, make);
    const { id } = await alice.engine.sendImage(aId, png(4000));
    await run();
    for (let i = 0; i <= MAX_SERVES; i += 1) await bob.engine.send(bId, encodeFetch({ id }));
    await bob.engine.send(bId, encodeFetch({ id: newMediaId() }));
    await run();

    assert.equal(filesFrom(net, alicePub).length, MAX_SERVES);
    assert.deepEqual(codes(alice.events.warning), ['IMAGE_FETCH_REFUSED', 'IMAGE_FETCH_REFUSED']);
    assert.deepEqual(codes(bob.events.warning), Array(MAX_SERVES).fill('UNSOLICITED_FILE'));
    assertNothingShown(bob);
    assert.deepEqual(await bob.engine.history(bId), []);
  });

  test(`${mode}: an unsolicited file, a path-like name and a replayed id are cancelled, never accepted`, async (t) => {
    const {
      net, alice, bob, aId, bId, run, alicePub, bobPub,
    } = await filePair(t, make);
    net.injectFile(bobPub, alicePub, newMediaId(), new Uint8Array(500));
    net.injectFile(bobPub, alicePub, '../../etc/passwd', new Uint8Array(500));
    await run();
    assert.deepEqual(codes(alice.events.warning), ['UNSOLICITED_FILE', 'UNSOLICITED_FILE']);
    assert.deepEqual(alice.events.imageProgress, []);

    const { id } = await bob.engine.sendImage(bId, png(3000));
    await run();
    await alice.engine.fetchImage(aId, id);
    await run();
    assert.equal(alice.events.imageData.length, 1);
    net.injectFile(bobPub, alicePub, id, new Uint8Array(sealedSizeRange(3000).min));
    await run();
    assert.deepEqual(codes(alice.events.warning), ['UNSOLICITED_FILE', 'UNSOLICITED_FILE', 'UNSOLICITED_FILE']);
    assert.equal(alice.events.imageData.length, 1);
  });

  test(`${mode}: a file whose size does not match the announcement is refused`, async (t) => {
    const {
      net, alice, bob, aId, bId, run, alicePub, bobPub,
    } = await filePair(t, make);
    const id = newMediaId();
    await bob.engine.send(bId, announceFor(id, 3000));
    await run();
    assert.deepEqual(alice.events.imageAnnounced.map((e) => e.id), [id]);

    await alice.engine.fetchImage(aId, id);
    await run();
    assert.deepEqual(codes(bob.events.warning), ['IMAGE_FETCH_REFUSED']);
    net.injectFile(bobPub, alicePub, id, new Uint8Array(sealedSizeRange(3000).max + 1));
    await run();
    assert.deepEqual(codes(alice.events.warning), ['IMAGE_FILE_SIZE']);
    assert.deepEqual(alice.events.imageFailed, [{ contactId: aId, id, reason: 'mismatch' }]);
    assertNothingShown(alice);
  });

  test(`${mode}: a requested file that does not open under the contact key is dropped`, async (t) => {
    const {
      net, alice, bob, aId, bId, run, alicePub, bobPub,
    } = await filePair(t, make);
    const forged = newMediaId();
    await bob.engine.send(bId, announceFor(forged, 3000));
    await run();
    await alice.engine.fetchImage(aId, forged);
    await run();
    net.injectFile(bobPub, alicePub, forged, new Uint8Array(sealedSizeRange(3000).min));
    await run();
    assert.deepEqual(alice.events.imageFailed, [{ contactId: aId, id: forged, reason: 'invalid' }]);
    assert.deepEqual(codes(alice.events.warning), ['BAD_IMAGE_FILE']);
    assertNothingShown(alice);
  });

  test(`${mode}: the sender holds ${MAX_HELD_PER_CONTACT} images per contact and the receiver ${MAX_PENDING_ANNOUNCEMENTS} announcements, oldest first out`, async (t) => {
    const {
      alice, bob, aId, bId, run,
    } = await filePair(t, make);
    const sent = [];
    for (let i = 0; i <= MAX_HELD_PER_CONTACT; i += 1) sent.push((await alice.engine.sendImage(aId, png(2000))).id);
    await run();
    await bob.engine.fetchImage(bId, sent[0]);
    await bob.engine.fetchImage(bId, sent.at(-1));
    await run();
    assert.deepEqual(codes(alice.events.warning), ['IMAGE_FETCH_REFUSED']);
    assert.deepEqual(bob.events.imageData.map((e) => e.id), [sent.at(-1)]);

    const ids = Array.from({ length: MAX_PENDING_ANNOUNCEMENTS + 1 }, () => newMediaId());
    for (const id of ids) await bob.engine.send(bId, announceFor(id, 2000));
    await run();
    assert.deepEqual(alice.events.imageFailed, [{ contactId: aId, id: ids[0], reason: 'dropped' }]);
    await assert.rejects(alice.engine.fetchImage(aId, ids[0]), { code: 'NOT_AVAILABLE' });
  });
}

for (const [mode, make] of Object.entries(FILE_MODES)) {
  async function cutPair(t) {
    const net = make();
    const tap = { cutOff: null };
    const tapped = Object.freeze({
      ...net.driver,
      open(context) {
        const conn = net.driver.open(context);
        conn.on('fileChunk', () => {
          tap.cutOff?.();
          tap.cutOff = null;
        });
        return conn;
      },
    });
    const alice = await makeUser(t, net);
    const bob = await makeUser(t, net, { drivers: [tapped] });
    const { aId, bId } = await connect(net, alice, bob);
    const alicePub = await pubOfUser(alice);
    return {
      net, tap, alice, bob, aId, bId, alicePub, run: () => settle(net, [alice.engine, bob.engine]),
    };
  }

  async function fetchCutOff(pair, id) {
    pair.tap.cutOff = () => pair.net.setOnline(pair.alicePub, false);
    await pair.bob.engine.fetchImage(pair.bId, id);
    await pair.run();
    pair.net.setOnline(pair.alicePub, true);
    await pair.run();
  }

  test(`${mode}: a transfer cut before its last chunk is interrupted, and after the reconnect the image arrives on the same file number`, async (t) => {
    const pair = await cutPair(t);
    const {
      net, bob, bId, alicePub, run,
    } = pair;
    const bytes = png(60_000);
    const { id } = await pair.alice.engine.sendImage(pair.aId, bytes);
    await run();
    await fetchCutOff(pair, id);
    assert.deepEqual(bob.events.imageFailed, [{ contactId: bId, id, reason: 'interrupted' }]);
    assert.ok(bob.events.imageProgress.length > 0);
    assert.ok(bob.events.imageProgress.at(-1).received < bob.events.imageProgress.at(-1).total);
    assertNothingShown(bob);

    await bob.engine.fetchImage(bId, id);
    await run();
    assert.deepEqual(bob.events.imageData.map((e) => e.bytes), [bytes]);
    const files = filesFrom(net, alicePub);
    assert.equal(files.length, 2);
    assert.equal(files[1].file, files[0].file);
  });

  if (mode.includes('tox')) {
    test(`${mode}: transfers killed by a dropped connection don't count against ${MAX_SERVES} serves`, async (t) => {
      const pair = await cutPair(t);
      const { bob, bId, run } = pair;
      const bytes = png(60_000);
      const { id } = await pair.alice.engine.sendImage(pair.aId, bytes);
      await run();
      for (let i = 0; i < MAX_SERVES; i += 1) await fetchCutOff(pair, id);
      assert.equal(bob.events.imageFailed.length, MAX_SERVES);
      assert.ok(bob.events.imageFailed.every((e) => e.reason === 'interrupted'));

      await bob.engine.fetchImage(bId, id);
      await run();
      assert.deepEqual(bob.events.imageData.map((e) => e.bytes), [bytes]);
      assert.ok(!codes(pair.alice.events.warning).includes('IMAGE_FETCH_REFUSED'));
    });
  }
}

for (const [mode, make] of only(PIECES_MODES, 'pieces, simplex-like')) {
  async function piecesPair(t, options) {
    const clock = { t: Date.UTC(2027, 0, 1) };
    const net = make(options);
    const users = await pair(t, net, 'request', { now: () => clock.t, retentionDefault: 'off' });
    return {
      net, clock, ...users, cap: imageMaxBytes(net.driver),
    };
  }

  test(`${mode}: a full-size image goes over in pieces and is held until fetched`, async (t) => {
    const {
      net, alice, bob, aId, bId, run, cap,
    } = await piecesPair(t);
    const bytes = png(cap, { w: 800, h: 600 });
    const total = Math.ceil(cap / PIECE);
    const { id, total: replied } = await alice.engine.sendImage(aId, bytes);
    assert.equal(replied, total);
    await run();

    assert.deepEqual(alice.events.imageProgress.map((e) => [e.contactId, e.id, e.sent, e.total]),
      Array.from({ length: total }, (_, i) => [aId, id, i + 1, total]));
    assert.deepEqual(bob.events.imageAnnounced, [{
      contactId: bId, id, mime: 'image/png', bytes: cap, w: 800, h: 600, expiring: true, route: net.driver.id,
    }]);
    assert.deepEqual(bob.events.imageProgress.map((e) => [e.received, e.total]), Array.from({ length: total }, (_, i) => [i + 1, total]));
    assert.deepEqual(bob.events.imageData, []);
    assert.deepEqual(bob.events.warning, []);
    assert.deepEqual(bob.events.message, []);

    const fetched = await bob.engine.fetchImage(bId, id);
    assert.equal(fetched.mime, 'image/png');
    assert.deepEqual(fetched.bytes, bytes);
    assert.equal(bob.events.imageData.length, 1);
    assert.deepEqual(bob.events.imageData[0].bytes, bytes);

    await assert.rejects(bob.engine.fetchImage(bId, id), { name: 'MediaError', code: 'NOT_AVAILABLE' });
    assert.deepEqual(bob.events.imageFailed, [{ contactId: bId, id, reason: 'not-available' }]);
    assert.deepEqual(await alice.engine.history(aId), []);
    assert.deepEqual(await bob.engine.history(bId), []);
  });

  test(`${mode}: pieces arriving last to first make the same image`, async (t) => {
    const {
      alice, bob, aId, bId, run, cap,
    } = await piecesPair(t);
    const bytes = png(cap);
    const { id, announce, pieces } = imageFrames(bytes, cap, { pieceBytes: PIECE });
    await sendFrames(bob, bId, [announce, ...pieces.toReversed()]);
    await run();
    assert.equal(alice.events.imageAnnounced.length, 1);
    assert.deepEqual((await alice.engine.fetchImage(aId, id)).bytes, bytes);
    assert.deepEqual(await alice.engine.history(aId), []);
    assert.deepEqual(await bob.engine.history(bId), []);
  });

  test(`${mode}: unknown, duplicate and out-of-range pieces fail cleanly`, async (t) => {
    const {
      alice, bob, aId, bId, run, cap,
    } = await piecesPair(t);
    const { id, announce, pieces } = imageFrames(png(5000), cap, { pieceBytes: PIECE });
    await sendFrames(bob, bId, [
      encodePiece({
        id: newMediaId(), i: 0, n: 1, data: new Uint8Array(10),
      }),
      announce,
      pieces[0],
      pieces[0],
      frameText({
        t: 'p', id, i: 3, n: 3, data: toBase64(new Uint8Array(10)),
      }),
    ]);
    await run();
    assert.deepEqual(alice.events.imageAnnounced.map((e) => e.id), [id]);
    assert.deepEqual(alice.events.imageProgress.map((e) => [e.received, e.total]), [[1, 2]]);
    assert.deepEqual(codes(alice.events.warning), ['BAD_IMAGE_FRAME']);
    assertNothingShown(alice);
    await assert.rejects(alice.engine.fetchImage(aId, id), { name: 'MediaError', code: 'NOT_READY' });

    await sendFrames(bob, bId, pieces.slice(1));
    await run();
    assert.equal((await alice.engine.fetchImage(aId, id)).bytes.length, 5000);
  });

  test(`${mode}: a header that does not match the announcement, more pieces than announced, or bytes that are no image fail the image`, async (t) => {
    const {
      alice, bob, aId, bId, run, cap,
    } = await piecesPair(t);
    const bytes = png(5000, { w: 40, h: 30 });
    const real = imageFrames(bytes, cap, { pieceBytes: PIECE });
    const wrongSize = newMediaId();
    const wrongCount = newMediaId();
    const notImage = newMediaId();
    const junk = new Uint8Array(3000).fill(7);
    await sendFrames(bob, bId, [
      announceFor(wrongSize, 5000, { w: 41, h: 30 }),
      ...real.pieces.map((text) => text.replace(real.id, wrongSize)),
      announceFor(wrongCount, 5000),
      encodePiece({
        id: wrongCount, i: 0, n: 4, data: bytes.slice(0, PIECE),
      }),
      announceFor(notImage, 3000),
      encodePiece({
        id: notImage, i: 0, n: 1, data: junk,
      }),
    ]);
    await run();
    assert.deepEqual(alice.events.imageFailed, [
      { contactId: aId, id: wrongSize, reason: 'mismatch' },
      { contactId: aId, id: wrongCount, reason: 'mismatch' },
      { contactId: aId, id: notImage, reason: 'mismatch' },
    ]);
    assertNothingShown(alice);
    await assert.rejects(alice.engine.fetchImage(aId, wrongSize), { code: 'NOT_AVAILABLE' });
    await assert.rejects(alice.engine.fetchImage(aId, notImage), { code: 'NOT_AVAILABLE' });
  });

  test(`${mode}: the inbox holds at most ${MEDIA_MAX_PENDING_PER_PEER} unfetched images per contact, oldest first out`, async (t) => {
    const {
      alice, bob, aId, bId, run, cap,
    } = await piecesPair(t);
    const sets = Array.from({ length: MEDIA_MAX_PENDING_PER_PEER + 1 }, () => imageFrames(png(3000), cap, { pieceBytes: PIECE }));
    for (const { announce } of sets) await bob.engine.send(bId, announce);
    await run();
    assert.equal(alice.events.imageAnnounced.length, MEDIA_MAX_PENDING_PER_PEER + 1);
    assert.deepEqual(alice.events.imageFailed, [{ contactId: aId, id: sets[0].id, reason: 'dropped' }]);
    await sendFrames(bob, bId, sets[0].pieces);
    await run();
    await assert.rejects(alice.engine.fetchImage(aId, sets[0].id), { code: 'NOT_AVAILABLE' });
    await sendFrames(bob, bId, sets.at(-1).pieces);
    await run();
    assert.equal((await alice.engine.fetchImage(aId, sets.at(-1).id)).bytes.length, 3000);
  });

  test(`${mode}: an image whose pieces stop coming times out after 10 minutes`, async (t) => {
    const {
      alice, bob, aId, bId, run, clock, cap,
    } = await piecesPair(t);
    const { id, announce, pieces } = imageFrames(png(5000), cap, { pieceBytes: PIECE });
    await sendFrames(bob, bId, [announce, pieces[0]]);
    await run();
    clock.t += 600_001;
    await assert.rejects(alice.engine.fetchImage(aId, id), { code: 'NOT_AVAILABLE' });
    assert.deepEqual(alice.events.imageFailed.map((e) => e.reason), ['timeout', 'not-available']);
    await sendFrames(bob, bId, pieces.slice(1));
    await run();
    assert.equal(alice.events.imageProgress.length, 1);
    assertNothingShown(alice);
  });

  test(`${mode}: sendImage answers once the image is queued, before the driver has any piece, then counts pieces as they go`, async (t) => {
    const net = make();
    const cap = imageMaxBytes(net.driver);
    const {
      gate, alice, bob, aId, run,
    } = await gatedPair(t, net);
    gate.held = true;
    const reply = await alice.engine.sendImage(aId, png(cap));
    const total = Math.ceil(cap / PIECE);
    assert.equal(reply.total, total);
    assert.equal(typeof reply.id, 'string');
    assert.deepEqual(alice.events.imageProgress, []);
    await until(() => gate.waiting.length === 1);
    gate.release();
    await run();
    assert.deepEqual(alice.events.imageProgress.map((e) => [e.contactId, e.id, e.sent, e.total]),
      Array.from({ length: total }, (_, i) => [aId, reply.id, i + 1, total]));
    assert.equal(bob.events.imageAnnounced.length, 1);
    assert.equal(bob.events.imageProgress.at(-1).received, total);
  });

  test(`${mode}: a text sent during an image answers queued at once and goes after the pieces, each sent once`, async (t) => {
    const net = make();
    const cap = imageMaxBytes(net.driver);
    const {
      gate, alice, bob, aId, run,
    } = await gatedPair(t, net);
    gate.held = true;
    await alice.engine.sendImage(aId, png(cap));
    const sent = await alice.engine.send(aId, 'after the picture');
    assert.equal(sent.status, 'queued');
    gate.release();
    await run();
    const sentIds = alice.events.sent.map((e) => e.localId);
    assert.equal(new Set(sentIds).size, sentIds.length);
    assert.equal(sentIds.at(-1), sent.localId);
    assert.deepEqual(bob.events.message.map((m) => m.text), ['after the picture']);
    assert.equal(bob.events.imageProgress.length, Math.ceil(cap / PIECE));
  });

  test(`${mode}: rotating the key mid-send drops the rest of the image and says so to the sender`, async (t) => {
    const net = make();
    const cap = imageMaxBytes(net.driver);
    const { gate, alice, aId, run } = await gatedPair(t, net);
    gate.held = true;
    const { id } = await alice.engine.sendImage(aId, png(cap));
    const rotating = alice.engine.rotateKey(aId);
    await until(() => alice.events.imageFailed.length === 1);
    gate.release();
    await rotating;
    await run();
    assert.deepEqual(alice.events.imageFailed, [{ contactId: aId, id, reason: 'dropped' }]);
    assert.deepEqual(alice.events.imageProgress, []);
  });

  test(`${mode}: locking mid-send stops the pieces and emits nothing more`, async (t) => {
    const net = make();
    const cap = imageMaxBytes(net.driver);
    const { gate, alice, aId } = await gatedPair(t, net);
    gate.held = true;
    await alice.engine.sendImage(aId, png(cap));
    await until(() => gate.waiting.length === 1);
    const progress = alice.events.imageProgress;
    const stopping = alice.engine.stop();
    gate.release();
    await stopping;
    const callsAtStop = gate.calls;
    await new Promise((resume) => { setTimeout(resume, 50); });
    assert.deepEqual(progress, []);
    assert.equal(gate.calls, callsAtStop);
  });

  test(`${mode}: locking mid-send behind a slow store write sends no more pieces`, async (t) => {
    const net = make();
    const cap = imageMaxBytes(net.driver);
    const { gate, alice, aId } = await gatedPair(t, net);
    const slots = holdSlotFiles(t, alice.dataDir);
    gate.held = true;
    await alice.engine.sendImage(aId, png(cap));
    await until(() => gate.waiting.length === 1);
    const write = slots.hold('rename', slots.slotFile(alice.session.slotId));
    const retention = alice.engine.setRetention(aId, '1d');
    await write.reached;
    const callsAtLock = gate.calls;
    const stopping = alice.engine.stop();
    gate.release();
    write.release();
    await Promise.allSettled([retention, stopping]);
    assert.deepEqual(alice.events.imageProgress, []);
    assert.equal(gate.calls, callsAtLock);
  });
}

test('pieces, simplex-like: a piece the driver refuses is sent again by itself, with one SEND_FAILED warning', async (t) => {
  const net = PIECES_MODES['pieces, simplex-like']({ outboxRetryMs: [20, 40, 60] });
  const cap = imageMaxBytes(net.driver);
  const total = Math.ceil(cap / PIECE);
  const {
    gate, alice, bob, aId, run,
  } = await gatedPair(t, net);
  gate.fail = 3;
  const { id } = await alice.engine.sendImage(aId, png(cap));
  await until(() => alice.events.imageProgress.length === total);
  await run();
  assert.deepEqual(codes(alice.events.warning), ['SEND_FAILED']);
  assert.equal(alice.events.imageProgress.at(-1).id, id);
  assert.equal(bob.events.imageProgress.at(-1).received, total);
});

test('pieces, tox-like: a piece the driver refuses waits for the peer to come back, without a warning', async (t) => {
  const net = PIECES_MODES['pieces, tox-like']();
  const cap = imageMaxBytes(net.driver);
  const total = Math.ceil(cap / PIECE);
  const {
    gate, alice, bob, aId, run,
  } = await gatedPair(t, net);
  gate.fail = 1;
  await alice.engine.sendImage(aId, png(cap));
  await run();
  assert.deepEqual(alice.events.imageProgress, []);
  const bobPub = await pubOfUser(bob);
  net.setOnline(bobPub, false);
  await run();
  net.setOnline(bobPub, true);
  await run();
  assert.deepEqual(alice.events.warning, []);
  assert.equal(alice.events.imageProgress.length, total);
  assert.equal(bob.events.imageProgress.at(-1).received, total);
});

for (const [mode, make] of only(FILE_MODES, 'file, tox-like')) {
  async function keptPair(t) {
    const net = make();
    const alice = await makeUser(t, net);
    const bob = await makeUser(t, net);
    const { aId, bId } = await connect(net, alice, bob);
    return {
      net, alice, bob, aId, bId,
    };
  }

  const runAll = (net, ...users) => settle(net, users.map((u) => u.engine));

  test(`${mode}: after both sides restart, a tap fetches the image from the sender's cell`, async (t) => {
    const pair = await keptPair(t);
    const bytes = png(20_000, { w: 300, h: 200 });
    const { id } = await pair.alice.engine.sendImage(pair.aId, bytes);
    await runAll(pair.net, pair.alice, pair.bob);
    const alice = await restart(t, pair.net, pair.alice);
    const bob = await restart(t, pair.net, pair.bob);
    await runAll(pair.net, alice, bob);
    const [line] = (await bob.engine.history(pair.bId)).filter((l) => l.image);
    assert.equal(line.image.state, 'announced');
    await bob.engine.fetchImage(pair.bId, id);
    await runAll(pair.net, alice, bob);
    assert.deepEqual(bob.events.imageData.map((e) => e.bytes), [bytes]);
    assert.deepEqual(alice.events.warning, []);
  });

  test(`${mode}: a receiver that restarts before tapping still gets the image`, async (t) => {
    const pair = await keptPair(t);
    const bytes = png(8000);
    const { id } = await pair.alice.engine.sendImage(pair.aId, bytes);
    await runAll(pair.net, pair.alice, pair.bob);
    const bob = await restart(t, pair.net, pair.bob);
    await runAll(pair.net, pair.alice, bob);
    assert.deepEqual(bob.events.imageAnnounced, [], 'a restored announce is not announced again');
    await bob.engine.fetchImage(pair.bId, id);
    await runAll(pair.net, pair.alice, bob);
    assert.deepEqual(bob.events.imageData.map((e) => e.bytes), [bytes]);
  });

  test(`${mode}: a sender whose cell was taken by another image refuses the fetch and sends no file`, async (t) => {
    const pair = await keptPair(t);
    const { id } = await pair.alice.engine.sendImage(pair.aId, png(8000));
    await runAll(pair.net, pair.alice, pair.bob);
    const alice = await restart(t, pair.net, pair.alice);
    const cell = alice.session.history.messages.find((m) => m.i?.id === id).i.cell;
    await alice.session.imageCells.write(cell, new Uint8Array(9000).fill(5));
    await runAll(pair.net, alice, pair.bob);
    const alicePub = await pubOfUser(alice);
    const before = filesFrom(pair.net, alicePub).length;
    await pair.bob.engine.fetchImage(pair.bId, id);
    await runAll(pair.net, alice, pair.bob);
    assert.deepEqual(codes(alice.events.warning), ['IMAGE_FETCH_REFUSED']);
    assert.equal(filesFrom(pair.net, alicePub).length, before);
    assert.deepEqual(pair.bob.events.imageData, []);
  });

  test(`${mode}: of ${MAX_PENDING_ANNOUNCEMENTS + 1} restored announces the newest ${MAX_PENDING_ANNOUNCEMENTS} are kept`, async (t) => {
    const pair = await keptPair(t);
    const ids = [];
    for (let i = 0; i <= MAX_PENDING_ANNOUNCEMENTS; i += 1) {
      ids.push((await pair.alice.engine.sendImage(pair.aId, png(3000))).id);
      await runAll(pair.net, pair.alice, pair.bob);
    }
    const bob = await restart(t, pair.net, pair.bob);
    await runAll(pair.net, pair.alice, bob);
    await assert.rejects(bob.engine.fetchImage(pair.bId, ids[0]), { code: 'NOT_AVAILABLE' });
    assert.equal((await bob.engine.fetchImage(pair.bId, ids[1])).id, ids[1]);
    assert.equal((await bob.engine.fetchImage(pair.bId, ids.at(-1))).id, ids.at(-1));
    await runAll(pair.net, pair.alice, bob);
    assert.equal(bob.events.imageData.length, 2);
  });
}

for (const [mode, make] of Object.entries(FILE_MODES)) {
  test(`${mode}: an image announced in one 10-minute slot and fetched in a later one opens, and an announce without a key warns`, async (t) => {
    const net = make();
    const clock = { t: Date.UTC(2027, 0, 1) + 9 * 60 * 1000 };
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net, 'request', { now: () => clock.t });
    await alice.engine.setRetention(aId, '1h');
    const bytes = png(20_000, { w: 800, h: 600 });
    const { id } = await alice.engine.sendImage(aId, bytes);
    await run();
    assert.deepEqual(bob.events.imageAnnounced.map((e) => e.id), [id]);

    clock.t += 25 * 60 * 1000;
    await bob.engine.fetchImage(bId, id);
    await run();
    assert.deepEqual(bob.events.imageData, [{
      contactId: bId, id, mime: 'image/png', bytes,
    }]);

    await alice.engine.send(aId, frameText({
      t: 'a', id: newMediaId(), mime: 'image/png', bytes: 3000, w: 40, h: 30,
    }));
    await run();
    assert.deepEqual(codes(bob.events.warning), ['BAD_IMAGE_FRAME']);
    assert.equal(bob.events.imageAnnounced.length, 1);
  });
}

const noRing = (session) => Object.create(session, { ring: { value: undefined } });
const asGroupImages = (session) => Object.create(session, {
  history: { get: () => ({ v: 1, messages: session.history.messages.map((m) => (m.i ? { ...m, g: 'some-group' } : m)) }) },
});
const refusedAs = (...allowed) => (error) => error.name === 'VaultError' && allowed.includes(error.code);
const exportEvents = (user) => user.events.imageExportable;
const imageLineOf = async (user, contactId, id) => (await user.engine.history(contactId)).find((l) => l.image?.id === id);
const sentCount = async (net, user) => sentBy(net, await user.engine.myAddress()).length;

async function exportPair(t, make, options = {}) {
  const net = make();
  const p = await pair(t, net, 'request', options);
  return { net, ...p };
}

async function delivered(p, bytes, sendOptions = {}, { from = 'alice' } = {}) {
  const [sender, senderContact, receiver, receiverContact] = from === 'alice' ? [p.alice, p.aId, p.bob, p.bId] : [p.bob, p.bId, p.alice, p.aId];
  const { id } = await sender.engine.sendImage(senderContact, bytes, sendOptions);
  await p.run();
  await receiver.engine.fetchImage(receiverContact, id);
  await p.run();
  return id;
}

async function assertUnmoved(p, check) {
  const lines = await p.bob.engine.history(p.bId);
  const sent = await sentCount(p.net, p.bob);
  await check();
  await p.run();
  assert.deepEqual(await p.bob.engine.history(p.bId), lines);
  assert.deepEqual(exportEvents(p.bob), []);
  assert.deepEqual(codes(p.bob.events.warning), []);
  assert.equal(await sentCount(p.net, p.bob), sent, 'nothing goes back');
}

for (const [mode, make] of Object.entries(ONE_PER_MEDIA)) {
  test(`${mode}: the receiver exports an image only after its sender allows it, and the sender exports its own with nothing sent`, async (t) => {
    const p = await exportPair(t, make);
    const bytes = png(5000);
    const id = await delivered(p, bytes, { expiring: false });
    await assert.rejects(p.bob.engine.exportImage(p.bId, { imageId: id }), refusedAs('NOT_EXPORTABLE'));
    assert.deepEqual([(await imageLineOf(p.bob, p.bId, id)).image.exportable, (await imageLineOf(p.bob, p.bId, id)).image.own], [false, false]);
    assert.deepEqual([(await imageLineOf(p.alice, p.aId, id)).image.exportable, (await imageLineOf(p.alice, p.aId, id)).image.own], [false, true]);

    const wire = p.net.wire.length;
    const mine = await p.alice.engine.exportImage(p.aId, { imageId: id });
    assert.deepEqual([mine.mime, mine.bytes], ['image/png', bytes]);
    await p.run();
    assert.equal(p.net.wire.length, wire, 'exporting sends nothing');
    assert.deepEqual(exportEvents(p.bob), []);

    assert.deepEqual(await p.alice.engine.allowExport(p.aId, { imageId: id }), { id });
    await p.run();
    assert.deepEqual(exportEvents(p.bob), [{ contactId: p.bId, id }]);
    assert.equal((await imageLineOf(p.alice, p.aId, id)).image.exportable, true);
    const line = await imageLineOf(p.bob, p.bId, id);
    assert.deepEqual([line.image.exportable, line.image.own, line.image.expiring], [true, false, false]);

    const allowedWire = p.net.wire.length;
    assert.deepEqual((await p.bob.engine.exportImage(p.bId, { imageId: id })).bytes, bytes);
    assert.deepEqual((await p.bob.engine.exportImage(p.bId, { historyId: line.id })).bytes, bytes);
    await p.run();
    assert.equal(p.net.wire.length, allowedWire, 'the sender is told nothing about an export');

    await p.alice.engine.allowExport(p.aId, { historyId: (await imageLineOf(p.alice, p.aId, id)).id });
    await p.run();
    assert.equal(exportEvents(p.bob).length, 1, 'a repeated permission is not announced again');
    assert.deepEqual(codes([...p.alice.events.warning, ...p.bob.events.warning]), []);

    const again = await restart(t, p.net, p.bob);
    assert.equal((await imageLineOf(again, p.bId, id)).image.exportable, true);
    assert.deepEqual((await again.engine.exportImage(p.bId, { imageId: id })).bytes, bytes);
  });

  for (const ring of [true, false]) {
    test(`${mode}: an expiring image has no exit ${ring ? 'with' : 'without'} a key ring: the frame is ignored and allowExport, exportImage and keepInVault refuse`, async (t) => {
      const p = await exportPair(t, make, ring ? {} : { wrapSession: noRing });
      const id = await delivered(p, png(5000), { expiring: true });
      await assertUnmoved(p, async () => {
        await sendFrames(p.alice, p.aId, [encodeExport({ id })]);
      });
      await assert.rejects(p.alice.engine.allowExport(p.aId, { imageId: id }), refusedAs('EXPIRING'));
      await assert.rejects(p.alice.engine.exportImage(p.aId, { imageId: id }), refusedAs('EXPIRING'));
      await assert.rejects(p.bob.engine.exportImage(p.bId, { imageId: id }), refusedAs('EXPIRING'));
      await assert.rejects(p.bob.engine.keepInVault(p.bId, { imageId: id }), refusedAs('EXPIRING', 'NOT_AVAILABLE'));
      await assert.rejects(p.alice.engine.keepInVault(p.aId, { imageId: id }), refusedAs('EXPIRING', 'NOT_AVAILABLE'));
      assert.deepEqual(await p.bob.engine.vaultFiles(), []);
      assert.deepEqual(exportEvents(p.bob), []);
      if (!ring) {
        for (const user of [p.alice, p.bob]) assert.deepEqual(user.session.history.messages.filter((m) => m.i), [], 'not kept without a ring');
        await assert.rejects(p.bob.engine.sealShownImage(p.bId, id), refusedAs('NOT_AVAILABLE'));
      }
    });
  }

  test(`${mode}: a shown expiring image stays expiring when its sender announces the id again without a lifetime`, async (t) => {
    const p = await exportPair(t, make, { retentionDefault: 'off' });
    const bytes = png(5000);
    const id = await delivered(p, bytes, { expiring: true });
    await p.alice.engine.setRetention(p.aId, 'forever');
    await sendFrames(p.alice, p.aId, [announceFor(id, bytes.length), encodeExport({ id })]);
    await p.run();
    assert.deepEqual(exportEvents(p.bob), []);
    await assert.rejects(p.bob.engine.exportImage(p.bId, { imageId: id }), refusedAs('EXPIRING'));
    await assert.rejects(p.bob.engine.keepInVault(p.bId, { imageId: id }), refusedAs('EXPIRING', 'NOT_AVAILABLE'));
  });

  test(`${mode}: a permission frame from another contact, for an unknown id, for an image this profile sent, before its announce, or for a group entry changes nothing`, async (t) => {
    const p = await exportPair(t, make);
    const carol = await makeUser(t, p.net);
    const { aId: carolToBob } = await connect(p.net, carol, p.bob, 'request', { bName: 'Carol' });
    const everyone = () => settle(p.net, [p.alice.engine, p.bob.engine, carol.engine]);
    const bytes = png(5000);
    const id = await delivered(p, bytes, { expiring: false });
    const sentByBob = await delivered(p, png(4000), { expiring: false }, { from: 'bob' });
    const early = newMediaId();
    await p.alice.engine.setRetention(p.aId, 'forever');
    await everyone();

    await assertUnmoved(p, async () => {
      await sendFrames(carol, carolToBob, [encodeExport({ id })]);
      await sendFrames(p.alice, p.aId, [encodeExport({ id: newMediaId() }), encodeExport({ id: sentByBob }), encodeExport({ id: early })]);
      await everyone();
    });
    await assert.rejects(p.bob.engine.exportImage(p.bId, { imageId: id }), refusedAs('NOT_EXPORTABLE'));
    assert.equal((await imageLineOf(p.bob, p.bId, sentByBob)).image.exportable, false);

    await sendFrames(p.alice, p.aId, [announceFor(early, 3000)]);
    await p.run();
    await assert.rejects(p.bob.engine.exportImage(p.bId, { imageId: early }), refusedAs('NOT_EXPORTABLE'), 'a frame before its announce is not remembered');
    assert.deepEqual(exportEvents(p.bob), []);

    const grouped = await restart(t, p.net, p.bob, p.bob.pin, { wrapSession: asGroupImages });
    await sendFrames(p.alice, p.aId, [encodeExport({ id })]);
    await settle(p.net, [p.alice.engine, grouped.engine]);
    assert.deepEqual(exportEvents(grouped), []);
    assert.deepEqual(codes(grouped.events.warning), []);
    await assert.rejects(grouped.engine.exportImage(p.bId, { imageId: id }), refusedAs('NOT_AVAILABLE'));
    assert.ok(grouped.session.history.messages.filter((m) => m.i).every((m) => m.i.o === undefined));
  });

  test(`${mode}: an image shown but not kept becomes exportable for the session only`, async (t) => {
    const p = await exportPair(t, make, { retentionDefault: 'off' });
    const bytes = png(5000);
    const id = await delivered(p, bytes, { expiring: false });
    assert.deepEqual(p.bob.session.history.messages, []);
    await assert.rejects(p.bob.engine.exportImage(p.bId, { imageId: id }), refusedAs('NOT_EXPORTABLE'));
    assert.deepEqual((await p.alice.engine.exportImage(p.aId, { imageId: id })).bytes, bytes);
    await p.alice.engine.allowExport(p.aId, { imageId: id });
    await p.run();
    assert.deepEqual(exportEvents(p.bob), [{ contactId: p.bId, id }]);
    assert.deepEqual((await p.bob.engine.exportImage(p.bId, { imageId: id })).bytes, bytes);
    await p.alice.engine.allowExport(p.aId, { imageId: id });
    await p.run();
    assert.equal(exportEvents(p.bob).length, 1);
    assert.deepEqual(p.bob.session.history.messages, [], 'nothing is stored for it');
    const again = await restart(t, p.net, p.bob);
    await assert.rejects(again.engine.exportImage(p.bId, { imageId: id }), refusedAs('NOT_AVAILABLE'));
  });

  test(`${mode}: a permission frame for an image id the session does not hold changes nothing and gives no warning`, async (t) => {
    const p = await exportPair(t, make);
    const id = await delivered(p, png(5000), { expiring: false });
    const silentFor = async (user) => {
      const carol = await makeUser(t, p.net);
      const { aId: carolToUser, bId: userToCarol } = await connect(p.net, carol, user, 'request', { bName: 'Carol' });
      const engines = [carol.engine, user.engine];
      await settle(p.net, engines);
      const sent = await sentCount(p.net, user);
      const warned = user.events.warning.length;
      await sendFrames(carol, carolToUser, [encodeExport({ id }), 'after the frame']);
      await settle(p.net, engines);
      assert.deepEqual(user.events.message.map((m) => m.text), ['after the frame'], 'the frame was delivered before this text');
      await assert.rejects(user.engine.exportImage(userToCarol, { imageId: id }), refusedAs('NOT_AVAILABLE'));
      return {
        events: exportEvents(user).length,
        warnings: codes(user.events.warning.slice(warned)),
        sentBack: (await sentCount(p.net, user)) - sent,
        images: user.session.history.messages.filter((m) => m.i).length,
        vault: (await user.engine.vaultFiles()).length,
      };
    };
    const duress = await restart(t, p.net, p.bob, p.bob.duressPin);
    assert.equal(duress.outcome, 'duress');
    assert.deepEqual(await duress.engine.contacts(), [], 'the old contact cannot reach this session');
    const inDuress = await silentFor(duress);
    const inNormal = await silentFor(await makeUser(t, p.net));
    assert.deepEqual(inDuress, inNormal);
    assert.deepEqual([inDuress.events, inDuress.warnings, inDuress.images, inDuress.vault], [0, [], 0, 0]);
  });

  test(`${mode}: an image first shown as expiring stays expiring when keeping is turned on and its sender announces it again without a lifetime`, async (t) => {
    const p = await exportPair(t, make, { retentionDefault: 'off' });
    const bytes = png(5000);
    const id = await delivered(p, bytes, { expiring: true });
    await p.bob.engine.setRetention(p.bId, 'forever');
    await p.alice.engine.setRetention(p.aId, 'forever');
    await sendFrames(p.alice, p.aId, [announceFor(id, bytes.length), encodeExport({ id })]);
    await p.run();
    assert.deepEqual(exportEvents(p.bob), []);
    assert.deepEqual((await p.bob.engine.history(p.bId)).filter((l) => l.image), [], 'the second announce keeps nothing');
    await assert.rejects(p.bob.engine.exportImage(p.bId, { imageId: id }), refusedAs('EXPIRING'));
    await assert.rejects(p.bob.engine.keepInVault(p.bId, { imageId: id }), refusedAs('EXPIRING', 'NOT_AVAILABLE'));
  });

  test(`${mode}: a contact who announces back an id this profile sent does not replace the sent image or what may be exported`, async (t) => {
    const p = await exportPair(t, make, { retentionDefault: 'off' });
    const bytes = png(5000);
    const other = png(5000, { w: 41 });
    const id = await delivered(p, bytes, { expiring: false }, { from: 'bob' });
    await p.alice.engine.setRetention(p.aId, 'forever');
    await sendFrames(p.alice, p.aId, [announceFor(id, other.length, { w: 41 })]);
    await p.run();
    await p.bob.engine.fetchImage(p.bId, id).catch(() => {});
    await p.run();
    assert.deepEqual((await p.bob.engine.exportImage(p.bId, { imageId: id })).bytes, bytes);
    assert.deepEqual(exportEvents(p.bob), []);
  });
}

const askEvents = (user) => user.events.imageExportAsked;

async function assertNoAskLands(net, user, engines, send) {
  const sent = await sentCount(net, user);
  const asked = askEvents(user).length;
  await send();
  await settle(net, engines);
  assert.equal(askEvents(user).length, asked, 'no event');
  assert.deepEqual(codes(user.events.warning), [], 'no warning');
  assert.equal(await sentCount(net, user), sent, 'nothing goes back');
}

for (const [mode, make] of Object.entries(ONE_PER_MEDIA)) {
  test(`${mode}: an ask reaches the sender once per session, a second ask is refused until the next unlock, and allowing after it lets the receiver export`, async (t) => {
    const p = await exportPair(t, make);
    const bytes = png(5000);
    const id = await delivered(p, bytes, { expiring: false });
    const sentByAlice = await sentCount(p.net, p.alice);

    assert.deepEqual(await p.bob.engine.askExport(p.bId, { imageId: id }), { id });
    await p.run();
    assert.deepEqual(askEvents(p.alice), [{ contactId: p.aId, id }]);
    await assert.rejects(p.bob.engine.askExport(p.bId, { imageId: id }), refusedAs('ALREADY_ASKED'));
    await assert.rejects(p.bob.engine.askExport(p.bId, { historyId: (await imageLineOf(p.bob, p.bId, id)).id }), refusedAs('ALREADY_ASKED'));
    await sendFrames(p.bob, p.bId, [encodeExportRequest({ id })]);
    await p.run();
    assert.equal(askEvents(p.alice).length, 1, 'a repeat emits nothing more');
    assert.equal(await sentCount(p.net, p.alice), sentByAlice, 'the sender sends nothing in answer');
    assert.deepEqual(exportEvents(p.bob), []);
    assert.deepEqual(codes([...p.alice.events.warning, ...p.bob.events.warning]), []);
    assert.equal((await imageLineOf(p.alice, p.aId, id)).image.exportable, false, 'an ask allows nothing');

    const again = await restart(t, p.net, p.bob);
    const run = () => settle(p.net, [p.alice.engine, again.engine]);
    assert.deepEqual(await again.engine.askExport(p.bId, { imageId: id }), { id });
    await run();
    assert.equal(askEvents(p.alice).length, 1);

    await p.alice.engine.allowExport(p.aId, { imageId: id });
    await run();
    assert.deepEqual((await again.engine.exportImage(p.bId, { imageId: id })).bytes, bytes);
    await assert.rejects(again.engine.askExport(p.bId, { imageId: id }), refusedAs('NOT_AVAILABLE', 'ALREADY_ASKED'));

    const aliceAgain = await restart(t, p.net, p.alice);
    await sendFrames(again, p.bId, [encodeExportRequest({ id })]);
    await settle(p.net, [aliceAgain.engine, again.engine]);
    assert.deepEqual(askEvents(aliceAgain), [{ contactId: p.aId, id }], 'an ask for an image already allowed still shows, so the sender can allow again');
  });

  test(`${mode}: asking for an own, expiring, already exportable, unknown or group image is refused and sends nothing`, async (t) => {
    const p = await exportPair(t, make);
    const own = await delivered(p, png(4000), { expiring: false }, { from: 'bob' });
    const expiring = await delivered(p, png(4100), { expiring: true });
    const allowed = await delivered(p, png(4200), { expiring: false });
    const plain = await delivered(p, png(4300), { expiring: false });
    await p.alice.engine.allowExport(p.aId, { imageId: allowed });
    await p.run();
    const sent = await sentCount(p.net, p.bob);
    await assert.rejects(p.bob.engine.askExport(p.bId, { imageId: own }), refusedAs('NOT_AVAILABLE'));
    await assert.rejects(p.bob.engine.askExport(p.bId, { imageId: expiring }), refusedAs('EXPIRING'));
    await assert.rejects(p.bob.engine.askExport(p.bId, { imageId: allowed }), refusedAs('NOT_AVAILABLE'));
    await assert.rejects(p.bob.engine.askExport(p.bId, { imageId: newMediaId() }), refusedAs('NOT_AVAILABLE'));
    await assert.rejects(p.bob.engine.askExport(p.bId, {}), refusedAs('NOT_AVAILABLE'));
    await p.run();
    assert.equal(await sentCount(p.net, p.bob), sent);
    assert.deepEqual(askEvents(p.alice), []);

    const grouped = await restart(t, p.net, p.bob, p.bob.pin, { wrapSession: asGroupImages });
    await assert.rejects(grouped.engine.askExport(p.bId, { imageId: plain }), refusedAs('NOT_AVAILABLE'));
    await settle(p.net, [p.alice.engine, grouped.engine]);
    assert.deepEqual(askEvents(p.alice), []);
  });

  test(`${mode}: a request for an image the contact sent, an unknown id, an expiring image, another contact's image or a group entry lands nowhere, and nothing goes back`, async (t) => {
    const p = await exportPair(t, make);
    const carol = await makeUser(t, p.net);
    const { aId: carolToAlice } = await connect(p.net, carol, p.alice, 'request', { bName: 'Carol' });
    const everyone = [p.alice.engine, p.bob.engine, carol.engine];
    const toBob = await delivered(p, png(4000), { expiring: false });
    const fromBob = await delivered(p, png(4100), { expiring: false }, { from: 'bob' });
    const expiring = await delivered(p, png(4200), { expiring: true });
    await p.bob.engine.setRetention(p.bId, 'forever');
    await settle(p.net, everyone);

    await assertNoAskLands(p.net, p.alice, everyone, async () => {
      await sendFrames(p.bob, p.bId, [fromBob, newMediaId(), expiring].map((id) => encodeExportRequest({ id })));
      await sendFrames(carol, carolToAlice, [encodeExportRequest({ id: toBob })]);
    });

    const grouped = await restart(t, p.net, p.alice, p.alice.pin, { wrapSession: asGroupImages });
    await assertNoAskLands(p.net, grouped, [grouped.engine, p.bob.engine], () => sendFrames(p.bob, p.bId, [encodeExportRequest({ id: toBob })]));
  });

  test(`${mode}: a request for an image id the session never sent raises no event and no warning`, async (t) => {
    const p = await exportPair(t, make);
    const id = await delivered(p, png(5000), { expiring: false });
    const silentFor = async (user) => {
      const carol = await makeUser(t, p.net);
      const { aId: carolToUser } = await connect(p.net, carol, user, 'request', { bName: 'Carol' });
      const engines = [carol.engine, user.engine];
      await settle(p.net, engines);
      const sent = await sentCount(p.net, user);
      const warned = user.events.warning.length;
      await sendFrames(carol, carolToUser, [encodeExportRequest({ id }), 'after the frame']);
      await settle(p.net, engines);
      assert.deepEqual(user.events.message.map((m) => m.text), ['after the frame'], 'the frame was delivered before this text');
      return { events: askEvents(user).length, warnings: codes(user.events.warning.slice(warned)), sentBack: (await sentCount(p.net, user)) - sent };
    };
    const duress = await restart(t, p.net, p.alice, p.alice.duressPin);
    assert.equal(duress.outcome, 'duress');
    assert.deepEqual(await duress.engine.contacts(), [], 'the old contact cannot reach this session');
    const inDuress = await silentFor(duress);
    const inNormal = await silentFor(await makeUser(t, p.net));
    assert.deepEqual(inDuress, inNormal);
    assert.deepEqual([inDuress.events, inDuress.warnings], [0, []]);
  });

  test(`${mode}: with keep time off, a request for an image the contact sent or for an expiring shown image lands nowhere`, async (t) => {
    const p = await exportPair(t, make, { retentionDefault: 'off' });
    const fromBob = await delivered(p, png(4100), { expiring: false }, { from: 'bob' });
    const expiring = await delivered(p, png(4200), { expiring: true });
    const lasting = await delivered(p, png(4300), { expiring: false });
    assert.deepEqual(p.alice.session.history.messages, []);
    await assertNoAskLands(p.net, p.alice, [p.alice.engine, p.bob.engine], () => sendFrames(p.bob, p.bId, [fromBob, expiring].map((id) => encodeExportRequest({ id }))));
    await sendFrames(p.bob, p.bId, [encodeExportRequest({ id: lasting })]);
    await p.run();
    assert.deepEqual(askEvents(p.alice), [{ contactId: p.aId, id: lasting }], 'the same path lands for an image this profile sent');
  });

  test(`${mode}: an image shown but not kept can be asked for, and its sender sees the ask`, async (t) => {
    const p = await exportPair(t, make, { retentionDefault: 'off' });
    const bytes = png(5000);
    const id = await delivered(p, bytes, { expiring: false });
    await p.bob.engine.askExport(p.bId, { imageId: id });
    await p.run();
    assert.deepEqual(askEvents(p.alice), [{ contactId: p.aId, id }]);
    await p.alice.engine.allowExport(p.aId, { imageId: id });
    await p.run();
    assert.deepEqual((await p.bob.engine.exportImage(p.bId, { imageId: id })).bytes, bytes);
    for (const user of [p.alice, p.bob]) assert.deepEqual(user.session.history.messages, []);
  });
}
