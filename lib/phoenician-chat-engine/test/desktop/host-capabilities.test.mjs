import test from 'node:test';
import assert from 'node:assert/strict';
import { CHANNEL_CAPABILITY } from '../../desktop/host.js';
import {
  modesFor, makeHost, quiet, pair, png, withCapabilities,
} from './helpers.mjs';
import { createDesktopHost } from '../fast-kdf.mjs';

const REFUSALS = {
  'chat:add': [{ toxId: 'fake:00000000000000000000000000000000', name: 'X' }, 'This network cannot add a contact by address.'],
  'chat:invite': [{ name: 'X' }, 'This network has no invitation links.'],
  'chat:connect': [{ link: 'fake-invite:00000000000000000000000000000000', name: 'X' }, 'This network has no invitation links.'],
  'chat:address': [undefined, 'This network has no long-term address.'],
  'chat:react': [{ contactId: 'abc', target: 'A'.repeat(22), gesture: 'heart' }, 'This network has no reactions.'],
  'image:send': [{ contactId: 'abc', bytes: png(2000) }, 'This network carries no images.'],
  'image:fetch': [{ contactId: 'abc', id: 'AAAAAAAAAAAAAAAAAAAAAA' }, 'This network carries no images.'],
  'vault:seal': [{ vaultId: 'AAAAAAAAAAAAAAAAAAAAAA' }, 'This network carries no images.'],
  'vault:open': [{ bytes: new Uint8Array([0x50, 0x48, 0x56, 0x31]) }, 'This network carries no images.'],
  'vault:list': [undefined, 'This network carries no images.'],
  'vault:keep': [{ contactId: 'abc', imageId: 'AAAAAAAAAAAAAAAAAAAAAA' }, 'This network carries no images.'],
  'vault:image': [{ vaultId: 'AAAAAAAAAAAAAAAAAAAAAA' }, 'This network carries no images.'],
  'image:allow-export': [{ contactId: 'abc', imageId: 'AAAAAAAAAAAAAAAAAAAAAA' }, 'This network carries no images.'],
  'image:export': [{ contactId: 'abc', imageId: 'AAAAAAAAAAAAAAAAAAAAAA' }, 'This network carries no images.'],
  'image:ask-export': [{ contactId: 'abc', imageId: 'AAAAAAAAAAAAAAAAAAAAAA' }, 'This network carries no images.'],
  'vault:export': [{ vaultId: 'AAAAAAAAAAAAAAAAAAAAAA' }, 'This network carries no images.'],
  'vault:remove': [{ vaultId: 'AAAAAAAAAAAAAAAAAAAAAA' }, 'This network carries no images.'],
  'vault:devices': [undefined, 'This network carries no images.'],
  'vault:device-check': [{ card: 'PHD1:AAAA' }, 'This network carries no images.'],
  'vault:device-add': [{ name: 'laptop', card: 'PHD1:AAAA' }, 'This network carries no images.'],
  'vault:device-remove': [{ name: 'laptop' }, 'This network carries no images.'],
  'vault:seal-for': [{ vaultId: 'AAAAAAAAAAAAAAAAAAAAAA', name: 'laptop' }, 'This network carries no images.'],
  'vault:own-devices': [undefined, 'This network carries no images.'],
  'vault:mark-own': [{ contactId: 'abc', digits: '0123' }, 'This network carries no images.'],
  'vault:unmark-own': [{ contactId: 'abc' }, 'This network carries no images.'],
  'vault:send-own': [{ vaultId: 'AAAAAAAAAAAAAAAAAAAAAA', contactId: 'abc' }, 'This network carries no images.'],
  'vault:send-choices': [{ vaultId: 'AAAAAAAAAAAAAAAAAAAAAA' }, 'This network carries no images.'],
  'vault:from-devices': [undefined, 'This network carries no images.'],
  'vault:from-devices-accept': [{ id: '0'.repeat(32) }, 'This network carries no images.'],
  'vault:from-devices-discard': [{ id: '0'.repeat(32) }, 'This network carries no images.'],
};

