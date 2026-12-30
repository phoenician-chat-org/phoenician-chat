import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { stage } from '../../lib/phoenician-chat-engine/android/assets.mjs';
import * as brandAssets from '../../android/assets.mjs';
import { ABOUT_LINES, REPORT_ADDRESS, SECURITY_ADDRESS, SOURCE_ADDRESS } from '../../src/text/legal.js';

const { ROOT, LEGAL_FILES, nodeEntry, webAssets } = brandAssets;

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stageBrand(out) {
  return stage(out, {
    root: brandAssets.root,
    webAssets: brandAssets.webAssets,
    legalFiles: brandAssets.legalFiles,
    nodeRoot: brandAssets.nodeRoot,
    nodeEntry: brandAssets.nodeEntry,
    rendererBrand: brandAssets.rendererBrand,
  });
}

test('the engine stages this app\'s web assets, legal files and Node entry from the brand assets module', (t) => {
  const out = tempDir(t, 'stage-phoenician-');
  const manifest = stageBrand(out);
  assert.equal(manifest.entry, nodeEntry);
  for (const [urlPath, rel] of Object.entries(webAssets)) {
    assert.deepEqual(fs.readFileSync(path.join(out, 'web', urlPath)), fs.readFileSync(path.join(ROOT, rel)), urlPath);
  }
  assert.deepEqual(fs.readdirSync(path.join(out, 'legal')).sort(), brandAssets.legalFiles.map((rel) => path.basename(rel)).sort());
  for (const rel of LEGAL_FILES) assert.ok(brandAssets.legalFiles.includes(rel), rel);
  for (const [rel, sum] of Object.entries(manifest.files)) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(out, 'node', rel))).digest('hex'), sum, rel);
  }
  for (const rel of ['src/brand.js', 'src/text/marks.js', 'lib/tox-phoenician/src/tox/binding.js',
    'lib/simplex-phoenician/src/simplex/binding.js', 'lib/phoenician-chat-engine/android/node/run.js']) {
    assert.ok(manifest.files[rel], rel);
  }
});

test('the staged brand loads from the staged tree alone, with both network labels', async (t) => {
  const out = tempDir(t, 'stage-load-');
  stageBrand(out);
  const { PHOENICIAN_BRAND } = await import(pathToFileURL(path.join(out, 'node', 'src', 'brand.js')).href);
  assert.deepEqual(PHOENICIAN_BRAND.drivers.map(({ id }) => id), ['simplex', 'tox']);
  assert.deepEqual(PHOENICIAN_BRAND.networkMarks, { tox: 'Tox', simplex: 'SimpleX' });
});

test('the staged brand module gives the engine renderer the Phoenician brand as data', (t) => {
  const out = tempDir(t, 'stage-brand-module-');
  stageBrand(out);
  const source = fs.readFileSync(path.join(out, 'web', 'brand.js'), 'utf8');
  assert.match(source, /^export default Object\.freeze\(JSON\.parse\(/);
  const view = JSON.parse(JSON.parse(/JSON\.parse\(("(?:[^"\\]|\\.)*")\)/.exec(source)[1]));
  assert.equal(view.bridgeName, 'phoenician');
  assert.equal(view.productName, 'Phoenician');
  assert.deepEqual(view.legalNotice, [...ABOUT_LINES]);
  assert.equal(view.license, fs.readFileSync(path.join(out, 'legal', 'LICENSE'), 'utf8'), 'About shows the license the APK carries');
  const links = view.about.flat().filter((part) => part.license || part.address || part.report);
  assert.deepEqual(links, [{ text: 'license', license: true }, { text: 'source', address: SOURCE_ADDRESS }, { text: 'security model', address: SECURITY_ADDRESS }, { text: 'report a problem', report: REPORT_ADDRESS }]);
  assert.deepEqual(view.networks.map(({ id, label }) => [id, label]), [['simplex', 'SimpleX'], ['tox', 'Tox']]);
});

test('making a profile and unlocking it twice on Android\'s hardware leaves a fixed set of Keystore keys', async (t) => {
  const { openProfiles } = await import('../../lib/phoenician-chat-engine/src/session/session.js');
  const { brandDrivers } = await import('../../lib/phoenician-chat-engine/desktop/brand.js');
  const { createFakeHardware, DECOY_ALIAS } = await import('../../lib/phoenician-chat-engine/test/helpers/fakeHardware.mjs');
  const { fakeBrand, fakeNetworks } = await import('../helpers.mjs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phoenician-keystore-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const hardware = createFakeHardware();
  const drivers = brandDrivers(fakeBrand(fakeNetworks()), { dataDir, network: {} });
  const created = await openProfiles(dataDir, { drivers, hardware });
  (await created.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
  await created.close();
  for (let i = 0; i < 2; i += 1) {
    const profiles = await openProfiles(dataDir, { drivers, hardware });
    const { outcome, session } = await profiles.unlock('normal-pin-1');
    assert.equal(outcome, 'normal');
    session.lock();
    await profiles.close();
  }
  assert.equal(hardware.keys.size, 3, [...hardware.keys.keys()].join(', '));
  assert.ok(hardware.keys.has(DECOY_ALIAS));
  assert.equal(hardware.historyAliases().length, 1);
  assert.equal(hardware.ringAliases().length, 1);
});
