import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { HALF_WORDS, ROUTE_WORDS, SWITCH_STATE_WORDS, halvesWords } from '../../desktop/renderer/words.js';
import { networkViews } from '../../desktop/networkMarks.js';
import { resolvePolicy } from '../../src/policy/policy.js';
import { CREDENTIAL_WORDS } from '../../src/text/credentials.js';
import { createPastedBridges } from '../../src/tor/bridgeLine.js';
import { withCapabilities, withConnection, until } from './helpers.mjs';
import {
  BUILDS, actions, bridgedHost, byAction, runRenderer, settle, buttons, textNodes, withRequestView, submitCreate,
} from './renderer-helpers.mjs';

const PIN = 'pin-123456';
const PROXY = '127.0.0.1:9050';
const TOR_NETWORK = Object.freeze({ mode: 'tor', proxy: PROXY });

function twoNets() {
  const tox = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  const simplex = createFakeDriverNetwork({
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
  });
  const both = {
    settle: async () => {
      await tox.settle();
      await simplex.settle();
    },
  };
  const drivers = [
    withRequestView(withCapabilities(tox.driver, { address: false }), 'publicKey'),
    withRequestView(withCapabilities(simplex.driver, { addById: false, reactions: false }), 'requestId'),
  ];
  return { both, drivers };
}

const brandOf = (drivers) => ({
  ...BUILDS['tox-like'].brand,
  drivers: drivers.map((d) => ({ id: d.id, create: () => d })),
});

function recording(api) {
  const calls = [];
  const wrapped = Object.fromEntries(Object.entries(api).map(([name, fn]) => [name, name === 'onEvent' ? fn : async (arg) => {
    calls.push({ name, arg });
    return fn(arg);
  }]));
  return { api: wrapped, calls };
}

function neverOnline(driver) {
  return withConnection(driver, (conn) => {
    const emit = conn.emit.bind(conn);
    conn.emit = (name, ...rest) => (name === 'online' ? undefined : emit(name, ...rest));
    return conn;
  });
}

async function halvesBuild(t, { torProbe = async () => true, torDrivers = true, ...options } = {}) {
  const nets = twoNets();
  const torSet = (await torProbe()) ? nets.drivers : nets.drivers.map(neverOnline);
  const h = await bridgedHost(t, nets.both, nets.drivers[0], {
    bridgeName: 'toxPhoenician',
    drivers: nets.drivers,
    switches: { tox: true, simplex: true },
    ...(torDrivers ? { torDrivers: torSet, torNetwork: TOR_NETWORK, torProbe } : {}),
    ...options,
  });
  return { ...h, net: nets.both, drivers: nets.drivers };
}

async function showRenderer(t, h) {
  const recorded = recording(h.api);
  const shown = await runRenderer(t, { brand: brandOf(h.drivers), driver: h.driver, api: recorded.api });
  await settle(h.net, h);
  return { ...shown, calls: recorded.calls };
}

const switches = (root) => root.querySelectorAll('input').filter((i) => i.getAttribute('role') === 'switch' && i.getAttribute('aria-label') === HALF_WORDS.tor.label);

const radios = (root) => root.querySelectorAll('input').filter((i) => i.getAttribute('type') === 'radio');

const torSwitch = (root) => switches(root)[0];

async function choose(root, half) {
  const input = torSwitch(root);
  input.checked = half === 'tor';
  await input.dispatch('change');
}

const checkedHalf = (root) => (torSwitch(root).checked ? 'tor' : 'direct');

async function submitPins(root, h) {
  for (const input of root.querySelectorAll('.pin-input')) input.value = PIN;
  await submitCreate(root.querySelector('form'));
  await settle(h.net, h);
}

function statusLineOf(root) {
  return root.querySelector('header').querySelectorAll('.net').find((n) => n.querySelector('.dot'));
}

function topbarText(root) {
  return textNodes(root.querySelector('header')).join('\n');
}

