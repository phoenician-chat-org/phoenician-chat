import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODES, makeUser, restart, connect, settle,
} from './helpers.mjs';
import { EXPIRY_INTERVAL_MS, imageLifetime } from '../../src/engine/engine.js';
import { MESSAGE_LIFETIMES, NO_LIFETIME } from '../../lib/phoenician-core/js/lib/envelope.js';
import { imageFrames } from '../../src/engine/media.js';
import { IMAGE_CELLS } from '../../src/session/imageCells.js';
import {
  encodeAnnounce, encodeExport, newMediaId, generateMediaKey,
} from '../../lib/phoenician-core/js/core/media.js';
import { sealedSizeRange } from '../../src/engine/media.js';
import { openMedia } from '../../lib/phoenician-core/js/core/media.js';
import { maskKey } from '../../lib/phoenician-core/js/lib/vault.js';
import { CHAIN_SPECS, keyDeletionTime } from '../../lib/phoenician-core/js/lib/chain.js';
import { fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';

const HOUR = 60 * 60 * 1000;

const KINDS = {
  'file, tox-like': () => MODES['tox-like'](),
  'pieces, simplex-like': () => MODES['simplex-like'](),
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'latin1');
  data.copy(chunk, 8);
  return chunk;
}

function png(totalBytes, { w = 40, h = 30, seed = 0 } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 2;
  const data = Buffer.alloc(totalBytes - PNG_SIGNATURE.length - 25 - 12 - 12);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 7 + seed) % 251;
  return new Uint8Array(Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', header), pngChunk('IDAT', data), pngChunk('IEND', Buffer.alloc(0))]));
}

function countingCells(writes) {
  return (session) => new Proxy(session, {
    get(target, prop) {
      if (prop !== 'imageCells') return Reflect.get(target, prop);
      return Object.freeze({
        ...target.imageCells,
        write(cell, blob) {
          writes.push(cell);
          return target.imageCells.write(cell, blob);
        },
      });
    },
  });
}

const saveNow = (user, contactId, retention) => user.engine.setRetention(contactId, retention);
const imageLines = async (user, contactId) => (await user.engine.history(contactId)).filter((line) => line.image);
const states = async (user, contactId) => (await imageLines(user, contactId)).map((line) => line.image.state);
const cellOf = (user, id) => user.session.history.messages.find((m) => m.i?.id === id)?.i.cell;
const sealedSizeOf = (user, id) => user.session.history.messages.find((m) => m.i?.id === id)?.i.z;

async function users(t, net, options = {}) {
  const alice = await makeUser(t, net, options.alice ?? options);
  const bob = await makeUser(t, net, options.bob ?? options);
  const { aId, bId } = await connect(net, alice, bob);
  return {
    alice, bob, aId, bId, run: () => settle(net, [alice.engine, bob.engine]),
  };
}

async function sendAndReceive(pair, bytes) {
  const { id } = await pair.alice.engine.sendImage(pair.aId, bytes);
  await pair.run();
  await pair.bob.engine.fetchImage(pair.bId, id);
  await pair.run();
  return id;
}

