import fs from 'node:fs';
import path from 'node:path';
import {
  ROOT, ENGINE_PREFIX, PHOENICIAN_BRAND, TOR_LIBRARY, LYREBIRD_LIBRARY,
} from '../src/brand.js';
import { SIMPLEX_CAPABILITIES, SIMPLEX_DRIVER_ID } from '../lib/simplex-phoenician/src/simplex/driver.js';
import { TOX_CAPABILITIES, TOX_DRIVER_ID } from '../lib/tox-phoenician/src/tox/driver.js';
import { readBrandLicense, rendererBrand as rendererView } from '../lib/phoenician-chat-engine/desktop/rendererBrand.js';
import { largestImageMaxBytes } from '../lib/phoenician-chat-engine/src/engine/media.js';
import { androidWebAssets, moduleGraph as engineModuleGraph } from '../lib/phoenician-chat-engine/android/assets.mjs';

export { ROOT };
export const APP_ID = 'chat.phoenician.app';
export const CANDIDATE_APP_ID = 'chat.phoenician.candidate';
export const CANDIDATE_LABEL = 'Phoenician RC';
export const SIGNING_PREFIX = 'PA';
export const ABIS = Object.freeze(['arm64-v8a']);
export const NATIVE_LIBS = Object.freeze(['libtoxaddon.so', 'libsimplexaddon.so', 'libsimplex.so', TOR_LIBRARY, LYREBIRD_LIBRARY]);
export const TOR_LICENSES_FILE = 'android/build/tor/TOR-BUNDLE-LICENSES.txt';
export const LEGAL_FILES = Object.freeze(['LICENSE', 'COPYRIGHT', 'THIRD-PARTY-NOTICES.md', 'NotoSansPhoenician-OFL.txt']);

export const root = ROOT;
export const nodeRoot = ROOT;
export const nodeEntry = 'android/main.js';
export const webAssets = androidWebAssets(ENGINE_PREFIX);
export const legalFilesFor = (root, exists = fs.existsSync) => Object.freeze([...LEGAL_FILES, ...(exists(path.join(root, TOR_LICENSES_FILE)) ? [TOR_LICENSES_FILE] : [])]);
export const legalFiles = legalFilesFor(ROOT);
export const rendererBrand = rendererView(PHOENICIAN_BRAND, {
  imageMaxBytes: largestImageMaxBytes([
    { id: SIMPLEX_DRIVER_ID, capabilities: SIMPLEX_CAPABILITIES },
    { id: TOX_DRIVER_ID, capabilities: TOX_CAPABILITIES },
  ]),
  license: readBrandLicense(PHOENICIAN_BRAND),
});

export function moduleGraph(entry, { external = [] } = {}) {
  return engineModuleGraph(entry, { root: ROOT, external });
}
