import test from 'node:test';
import { ENGINE_EVENT, LOCKED_EVENT } from '../../desktop/host.js';
import assert from 'node:assert/strict';
import {
  modesFor, makeHost, quiet, pair, pubOf, withConnection, png, ownDevicePair, MODES,
} from './helpers.mjs';

for (const [mode, makeNet] of modesFor('presence')) {
  test(`${mode}: an engine warning reaches the renderer as text with the contact's name and no payload`, async (t) => {
    const {
      net, a, b, bobId,
    } = await pair(t, makeNet);
    const bobAddress = await b.value('chat:address');
    const aliceAddress = await a.value('chat:address');
    net.inject(pubOf(bobAddress), pubOf(aliceAddress), 'plain text from another client <b>bold</b>');
    await quiet(net, a, b);

    assert.deepEqual(a.events.filter((e) => e.type === 'warning'), [{
      type: 'warning', contactId: bobId, code: 'UNSEALED_MESSAGE', text: 'Bob sent something that isn\'t a sealed message (from another app?). Not shown.',
    }]);
    assert.ok(!a.events.some((e) => JSON.stringify(e).includes('<b>')), 'the hostile text never crosses to the renderer');
  });

  test(`${mode}: profile:create and profile:unlock while unlocked are refused and wipe the PIN bytes`, async (t) => {
    const { a } = await pair(t, makeNet);
    const pin = new TextEncoder().encode('second-pin-1');
    const confirm = new TextEncoder().encode('second-pin-1');
    assert.deepEqual(await a.call('profile:create', { pin, confirm }), { ok: false, error: 'Lock first.' });
    assert.ok(pin.every((b) => b === 0) && confirm.every((b) => b === 0), 'both buffers are zeroed');
    const again = new TextEncoder().encode('alice-pin-1');
    assert.deepEqual(await a.call('profile:unlock', { pin: again }), { ok: false, error: 'Already unlocked.' });
    assert.ok(again.every((b) => b === 0));
    assert.equal((await a.value('app:state')).unlocked, true);
  });

  test(`${mode}: a request can be declined, and a removed contact is gone from the overview`, async (t) => {
    const {
      net, a, b, bobId,
    } = await pair(t, makeNet);
    const stranger = net.driver.open({
      identity: await net.driver.mintIdentity(), fresh: false, dataDir: 'unused', slotId: 'stranger',
    });
    t.after(() => stranger.stop());
    await stranger.start();
    await stranger.reconcile([]);
    await stranger.addById(await a.value('chat:address'));
    await quiet(net, a, b);
    const [request] = (await a.value('chat:overview')).requests;
    assert.equal(request.requester, pubOf(await stranger.address()));
    assert.equal(typeof request.receivedAt, 'number');
    assert.ok(a.events.some((e) => e.type === 'request' && e.requester === request.requester));
    assert.match(await a.failure('chat:decline', { requestId: 'one' }), /invalid request/);
    assert.match(await a.failure('chat:decline', { publicKey: 42 }), /invalid public key/);
    assert.match(await a.failure('chat:decline', { publicKey: 'short' }), /No such pending request/);
    assert.equal(await a.value('chat:decline', { publicKey: request.requester }), true);
    assert.deepEqual((await a.value('chat:overview')).requests, []);
    assert.match(await a.failure('chat:decline', { publicKey: request.requester }), /No such pending request/);

    assert.equal(await a.value('chat:remove', { contactId: bobId }), true);
    assert.deepEqual((await a.value('chat:overview')).contacts, []);
    assert.match(await a.failure('chat:remove', { contactId: 'not-an-id' }), /No such contact\./);
    assert.match(await a.failure('chat:remove', { contactId: 42 }), /invalid contact id/);
  });

  test(`${mode}: a rotated key is accepted only as the change the renderer was shown, and no number is shown before the accept`, async (t) => {
    const {
      net, a, b, bobId, aliceId,
    } = await pair(t, makeNet);
    await b.value('chat:rotate', { contactId: aliceId });
    await quiet(net, a, b);
    assert.ok(a.events.some((e) => e.type === 'keyChanged' && e.contactId === bobId && e.name === 'Bob' && e.keysKeepChanging === false));
    const shown = (await a.value('chat:overview')).contacts.find((c) => c.id === bobId).keyChangeId;
    assert.match(shown, /^[0-9a-f]{32}$/);
    assert.match(await a.failure('chat:safety', { contactId: bobId }), /A new key is waiting/);

    const wrong = shown.replace(/^./, (d) => (d === '0' ? '1' : '0'));
    assert.match(await a.failure('chat:accept-key', { contactId: bobId, change: wrong }), /changed since you were asked/);
    assert.match(await a.failure('chat:accept-key', { contactId: bobId, change: 7 }), /invalid key change/);
    assert.equal((await a.value('chat:overview')).contacts.find((c) => c.id === bobId).keyChangePending, true);

    const accepted = await a.value('chat:accept-key', { contactId: bobId, change: shown });
    assert.equal(accepted.keyChangePending, false);
    await quiet(net, a, b);
    assert.equal((await a.value('chat:overview')).contacts.find((c) => c.id === bobId).handshake, 'complete');
    const sent = await a.value('chat:send', { contactId: bobId, text: 'after the rotation' });
    await quiet(net, a, b);
    assert.ok(b.events.some((e) => e.type === 'message' && e.text === 'after the rotation'));
    assert.ok(a.events.some((e) => e.type === 'receipt' && e.localId === sent.localId));
  });

  test(`${mode}: a key change after an unanswered accept reaches the renderer marked as keys that keep changing`, async (t) => {
    const {
      net, a, b, bobId, aliceId,
    } = await pair(t, makeNet);
    await b.value('chat:rotate', { contactId: aliceId });
    await quiet(net, a, b);
    const shown = (await a.value('chat:overview')).contacts.find((c) => c.id === bobId).keyChangeId;
    await a.value('chat:accept-key', { contactId: bobId, change: shown });
    await b.value('chat:rotate', { contactId: aliceId });
    await quiet(net, a, b);
    const changes = a.events.filter((e) => e.type === 'keyChanged' && e.contactId === bobId);
    assert.deepEqual(changes.map((e) => e.keysKeepChanging), [false, true]);
  });

  test(`${mode}: the reachability events reach the renderer with the contact's name`, async (t) => {
    const {
      a, bobId,
    } = await pair(t, makeNet);
    const kinds = a.events.filter((e) => ['presence', 'connected', 'ready'].includes(e.type) && e.contactId === bobId);
    assert.ok(kinds.length > 0);
    for (const event of kinds) assert.equal(event.name, 'Bob');
    if (makeNet().driver.capabilities.presence) {
      assert.ok(kinds.every((e) => e.type === 'presence'));
      assert.ok(kinds.some((e) => e.online === true));
    } else {
      assert.ok(kinds.some((e) => e.type === 'ready'));
    }
  });

  test(`${mode}: when the network cannot start, the session is locked again and the page is told`, async (t) => {
    const net = makeNet();
    let starts = 0;
    const failing = withConnection(net.driver, (conn) => Object.assign(conn, {
      async start() {
        starts += 1;
        throw new Error('network down');
      },
    }));
    const a = await makeHost(t, net, { drivers: [failing] });
    const told = [{ type: ENGINE_EVENT, ok: false }, { type: LOCKED_EVENT }];
    assert.equal(await a.value('profile:create', { pin: 'alice-pin-1', confirm: 'alice-pin-1' }), true);
    assert.equal(starts, 1);
    assert.deepEqual(a.events, told);
    assert.deepEqual(await a.value('app:state'), { hasProfiles: true, unlocked: false, startFailed: true });
    assert.match(await a.failure('chat:overview'), /locked/);
    assert.equal(await a.value('profile:unlock', { pin: 'alice-pin-1' }), true);
    assert.deepEqual(a.events, [...told, ...told]);
    assert.equal((await a.value('app:state')).unlocked, false);
  });
}