for (const [mode, makeNet] of Object.entries(KINDS)) {
  test(`${mode}: a sent and a received image survive a restart and open from their cells`, async (t) => {
    const net = makeNet();
    const pair = await users(t, net);
    const bytes = png(9000, { w: 120, h: 90 });
    const id = await sendAndReceive(pair, bytes);
    assert.deepEqual(pair.bob.events.imageData.map((e) => e.bytes), [bytes]);

    const alice = await restart(t, net, pair.alice);
    const bob = await restart(t, net, pair.bob);
    for (const [user, contactId, kind] of [[alice, pair.aId, 'out'], [bob, pair.bId, 'in']]) {
      const [line] = await imageLines(user, contactId);
      assert.equal(line.kind, kind);
      assert.deepEqual(line.image, {
        id, mime: 'image/png', bytes: bytes.length, w: 120, h: 90, state: 'kept', expiring: true, exportable: false, own: kind === 'out',
      });
      assert.deepEqual(await user.engine.fetchImage(contactId, id), { id, status: 'kept' });
      assert.deepEqual(user.events.imageData, [{
        contactId, id, mime: 'image/png', bytes,
      }]);
    }
  });

  test(`${mode}: a 1-hour conversation drops the image and wipes its cell after an hour`, async (t) => {
    const net = makeNet();
    const clock = { t: Date.UTC(2027, 0, 1) };
    const now = () => clock.t;
    const pair = await users(t, net, { now });
    await pair.alice.engine.setRetention(pair.aId, '1h');
    const { id } = await pair.alice.engine.sendImage(pair.aId, png(5000));
    await pair.run();
    await saveNow(pair.alice, pair.aId, '1h');
    const cell = cellOf(pair.alice, id);
    assert.ok(Number.isInteger(cell));
    const size = sealedSizeOf(pair.alice, id);
    const before = await pair.alice.session.imageCells.read(cell, size);
    assert.ok(before);

    clock.t += HOUR + 1;
    t.mock.timers.enable({ apis: ['setInterval'] });
    const alice = await restart(t, net, pair.alice, pair.alice.pin, { now });
    t.mock.timers.tick(EXPIRY_INTERVAL_MS);
    await alice.engine.idle();
    assert.deepEqual(alice.session.history.messages.filter((m) => m.i), []);
    const after = await alice.session.imageCells.read(cell, size);
    assert.ok(before && Buffer.compare(Buffer.from(after), Buffer.from(before)) !== 0);
  });

  test(`${mode}: deleteImage drops one kept image by its id and wipes its cell; the other side keeps its copy`, async (t) => {
    const pair = await users(t, makeNet());
    const id = await sendAndReceive(pair, png(5000));
    const other = await sendAndReceive(pair, png(4000));
    await saveNow(pair.bob, pair.bId, '1d');
    const cell = cellOf(pair.bob, id);
    const size = sealedSizeOf(pair.bob, id);
    const before = await pair.bob.session.imageCells.read(cell, size);
    await pair.bob.engine.deleteImage(pair.bId, id);
    const after = await pair.bob.session.imageCells.read(cell, size);
    assert.ok(before && Buffer.compare(Buffer.from(after), Buffer.from(before)) !== 0, 'the cell is wiped');
    assert.deepEqual((await imageLines(pair.bob, pair.bId)).map((line) => line.image.id), [other]);
    assert.deepEqual((await imageLines(pair.alice, pair.aId)).map((line) => line.image.id), [id, other]);
    await pair.bob.engine.deleteImage(pair.bId, id);
    await pair.bob.engine.deleteImage(pair.bId, 'AAAAAAAAAAAAAAAAAAAAAA');
    assert.deepEqual((await imageLines(pair.bob, pair.bId)).map((line) => line.image.id), [other], 'an unknown id changes nothing');
  });

  test(`${mode}: an incoming image deleted on its imageAnnounced, before keep.announced runs, stays deleted and writes no cell`, async (t) => {
    const net = makeNet();
    const writes = [];
    const pair = await users(t, net, { alice: {}, bob: { wrapSession: countingCells(writes) } });
    const deletes = [];
    pair.bob.engine.on('imageAnnounced', ({ contactId, id }) => {
      deletes.push(pair.bob.engine.deleteImage(contactId, id));
    });
    const bytes = png(5000);
    const { id } = await pair.alice.engine.sendImage(pair.aId, bytes);
    await pair.run();
    await Promise.all(deletes);
    assert.equal(deletes.length, 1);
    assert.deepEqual(await imageLines(pair.bob, pair.bId), []);

    await pair.bob.engine.fetchImage(pair.bId, id).catch((error) => assert.equal(error.code, 'NOT_AVAILABLE'));
    await pair.run();
    const shownLive = pair.bob.events.imageData.map((e) => e.bytes);
    const failed = pair.bob.events.imageFailed.map((e) => e.reason);
    assert.ok(
      (shownLive.length === 1 && Buffer.compare(Buffer.from(shownLive[0]), Buffer.from(bytes)) === 0 && failed.length === 0)
        || (shownLive.length === 0 && failed.join() === 'not-available'),
      'the tap shows the image live or answers not-available',
    );
    await saveNow(pair.bob, pair.bId, '1d');
    assert.deepEqual(writes, [], 'keep.received writes no cell for the deleted image');
    assert.deepEqual(await imageLines(pair.bob, pair.bId), []);
    assert.deepEqual(pair.bob.session.history.messages.filter((m) => m.i), []);

    const bob = await restart(t, net, pair.bob);
    assert.deepEqual(await imageLines(bob, pair.bId), [], 'not back after a restart');
  });

  test(`${mode}: a sent image is kept before sendImage returns, so a delete right after it finds the entry`, async (t) => {
    const pair = await users(t, makeNet());
    const { id } = await pair.alice.engine.sendImage(pair.aId, png(5000));
    assert.deepEqual((await imageLines(pair.alice, pair.aId)).map((line) => line.image.id), [id]);
    await pair.alice.engine.deleteImage(pair.aId, id);
    await pair.run();
    assert.deepEqual(await imageLines(pair.alice, pair.aId), []);
    const alice = await restart(t, makeNet(), pair.alice);
    assert.deepEqual(await imageLines(alice, pair.aId), []);
  });

  test(`${mode}: clearHistory wipes the cell and retention off writes none`, async (t) => {
    const net = makeNet();
    const writes = [];
    const pair = await users(t, net, { alice: {}, bob: { wrapSession: countingCells(writes) } });
    const id = await sendAndReceive(pair, png(5000));
    await saveNow(pair.alice, pair.aId, '1d');
    const cell = cellOf(pair.alice, id);
    const size = sealedSizeOf(pair.alice, id);
    const before = await pair.alice.session.imageCells.read(cell, size);
    await pair.alice.engine.clearHistory(pair.aId);
    const after = await pair.alice.session.imageCells.read(cell, size);
    assert.ok(before && Buffer.compare(Buffer.from(after), Buffer.from(before)) !== 0);
    assert.deepEqual(await imageLines(pair.alice, pair.aId), []);
    assert.equal(writes.length, 1, 'the receiver kept its copy');

    writes.length = 0;
    await pair.bob.engine.setRetention(pair.bId, 'off');
    await pair.alice.engine.setRetention(pair.aId, 'off');
    const offWrites = [];
    const alice = await restart(t, net, pair.alice, pair.alice.pin, { wrapSession: countingCells(offWrites) });
    await settle(net, [alice.engine, pair.bob.engine]);
    const { id: second } = await alice.engine.sendImage(pair.aId, png(4000));
    await settle(net, [alice.engine, pair.bob.engine]);
    await pair.bob.engine.fetchImage(pair.bId, second);
    await settle(net, [alice.engine, pair.bob.engine]);
    assert.equal(pair.bob.events.imageData.length, 2, 'shown live');
    assert.deepEqual(offWrites, []);
    assert.deepEqual(writes, []);
    assert.deepEqual(await imageLines(pair.bob, pair.bId), []);
    assert.deepEqual(await imageLines(alice, pair.aId), []);
  });

  test(`${mode}: with ${IMAGE_CELLS + 1} kept images the oldest line fails once and is gone; the rest open`, async (t) => {
    const net = makeNet();
    const pair = await users(t, net);
    const ids = [];
    for (let i = 0; i <= IMAGE_CELLS; i += 1) ids.push((await pair.alice.engine.sendImage(pair.aId, png(3000, { seed: i }))).id);
    await pair.run();
    assert.equal((await states(pair.alice, pair.aId))[0], 'kept');
    await assert.rejects(pair.alice.engine.fetchImage(pair.aId, ids[0]), { code: 'NOT_AVAILABLE' });
    assert.deepEqual(pair.alice.events.imageFailed, [{ contactId: pair.aId, id: ids[0], reason: 'not-available' }]);
    const after = await states(pair.alice, pair.aId);
    assert.equal(after[0], 'gone');
    assert.deepEqual(after.slice(1), Array(IMAGE_CELLS).fill('kept'));
    for (const id of [ids[1], ids.at(-1)]) assert.deepEqual(await pair.alice.engine.fetchImage(pair.aId, id), { id, status: 'kept' });
    assert.deepEqual(pair.alice.events.imageData.map((e) => e.bytes), [png(3000, { seed: 1 }), png(3000, { seed: IMAGE_CELLS })]);
  });

  test(`${mode}: an incoming image keeps the expiry of the message that announced it`, async (t) => {
    const net = makeNet();
    const clock = { t: Date.UTC(2027, 0, 1) };
    const now = () => clock.t;
    const pair = await users(t, net, { now });
    await pair.alice.engine.setRetention(pair.aId, '1h');
    const { id } = await pair.alice.engine.sendImage(pair.aId, png(4000));
    await pair.run();
    const [line] = await imageLines(pair.bob, pair.bId);
    assert.equal(line.image.id, id);
    assert.ok(line.expiresAt <= clock.t + HOUR, 'the sender\'s hour, not the receiver\'s day');
    clock.t += HOUR + 1;
    assert.deepEqual(await imageLines(pair.bob, pair.bId), []);
  });
}

