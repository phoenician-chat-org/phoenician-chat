import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { RETENTION_MS } from '../engine/engine.js';

export const POLICY_FILE = 'settings.json';
const MAX_SETTINGS_BYTES = 64 * 1024;
const DRIVER_ID_RE = /^[a-z][a-z0-9]{0,31}$/;
const DRIVER_ID_WIDTH = 34;

export const POLICY_VALUES = Object.freeze({
  newContactTransport: undefined,
  offerTox: Object.freeze(['off', 'offer']),
  acceptSimplexOffer: Object.freeze(['ask', 'auto']),
  routePolicyDefault: Object.freeze(['tox', 'simplex', 'auto']),
  firstFallback: Object.freeze(['ask', 'silent']),
  retentionDefault: Object.freeze(Object.keys(RETENTION_MS)),
  verificationProminent: Object.freeze([true, false]),
  crossClassContacts: Object.freeze(['refuse', 'ask']),
  suggestTor: Object.freeze([true, false]),
});

export const POLICY_KEYS = Object.freeze(Object.keys(POLICY_VALUES));
const KNOWN = new Set(POLICY_KEYS);
const SORTED_KEYS = Object.freeze([...POLICY_KEYS].sort());

const STRICT_DEFAULTS = Object.freeze({
  offerTox: 'off',
  acceptSimplexOffer: 'ask',
  routePolicyDefault: 'simplex',
  firstFallback: 'ask',
  retentionDefault: '1d',
  verificationProminent: true,
  crossClassContacts: 'refuse',
  suggestTor: false,
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const brandDriverIds = (brand) => (brand.drivers ?? []).map((d) => d.id);

function validValue(key, value, driverIds) {
  if (key === 'newContactTransport') return typeof value === 'string' && DRIVER_ID_RE.test(value) && (driverIds === null || driverIds.includes(value));
  return POLICY_VALUES[key].includes(value);
}

function checkEntries(entries, where, driverIds) {
  for (const [key, value] of entries) {
    if (!KNOWN.has(key)) throw new TypeError(`unknown policy key ${key}`);
    if (!validValue(key, value, driverIds)) throw new TypeError(`${where}.${key} is not one of its values`);
  }
}

export function checkBrandPolicy(brand) {
  const driverIds = brandDriverIds(brand);
  if (brand.policy !== undefined) {
    if (!isPlainObject(brand.policy)) throw new TypeError('brand.policy is an object');
    checkEntries(Object.entries(brand.policy), 'brand.policy', driverIds);
  }
  if (brand.userSettings !== undefined) {
    if (!Array.isArray(brand.userSettings)) throw new TypeError('brand.userSettings is a list of policy keys');
    const seen = new Set();
    for (const key of brand.userSettings) {
      if (!KNOWN.has(key)) throw new TypeError(`unknown policy key ${key}`);
      if (seen.has(key)) throw new TypeError(`brand.userSettings names ${key} twice`);
      seen.add(key);
    }
  }
  return brand;
}

function checkOverrides(brand, overrides) {
  if (!isPlainObject(overrides)) throw new TypeError('policy overrides are an object');
  const allowed = new Set(brand.userSettings ?? []);
  const entries = Object.entries(overrides).filter(([, value]) => value !== undefined && value !== null);
  checkEntries(entries, 'override', brandDriverIds(brand));
  for (const [key] of entries) {
    if (!allowed.has(key)) throw new TypeError(`${key} is not a setting the user may change`);
  }
  return entries;
}

function firstSwitchedOn(brand) {
  const ids = brandDriverIds(brand);
  return ids.find((id) => brand.defaultDrivers?.[id] ?? true) ?? ids[0];
}

export function resolvePolicy(brand, overrides = {}) {
  checkBrandPolicy(brand);
  const entries = checkOverrides(brand, overrides);
  return Object.freeze({
    newContactTransport: firstSwitchedOn(brand),
    ...STRICT_DEFAULTS,
    ...brand.policy,
    ...Object.fromEntries(entries),
  });
}

const widthOf = (key) => (key === 'newContactTransport'
  ? DRIVER_ID_WIDTH
  : Math.max(4, ...POLICY_VALUES[key].map((v) => JSON.stringify(v).length)));

export function policyOverridesText(overrides) {
  if (!isPlainObject(overrides)) throw new TypeError('policy overrides are an object');
  const given = Object.entries(overrides).filter(([, value]) => value !== undefined && value !== null);
  checkEntries(given, 'override', null);
  const fields = SORTED_KEYS.map((key) => {
    const value = JSON.stringify(overrides[key] ?? null);
    return `${JSON.stringify(key)}:${value.padEnd(widthOf(key))}`;
  });
  return `{"v":1,"settings":{${fields.join(',')}}}\n`;
}

export function settingChoices(brand, key) {
  return key === 'newContactTransport' ? brandDriverIds(brand) : [...POLICY_VALUES[key]];
}

export function settingRows(brand, inForce, saved) {
  return (brand.userSettings ?? []).map((key) => ({
    key, value: Object.hasOwn(saved, key) ? saved[key] : inForce[key], values: settingChoices(brand, key),
  }));
}

export async function readPolicyOverrides(dataDir, brand) {
  let stored;
  try {
    const text = await fs.readFile(path.join(dataDir, POLICY_FILE), 'utf8');
    if (text.length > MAX_SETTINGS_BYTES) return Object.freeze({});
    stored = JSON.parse(text)?.settings;
  } catch {
    return Object.freeze({});
  }
  if (!isPlainObject(stored)) return Object.freeze({});
  const driverIds = brandDriverIds(brand);
  return Object.freeze(Object.fromEntries((brand.userSettings ?? [])
    .filter((key) => Object.hasOwn(stored, key) && validValue(key, stored[key], driverIds))
    .map((key) => [key, stored[key]])));
}

export async function writePolicyOverrides(dataDir, overrides, brand) {
  checkBrandPolicy(brand);
  checkOverrides(brand, overrides);
  const text = policyOverridesText(overrides);
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dataDir, `.tmp-settings-${crypto.randomBytes(8).toString('hex')}`);
  try {
    const fh = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await fh.writeFile(text, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, path.join(dataDir, POLICY_FILE));
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}
