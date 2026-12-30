import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  PHOENICIAN_BRAND, ROOT, ENGINE_PREFIX, DEFAULT_DRIVERS, NETWORK_LABELS, BRAND_WORDMARK_FILE, TOX_NATIVE_MISSING, SIMPLEX_NATIVE_MISSING,
  TOX_ADDON_LIBRARY, SIMPLEX_ADDON_LIBRARY, TOR_DIR, TOR_LIBRARY, LYREBIRD_LIBRARY, phoenicianTor, unpackedRoot, createPhoenicianToxDriver, createPhoenicianSimplexDriver, phoenicianNetwork,
} from '../src/brand.js';
import { ABOUT, ABOUT_LINES, ABOUT_WINDOW, REPORT_ADDRESS, SECURITY_ADDRESS, SOURCE_ADDRESS } from '../src/text/legal.js';
import { TOX_CAPABILITIES } from '../lib/tox-phoenician/src/tox/driver.js';
import { SIMPLEX_CAPABILITIES } from '../lib/simplex-phoenician/src/simplex/driver.js';
import { createFakeNetwork as createFakeToxNetwork } from '../lib/tox-phoenician/src/tox/fake.js';
import { createFakeNetwork as createFakeSimplexNetwork } from '../lib/simplex-phoenician/src/simplex/fake.js';
import { checkBrand, brandNetwork, brandTor } from '../lib/phoenician-chat-engine/desktop/brand.js';
import { BUILT_IN_BRIDGES } from '../src/tor/bridges.js';
import { createAssetResolver, rendererAssets } from '../lib/phoenician-chat-engine/desktop/assets.js';
import { rendererBrand } from '../lib/phoenician-chat-engine/desktop/rendererBrand.js';
import { networkViews } from '../lib/phoenician-chat-engine/desktop/networkMarks.js';
import { readDriverSwitches } from '../lib/phoenician-chat-engine/src/session/switches.js';
import {
  POLICY_FILE, POLICY_KEYS, POLICY_VALUES, checkBrandPolicy, readPolicyOverrides, resolvePolicy, writePolicyOverrides,
} from '../lib/phoenician-chat-engine/src/policy/policy.js';
import { defaultDataDir } from '../lib/phoenician-chat-engine/src/session/session.js';
import { usage } from '../lib/phoenician-chat-engine/terminal/run.js';
import { tempDir } from './helpers.mjs';

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('the brand is Phoenician, with its own names, origin and data dir', () => {
  assert.equal(PHOENICIAN_BRAND.productName, 'Phoenician');
  assert.equal(PHOENICIAN_BRAND.id, 'phoenician-chat');
  assert.equal(PHOENICIAN_BRAND.origin, 'app://phoenician-chat');
  assert.equal(PHOENICIAN_BRAND.bridgeName, 'phoenician');
  assert.equal(PHOENICIAN_BRAND.dataDirEnv, 'PHOENICIAN_CHAT_DATA_DIR');
  assert.equal(path.basename(defaultDataDir(PHOENICIAN_BRAND.dataDirName)), 'phoenician-chat');
  assert.equal(PHOENICIAN_BRAND.root, ROOT);
  assert.equal(PHOENICIAN_BRAND.groupInvitePolicy, 'owner-contacts');
  assert.equal(PHOENICIAN_BRAND.legalNotice, ABOUT);
  for (const part of [PHOENICIAN_BRAND, PHOENICIAN_BRAND.drivers, PHOENICIAN_BRAND.policy, PHOENICIAN_BRAND.userSettings,PHOENICIAN_BRAND.defaultDrivers, PHOENICIAN_BRAND.networkMarks, PHOENICIAN_BRAND.words]) {
    assert.ok(Object.isFrozen(part));
  }
});

test('the brand passes the engine\'s brand check and lists SimpleX, then Tox', () => {
  assert.equal(checkBrand(PHOENICIAN_BRAND), PHOENICIAN_BRAND);
  assert.deepEqual(PHOENICIAN_BRAND.drivers.map(({ id }) => id), ['simplex', 'tox']);
});

test('the brand sets every policy key to the strict value, each one valid', () => {
  assert.deepEqual(PHOENICIAN_BRAND.policy, {
    newContactTransport: 'simplex',
    offerTox: 'offer',
    acceptSimplexOffer: 'ask',
    routePolicyDefault: 'auto',
    firstFallback: 'ask',
    retentionDefault: '1d',
    verificationProminent: true,
    crossClassContacts: 'refuse',
    suggestTor: true,
  });
  assert.ok(Object.isFrozen(PHOENICIAN_BRAND.policy));
  assert.deepEqual(Object.keys(PHOENICIAN_BRAND.policy).sort(), [...POLICY_KEYS].sort());
  assert.equal(checkBrandPolicy(PHOENICIAN_BRAND), PHOENICIAN_BRAND);
  const driverIds = PHOENICIAN_BRAND.drivers.map(({ id }) => id);
  for (const [key, value] of Object.entries(PHOENICIAN_BRAND.policy)) {
    const values = POLICY_VALUES[key] ?? driverIds;
    assert.ok(values.includes(value), `${key}: ${value}`);
  }
  assert.deepEqual(resolvePolicy(PHOENICIAN_BRAND), PHOENICIAN_BRAND.policy);
});