for (const [mode, makeNet] of modesFor('media')) {
  test(`${mode}: an allowed export reaches the receiver's renderer once, with the contact and the image id and nothing else`, async (t) => {
    const {
      net, a, b, bobId, aliceId,
    } = await pair(t, makeNet);
    const { id } = await a.value('image:send', { contactId: bobId, bytes: png(20_000), expiring: false });
    await quiet(net, a, b);
    await b.value('image:fetch', { contactId: aliceId, id });
    await quiet(net, a, b);
    await a.value('image:allow-export', { contactId: bobId, imageId: id });
    await a.value('image:allow-export', { contactId: bobId, imageId: id });
    await quiet(net, a, b);
    assert.deepEqual(b.events.filter((e) => e.type === 'image:exportable'), [{ type: 'image:exportable', contactId: aliceId, id }]);
    assert.deepEqual(a.events.filter((e) => e.type === 'image:exportable'), []);
    assert.deepEqual([...a.events, ...b.events].filter((e) => e.type === 'warning'), []);
  });
}

test('deviceFiles reaches the renderer as device-files with the cleaned name: taken for a held file, not taken past the per-device cap, and with no taken when a rotate drops the list', async (t) => {
  const p = await ownDevicePair(t, MODES['tox-like'], { phoneName: 'Phone\u0007' });
  const deviceEvents = () => p.home.events.filter((e) => e.type === 'device-files');
  for (let i = 0; i < 5; i += 1) assert.deepEqual(await p.send(), { outcome: 'accepted' });
  const taken = { type: 'device-files', contactId: p.phoneId, name: 'Phone\uFFFD', taken: true };
  assert.deepEqual(deviceEvents(), [taken, taken, taken, taken, { ...taken, taken: false }]);
  assert.equal((await p.home.value('vault:from-devices')).length, 4);
  await p.home.value('chat:rotate', { contactId: p.phoneId });
  await quiet(p.net, p.phone, p.home);
  assert.deepEqual(deviceEvents().slice(5), [{ type: 'device-files', contactId: p.phoneId, name: 'Phone\uFFFD' }]);
  assert.deepEqual(await p.home.value('vault:from-devices'), []);
});
