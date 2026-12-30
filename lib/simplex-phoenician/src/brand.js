import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ABOUT } from './text/legal.js';
import { rendererAssets } from '../lib/phoenician-chat-engine/desktop/assets.js';
import { createSimplexDriver, SIMPLEX_DRIVER_ID } from './simplex/driver.js';
import { createNativeSimplex, nativeAvailable, setAddonPath } from './simplex/binding.js';
import { proxyOptions, networkMode, probeProxy } from './simplex/proxy.js';

export const ENGINE_PREFIX = 'lib/phoenician-chat-engine/';
export const SIMPLEX_ADDON_LIBRARY = 'libsimplexaddon.so';
export const NATIVE_MISSING = 'The SimpleX library is not installed. On Linux (or WSL) run scripts/fetch-libsimplex.sh and `npm run build:native` - see BUILDING.md.';
export const HELP_NOTE = 'SimpleX\'s own database deletes each message as soon as it arrives or is\ndelivered.';

export function simplexNetwork(flags = {}) {
  const options = proxyOptions(flags);
  return Object.freeze({ status: Object.freeze(networkMode(flags)), probe: () => probeProxy(options) });
}

export function createBrandSimplexDriver({ network = {}, nativeLibDir } = {}, {
  create = createNativeSimplex, available = nativeAvailable, useAddon = setAddonPath,
} = {}) {
  const options = proxyOptions(network);
  if (nativeLibDir !== undefined) useAddon(path.posix.join(nativeLibDir, SIMPLEX_ADDON_LIBRARY));
  if (!available()) throw new Error(NATIVE_MISSING);
  return createSimplexDriver({ createSimplex: create, network: options });
}

export const SIMPLEX_PHOENICIAN_BRAND = Object.freeze({
  id: 'simplex-phoenician',
  productName: 'SimpleX Phoenician',
  root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  origin: 'app://simplex-phoenician',
  dataDirName: 'simplex-phoenician',
  dataDirEnv: 'SIMPLEX_PHOENICIAN_DATA_DIR',
  groupInvitePolicy: 'owner-contacts',
  assets: rendererAssets(ENGINE_PREFIX),
  legalNotice: ABOUT,
  helpNote: HELP_NOTE,
  drivers: Object.freeze([Object.freeze({ id: SIMPLEX_DRIVER_ID, create: (options) => createBrandSimplexDriver(options) })]),
  carrier: 'SimpleX relays, which hold it until the other app collects it',
  bridgeName: 'simplexPhoenician',
  network: simplexNetwork,
  glyphs: '𐤎𐤌𐤐',
  words: Object.freeze({
    connected: 'Connected to relays',
  }),
});