test('file: a received file that does not open writes no cell', async (t) => {
  const net = MODES['tox-like']();
  const writes = [];
  const pair = await users(t, net, { alice: { wrapSession: countingCells(writes) }, bob: {} });
  const forged = newMediaId();
  await pair.bob.engine.send(pair.bId, encodeAnnounce({
    id: forged, mime: 'image/png', bytes: 3000, w: 40, h: 30, k: generateMediaKey(),
  }));
  await pair.run();
  await pair.alice.engine.fetchImage(pair.aId, forged);
  await pair.run();
  const alicePub = (await pair.alice.engine.myAddress()).slice('fake:'.length);
  const bobPub = (await pair.bob.engine.myAddress()).slice('fake:'.length);
  net.injectFile(bobPub, alicePub, forged, new Uint8Array(sealedSizeRange(3000).min));
  await pair.run();
  assert.deepEqual(pair.alice.events.imageFailed, [{ contactId: pair.aId, id: forged, reason: 'invalid' }]);
  assert.deepEqual(writes, []);
  const [line] = await imageLines(pair.alice, pair.aId);
  assert.equal(line.image.state, 'announced');
});

test('pieces: a set whose header does not match its announce keeps nothing', async (t) => {
  const net = MODES['simplex-like']();
  const writes = [];
  const pair = await users(t, net, { alice: { wrapSession: countingCells(writes) }, bob: {} });
  const { announce, pieces } = imageFrames(png(3000, { w: 40, h: 30 }), 65_536);
  const lying = JSON.parse(announce.slice(2));
  lying.w = 41;
  await pair.bob.engine.send(pair.bId, `m1${JSON.stringify(lying)}`);
  for (const piece of pieces) await pair.bob.engine.send(pair.bId, piece);
  await pair.run();
  assert.equal(pair.alice.events.imageFailed.at(-1).reason, 'mismatch');
  assert.deepEqual(writes, []);
  assert.deepEqual(await states(pair.alice, pair.aId), ['gone']);
});

