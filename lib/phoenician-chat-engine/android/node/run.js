import { parseArgs } from 'node:util';
import { createDesktopHost } from '../../desktop/host.js';
import { checkBrand, brandDrivers, brandNetwork } from '../../desktop/brand.js';
import { bundledTorFor } from '../../desktop/tor.js';
import { networkViews } from '../../desktop/networkMarks.js';
import { largestImageMaxBytes } from '../../src/engine/media.js';
import { readDriverSwitches } from '../../src/session/switches.js';
import { readPolicyOverrides, resolvePolicy } from '../../src/policy/policy.js';
import { requireKnownAnswers } from '../../src/session/knownAnswers.js';
import { createDispatcher, encodeEvent, imageJsonChars } from './dispatch.js';

export const BRIDGE_BINDING = 'phoenician_bridge';

export const MAX_ANDROID_VERSION_CODE = 2_100_000_000;

export const SELF_TEST_FAILED_EXIT_CODE = 70;

export function reportSelfTestFailure(error) {
  console.error(error?.message ?? error);
  process.exitCode = SELF_TEST_FAILED_EXIT_CODE;
}

function updatesFlag(value) {
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error('--updates is true or false');
}

function versionCodeFlag(value) {
  if (value === undefined) return null;
  const code = /^[1-9][0-9]{0,9}$/.test(value) ? Number(value) : NaN;
  if (!(code <= MAX_ANDROID_VERSION_CODE)) throw new Error('--version-code is a positive integer');
  return code;
}

export function parseAndroidFlags(argv) {
  const { values: flags } = parseArgs({
    args: argv,
    options: {
      'data-dir': { type: 'string' },
      'native-lib-dir': { type: 'string' },
      'version-code': { type: 'string' },
      updates: { type: 'string' },
    },
    strict: true,
  });
  if (!flags['data-dir'] || !flags['native-lib-dir']) throw new Error('--data-dir and --native-lib-dir are required');
  const updates = updatesFlag(flags.updates);
  const versionCode = versionCodeFlag(flags['version-code']);
  if (updates && versionCode === null) throw new Error('--updates=true needs --version-code');
  return Object.freeze({
    dataDir: flags['data-dir'], nativeLibDir: flags['native-lib-dir'], versionCode, updates,
  });
}

export function androidUpdates(brand, { updates, versionCode }) {
  if (!updates || !brand.updates) return null;
  const {
    release, rc, publicKey, releaseKeys,
  } = brand.updates;
  return {
    release, rc, publicKey, releaseKeys, versionCode, platform: 'android',
  };
}

const EXTERNAL_TOR_FLAGS = Object.freeze({ tor: true });

async function torHalf(brand, driverOptions, bundledTor) {
  if (!brand.network) return {};
  const bundled = await bundledTor(brand, { dataDir: driverOptions.dataDir, nativeLibDir: driverOptions.nativeLibDir });
  const torFlags = bundled.flags ?? EXTERNAL_TOR_FLAGS;
  const torHalfAt = (at) => {
    const { status, probe } = brandNetwork(brand, at);
    return {
      torDrivers: brandDrivers(brand, { ...driverOptions, network: at }),
      torNetwork: Object.freeze({ mode: 'tor', proxy: status.proxy }),
      torProbe: probe,
    };
  };
  return {
    ...torHalfAt(torFlags),
    torHalfAt: bundled.tor ? torHalfAt : null,
    defaultHalf: 'direct',
    tor: bundled.tor,
    torAvailable: bundled.available,
    pastedBridges: bundled.pastedBridges ?? null,
  };
}

export async function runAndroidNode(brand, {
  argv = process.argv.slice(2),
  bridge = process._linkedBinding(BRIDGE_BINDING),
  kdf,
  rooms,
  bundledTor = bundledTorFor,
  knownAnswers = requireKnownAnswers,
  selfTestFailed = reportSelfTestFailure,
} = {}) {
  checkBrand(brand);
  try {
    await knownAnswers();
  } catch (error) {
    selfTestFailed(error);
    return null;
  }
  const flags = parseAndroidFlags(argv);
  const { dataDir, nativeLibDir } = flags;
  const drivers = brandDrivers(brand, { dataDir, network: {}, nativeLibDir });
  const halves = await torHalf(brand, { dataDir, nativeLibDir }, bundledTor);
  const switches = await readDriverSwitches(dataDir, brand);
  const policy = resolvePolicy(brand, await readPolicyOverrides(dataDir, brand));
  const host = createDesktopHost({
    dataDir,
    drivers,
    switches,
    send: (event) => bridge.emit(encodeEvent(event)),
    ...halves,
    noticeWhileLocked: true,
    nativeCredentials: true,
    nativeScanner: true,
    nativeImageSave: true,
    hardware: {
      wrap: (dataKey) => bridge.hwWrap(dataKey),
      unwrap: (blob) => bridge.hwUnwrap(blob),
      commit: (newBlob, previousBlob = null) => bridge.hwCommit(previousBlob ? Uint8Array.from([...newBlob, ...previousBlob]) : newBlob),
      ring: {
        wrap: (dataKey) => bridge.hwRingWrap(dataKey),
        unwrap: (blob) => bridge.hwRingUnwrap(blob),
        commit: (blob) => bridge.hwRingCommit(blob),
      },
    },
    keystore: { hwKey: (op, input) => bridge.hwKey(op, input) },
    groupInvitePolicy: brand.groupInvitePolicy,
    policy,
    userSettings: brand.userSettings ?? [],
    kdf,
    ...(rooms === undefined ? {} : { rooms }),
    updates: androidUpdates(brand, flags),
  });
  const dispatch = createDispatcher(host, {
    maxImageJsonChars: imageJsonChars(largestImageMaxBytes(drivers)),
    networkLabels: Object.fromEntries(networkViews(brand).map(({ id, label }) => [id, label])),
    networkTerms: networkViews(brand).filter((n) => n.terms).map(({ id, terms }) => ({ id, ...terms })),
  });

  const state = await host.handlers['app:state']();
  if (!state.ok) throw new Error(state.error);

  bridge.listen((id, channel, json, secret) => {
    dispatch(channel, json, secret).then(
      (result) => bridge.reply(id, encodeEvent(result)),
      () => bridge.reply(id, JSON.stringify({ ok: false, error: 'Something went wrong.' })),
    );
  });
  return host;
}