test('the user may change every policy key but verificationProminent and crossClassContacts', async () => {
  assert.ok(Object.isFrozen(PHOENICIAN_BRAND.userSettings));
  assert.deepEqual([...PHOENICIAN_BRAND.userSettings].sort(), POLICY_KEYS.filter((key) => !['verificationProminent', 'crossClassContacts'].includes(key)).sort());
  assert.throws(() => resolvePolicy(PHOENICIAN_BRAND, { crossClassContacts: 'ask' }), /not a setting the user may change/);
  assert.throws(() => resolvePolicy(PHOENICIAN_BRAND, { verificationProminent: false }), /not a setting the user may change/);
  const dataDir = await tempDir();
  await assert.rejects(writePolicyOverrides(dataDir, { crossClassContacts: 'ask' }, PHOENICIAN_BRAND), /not a setting the user may change/);
  assert.equal(fs.existsSync(path.join(dataDir, POLICY_FILE)), false);
  fs.writeFileSync(path.join(dataDir, POLICY_FILE), JSON.stringify({ v: 1, settings: { crossClassContacts: 'ask', retentionDefault: 'forever' } }));
  const saved = await readPolicyOverrides(dataDir, PHOENICIAN_BRAND);
  assert.deepEqual(saved, { retentionDefault: 'forever' });
  assert.equal(resolvePolicy(PHOENICIAN_BRAND, saved).crossClassContacts, 'refuse');
});

test('a fresh install has SimpleX and Tox both on', async () => {
  assert.deepEqual(PHOENICIAN_BRAND.defaultDrivers, { tox: true, simplex: true });
  assert.equal(PHOENICIAN_BRAND.defaultDrivers, DEFAULT_DRIVERS);
  assert.deepEqual(await readDriverSwitches(await tempDir(), PHOENICIAN_BRAND), { simplex: true, tox: true });
});

test('the networks are labelled Tox and SimpleX and carry no mark', () => {
  assert.deepEqual(NETWORK_LABELS, { tox: 'Tox', simplex: 'SimpleX' });
  assert.equal(PHOENICIAN_BRAND.networkMarks, NETWORK_LABELS);
  const views = networkViews(PHOENICIAN_BRAND);
  assert.deepEqual(views.map(({ id, label, mark }) => ({ id, label, mark })), [
    { id: 'simplex', label: 'SimpleX', mark: null },
    { id: 'tox', label: 'Tox', mark: null },
  ]);
  assert.deepEqual(rendererBrand(PHOENICIAN_BRAND).networks, views);
});

test('no file in art/ names shin or taw', () => {
  const shinOrTaw = /\b(shin|taw)\b|[𐤔𐤕]/iu;
  for (const name of fs.readdirSync(path.join(ROOT, 'art'))) {
    assert.doesNotMatch(name, shinOrTaw);
    if (name.endsWith('.svg')) assert.doesNotMatch(read(`art/${name}`), shinOrTaw, name);
  }
});

test('the renderer and core\'s theme come from the app\'s engine pin', () => {
  assert.deepEqual(PHOENICIAN_BRAND.assets, rendererAssets(ENGINE_PREFIX));
  for (const rel of Object.values(PHOENICIAN_BRAND.assets)) assert.ok(fs.existsSync(path.join(ROOT, rel)), rel);
  const resolve = createAssetResolver(PHOENICIAN_BRAND);
  assert.equal(resolve('app://phoenician-chat/app.js'), path.join(ROOT, ENGINE_PREFIX, 'desktop/renderer/app.js'));
  assert.equal(resolve('app://phoenician-chat/../package.json'), null);
  assert.equal(resolve('app://another-app/app.js'), null);
});

test('the desktop QR worker, decoder, reader, exporter and jsQR are served from files the app ships', () => {
  const resolve = createAssetResolver(PHOENICIAN_BRAND);
  for (const urlPath of ['/qrWorker.js', '/qrDecode.js', '/qrRead.js', '/qrExport.js', '/phoenician/js/lib/vendor/jsQR.js']) {
    const file = resolve(`app://phoenician-chat${urlPath}`);
    assert.ok(file, urlPath);
    assert.ok(fs.statSync(file).isFile(), urlPath);
  }
});