test('the create gate offers one Tor switch with the selected half\'s words, and choosing Tor sends half tor', async (t) => {
  const h = await halvesBuild(t);
  const { root, calls } = await showRenderer(t, h);
  assert.equal(switches(root).length, 1);
  assert.deepEqual(radios(root), []);
  const gateText = textNodes(root).join('\n');
  assert.ok(gateText.includes(HALF_WORDS.tor.label));
  assert.ok(gateText.includes(HALF_WORDS.tor.hint));
  assert.ok(!gateText.includes(HALF_WORDS.direct.hint));
  const labels = networkViews(brandOf(h.drivers)).map((n) => n.label);
  assert.equal(labels.length, 2);
  assert.ok(gateText.includes(halvesWords(labels)));
  assert.equal(checkedHalf(root), 'tor', 'a SOCKS port answers, so Tor is pre-set');
  await choose(root, 'direct');
  await choose(root, 'tor');
  await submitPins(root, h);
  assert.equal(calls.find((c) => c.name === 'createProfile').arg.half, 'tor');
  assert.equal((await h.api.overview()).value.half, 'tor');
});

test('toggling the Tor switch changes the hint to the selected half and back', async (t) => {
  const h = await halvesBuild(t);
  const { root } = await showRenderer(t, h);
  const gateText = () => textNodes(root).join('\n');
  await choose(root, 'direct');
  assert.ok(gateText().includes(HALF_WORDS.direct.hint));
  assert.ok(!gateText().includes(HALF_WORDS.tor.hint));
  await choose(root, 'tor');
  assert.ok(gateText().includes(HALF_WORDS.tor.hint));
  assert.ok(!gateText().includes(HALF_WORDS.direct.hint));
});

test('the Tor row shows On or Off beside the switch, and the networks note comes before it', async (t) => {
  const h = await halvesBuild(t);
  const { root } = await showRenderer(t, h);
  const state = () => root.querySelector('.switch-state');
  assert.equal(state().textContent, SWITCH_STATE_WORDS.on);
  assert.ok(state().classList.contains('on'));
  await choose(root, 'direct');
  assert.equal(state().textContent, SWITCH_STATE_WORDS.off);
  assert.ok(state().classList.contains('off'));
  const labels = networkViews(brandOf(h.drivers)).map((n) => n.label);
  const gateText = textNodes(root).join('\n');
  assert.ok(gateText.indexOf(halvesWords(labels)) < gateText.indexOf(HALF_WORDS.direct.hint));
});

test('the Tor half shows its label and note in the top bar and no Networks button; Direct shows the button', async (t) => {
  const h = await halvesBuild(t, { torProbe: async () => false });
  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN, half: 'tor' })).ok, true);
  const tor = await showRenderer(t, h);
  const bar = topbarText(tor.root);
  assert.match(bar, /^Connecting via Tor…$/m);
  assert.ok(bar.includes(`Nothing answers at ${PROXY}. ${CREDENTIAL_WORDS.typed.torStart}`));
  assert.doesNotMatch(bar, /Direct|--tor|--proxy|PIN screen|turn Tor off/);
  assert.ok(!buttons(tor.root).includes('Networks'));
  assert.ok(statusLineOf(tor.root).classList.contains('route-tor'));

  await h.api.lock();
  assert.equal((await h.api.unlock({ pin: PIN, half: 'direct' })).value, true);
  const direct = await showRenderer(t, h);
  const directBar = topbarText(direct.root);
  assert.match(directBar, /^(Connecting|Connected) without Tor/m);
  assert.doesNotMatch(directBar, /via Tor/);
  assert.ok(buttons(direct.root).includes('Networks'));
  const directLine = statusLineOf(direct.root);
  assert.ok(directLine.classList.contains('route-direct'));
  assert.ok(!directLine.classList.contains('route-tor'));
});

