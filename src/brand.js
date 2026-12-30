import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ABOUT, ABOUT_WINDOW } from './text/legal.js';
import { phoenicianTor } from './tor/files.js';
import { PHOENICIAN_UPDATES } from './updates.js';
import { BRAND_WORDMARK_SVG } from './text/marks.js';
import { rendererAssets } from '../lib/phoenician-chat-engine/desktop/assets.js';
import { createToxDriver, TOX_DRIVER_ID } from '../lib/tox-phoenician/src/tox/driver.js';
import {
  createTox, nativeAvailable as toxNativeAvailable, setAddonPath as setToxAddonPath,
} from '../lib/tox-phoenician/src/tox/binding.js';
import { pickBootstrapNodes } from '../lib/tox-phoenician/src/tox/nodes.js';
import { proxyOptions as toxProxyOptions, networkMode as toxNetworkMode } from '../lib/tox-phoenician/src/tox/proxy.js';
import { createSimplexDriver, SIMPLEX_DRIVER_ID } from '../lib/simplex-phoenician/src/simplex/driver.js';
import {
  createNativeSimplex, nativeAvailable as simplexNativeAvailable, setAddonPath as setSimplexAddonPath,
} from '../lib/simplex-phoenician/src/simplex/binding.js';
import { proxyOptions as simplexProxyOptions, probeProxy } from '../lib/simplex-phoenician/src/simplex/proxy.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ENGINE_PREFIX = 'lib/phoenician-chat-engine/';
export const DESKTOP_ICON = 'desktop/icon.png';
export const DESKTOP_ID = 'phoenician-chat';
export const LICENSE_FILE = 'LICENSE';
export const TOX_ADDON_LIBRARY = 'libtoxaddon.so';
export const SIMPLEX_ADDON_LIBRARY = 'libsimplexaddon.so';
export {
  TOR_DIR, TOR_LIBRARY, LYREBIRD_LIBRARY, phoenicianTor, unpackedRoot,
} from './tor/files.js';
export const TOX_NATIVE_MISSING = 'The Tox library is not built. On Linux (or WSL) run `npm run build:native` - see docs/DESIGN.md.';
export const SIMPLEX_NATIVE_MISSING = 'The SimpleX library is not installed. On Linux (or WSL) run scripts/fetch-libsimplex.sh and `npm run build:native` - see docs/DESIGN.md.';
export const HELP_NOTE = 'SimpleX\'s own database deletes each message as soon as it arrives or is\ndelivered.';
export const DEFAULT_DRIVERS = Object.freeze({ tox: true, simplex: true });
export const STRICT_POLICY = Object.freeze({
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
export const FIXED_POLICY_KEYS = Object.freeze(['verificationProminent', 'crossClassContacts']);
export const USER_SETTINGS = Object.freeze(Object.keys(STRICT_POLICY).filter((key) => !FIXED_POLICY_KEYS.includes(key)));
export const BRAND_WORDMARK_FILE = 'art/mark-phoenician-b2.svg';
export const NETWORK_LABELS = Object.freeze({ tox: 'Tox', simplex: 'SimpleX' });

export function phoenicianNetwork(flags = {}) {
  const status = toxNetworkMode(flags);
  const options = simplexProxyOptions(flags);
  return Object.freeze({ status: Object.freeze(status), probe: () => probeProxy(options) });
}

export function createPhoenicianToxDriver({ network = {}, nativeLibDir } = {}, {
  create = createTox, available = toxNativeAvailable, bootstrapNodes = pickBootstrapNodes, useAddon = setToxAddonPath,
} = {}) {
  const options = toxProxyOptions(network);
  if (nativeLibDir !== undefined) useAddon(path.posix.join(nativeLibDir, TOX_ADDON_LIBRARY));
  if (!available()) throw new Error(TOX_NATIVE_MISSING);
  return createToxDriver({ createTox: (given) => create({ ...given, ...options }), bootstrapNodes: bootstrapNodes() });
}

export function createPhoenicianSimplexDriver({ network = {}, nativeLibDir } = {}, {
  create = createNativeSimplex, available = simplexNativeAvailable, useAddon = setSimplexAddonPath,
} = {}) {
  const options = simplexProxyOptions(network);
  if (nativeLibDir !== undefined) useAddon(path.posix.join(nativeLibDir, SIMPLEX_ADDON_LIBRARY));
  if (!available()) throw new Error(SIMPLEX_NATIVE_MISSING);
  return createSimplexDriver({ createSimplex: create, network: options });
}

export const PHOENICIAN_BRAND = Object.freeze({
  id: 'phoenician-chat',
  productName: 'Phoenician',
  root: ROOT,
  origin: 'app://phoenician-chat',
  dataDirName: 'phoenician-chat',
  dataDirEnv: 'PHOENICIAN_CHAT_DATA_DIR',
  groupInvitePolicy: 'owner-contacts',
  assets: rendererAssets(ENGINE_PREFIX),
  legalNotice: ABOUT,
  about: ABOUT_WINDOW,
  licenseFile: LICENSE_FILE,
  helpNote: HELP_NOTE,
  drivers: Object.freeze([
    Object.freeze({ id: SIMPLEX_DRIVER_ID, create: (options) => createPhoenicianSimplexDriver(options) }),
    Object.freeze({ id: TOX_DRIVER_ID, create: (options) => createPhoenicianToxDriver(options) }),
  ]),
  defaultDrivers: DEFAULT_DRIVERS,
  policy: STRICT_POLICY,
  userSettings: USER_SETTINGS,
  carrier: 'SimpleX or Tox',
  bridgeName: 'phoenician',
  network: phoenicianNetwork,
  tor: (options) => phoenicianTor(options),
  updates: PHOENICIAN_UPDATES,
  glyphs: '𐤐𐤄𐤍𐤎',
  wordmark: BRAND_WORDMARK_SVG,
  windowIcon: path.join(ROOT, DESKTOP_ICON),
  desktopId: DESKTOP_ID,
  words: Object.freeze({
    ownId: 'Tox ID',
    idPlaceholder: 'Their Tox ID (76 characters)',
    requests: 'Contact requests',
  }),
  networkMarks: NETWORK_LABELS,
});
