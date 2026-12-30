import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { createDesktopHost } from '../lib/phoenician-chat-engine/desktop/host.js';
import { brandDrivers } from '../lib/phoenician-chat-engine/desktop/brand.js';
import { readDriverSwitches } from '../lib/phoenician-chat-engine/src/session/switches.js';
import { readPolicyOverrides, resolvePolicy } from '../lib/phoenician-chat-engine/src/policy/policy.js';
import { createFakeNetwork as createFakeToxNetwork } from '../lib/tox-phoenician/src/tox/fake.js';
import { createFakeNetwork as createFakeSimplexNetwork } from '../lib/simplex-phoenician/src/simplex/fake.js';
import { PHOENICIAN_BRAND, createPhoenicianToxDriver, createPhoenicianSimplexDriver } from '../src/brand.js';

const tempDirs = [];
after(() => Promise.all(tempDirs.map((dir) => fs.rm(dir, {
  recursive: true, force: true, maxRetries: 10, retryDelay: 50,
}))));

export async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'phoenician-chat-'));
  tempDirs.push(dir);
  return dir;
}

export function fakeNetworks() {
  return { tox: createFakeToxNetwork(), simplex: createFakeSimplexNetwork() };
}

export function fakeBrand(nets, built = []) {
  const make = {
    tox: (options) => {
      built.push({ id: 'tox', network: options.network });
      return createPhoenicianToxDriver(options, { create: nets.tox.createTox, available: () => true, bootstrapNodes: () => [] });
    },
    simplex: (options) => {
      built.push({ id: 'simplex', network: options.network });
      return createPhoenicianSimplexDriver(options, { create: nets.simplex.createSimplex, available: () => true });
    },
  };
  return Object.freeze({
    ...PHOENICIAN_BRAND,
    drivers: Object.freeze(PHOENICIAN_BRAND.drivers.map(({ id }) => Object.freeze({ id, create: make[id] }))),
  });
}

export const TOR_FLAGS = Object.freeze({ tor: true });

export async function startHost(t, nets, dataDir, { halves = false, updates } = {}) {
  const built = [];
  const brand = fakeBrand(nets, built);
  const switches = await readDriverSwitches(dataDir, brand);
  const policy = resolvePolicy(brand, await readPolicyOverrides(dataDir, brand));
  const drivers = brandDrivers(brand, { dataDir, network: {} });
  const torDrivers = halves ? brandDrivers(brand, { dataDir, network: TOR_FLAGS }) : undefined;
  const events = [];
  const host = createDesktopHost({
    dataDir, drivers, switches, send: (event) => events.push(event), unlockFailureDelayMs: 0, groupInvitePolicy: brand.groupInvitePolicy,
    policy, userSettings: brand.userSettings, ...(halves ? { torDrivers, torNetwork: { mode: 'tor', proxy: '127.0.0.1:9050' } } : {}),
    ...(updates === undefined ? {} : { updates }),
  });
  t.after(() => host.close());
  const value = async (channel, arg) => {
    const result = await host.handlers[channel](arg);
    assert.equal(result.ok, true, `${channel}: ${result.error}`);
    return result.value;
  };
  return {
    host, events, dataDir, value, built,
  };
}

export async function quiet(nets, ...hosts) {
  let still = 0;
  for (let round = 0; round < 500 && still < 2; round += 1) {
    await new Promise((resolve) => { setImmediate(resolve); });
    await Promise.all(hosts.map((h) => h.host.idle()));
    still = nets.tox.pending === 0 && nets.simplex.pending === 0 ? still + 1 : 0;
  }
  if (still < 2) throw new Error('networks did not settle');
}