const DAY = 24 * HOUR;

async function unmasked(user, id) {
  const { i } = user.session.history.messages.find((m) => m.i?.id === id);
  return maskKey(user.session.ring.get(), i.c, i.s, fromBase64(i.n), fromBase64(i.k));
}

for (const [mode, makeNet] of Object.entries(KINDS)) {
  test(`${mode}: an image sent as a 1-hour message is kept on both sides under a masked key that dies with the ring key`, async (t) => {
    const net = makeNet();
    const clock = { t: Date.UTC(2027, 0, 1) };
    const now = () => clock.t;
    const pair = await users(t, net, { now });
    await pair.alice.engine.setRetention(pair.aId, '1h');
    const id = await sendAndReceive(pair, png(5000));
    await saveNow(pair.alice, pair.aId, '1h');
    await saveNow(pair.bob, pair.bId, '1d');
    for (const [user, contactId] of [[pair.alice, pair.aId], [pair.bob, pair.bId]]) {
      const [line] = await imageLines(user, contactId);
      assert.equal(line.image.expiring, true);
      const { i } = user.session.history.messages.find((m) => m.i?.id === id);
      assert.equal(i.c, 'h');
      const key = await unmasked(user, id);
      assert.notEqual(Buffer.from(key).toString('base64'), i.k, 'stored masked');
      const image = await openMedia(key, await user.session.imageCells.read(i.cell, i.z));
      assert.equal(image.mime, 'image/png');
    }
    const { i } = pair.alice.session.history.messages.find((m) => m.i?.id === id);
    clock.t = (keyDeletionTime(i.s, CHAIN_SPECS.h) + 1) * 1000;
    for (const user of [pair.alice, pair.bob]) {
      await user.session.ring.tend(clock.t);
      assert.equal(await unmasked(user, id), null);
    }
  });

  test(`${mode}: a non-expiring image is stored with its raw key and still opens after a week`, async (t) => {
    const net = makeNet();
    const clock = { t: Date.UTC(2027, 0, 1) };
    const now = () => clock.t;
    const pair = await users(t, net, { now });
    await pair.alice.engine.setRetention(pair.aId, 'forever');
    await pair.bob.engine.setRetention(pair.bId, 'forever');
    const bytes = png(5000);
    const id = await sendAndReceive(pair, bytes);
    clock.t += 7 * DAY;
    for (const [user, contactId] of [[pair.alice, pair.aId], [pair.bob, pair.bId]]) {
      await user.session.ring.tend(clock.t);
      const [line] = await imageLines(user, contactId);
      assert.equal(line.image.expiring, false);
      assert.deepEqual(await user.engine.fetchImage(contactId, id), { id, status: 'kept' });
      assert.deepEqual(user.events.imageData.at(-1).bytes, bytes);
    }
  });

  test(`${mode}: an expiring image under keep time off shows live as expiring and is not kept`, async (t) => {
    const net = makeNet();
    const pair = await users(t, net, { alice: {}, bob: { retentionDefault: 'off' } });
    const { id } = await pair.alice.engine.sendImage(pair.aId, png(4000));
    await pair.run();
    assert.deepEqual(pair.bob.events.imageAnnounced.map((e) => [e.id, e.expiring]), [[id, true]]);
    assert.deepEqual(await imageLines(pair.bob, pair.bId), []);
  });
}


