import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { resolvePolicy } from '../../src/policy/policy.js';
import { platformName, problemReport } from '../../desktop/renderer/words.js';
import { tempDir } from '../helpers.mjs';
import { withCapabilities, withConnection } from './helpers.mjs';
import {
  BUILDS, bridgedHost, buildDriver, byAction, runRenderer, settle, withRequestView,
} from './renderer-helpers.mjs';

const BUILD = 'tox-like';
const PIN = 'pin-123456';
const ADDRESS = 'https://example.test/apps/x/';
const SECURITY = 'https://example.test/security/';
const REPORT_TO = 'bug-reports@example.test';
const LICENSE = 'TEST LICENSE\r\n  Version 1\r\n\r\nFirst line\r\nof one paragraph.\r\n\r\nLast paragraph.\r\n';

const ABOUT = [
  'Test Messenger',
  'A description.',
  ['The ', { text: 'license', license: true }, ' ships; the ', { text: 'source', address: ADDRESS }, ' is published.'],
  ['Read the ', { text: 'security model', address: SECURITY }, ' or ', { text: 'report a problem', report: REPORT_TO }, '.'],
];

async function openAbout(t, fields, { clipboard = false, bridge = () => ({}), host = {} } = {}) {
  const net = BUILDS[BUILD].makeNet();
  const driver = buildDriver(net, BUILD);
  const root = await tempDir();
  await fs.writeFile(path.join(root, 'LICENSE'), LICENSE);
  const brand = { ...BUILDS[BUILD].brand, root, ...fields };
  const userSettings = ['retentionDefault'];
  const h = await bridgedHost(t, net, driver, {
    bridgeName: brand.bridgeName, userSettings, policy: resolvePolicy({ drivers: [{ id: driver.id }], policy: {}, userSettings }), ...host,
  });
  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  const { copyText, ...api } = h.api;
  assert.equal(typeof copyText, 'function');
  const shown = await runRenderer(t, { brand, driver, api: { ...api, ...bridge(api) }, clipboard });
  const step = () => settle(net, h);
  await step();
  byAction(shown.root, 'settings').click();
  await step();
  byAction(shown.doc.body, 'about').click();
  await step();
  const top = () => shown.doc.body.querySelectorAll('.modal').at(-1);
  return { ...shown, step, top, about: top() };
}

test('About shows the brand lines, and its links are buttons, not anchors', async (t) => {
  const { about } = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' });
  assert.equal(about.children[0].textContent, 'Test Messenger');
  assert.deepEqual(about.querySelectorAll('p').slice(0, 2).map((p) => p.textContent), ['A description.', 'The license ships; the source is published.']);
  assert.equal(about.querySelectorAll('a').length, 0);
});

test('the license link opens the whole license in the app, and closing it returns to About', async (t) => {
  const { about, top, step } = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' });
  byAction(about, 'about-license').click();
  await step();
  const shown = top();
  assert.notEqual(shown, about);
  assert.deepEqual(shown.querySelectorAll('.license-text p').map((p) => p.textContent), ['TEST LICENSE Version 1', 'First line of one paragraph.', 'Last paragraph.']);
  byAction(shown, 'confirm').click();
  await step();
  assert.equal(top(), about);
});

test('the desktop Copy sends the exact address to the launcher and leaves the page clipboard alone', async (t) => {
  const sent = [];
  const { about, top, step, copied } = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' }, {
    clipboard: true, bridge: () => ({ copyText: async (text) => { sent.push(text); return { ok: true, value: true }; } }),
  });
  byAction(about, 'about-address', ADDRESS).click();
  await step();
  await byAction(top(), 'copy').click();
  assert.deepEqual(sent, [ADDRESS]);
  assert.deepEqual(copied, []);
  assert.equal(top().querySelector('.copy-fallback'), null);
});

test('the Android Copy uses the native copy with the exact address', async (t) => {
  const sent = [];
  const { about, top, step } = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' }, {
    bridge: () => ({ copyMessage: async (text) => { sent.push(text); return { ok: true, value: true }; } }),
  });
  byAction(about, 'about-address', ADDRESS).click();
  await step();
  await byAction(top(), 'copy').click();
  assert.deepEqual(sent, [ADDRESS]);
});

