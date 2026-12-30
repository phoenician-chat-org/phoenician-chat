import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  POLICY_KEYS, POLICY_VALUES, POLICY_FILE, resolvePolicy, checkBrandPolicy,
  readPolicyOverrides, writePolicyOverrides, policyOverridesText,
} from '../../src/policy/policy.js';
import { RETENTION_MS } from '../../src/engine/engine.js';
import { tempDir } from '../helpers.mjs';

const brandOf = (fields = {}) => ({
  drivers: [{ id: 'tox', create: () => null }, { id: 'simplex', create: () => null }],
  defaultDrivers: { tox: false, simplex: true },
  ...fields,
});
const settingsFile = (dataDir) => path.join(dataDir, POLICY_FILE);

test('there are nine policy keys, and the retention default takes each retention time', () => {
  assert.deepEqual([...POLICY_KEYS].sort(), [
    'acceptSimplexOffer', 'crossClassContacts', 'firstFallback', 'newContactTransport', 'offerTox',
    'retentionDefault', 'routePolicyDefault', 'suggestTor', 'verificationProminent',
  ]);
  assert.deepEqual(POLICY_VALUES.retentionDefault, Object.keys(RETENTION_MS));
});

test('a brand without policy gets the strict defaults and the first driver switched on for new contacts', () => {
  assert.deepEqual(resolvePolicy(brandOf()), {
    newContactTransport: 'simplex',
    offerTox: 'off',
    acceptSimplexOffer: 'ask',
    routePolicyDefault: 'simplex',
    firstFallback: 'ask',
    retentionDefault: '1d',
    verificationProminent: true,
    crossClassContacts: 'refuse',
    suggestTor: false,
  });
  assert.equal(resolvePolicy({ drivers: [{ id: 'tox' }] }).newContactTransport, 'tox');
  assert.ok(Object.isFrozen(resolvePolicy(brandOf())));
});

test('brand.policy sets the defaults and a user override wins only for a userSettings key', () => {
  const brand = brandOf({ policy: { offerTox: 'offer', retentionDefault: 'forever' }, userSettings: ['retentionDefault'] });
  assert.equal(resolvePolicy(brand).offerTox, 'offer');
  assert.equal(resolvePolicy(brand).retentionDefault, 'forever');
  assert.equal(resolvePolicy(brand, { retentionDefault: '1h' }).retentionDefault, '1h');
  assert.throws(() => resolvePolicy(brand, { offerTox: 'off' }), /offerTox is not a setting the user may change/);
  assert.throws(() => resolvePolicy(brandOf(), { retentionDefault: '1h' }), /retentionDefault is not a setting the user may change/);
});

test('an unknown key or value in the brand throws at start', () => {
  const bad = [
    [{ policy: { typingIndicator: true } }, /unknown policy key typingIndicator/],
    [{ policy: { offerTox: 'always' } }, /brand.policy.offerTox/],
    [{ policy: { retentionDefault: '2d' } }, /brand.policy.retentionDefault/],
    [{ policy: { suggestTor: 'yes' } }, /brand.policy.suggestTor/],
    [{ policy: { newContactTransport: 'matrix' } }, /brand.policy.newContactTransport/],
    [{ policy: [] }, /brand.policy is an object/],
    [{ userSettings: ['lastSeen'] }, /unknown policy key lastSeen/],
    [{ userSettings: 'retentionDefault' }, /brand.userSettings is a list/],
    [{ userSettings: ['suggestTor', 'suggestTor'] }, /names suggestTor twice/],
  ];
  for (const [fields, message] of bad) assert.throws(() => checkBrandPolicy(brandOf(fields)), message, JSON.stringify(fields));
  assert.throws(() => resolvePolicy(brandOf({ policy: { constructor: 1 } })), /unknown policy key constructor/);
});