const MASK_FIELDS = ['n', 'c', 's', 'e'];
const maskFieldsOf = (user, id) => MASK_FIELDS.filter((f) => user.session.history.messages.find((m) => m.i?.id === id)?.i[f] !== undefined);

test('imageLifetime: no choice follows the conversation, false is no lifetime, true is the conversation\'s or one day', () => {
  assert.equal(imageLifetime('1h'), MESSAGE_LIFETIMES['1h']);
  assert.equal(imageLifetime('1h', false), NO_LIFETIME);
  assert.equal(imageLifetime('1w', true), MESSAGE_LIFETIMES['1w']);
  assert.equal(imageLifetime('forever', true), MESSAGE_LIFETIMES['1d']);
  assert.equal(imageLifetime('forever'), NO_LIFETIME);
  for (const bad of ['yes', 1, null]) assert.throws(() => imageLifetime('1d', bad), TypeError);
});

for (const [mode, makeNet] of Object.entries(KINDS)) {
  test(`${mode}: a non-expiring image in a 1-hour conversation arrives non-expiring with raw keys, and the next text still expires`, async (t) => {
    const pair = await users(t, makeNet());
    await pair.alice.engine.setRetention(pair.aId, '1h');
    await pair.bob.engine.setRetention(pair.bId, 'forever');
    const sent = await pair.alice.engine.sendImage(pair.aId, png(5000), { expiring: false });
    assert.equal(sent.expiring, false);
    await pair.run();
    assert.equal(pair.bob.events.imageAnnounced.at(-1).expiring, false);
    await pair.bob.engine.fetchImage(pair.bId, sent.id);
    await pair.run();
    await pair.alice.engine.send(pair.aId, 'after');
    await pair.run();
    await saveNow(pair.alice, pair.aId, '1h');
    await saveNow(pair.bob, pair.bId, 'forever');

    const [line] = await imageLines(pair.bob, pair.bId);
    assert.deepEqual([line.image.expiring, line.expiresAt], [false, null]);
    assert.equal((await imageLines(pair.alice, pair.aId))[0].image.expiring, false);
    assert.deepEqual(maskFieldsOf(pair.alice, sent.id), []);
    assert.deepEqual(maskFieldsOf(pair.bob, sent.id), []);
    const text = (await pair.bob.engine.history(pair.bId)).find((l) => l.text === 'after');
    assert.ok(Number.isFinite(text.expiresAt), 'the text keeps the conversation\'s hour');
  });

  test(`${mode}: an expiring image in a non-expiring conversation expires in a day under masked keys; no choice stays non-expiring`, async (t) => {
    const clock = { t: Date.UTC(2027, 0, 1) };
    const pair = await users(t, makeNet(), { now: () => clock.t });
    await pair.alice.engine.setRetention(pair.aId, 'forever');
    await pair.bob.engine.setRetention(pair.bId, 'forever');
    const sent = await pair.alice.engine.sendImage(pair.aId, png(5000), { expiring: true });
    assert.equal(sent.expiring, true);
    await pair.run();
    assert.equal(pair.bob.events.imageAnnounced.at(-1).expiring, true);
    await saveNow(pair.bob, pair.bId, 'forever');
    await saveNow(pair.alice, pair.aId, 'forever');
    const [line] = await imageLines(pair.bob, pair.bId);
    assert.equal(line.image.expiring, true);
    assert.ok(Math.abs(line.expiresAt - (clock.t + DAY)) <= 60 * 1000, 'one day');
    assert.deepEqual(maskFieldsOf(pair.alice, sent.id), MASK_FIELDS);
    assert.equal(pair.alice.session.history.messages.find((m) => m.i?.id === sent.id).i.c, 'd');

    const plain = await pair.alice.engine.sendImage(pair.aId, png(4000));
    assert.equal(plain.expiring, false);
    await pair.run();
    assert.equal(pair.bob.events.imageAnnounced.at(-1).expiring, false);
  });

  test(`${mode}: sendImage refuses an expiring that is not a boolean and sends nothing`, async (t) => {
    const pair = await users(t, makeNet());
    for (const bad of ['yes', 1]) await assert.rejects(pair.alice.engine.sendImage(pair.aId, png(4000), { expiring: bad }), TypeError);
    await pair.run();
    assert.equal(pair.bob.events.imageAnnounced?.length ?? 0, 0);
  });
}