test('the Tox brand driver keeps the proxy options on every Tox and closes over the bootstrap nodes', async () => {
  const network = createFakeToxNetwork();
  const made = [];
  const nodes = [{ host: '192.0.2.1', port: 33445, publicKey: 'A'.repeat(64) }];
  const driver = createPhoenicianToxDriver({ network: { proxy: '127.0.0.1:9150' } }, {
    create: (options) => { made.push(options); return network.createTox(options); }, available: () => true, bootstrapNodes: () => nodes,
  });
  assert.equal(driver.id, 'tox');
  assert.equal(driver.capabilities, TOX_CAPABILITIES);
  await driver.mintIdentity();
  assert.deepEqual(made, [{
    udp: false, holePunching: false, proxyType: 'socks5', proxyHost: '127.0.0.1', proxyPort: 9150,
  }]);
});

test('the SimpleX brand driver is the SimpleX driver', () => {
  const network = createFakeSimplexNetwork();
  const driver = createPhoenicianSimplexDriver({ network: { tor: true } }, { create: network.createSimplex, available: () => true });
  assert.equal(driver.id, 'simplex');
  assert.equal(driver.capabilities, SIMPLEX_CAPABILITIES);
});

test('each brand driver refuses to start without its native library, and loads it from the Android library dir', () => {
  assert.throws(() => createPhoenicianToxDriver({}, { available: () => false }), { message: TOX_NATIVE_MISSING });
  assert.throws(() => createPhoenicianSimplexDriver({}, { available: () => false }), { message: SIMPLEX_NATIVE_MISSING });
  const loaded = [];
  const useAddon = (file) => loaded.push(file);
  assert.throws(() => createPhoenicianToxDriver({ nativeLibDir: '/data/app/lib' }, { available: () => false, useAddon }));
  assert.throws(() => createPhoenicianSimplexDriver({ nativeLibDir: '/data/app/lib' }, { available: () => false, useAddon }));
  assert.deepEqual(loaded, [`/data/app/lib/${TOX_ADDON_LIBRARY}`, `/data/app/lib/${SIMPLEX_ADDON_LIBRARY}`]);
});

test('the network flags must suit both drivers: direct, Tor, or a SOCKS5 IP:PORT', async () => {
  assert.deepEqual(brandNetwork(PHOENICIAN_BRAND, {}).status, { mode: 'direct', proxy: null });
  assert.deepEqual(phoenicianNetwork({ tor: true }).status, { mode: 'tor', proxy: '127.0.0.1:9050' });
  assert.deepEqual(phoenicianNetwork({ proxy: '127.0.0.1:1080' }).status, { mode: 'proxy', proxy: '127.0.0.1:1080' });
  assert.deepEqual(phoenicianNetwork({ proxy: '[::1]:1080' }).status, { mode: 'proxy', proxy: '[::1]:1080' });
  assert.equal(await phoenicianNetwork({}).probe(), true);
  assert.throws(() => phoenicianNetwork({ proxy: '' }), /empty/);
  assert.throws(() => phoenicianNetwork({ tor: true, proxy: '127.0.0.1:1' }), /cannot be used together/);
  assert.throws(() => phoenicianNetwork({ proxy: 'proxy.example:1080' }), /not a host name/);
  assert.throws(() => phoenicianNetwork({ proxy: 'localhost:9050' }), /not a SOCKS5 address/);
  assert.throws(() => createPhoenicianToxDriver({ network: { proxy: 'proxy.example:1080' } }, { available: () => true }), /not a host name/);
  assert.throws(() => createPhoenicianSimplexDriver({ network: { proxy: '::1:1080' } }, { available: () => true }), /not a SOCKS5 address/);
  for (const flag of ['--tor ', '--proxy IP:PORT', '--tor-bridge KIND', '--tor-forget-state']) assert.ok(usage(PHOENICIAN_BRAND).includes(`\n  ${flag}`), flag);
});

test('the licence files agree on AGPL-3.0-only and name the bundled engine and drivers', () => {
  assert.match(read('LICENSE'), /GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3, 19 November 2007/);
  const copyright = read('COPYRIGHT');
  assert.match(copyright, /version 3 of the License only\s+\(SPDX: AGPL-3\.0-only\)/);
  assert.match(copyright, /lib\/phoenician-chat-engine\/[\s\S]*GPL-3\.0-or-later/);
  assert.match(copyright, /lib\/tox-phoenician\/:\s+GPL-3\.0-only/);
  assert.match(copyright, /lib\/simplex-phoenician\/:\s+AGPL-3\.0-only/);
  assert.equal(JSON.parse(read('lib/phoenician-chat-engine/package.json')).license, 'GPL-3.0-or-later');
  assert.equal(JSON.parse(read('lib/tox-phoenician/package.json')).license, 'GPL-3.0-only');
  assert.equal(JSON.parse(read('lib/simplex-phoenician/package.json')).license, 'AGPL-3.0-only');
  for (const address of [SOURCE_ADDRESS, SECURITY_ADDRESS, REPORT_ADDRESS]) assert.ok(ABOUT.includes(address), `the terminal client, which has no links, prints ${address}`);
  assert.ok(usage(PHOENICIAN_BRAND).endsWith(`\n\n${ABOUT}`));
});