test('the top bar runs Settings, Change Passphrase, Clear Messages, New Identity, Lock in the Tor half, and adds Networks first in the Direct half', async (t) => {
  const userSettings = ['retentionDefault'];
  const h = await halvesBuild(t, { policy: resolvePolicy({ drivers: [{ id: 'tox' }, { id: 'simplex' }], policy: {}, userSettings }), userSettings });
  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN, half: 'tor' })).ok, true);
  const tor = await showRenderer(t, h);
  assert.deepEqual(actions(tor.root.querySelector('header')), ['settings', 'change-passphrase', 'vault', 'clear-messages', 'new-identity', 'lock']);

  await h.api.lock();
  assert.equal((await h.api.unlock({ pin: PIN, half: 'direct' })).value, true);
  const direct = await showRenderer(t, h);
  assert.deepEqual(actions(direct.root.querySelector('header')), ['networks', 'settings', 'change-passphrase', 'vault', 'clear-messages', 'new-identity', 'lock']);
});

test('after a lock the unlock gate pre-sets the half just used and sends the chosen half', async (t) => {
  const h = await halvesBuild(t);
  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN, half: 'direct' })).ok, true);
  await h.api.lock();
  const first = await showRenderer(t, h);
  assert.equal(checkedHalf(first.root), 'direct');
  await choose(first.root, 'tor');
  await submitPins(first.root, h);
  assert.deepEqual(first.calls.find((c) => c.name === 'unlock').arg, { pin: PIN, half: 'tor' });
  await h.api.lock();
  const again = await showRenderer(t, h);
  assert.ok(again.root.querySelector('.pin-input'), 'the unlock gate shows');
  assert.equal(checkedHalf(again.root), 'tor');
});

test('a one-half build draws no selector on either gate and sends no half', async (t) => {
  const h = await halvesBuild(t, { torDrivers: false });
  const create = await showRenderer(t, h);
  assert.deepEqual(switches(create.root), []);
  const createText = textNodes(create.root).join('\n');
  for (const labels of [networkViews(brandOf(h.drivers)).map((n) => n.label), []]) assert.ok(!createText.includes(halvesWords(labels)));
  await submitPins(create.root, h);
  assert.equal(Object.hasOwn(create.calls.find((c) => c.name === 'createProfile').arg, 'half'), false);
  assert.doesNotMatch(topbarText(create.root), /^(Tor|Direct)$/m);
  await h.api.lock();
  const unlock = await showRenderer(t, h);
  assert.deepEqual(switches(unlock.root), []);
  await submitPins(unlock.root, h);
  assert.deepEqual(unlock.calls.find((c) => c.name === 'unlock').arg, { pin: PIN });
});

function fakeTor({ bootstrap = 100, versionWarning = false, bridge = null } = {}) {
  return { start: async () => {}, stop: async () => {}, onExit() {}, status: () => ({ running: true, bootstrap, versionWarning, bridge }) };
}

const torControls = (root) => actions(root).filter((a) => a.startsWith('tor-'));
const advancedOptions = async (root) => {
  await byAction(root, 'tor-advanced').click();
  return root.ownerDocument.body.querySelector('.modal');
};
const torSettingsCalls = (calls) => calls.filter((c) => c.name === 'setTorSettings').map((c) => c.arg.settings);

test('with a bundled tor the gate offers one Advanced Tor Options button under the switch, hides it for Direct, and keeps the options in its dialog', async (t) => {
  const h = await halvesBuild(t, { tor: fakeTor() });
  const { root } = await showRenderer(t, h);
  assert.equal(checkedHalf(root), 'tor');
  assert.deepEqual(torControls(root), ['tor-advanced']);
  const dialog = await advancedOptions(root);
  assert.deepEqual(torControls(dialog).sort(), ['tor-bridge', 'tor-bridge', 'tor-bridge', 'tor-forget', 'tor-own']);
  await byAction(dialog, 'confirm').click();
  assert.equal(root.ownerDocument.body.querySelector('.modal'), null);
  const panel = root.querySelector('.tor-settings');
  assert.equal(panel.hidden, false);
  await choose(root, 'direct');
  assert.equal(panel.hidden, true);
  await choose(root, 'tor');
  assert.equal(panel.hidden, false);
});