test('pieces: every piece of a non-expiring image is sealed with no lifetime, so it completes after the 1-hour keys are gone', async (t) => {
  const net = KINDS['pieces, simplex-like']();
  const clock = { t: Date.UTC(2027, 0, 1) };
  const now = () => clock.t;
  const pair = await users(t, net, { now });
  await pair.alice.engine.setRetention(pair.aId, '1h');
  await pair.bob.engine.setRetention(pair.bId, '1h');
  await pair.bob.shutdown();
  const bytes = png(20_000);
  const { id } = await pair.alice.engine.sendImage(pair.aId, bytes, { expiring: false });
  await settle(net, [pair.alice.engine]);
  clock.t += 3 * HOUR;
  const bob = await restart(t, net, pair.bob, pair.bob.pin, { now });
  await settle(net, [pair.alice.engine, bob.engine]);
  assert.equal(bob.events.imageAnnounced.at(-1).id, id);
  await bob.engine.fetchImage(pair.bId, id);
  await settle(net, [pair.alice.engine, bob.engine]);
  assert.deepEqual(bob.events.imageData.at(-1).bytes, bytes);
});

test('resetExpiringKeys: a kept expiring image is gone, a non-expiring one and kept text still open, and messages flow again after the lead', async (t) => {
  const net = KINDS['file, tox-like']();
  const clock = { t: Date.UTC(2027, 0, 1) };
  const now = () => clock.t;
  const pair = await users(t, net, { now });
  await pair.alice.engine.setRetention(pair.aId, 'forever');
  await pair.bob.engine.setRetention(pair.bId, 'forever');
  const expiringBytes = png(5000);
  const keptBytes = png(4000, { seed: 3 });
  const { id: expiring } = await pair.alice.engine.sendImage(pair.aId, expiringBytes, { expiring: true });
  const { id: kept } = await pair.alice.engine.sendImage(pair.aId, keptBytes);
  await pair.alice.engine.send(pair.aId, 'kept text');
  await pair.run();
  for (const id of [expiring, kept]) await pair.bob.engine.fetchImage(pair.bId, id);
  await pair.run();
  await saveNow(pair.bob, pair.bId, 'forever');
  const before = pair.bob.session.ring.get().id;

  await pair.bob.engine.resetExpiringKeys();
  assert.notEqual(pair.bob.session.ring.get().id, before);
  assert.deepEqual((await imageLines(pair.bob, pair.bId)).map((l) => l.image.id), [kept]);
  const bob = await restart(t, net, pair.bob, pair.bob.pin, { now });
  await settle(net, [pair.alice.engine, bob.engine]);
  assert.deepEqual((await imageLines(bob, pair.bId)).map((l) => l.image.id), [kept], 'still gone after a restart');
  assert.deepEqual(await bob.engine.fetchImage(pair.bId, kept), { id: kept, status: 'kept' });
  assert.deepEqual(bob.events.imageData.at(-1).bytes, keptBytes);
  assert.ok((await bob.engine.history(pair.bId)).some((l) => l.text === 'kept text'));

  clock.t += 3 * DAY;
  for (const user of [pair.alice, bob]) await user.session.ring.tend(clock.t);
  await pair.alice.engine.send(pair.aId, 'after the wait');
  await settle(net, [pair.alice.engine, bob.engine]);
  assert.ok(bob.events.message.some((m) => m.text === 'after the wait'), 'received after the lead');
});

