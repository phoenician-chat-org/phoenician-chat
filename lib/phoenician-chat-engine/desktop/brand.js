import path from 'node:path';
import { rendererBrand } from './rendererBrand.js';
import { checkBrandPolicy } from '../src/policy/policy.js';
import { checkUpdatesConfig } from '../src/updates/checker.js';

export const BRIDGE_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const DRIVER_ID_RE = /^[a-z][a-z0-9]{0,31}$/;
export const DESKTOP_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;

const BRAND_UPDATE_KEYS = Object.freeze(['publicKey', 'rc', 'release', 'releaseKeys']);

export function checkBrandUpdates(updates) {
  const shaped = updates !== null && typeof updates === 'object' && !Array.isArray(updates)
    && Object.keys(updates).sort().join() === BRAND_UPDATE_KEYS.join() && typeof updates.publicKey === 'string' && typeof updates.releaseKeys === 'string';
  if (!shaped) throw new TypeError('brand.updates is { release, rc, publicKey, releaseKeys }');
  try {
    checkUpdatesConfig({ ...updates, platform: 'linux', appVersion: '0.0.0' });
  } catch (err) {
    throw new TypeError(`brand.${err.message}`);
  }
  return updates;
}

const isAbsolutePng = (value) => typeof value === 'string' && path.isAbsolute(value) && value.endsWith('.png');

export function windowIconOption(brand) {
  return brand.windowIcon === undefined ? {} : { icon: brand.windowIcon };
}

const DIRECT = Object.freeze({ status: Object.freeze({ mode: 'direct', proxy: null }), probe: async () => true });

export function checkBrand(brand) {
  if (!brand || typeof brand !== 'object') throw new TypeError('a brand is an object');
  if (!Array.isArray(brand.drivers) || brand.drivers.length === 0) throw new TypeError('brand.drivers lists at least one driver');
  const ids = new Set();
  for (const entry of brand.drivers) {
    if (!DRIVER_ID_RE.test(entry?.id ?? '') || typeof entry.create !== 'function') throw new TypeError('each brand driver is { id, create(options) }');
    if (ids.has(entry.id)) throw new TypeError(`brand.drivers names ${entry.id} twice`);
    ids.add(entry.id);
  }
  if (brand.defaultDrivers !== undefined) {
    const defaults = brand.defaultDrivers;
    if (defaults === null || typeof defaults !== 'object' || Array.isArray(defaults)) throw new TypeError('brand.defaultDrivers is an object');
    for (const [id, on] of Object.entries(defaults)) {
      if (!ids.has(id) || typeof on !== 'boolean') throw new TypeError(`brand.defaultDrivers.${id} is not a boolean for a brand driver`);
    }
  }
  if (typeof brand.carrier !== 'string') throw new TypeError('brand.carrier is a string');
  if (!BRIDGE_NAME_RE.test(brand.bridgeName ?? '')) throw new TypeError('brand.bridgeName is a plain identifier');
  if (brand.network !== undefined && typeof brand.network !== 'function') throw new TypeError('brand.network is a function');
  if (brand.tor !== undefined && typeof brand.tor !== 'function') throw new TypeError('brand.tor is a function');
  if (brand.vaultMode !== undefined && typeof brand.vaultMode !== 'boolean') throw new TypeError('brand.vaultMode is a boolean');
  if (brand.windowIcon !== undefined && !isAbsolutePng(brand.windowIcon)) throw new TypeError('brand.windowIcon is an absolute path to a .png');
  if (brand.desktopId !== undefined && !(typeof brand.desktopId === 'string' && DESKTOP_ID_RE.test(brand.desktopId))) throw new TypeError('brand.desktopId is lower-case letters, digits and hyphens, starting with a letter');
  if (brand.updates !== undefined) checkBrandUpdates(brand.updates);
  checkBrandPolicy(brand);
  rendererBrand(brand);
  return brand;
}

export function brandNetwork(brand, flags) {
  return brand.network ? brand.network(flags) : DIRECT;
}

const isPath = (value) => typeof value === 'string' && value !== '';

export function brandTor(brand, options = {}) {
  const files = brand.tor ? brand.tor(options) : null;
  if (files === null || files === undefined) return null;
  const lines = (list) => Array.isArray(list) && list.every((line) => typeof line === 'string');
  if (!isPath(files.tor) || !isPath(files.lyrebird) || !(files.libDir === null || isPath(files.libDir))
    || files.bridges === null || typeof files.bridges !== 'object' || !Object.values(files.bridges).every(lines)) {
    throw new TypeError('brand.tor returns null or { tor, lyrebird, libDir, bridges }');
  }
  return files;
}

export function brandDrivers(brand, options) {
  return brand.drivers.map((entry) => {
    const driver = entry.create(options);
    if (driver?.id !== entry.id) throw new Error(`brand driver ${entry.id} made a driver with another id`);
    return driver;
  });
}