test('a build without tor files shows the gate as before', async (t) => {
  const h = await halvesBuild(t);
  const { root, calls } = await showRenderer(t, h);
  assert.deepEqual(torControls(root), []);
  assert.equal(root.querySelector('.tor-settings'), null);
  assert.deepEqual(torSettingsCalls(calls), []);
});

test('choosing a bridge or forget-state saves the device settings at once, before any credential', async (t) => {
  const h = await halvesBuild(t, { tor: fakeTor() });
  const { root, calls } = await showRenderer(t, h);
  const dialog = await advancedOptions(root);
  const snowflake = byAction(dialog, 'tor-bridge', 'snowflake');
  snowflake.checked = true;
  await snowflake.dispatch('change');
  const forget = byAction(dialog, 'tor-forget');
  forget.checked = true;
  await forget.dispatch('change');
  await settle(h.net, h);
  assert.deepEqual(torSettingsCalls(calls), [
    { provider: 'bundled', bridge: 'snowflake', keepState: true },
    { provider: 'bundled', bridge: 'snowflake', keepState: false },
  ]);
  assert.deepEqual((await h.api.torSettings()).value.settings, { provider: 'bundled', bridge: 'snowflake', keepState: false });
  assert.equal(calls.some((c) => c.name === 'createProfile' || c.name === 'unlock'), false);
});

test('switching to my own Tor saves it, drops the built-in controls and says it applies at the next start', async (t) => {
  const h = await halvesBuild(t, { tor: fakeTor() });
  const { root, calls } = await showRenderer(t, h);
  const dialog = await advancedOptions(root);
  const note = () => dialog.querySelectorAll('[data-note="tor-next-start"]').length;
  assert.equal(note(), 0);
  const own = byAction(dialog, 'tor-own');
  own.checked = true;
  await own.dispatch('change');
  await settle(h.net, h);
  assert.deepEqual(torSettingsCalls(calls), [{ provider: 'external', bridge: 'none', keepState: true }]);
  assert.deepEqual(torControls(dialog), ['tor-own']);
  assert.equal(note(), 1);
  const back = byAction(dialog, 'tor-own');
  back.checked = false;
  await back.dispatch('change');
  await settle(h.net, h);
  assert.equal(note(), 0);
  assert.equal(torControls(dialog).length, 5);
});

test('the unlock and create requests carry the same fields with a bundled tor as without', async (t) => {
  const plain = await halvesBuild(t);
  const bundled = await halvesBuild(t, { tor: fakeTor() });
  const fields = async (h) => {
    const { root, calls } = await showRenderer(t, h);
    await choose(root, 'tor');
    await submitPins(root, h);
    return Object.keys(calls.find((c) => c.name === 'createProfile').arg).sort();
  };
  assert.deepEqual(await fields(bundled), await fields(plain));
});

test('the top bar shows the built-in Tor starting, then nothing more once it is up, and a notice for an old tor', async (t) => {
  const starting = await halvesBuild(t, { tor: fakeTor({ bootstrap: 40 }) });
  assert.equal((await starting.api.createProfile({ pin: PIN, confirm: PIN, half: 'tor' })).ok, true);
  const network = (await starting.api.overview()).value.network;
  assert.equal(network.bootstrap, 40);
  const old = await halvesBuild(t, { tor: fakeTor({ versionWarning: true }) });
  assert.equal((await old.api.createProfile({ pin: PIN, confirm: PIN, half: 'tor' })).ok, true);
  const shown = await showRenderer(t, old);
  const plain = await halvesBuild(t, { tor: fakeTor() });
  assert.equal((await plain.api.createProfile({ pin: PIN, confirm: PIN, half: 'tor' })).ok, true);
  const quiet = await showRenderer(t, plain);
  assert.ok(shown.root.querySelector('header').querySelectorAll('.warn').length > quiet.root.querySelector('header').querySelectorAll('.warn').length);
});