test('the source link shows the exact address, and without a bridge copy the page copies only it', async (t) => {
  const { about, top, step, copied } = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' }, { clipboard: true });
  byAction(about, 'about-address', ADDRESS).click();
  await step();
  assert.equal(top().querySelector('.selectable').textContent, ADDRESS);
  assert.deepEqual(copied, []);
  await byAction(top(), 'copy').click();
  assert.deepEqual(copied, [ADDRESS]);
});

test('without a clipboard the address stays selectable and says so', async (t) => {
  const { about, top, step } = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' });
  byAction(about, 'about-address', ADDRESS).click();
  await step();
  await byAction(top(), 'copy').click();
  assert.ok(top().querySelector('.copy-fallback'));
});

test('a brand with only a notice shows its lines with no links', async (t) => {
  const plain = await openAbout(t, {});
  assert.equal(plain.about.children[0].textContent, BUILDS[BUILD].brand.productName);
  assert.equal(plain.about.querySelectorAll('.text-link').length, 0);
});

test('a license part without a license file is plain text', async (t) => {
  const { about } = await openAbout(t, { about: ABOUT });
  assert.equal(byAction(about, 'about-license'), null);
  assert.equal(about.querySelectorAll('p')[1].textContent, 'The license ships; the source is published.');
});

test('each address link opens its own address', async (t) => {
  const { about, top, step } = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' });
  byAction(about, 'about-address', SECURITY).click();
  await step();
  assert.equal(top().querySelector('.selectable').textContent, SECURITY);
});

const TWO_NETWORKS = (api) => ({
  overview: async () => {
    const read = await api.overview();
    return { ...read, value: { ...read.value, transports: [{ id: 'net-a', online: true, capabilities: {} }], switchedOff: [{ id: 'net-b', capabilities: {} }] } };
  },
  updateSettings: async () => ({ ok: true, value: { current: '9.8.7', newestSeen: null, offer: null } }),
});

test('Report a problem shows the address and the details, and copies each exactly as shown', async (t) => {
  const { about, top, step, copied } = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' }, { clipboard: true, bridge: TWO_NETWORKS });
  byAction(about, 'about-report').click();
  await step();
  const shown = (id) => top().querySelector(`[data-note="${id}"]`).textContent;
  const report = shown('report');
  assert.equal(shown('report-address'), REPORT_TO);
  for (const part of [BUILDS[BUILD].brand.productName, '9.8.7', 'net-a: connected', 'net-b: off']) assert.ok(report.includes(part), part);
  assert.deepEqual(copied, []);
  await byAction(top(), 'copy', 'report-address').click();
  await byAction(top(), 'copy', 'report').click();
  assert.deepEqual(copied, [REPORT_TO, report]);
});

async function shownVersions({ about, top, step }) {
  const lines = about.querySelectorAll('[data-note="update-current"]').map((p) => p.textContent);
  byAction(about, 'about-report').click();
  await step();
  const report = top().querySelector('[data-note="report"]').textContent;
  return { about: lines, report: report.split('\n').filter((line) => line.startsWith('Version: ')) };
}

test('without the update check, About and the problem report show the app version', async (t) => {
  const shown = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' }, { host: { updates: null, appVersion: '1.2.3' } });
  assert.deepEqual(await shownVersions(shown), { about: ['Current version: 1.2.3'], report: ['Version: 1.2.3'] });
});

test('with the update check, About and the problem report show its current version once', async (t) => {
  const shown = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' }, { host: { appVersion: '1.2.3' }, bridge: TWO_NETWORKS });
  assert.deepEqual(await shownVersions(shown), { about: ['Current version: 9.8.7'], report: ['Version: 9.8.7'] });
  assert.ok(byAction(shown.about, 'update-check-now'));
});

test('without the update check or a version, About shows no version line and the report says unknown', async (t) => {
  const shown = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' });
  assert.deepEqual(await shownVersions(shown), { about: [], report: ['Version: unknown'] });
});