test('an override with an unknown key or a bad value is refused', () => {
  const brand = brandOf({ userSettings: [...POLICY_KEYS] });
  assert.throws(() => resolvePolicy(brand, { lastSeen: true }), /unknown policy key lastSeen/);
  assert.throws(() => resolvePolicy(brand, { firstFallback: 'loud' }), /firstFallback/);
  assert.throws(() => resolvePolicy(brand, { newContactTransport: 'matrix' }), /newContactTransport/);
  assert.equal(resolvePolicy(brand, { newContactTransport: 'tox' }).newContactTransport, 'tox');
});

test('settings.json is the same size for every combination of overrides', async () => {
  const brand = brandOf({ userSettings: [...POLICY_KEYS] });
  const sizes = new Set();
  const choices = [
    {},
    { offerTox: 'off', suggestTor: false, retentionDefault: 'off' },
    { offerTox: 'offer', suggestTor: true, retentionDefault: 'forever', firstFallback: 'silent' },
    Object.fromEntries(POLICY_KEYS.map((key) => [key, POLICY_VALUES[key]?.at(-1) ?? 'simplex'])),
    { newContactTransport: 'tox' },
  ];
  for (const overrides of choices) {
    const dataDir = await tempDir();
    await writePolicyOverrides(dataDir, overrides, brand);
    sizes.add((await fs.stat(settingsFile(dataDir))).size);
    assert.deepEqual(await readPolicyOverrides(dataDir, brand), overrides);
  }
  assert.equal(sizes.size, 1);
  assert.equal(policyOverridesText({}).length, policyOverridesText({ newContactTransport: 'a'.repeat(32) }).length);
});

test('every key is written, unset ones as null', async () => {
  const dataDir = await tempDir();
  const brand = brandOf({ userSettings: ['suggestTor'] });
  await writePolicyOverrides(dataDir, { suggestTor: true }, brand);
  const doc = JSON.parse(await fs.readFile(settingsFile(dataDir), 'utf8'));
  assert.equal(doc.v, 1);
  assert.deepEqual(Object.keys(doc.settings), [...POLICY_KEYS].sort());
  assert.equal(doc.settings.suggestTor, true);
  assert.equal(doc.settings.offerTox, null);
});

test('writing refuses a key the brand does not let the user change and leaves the file as it was', async () => {
  const dataDir = await tempDir();
  const brand = brandOf({ userSettings: ['retentionDefault'] });
  await writePolicyOverrides(dataDir, { retentionDefault: '1h' }, brand);
  const before = await fs.readFile(settingsFile(dataDir));
  await assert.rejects(writePolicyOverrides(dataDir, { offerTox: 'offer' }, brand), /offerTox is not a setting the user may change/);
  await assert.rejects(writePolicyOverrides(dataDir, { retentionDefault: '2d' }, brand), /retentionDefault/);
  assert.ok((await fs.readFile(settingsFile(dataDir))).equals(before));
  assert.deepEqual((await fs.readdir(dataDir)).sort(), [POLICY_FILE]);
});

test('reading keeps only valid values for keys the user may change', async () => {
  const brand = brandOf({ userSettings: ['retentionDefault', 'suggestTor'] });
  const cases = [
    [null, {}],
    ['not json', {}],
    ['{"v":1,"settings":[]}', {}],
    [`{"v":1,"settings":{"retentionDefault":"1h","offerTox":"offer","suggestTor":"yes"}}`, { retentionDefault: '1h' }],
    [`{"v":1,"settings":{"retentionDefault":"2d","suggestTor":true,"lastSeen":true}}`, { suggestTor: true }],
    [`{"v":1,"settings":{"retentionDefault":"1h"}}${' '.repeat(70 * 1024)}`, {}],
  ];
  for (const [text, expected] of cases) {
    const dataDir = await tempDir();
    if (text !== null) await fs.writeFile(settingsFile(dataDir), text);
    assert.deepEqual(await readPolicyOverrides(dataDir, brand), expected, String(text).slice(0, 60));
    assert.deepEqual(resolvePolicy(brand, await readPolicyOverrides(dataDir, brand)).offerTox, 'off');
  }
});