test('the status line says a Tor bridge when the built-in tor runs one, and via Tor when it runs none', async (t) => {
  const lineFor = async (bridge) => {
    const h = await halvesBuild(t, { tor: fakeTor({ bridge }) });
    assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN, half: 'tor' })).ok, true);
    const line = statusLineOf((await showRenderer(t, h)).root);
    return { text: textNodes(line).join(''), routeTor: line.classList.contains('route-tor') };
  };
  for (const bridge of ['obfs4', 'snowflake', 'given']) {
    const { text, routeTor } = await lineFor(bridge);
    assert.ok(text.includes(ROUTE_WORDS.bridge), bridge);
    assert.ok(routeTor, bridge);
  }
  for (const bridge of ['none', null]) {
    const { text, routeTor } = await lineFor(bridge);
    assert.ok(text.includes(ROUTE_WORDS.tor), String(bridge));
    assert.ok(!text.includes(ROUTE_WORDS.bridge), String(bridge));
    assert.ok(routeTor, String(bridge));
  }
});

const GIVEN_URL ='https://bridge.example.invalid/renderer-given-path';
const GIVEN_TEXT = `webtunnel 192.0.2.90:443 url=${GIVEN_URL} ver=0.0.1\nobfs4 192.0.2.91:9001 cert=cmVuZGVyZXItY2VydA iat-mode=0`;
const GIVEN_TOKENS = [GIVEN_URL, 'renderer-given-path', '192.0.2.90', 'cmVuZGVyZXItY2VydA'];
const callNames = (calls, ...names) => calls.filter((c) => names.includes(c.name)).map((c) => c.name);

async function givenBuild(t, { held = null, api = {} } = {}) {
  const pastedBridges = createPastedBridges();
  if (held) pastedBridges.set(held);
  const h = await halvesBuild(t, { tor: fakeTor(), pastedBridges });
  return { ...h, api: { ...h.api, ...api }, pastedBridges };
}

async function pickGiven(root) {
  const given = byAction(root, 'tor-bridge-given');
  given.checked = true;
  await given.dispatch('change');
}

async function useText(root, text) {
  byAction(root, 'tor-bridge-text').value = text;
  await byAction(root, 'tor-bridge-use').dispatch('click');
}

test('with the bundled tor a given-bridge choice is offered, and none with my own Tor', async (t) => {
  const h = await givenBuild(t);
  const root = await advancedOptions((await showRenderer(t, h)).root);
  assert.ok(byAction(root, 'tor-bridge-given'));
  await pickGiven(root);
  assert.ok(byAction(root, 'tor-bridge-text'));
  assert.ok(byAction(root, 'tor-bridge-use'));
  const own = byAction(root, 'tor-own');
  own.checked = true;
  await own.dispatch('change');
  await settle(h.net, h);
  for (const action of ['tor-bridge-given', 'tor-bridge-text', 'tor-bridge-use', 'tor-bridge-remove']) assert.equal(byAction(root, action), null, action);
});

test('picking a given bridge leaves it checked after the redraw, and no built-in choice is checked', async (t) => {
  const h = await givenBuild(t);
  const root = await advancedOptions((await showRenderer(t, h)).root);
  await pickGiven(root);
  assert.equal(byAction(root, 'tor-bridge-given').checked, true);
  assert.deepEqual(root.querySelectorAll('[data-action="tor-bridge"]').filter((r) => r.checked), []);
});

test('a host with no holder offers no given-bridge choice', async (t) => {
  const h = await halvesBuild(t, { tor: fakeTor() });
  const root = await advancedOptions((await showRenderer(t, h)).root);
  assert.equal(byAction(root, 'tor-bridge-given'), null);
});

