import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ABOUT } from './text/legal.js';
import { rendererAssets } from '../lib/phoenician-chat-engine/desktop/assets.js';
import { createToxDriver, TOX_DRIVER_ID } from './tox/driver.js';
import { createTox, nativeAvailable, setAddonPath } from './tox/binding.js';
import { pickBootstrapNodes } from './tox/nodes.js';
import { proxyOptions, networkMode, probeProxy } from './tox/proxy.js';

export const ENGINE_PREFIX = 'lib/phoenician-chat-engine/';
export const TOX_ADDON_LIBRARY = 'libtoxaddon.so';
export const NATIVE_MISSING = 'The Tox library is not built. On Linux (or WSL) run `npm run build:native` - see BUILDING.md.';

export function toxNetwork(flags = {}) {
  const options = proxyOptions(flags);
  return Object.freeze({ status: Object.freeze(networkMode(flags)), probe: () => probeProxy(options) });
}

export function createBrandToxDriver({ network = {}, nativeLibDir } = {}, {
  create = createTox, available = nativeAvailable, bootstrapNodes = pickBootstrapNodes, useAddon = setAddonPath,
} = {}) {
  const options = proxyOptions(network);
  if (nativeLibDir !== undefined) useAddon(path.posix.join(nativeLibDir, TOX_ADDON_LIBRARY));
  if (!available()) throw new Error(NATIVE_MISSING);
  return createToxDriver({ createTox: (given) => create({ ...given, ...options }), bootstrapNodes: bootstrapNodes() });
}

export const TOX_PHOENICIAN_BRAND = Object.freeze({
  id: 'tox-phoenician',
  productName: 'Tox Phoenician',
  root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  origin: 'app://tox-phoenician',
  dataDirName: 'tox-phoenician',
  dataDirEnv: 'TOX_PHOENICIAN_DATA_DIR',
  groupInvitePolicy: 'owner-contacts',
  assets: rendererAssets(ENGINE_PREFIX),
  legalNotice: ABOUT,
  drivers: Object.freeze([Object.freeze({ id: TOX_DRIVER_ID, create: (options) => createBrandToxDriver(options) })]),
  carrier: 'Tox',
  bridgeName: 'toxPhoenician',
  network: toxNetwork,
  glyphs: '𐤕𐤅𐤎',
  words: Object.freeze({
    ownId: 'Tox ID',
    idPlaceholder: 'Their Tox ID (76 characters)',
    requests: 'Friend requests',
  }),
});
