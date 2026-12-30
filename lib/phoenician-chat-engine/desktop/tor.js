import { brandTor } from './brand.js';
import {
  clearTorSession, createBundledTor, freeLoopbackPort, TOR_LOOPBACK,
} from '../src/tor/bundled.js';
import { createPastedBridges } from '../src/tor/bridgeLine.js';
import { readTorSettings } from '../src/session/torSettings.js';

const NOT_BUNDLED = Object.freeze({
  available: false, tor: null, flags: null, pastedBridges: null,
});
const BUNDLED_UNUSED = Object.freeze({
  available: true, tor: null, flags: null, pastedBridges: null,
});

export const torFlagsAt = (port) => Object.freeze({ proxy: `${TOR_LOOPBACK}:${port}` });

export async function bundledTorFor(brand, {
  dataDir, proxyGiven = false, nativeLibDir, override = {}, pickPort = freeLoopbackPort, create = createBundledTor,
}) {
  const files = brandTor(brand, nativeLibDir === undefined ? {} : { nativeLibDir });
  if (files === null) return NOT_BUNDLED;
  await clearTorSession(dataDir);
  const readSettings = async () => ({ ...await readTorSettings(dataDir), ...override });
  if (proxyGiven || (await readSettings()).provider !== 'bundled') return BUNDLED_UNUSED;
  const port = await pickPort();
  const { bridges, ...paths } = files;
  const pastedBridges = createPastedBridges();
  return Object.freeze({
    available: true,
    flags: torFlagsAt(port),
    tor: create({
      files: paths, dataDir, pickPort, bridges, readSettings, pastedBridges,
    }),
    pastedBridges,
  });
}