test('Use sends the pasted text, empties the field and shows that lines are held without their text', async (t) => {
  const h = await givenBuild(t);
  const shown = await showRenderer(t, h);
  const { calls } = shown;
  const root = await advancedOptions(shown.root);
  await pickGiven(root);
  await useText(root, GIVEN_TEXT);
  await settle(h.net, h);
  assert.deepEqual(calls.filter((c) => c.name === 'setTorBridges').map((c) => c.arg), [{ text: GIVEN_TEXT }]);
  assert.deepEqual(h.pastedBridges.view(), { count: 2, kinds: ['obfs4', 'webtunnel'] });
  assert.equal(byAction(root, 'tor-bridge-text').value ?? '', '');
  assert.equal(root.querySelectorAll('[data-note="tor-bridge-held"]').length, 1);
  assert.ok(byAction(root, 'tor-bridge-remove'));
  const visible = textNodes(root).join('\n');
  for (const token of GIVEN_TOKENS) assert.equal(visible.includes(token), false, token);
});

test('a refused text shows the refusal, holds nothing and empties the field', async (t) => {
  const h = await givenBuild(t);
  const root = await advancedOptions((await showRenderer(t, h)).root);
  await pickGiven(root);
  await useText(root, 'meek 192.0.2.92:443 url=https://refused.example.invalid/');
  await settle(h.net, h);
  assert.equal(root.querySelectorAll('[data-note="tor-bridge-refused"]').length, 1);
  assert.deepEqual(h.pastedBridges.view(), { count: 0, kinds: [] });
  assert.equal(root.querySelectorAll('[data-note="tor-bridge-held"]').length, 0);
  assert.equal(byAction(root, 'tor-bridge-text').value ?? '', '');
});

test('with lines held the given-bridge choice is selected, the field is empty and the count is shown', async (t) => {
  const h = await givenBuild(t, { held: GIVEN_TEXT });
  await h.api.setTorSettings({ settings: { provider: 'bundled', bridge: 'snowflake', keepState: true } });
  const root = await advancedOptions((await showRenderer(t, h)).root);
  assert.equal(byAction(root, 'tor-bridge-given').checked, true);
  for (const kind of ['none', 'obfs4', 'snowflake']) assert.equal(byAction(root, 'tor-bridge', kind).checked, false, kind);
  assert.equal(byAction(root, 'tor-bridge-text').value ?? '', '');
  assert.equal(root.querySelectorAll('[data-note="tor-bridge-held"]').length, 1);
  const visible = textNodes(root).join('\n');
  for (const token of GIVEN_TOKENS) assert.equal(visible.includes(token), false, token);
});

test('without lines held the saved built-in choice is selected', async (t) => {
  const h = await givenBuild(t);
  await h.api.setTorSettings({ settings: { provider: 'bundled', bridge: 'obfs4', keepState: true } });
  const root = await advancedOptions((await showRenderer(t, h)).root);
  assert.equal(byAction(root, 'tor-bridge-given').checked, false);
  assert.equal(byAction(root, 'tor-bridge', 'obfs4').checked, true);
});

test('choosing a built-in kind saves the setting first and then clears the held lines', async (t) => {
  const h = await givenBuild(t, { held: GIVEN_TEXT });
  const shown = await showRenderer(t, h);
  const { calls } = shown;
  const root = await advancedOptions(shown.root);
  const snowflake = byAction(root, 'tor-bridge', 'snowflake');
  snowflake.checked = true;
  await snowflake.dispatch('change');
  await settle(h.net, h);
  assert.deepEqual(callNames(calls, 'setTorSettings', 'clearTorBridges'), ['setTorSettings', 'clearTorBridges']);
  assert.deepEqual(h.pastedBridges.view(), { count: 0, kinds: [] });
  assert.equal(root.querySelectorAll('[data-note="tor-bridge-held"]').length, 0);
});

