import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILT_IN_BRIDGES } from './bridges.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const TOR_DIR = 'build/tor';
export const TOR_LIBRARY = 'libTor.so';
export const LYREBIRD_LIBRARY = 'libLyrebird.so';

export function unpackedRoot(root) {
  return root.split(path.sep).map((part) => (part === 'app.asar' ? 'app.asar.unpacked' : part)).join(path.sep);
}

export function phoenicianTor({ nativeLibDir } = {}, { root = APP_ROOT, exists = fs.existsSync } = {}) {
  const onAndroid = nativeLibDir !== undefined;
  const dir = onAndroid ? nativeLibDir : path.join(unpackedRoot(root), TOR_DIR);
  const join = onAndroid ? path.posix.join : path.join;
  const tor = join(dir, onAndroid ? TOR_LIBRARY : 'tor');
  const lyrebird = join(dir, onAndroid ? LYREBIRD_LIBRARY : 'lyrebird');
  if (!exists(tor) || !exists(lyrebird)) return null;
  return {
    tor, lyrebird, libDir: onAndroid ? null : dir, bridges: BUILT_IN_BRIDGES,
  };
}