function onlineLater(driver) {
  const held = [];
  const wrapped = withConnection(driver, (conn) => {
    const emit = conn.emit.bind(conn);
    conn.emit = (name, ...rest) => (name === 'online' ? held.push(() => emit(name, ...rest)) > 0 : emit(name, ...rest));
    return conn;
  });
  return { driver: wrapped, connect: () => held.splice(0).forEach((fire) => fire()) };
}

async function twoNetworksConnected(t) {
  const tox = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  const simplex = createFakeDriverNetwork({ id: 'simplex', recordBytes: 1024, storeAndForward: true, handshake: 'text', prefix: 'simplex' });
  const both = { settle: async () => { await tox.settle(); await simplex.settle(); } };
  const lanes = [
    onlineLater(withRequestView(withCapabilities(tox.driver, { address: false }), 'publicKey')),
    onlineLater(withRequestView(withCapabilities(simplex.driver, { addById: false }), 'requestId')),
  ];
  const drivers = lanes.map((l) => l.driver);
  const userSettings = ['retentionDefault'];
  const h = await bridgedHost(t, both, drivers[0], {
    bridgeName: BUILDS[BUILD].brand.bridgeName, drivers, userSettings, policy: resolvePolicy({ drivers: drivers.map((d) => ({ id: d.id })), policy: {}, userSettings }),
  });
  await h.api.createProfile({ pin: PIN, confirm: PIN });
  await h.api.lock();
  const brand = { ...BUILDS[BUILD].brand, drivers: drivers.map((d) => ({ id: d.id, create: () => d })), about: ABOUT };
  const { root, doc } = await runRenderer(t, { brand, driver: drivers[0], api: h.api });
  const step = () => settle(both, h);
  await step();
  root.querySelector('.pin-input').value = PIN;
  await root.querySelector('form').dispatch('submit');
  await step();
  lanes.forEach((l) => l.connect());
  await step();
  const shownReport = async () => {
    doc.body.querySelectorAll('.modal').forEach((m) => m.remove());
    byAction(root, 'settings').click();
    await step();
    byAction(doc.body, 'about').click();
    await step();
    byAction(doc.body.querySelectorAll('.modal').at(-1), 'about-report').click();
    await step();
    return doc.body.querySelectorAll('.modal').at(-1).querySelector('[data-note="report"]').textContent;
  };
  return { h, step, shownReport };
}

function assertLines(report, lines) {
  for (const line of lines) assert.ok(report.split('\n').includes(line), `${line} in\n${report}`);
}

test('with two networks, the report shows each one as connected once it connects after the unlock', async (t) => {
  const { shownReport } = await twoNetworksConnected(t);
  assertLines(await shownReport(), ['tox: connected', 'simplex: connected']);
});

test('with two networks, an offline event without per-network status shows every network not connected', async (t) => {
  const { h, step, shownReport } = await twoNetworksConnected(t);
  h.emit({ type: 'online', online: false });
  await step();
  assertLines(await shownReport(), ['tox: not connected', 'simplex: not connected']);
});

test('the report holds no own ID and no proxy address', async (t) => {
  let overview = null;
  const { about, top, step } = await openAbout(t, { about: ABOUT, licenseFile: 'LICENSE' }, {
    bridge: (api) => ({
      overview: async () => {
        const read = await api.overview();
        overview = { ...read.value, network: { mode: 'proxy', proxy: '192.0.2.7:9050', reachable: true } };
        return { ...read, value: overview };
      },
    }),
  });
  byAction(about, 'about-report').click();
  await step();
  const report = top().querySelector('[data-note="report"]').textContent;
  assert.ok(overview.myToxId.length > 0);
  assert.equal(report.includes(overview.myToxId), false);
  assert.equal(report.includes('192.0.2.7'), false);
});

test('a report without a known version or platform says so instead of guessing', () => {
  const report = problemReport({ product: 'X', version: null, platform: platformName(undefined), status: 'Connected', networks: [] });
  assert.deepEqual(report.split('\n'), ['App: X', 'Version: unknown', 'Platform: unknown', 'Status: Connected']);
});

test('Android is named before the Linux in its user agent, and the platform carries no device model', () => {
  assert.equal(platformName('Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36'), 'Android');
  assert.equal(platformName('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'), 'Linux');
});