test('when saving the built-in kind fails the held lines are not cleared and stay shown', async (t) => {
  const h = await givenBuild(t, { held: GIVEN_TEXT, api: { setTorSettings: async () => ({ ok: false, error: 'refused' }) } });
  const shown = await showRenderer(t, h);
  const { calls } = shown;
  const root = await advancedOptions(shown.root);
  const obfs4 = byAction(root, 'tor-bridge', 'obfs4');
  obfs4.checked = true;
  await obfs4.dispatch('change');
  await settle(h.net, h);
  assert.deepEqual(callNames(calls, 'setTorSettings', 'clearTorBridges'), ['setTorSettings']);
  assert.deepEqual(h.pastedBridges.view(), { count: 2, kinds: ['obfs4', 'webtunnel'] });
  assert.equal(root.querySelectorAll('[data-note="tor-bridge-held"]').length, 1);
  assert.equal(byAction(root, 'tor-bridge-given').checked, true);
});

test('Remove clears the held lines', async (t) => {
  const h = await givenBuild(t, { held: GIVEN_TEXT });
  const shown = await showRenderer(t, h);
  const { calls } = shown;
  const root = await advancedOptions(shown.root);
  await byAction(root, 'tor-bridge-remove').dispatch('click');
  await settle(h.net, h);
  assert.deepEqual(callNames(calls, 'clearTorBridges'), ['clearTorBridges']);
  assert.deepEqual(h.pastedBridges.view(), { count: 0, kinds: [] });
  assert.equal(root.querySelectorAll('[data-note="tor-bridge-held"]').length, 0);
  assert.equal(byAction(root, 'tor-bridge-remove'), null);
});

function stalledTor(bridge, { stalled = true } = {}) {
  const restarts = [];
  return {
    restarts,
    start: async () => {},
    stop: async () => {},
    restart: async (options) => { restarts.push(options); },
    onExit() {},
    status: () => ({
      running: true, port: 40123, bootstrap: 60, versionWarning: false, stalled, restarts: 1, bridge,
    }),
  };
}

async function stalledView(t, tor) {
  const h = await halvesBuild(t, { tor });
  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN, half: 'tor' })).ok, true);
  return { h, ...(await showRenderer(t, h)) };
}

const retryIds = (root) => root.querySelectorAll('[data-action="tor-retry"]').map((b) => b.getAttribute('data-id'));

test('no stall hint shows while tor is starting normally', async (t) => {
  const { root } = await stalledView(t, stalledTor('obfs4', { stalled: false }));
  assert.equal(root.querySelectorAll('[data-note="tor-stalled"]').length, 0);
  assert.deepEqual(retryIds(root), []);
});

test('after a second stall the hint offers the same bridge again and every other built-in kind', async (t) => {
  for (const [bridge, ids] of [
    ['obfs4', ['same', 'none', 'snowflake']],
    ['snowflake', ['same', 'none', 'obfs4']],
    ['none', ['same', 'obfs4', 'snowflake']],
    ['given', ['same', 'none', 'obfs4', 'snowflake']],
  ]) {
    const { root } = await stalledView(t, stalledTor(bridge));
    assert.equal(root.querySelectorAll('[data-note="tor-stalled"]').length, 1, bridge);
    assert.deepEqual(retryIds(root), ids, bridge);
  }
});

test('a hint button asks the host to restart tor with that bridge', async (t) => {
  const tor = stalledTor('obfs4');
  const { h, root, calls } = await stalledView(t, tor);
  await byAction(root, 'tor-retry', 'none').click();
  await settle(h.net, h);
  assert.deepEqual(calls.filter((c) => c.name === 'retryTor').map((c) => c.arg), [{ bridge: 'none' }]);
  await until(() => tor.restarts.length > 0, 'the restart');
  assert.deepEqual(tor.restarts, [{ bridge: 'none' }]);
});

test('the bridge choice says when a change takes effect', async (t) => {
  const h = await halvesBuild(t, { tor: fakeTor() });
  const { root } = await showRenderer(t, h);
  const dialog = await advancedOptions(root);
  assert.equal(dialog.querySelectorAll('[data-note="tor-bridge-next-unlock"]').length, 1);
});