test('pieces: a contact who sends more images than there are cells takes only its own cells; a kept image of another conversation still opens', async (t) => {
  const net = MODES['simplex-like']();
  const bob = await makeUser(t, net);
  const alice = await makeUser(t, net);
  const mallory = await makeUser(t, net);
  const withAlice = await connect(net, alice, bob);
  const withMallory = await connect(net, mallory, bob, 'request', { aName: 'Bob', bName: 'Mallory' });
  const run = () => settle(net, [alice.engine, bob.engine, mallory.engine]);

  const precious = png(6000);
  const { id } = await alice.engine.sendImage(withAlice.aId, precious, { expiring: false });
  await run();
  let newest;
  for (let i = 0; i < IMAGE_CELLS + 2; i += 1) {
    newest = (await mallory.engine.sendImage(withMallory.aId, png(3000, { seed: i }))).id;
    await run();
  }

  assert.deepEqual(await bob.engine.fetchImage(withAlice.bId, id), { id, status: 'kept' });
  assert.deepEqual(bob.events.imageData.map((e) => e.bytes), [precious]);
  assert.deepEqual(await bob.engine.fetchImage(withMallory.bId, newest), { id: newest, status: 'kept' });
});

test('file: with every cell held by one conversation, an image of another conversation is shown but not kept, and is kept once a cell is free', async (t) => {
  const net = MODES['tox-like']();
  const pair = await users(t, net);
  const carol = await makeUser(t, net);
  const withCarol = await connect(net, carol, pair.alice, 'request', { aName: 'Alice', bName: 'Carol' });
  const run = () => settle(net, [pair.alice.engine, pair.bob.engine, carol.engine]);
  const ids = [];
  for (let i = 0; i < IMAGE_CELLS; i += 1) ids.push((await pair.alice.engine.sendImage(pair.aId, png(3000, { seed: i }))).id);
  await run();

  const first = await pair.alice.engine.sendImage(withCarol.bId, png(4000));
  await run();
  assert.deepEqual(await states(pair.alice, withCarol.bId), ['gone']);
  assert.deepEqual(await states(pair.alice, pair.aId), Array(IMAGE_CELLS).fill('kept'));

  await pair.alice.engine.deleteImage(pair.aId, ids[0]);
  await pair.alice.engine.deleteImage(withCarol.bId, first.id);
  await pair.alice.engine.sendImage(withCarol.bId, png(4000, { seed: 1 }));
  await run();
  assert.deepEqual(await states(pair.alice, withCarol.bId), ['kept']);
});

const noRing = (session) => Object.create(session, { ring: { value: undefined } });
const storedImage = (user, id) => user.session.history.messages.find((m) => m.i?.id === id);
const announceAgain = (id, bytes) => encodeAnnounce({
  id, mime: 'image/png', bytes: bytes.length, w: 40, h: 30, k: generateMediaKey(),
});

