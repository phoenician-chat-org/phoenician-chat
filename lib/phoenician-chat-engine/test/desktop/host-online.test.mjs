import test from 'node:test';
import assert from 'node:assert/strict';
import {
  modesFor, makeHost, pubOf, withConnection,
} from './helpers.mjs';

function neverOnline(driver) {
  return withConnection(driver, (conn) => {
    const emit = conn.emit.bind(conn);
    conn.emit = (name, ...rest) => (name === 'online' ? false : emit(name, ...rest));
    return conn;
  });
}

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: a network that comes online while the engine starts shows as online in the overview`, async (t) => {
    const net = makeNet();
    const h = await makeHost(t, net);
    await h.value('profile:create', { pin: 'pin-123456', confirm: 'pin-123456' });
    await net.settle();
    assert.equal((await h.value('chat:overview')).online, true);
  });

  test(`${mode}: a host that never saw an online event reports offline`, async (t) => {
    const net = makeNet();
    const h = await makeHost(t, net, { drivers: [neverOnline(net.driver)] });
    await h.value('profile:create', { pin: 'pin-123456', confirm: 'pin-123456' });
    await net.settle();
    assert.equal((await h.value('chat:overview')).online, false);
  });

  test(`${mode}: the overview and the online event follow the network after start, and a lock resets it`, async (t) => {
    const net = makeNet();
    const h = await makeHost(t, net);
    await h.value('profile:create', { pin: 'pin-123456', confirm: 'pin-123456' });
    await net.settle();
    net.setOnline(pubOf(await h.value('chat:address')), false);
    await net.settle();
    await h.host.idle();
    assert.equal((await h.value('chat:overview')).online, false);
    assert.equal(h.events.filter((e) => e.type === 'online').at(-1).online, false);
    await h.value('session:lock');
    assert.match(await h.failure('chat:overview'), /locked/);
  });
}