test('no user-facing text names another product', () => {
  const view = rendererBrand(PHOENICIAN_BRAND);
  const shown = [view.productName, view.carrier, ...view.legalNotice, ...Object.values(view.words), ...view.networks.map((n) => n.label),
    PHOENICIAN_BRAND.helpNote, TOX_NATIVE_MISSING, SIMPLEX_NATIVE_MISSING, usage(PHOENICIAN_BRAND)].join('\n');
  assert.doesNotMatch(shown, /Tox Phoenician|SimpleX Phoenician/i);
});

test('the desktop window carries the chat-bubble tile as its icon, the one the AppImage ships', () => {
  assert.equal(PHOENICIAN_BRAND.windowIcon, path.join(ROOT, 'desktop', 'icon.png'));
  assert.ok(fs.existsSync(PHOENICIAN_BRAND.windowIcon));
});

test('the brand mark is the chat-bubble mark: the art/ SVG, drawn by the engine, with the Phoenician letters as the text fallback', () => {
  const art = read(BRAND_WORDMARK_FILE);
  assert.match(art, /<title>Phoenician<\/title><g fill="currentColor" fill-rule="evenodd"><path /);
  assert.equal(PHOENICIAN_BRAND.glyphs, '𐤐𐤄𐤍𐤎');
  assert.equal(PHOENICIAN_BRAND.wordmark, art);
  assert.ok(checkBrand(PHOENICIAN_BRAND));
  assert.equal(rendererBrand(PHOENICIAN_BRAND).wordmark.tag, 'svg');
});

test('the brand finds its tor beside the app on Linux, in the unpacked tree when packaged, and offers none when the files are absent', () => {
  const root = path.join(path.sep, 'opt', 'phoenician', 'resources', 'app.asar');
  const unpacked = path.join(path.sep, 'opt', 'phoenician', 'resources', 'app.asar.unpacked');
  assert.equal(unpackedRoot(root), unpacked);
  assert.equal(unpackedRoot(ROOT), ROOT);
  const dir = path.join(unpacked, TOR_DIR);
  const present = new Set([path.join(dir, 'tor'), path.join(dir, 'lyrebird')]);
  const found = phoenicianTor({}, { root, exists: (file) => present.has(file) });
  assert.deepEqual(found, {
    tor: path.join(dir, 'tor'), lyrebird: path.join(dir, 'lyrebird'), libDir: dir, bridges: BUILT_IN_BRIDGES,
  });
  assert.equal(phoenicianTor({}, { root, exists: (file) => file === path.join(dir, 'tor') }), null);
  assert.equal(phoenicianTor({}, { root, exists: () => false }), null);
});

test('on Android the brand\'s tor is the two executables in the native library directory, with no library path', () => {
  const lib = '/data/app/chat.phoenician.app/lib/arm64';
  const found = phoenicianTor({ nativeLibDir: lib }, { exists: () => true });
  assert.deepEqual(found, {
    tor: `${lib}/${TOR_LIBRARY}`, lyrebird: `${lib}/${LYREBIRD_LIBRARY}`, libDir: null, bridges: BUILT_IN_BRIDGES,
  });
  assert.equal(phoenicianTor({ nativeLibDir: lib }, { exists: () => false }), null);
});

test('the engine accepts the brand\'s tor hook and its answer', () => {
  assert.ok(checkBrand(PHOENICIAN_BRAND));
  const answer = brandTor({ ...PHOENICIAN_BRAND, tor: () => phoenicianTor({ nativeLibDir: '/lib' }, { exists: () => true }) }, { nativeLibDir: '/lib' });
  assert.equal(answer.libDir, null);
  assert.equal(brandTor({ ...PHOENICIAN_BRAND, tor: () => phoenicianTor({}, { exists: () => false }) }), null);
});

test('the About copyright line is the COPYRIGHT file\'s notice, on Android, desktop and terminal', () => {
  const notice = fs.readFileSync(path.join(ROOT, 'COPYRIGHT'), 'utf8').replace(/\r/g, '').split('\n')[1];
  for (const about of [ABOUT_LINES, ABOUT_WINDOW]) {
    const copyrightLines = about.filter((line) => typeof line === 'string' && line.startsWith('Copyright (C)'));
    assert.deepEqual(copyrightLines, [notice]);
  }
});