for (const [mode, makeNet] of Object.entries(KINDS)) {
  test(`${mode}: a second announce of a kept non-expiring id with a lifetime changes neither the entry, its line nor what the engine allows`, async (t) => {
    const pair = await users(t, makeNet());
    const bytes = png(5000);
    const sent = await pair.alice.engine.sendImage(pair.aId, bytes, { expiring: false });
    await pair.run();
    await pair.bob.engine.fetchImage(pair.bId, sent.id);
    await pair.run();
    await saveNow(pair.bob, pair.bId, '1d');
    const before = storedImage(pair.bob, sent.id);
    const [lineBefore] = await imageLines(pair.bob, pair.bId);

    await pair.alice.engine.send(pair.aId, announceAgain(sent.id, bytes));
    await pair.run();
    await saveNow(pair.bob, pair.bId, '1d');
    assert.deepEqual(storedImage(pair.bob, sent.id), before);
    assert.deepEqual(await imageLines(pair.bob, pair.bId), [lineBefore]);
    assert.equal(lineBefore.image.expiring, false);
    await assert.rejects(pair.bob.engine.exportImage(pair.bId, { imageId: sent.id }), { code: 'NOT_EXPORTABLE' });
    await pair.alice.engine.allowExport(pair.aId, { imageId: sent.id });
    await pair.run();
    assert.deepEqual((await pair.bob.engine.exportImage(pair.bId, { imageId: sent.id })).bytes, bytes);
    const vaultId = await pair.bob.engine.keepInVault(pair.bId, { imageId: sent.id });
    assert.deepEqual((await pair.bob.engine.exportVaultImage(vaultId)).bytes, bytes);
  });

  test(`${mode}: a second announce of a kept expiring id without a lifetime leaves it expiring, and a permission frame after it is ignored`, async (t) => {
    const pair = await users(t, makeNet());
    const bytes = png(5000);
    const sent = await pair.alice.engine.sendImage(pair.aId, bytes, { expiring: true });
    await pair.run();
    await pair.bob.engine.fetchImage(pair.bId, sent.id);
    await pair.run();
    await saveNow(pair.bob, pair.bId, '1d');
    const before = storedImage(pair.bob, sent.id);
    const [lineBefore] = await imageLines(pair.bob, pair.bId);
    assert.equal(lineBefore.image.expiring, true);

    await pair.alice.engine.setRetention(pair.aId, 'forever');
    await pair.alice.engine.send(pair.aId, announceAgain(sent.id, bytes));
    await pair.alice.engine.send(pair.aId, encodeExport({ id: sent.id }));
    await pair.run();
    await saveNow(pair.bob, pair.bId, '1d');
    assert.deepEqual(storedImage(pair.bob, sent.id), before);
    assert.deepEqual(await imageLines(pair.bob, pair.bId), [lineBefore]);
    assert.deepEqual(pair.bob.events.imageExportable, []);
    await assert.rejects(pair.bob.engine.exportImage(pair.bId, { imageId: sent.id }), { code: 'EXPIRING' });
    await assert.rejects(pair.bob.engine.keepInVault(pair.bId, { imageId: sent.id }), { code: 'EXPIRING' });
  });

  test(`${mode}: without a key ring an image with a lifetime is not kept on either side, and one without a lifetime is`, async (t) => {
    const pair = await users(t, makeNet(), { wrapSession: noRing });
    const expiring = await pair.alice.engine.sendImage(pair.aId, png(5000), { expiring: true });
    const lasting = await pair.alice.engine.sendImage(pair.aId, png(4000, { seed: 1 }), { expiring: false });
    await pair.run();
    for (const { id } of [expiring, lasting]) await pair.bob.engine.fetchImage(pair.bId, id);
    await pair.run();
    await saveNow(pair.alice, pair.aId, '1d');
    await saveNow(pair.bob, pair.bId, '1d');
    for (const user of [pair.alice, pair.bob]) {
      assert.deepEqual(user.session.history.messages.filter((m) => m.i).map((m) => [m.i.id, m.i.s]), [[lasting.id, undefined]]);
    }
    assert.deepEqual((await imageLines(pair.bob, pair.bId)).map((line) => [line.image.id, line.image.expiring]), [[lasting.id, false]]);
  });
}