const STORE_ID = '0'.repeat(32);
const STORE_REFUSALS = {
  'store:list': undefined,
  'store:add': { mime: 'application/pdf', title: 'Lease', bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]) },
  'store:read': { id: STORE_ID, from: 0, to: 1 },
  'store:remove': { id: STORE_ID },
  'store:seal': { id: STORE_ID },
  'store:card': undefined,
  'store:upgrade-identity': undefined,
  'store:take': { bytes: new Uint8Array(200) },
  'store:quarantine': undefined,
  'store:accept': { id: STORE_ID },
  'store:discard': { id: STORE_ID },
};

test('every gated channel has a refusal test, and each names a host capability', () => {
  assert.deepEqual([...Object.keys(REFUSALS), ...Object.keys(STORE_REFUSALS)].sort(), Object.keys(CHANNEL_CAPABILITY).sort());
  for (const channel of Object.keys(STORE_REFUSALS)) assert.equal(CHANNEL_CAPABILITY[channel], 'store');
});

test('a host without vaultMode has no store capability and refuses every store channel, locked or not', async (t) => {
  const net = modesFor()[0][1]();
  const h = await makeHost(t, net);
  const refused = { ok: false, error: 'This app has no file store.' };
  for (const [channel, arg] of Object.entries(STORE_REFUSALS)) assert.deepEqual(await h.call(channel, arg), refused, channel);
  await h.value('profile:create', { pin: 'pin-123456', confirm: 'pin-123456' });
  for (const [channel, arg] of Object.entries(STORE_REFUSALS)) assert.deepEqual(await h.call(channel, arg), refused, channel);
  assert.equal((await h.value('chat:overview')).capabilities.store, false);
  assert.equal(h.host.capabilities.store, false);
});

test('vaultMode is a boolean', () => {
  const net = modesFor()[0][1]();
  for (const vaultMode of ['yes', 1, null]) {
    assert.throws(() => createDesktopHost({
      dataDir: '/nowhere', drivers: [net.driver], send: () => {}, vaultMode,
    }), TypeError);
  }
});

for (const [mode, makeNet] of modesFor()) {
  for (const [channel, [arg, error]] of Object.entries(REFUSALS)) {
    test(`${mode}: ${channel} on a driver without ${CHANNEL_CAPABILITY[channel]} answers { ok: false } with the refusal, locked or not`, async (t) => {
      const net = makeNet();
      const driver = withCapabilities(net.driver, { [CHANNEL_CAPABILITY[channel]]: false });
      const h = await makeHost(t, net, { drivers: [driver] });
      assert.ok(h.host.channels.includes(channel), 'the channel is still there');
      assert.deepEqual(await h.call(channel, arg), { ok: false, error });
      await h.value('profile:create', { pin: 'pin-123456', confirm: 'pin-123456' });
      assert.deepEqual(await h.call(channel, arg), { ok: false, error });
      assert.equal((await h.value('chat:overview')).capabilities[CHANNEL_CAPABILITY[channel]], false);
    });
  }

  test(`${mode}: a driver without addById has no myToxId in the overview, and the same keys as SimpleX's host`, async (t) => {
    const net = makeNet();
    const h = await makeHost(t, net, { drivers: [withCapabilities(net.driver, { addById: false })] });
    await h.value('profile:create', { pin: 'pin-123456', confirm: 'pin-123456' });
    const overview = await h.value('chat:overview');
    assert.deepEqual(Object.keys(overview).sort(), ['capabilities', 'contacts', 'groups', 'network', 'online', 'policy', 'requests', 'userSettings']);
  });

  test(`${mode}: a driver without reactions sends no target on messages and history`, async (t) => {
    const reactionless = () => {
      const net = makeNet();
      return Object.assign(net, { driver: withCapabilities(net.driver, { reactions: false }) });
    };
    const {
      net, a, b, bobId, aliceId,
    } = await pair(t, reactionless, 'invitation');
    const sent = await a.value('chat:send', { contactId: bobId, text: 'no target' });
    assert.equal('target' in sent, false);
    await quiet(net, a, b);
    const got = b.events.find((e) => e.type === 'message');
    assert.equal('target' in got, false);
    for (const line of await b.value('chat:history', { contactId: aliceId })) assert.equal('target' in line, false);
  });
}
