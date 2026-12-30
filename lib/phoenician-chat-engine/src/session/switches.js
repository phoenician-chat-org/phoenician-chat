import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const DRIVER_SWITCHES_FILE = 'drivers.json';
export const TOR_HALF_NETWORKS = 'The Tor half connects to every network.';
const DRIVER_ID_RE = /^[a-z][a-z0-9]{0,31}$/;
const MAX_SWITCHES_BYTES = 64 * 1024;

const switchesPath = (dataDir) => path.join(dataDir, DRIVER_SWITCHES_FILE);

export function defaultDriverSwitches(brand) {
  return Object.freeze(Object.fromEntries(brand.drivers.map(({ id }) => [id, brand.defaultDrivers?.[id] ?? true])));
}

async function readStored(dataDir) {
  try {
    const text = await fs.readFile(switchesPath(dataDir), 'utf8');
    if (text.length > MAX_SWITCHES_BYTES) return null;
    const parsed = JSON.parse(text);
    const stored = parsed?.drivers;
    return stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored : null;
  } catch {
    return null;
  }
}

export async function readDriverSwitches(dataDir, brand) {
  const defaults = defaultDriverSwitches(brand);
  const stored = await readStored(dataDir);
  if (!stored) return defaults;
  return Object.freeze(Object.fromEntries(Object.entries(defaults).map(([id, on]) => [
    id, Object.hasOwn(stored, id) && typeof stored[id] === 'boolean' ? stored[id] : on,
  ])));
}

export function driverSwitchesText(switches) {
  if (switches === null || typeof switches !== 'object' || Array.isArray(switches)) throw new TypeError('driver switches are an object');
  const entries = Object.entries(switches).sort(([a], [b]) => (a < b ? -1 : 1));
  if (entries.length === 0) throw new TypeError('driver switches name at least one driver');
  for (const [id, on] of entries) {
    if (!DRIVER_ID_RE.test(id) || typeof on !== 'boolean') throw new TypeError(`bad driver switch ${JSON.stringify(id)}`);
  }
  const fields = entries.map(([id, on]) => `${JSON.stringify(id)}:${on ? ' true' : 'false'}`);
  return `{"v":1,"drivers":{${fields.join(',')}}}\n`;
}

export async function writeDriverSwitches(dataDir, switches) {
  const text = driverSwitchesText(switches);
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dataDir, `.tmp-drivers-${crypto.randomBytes(8).toString('hex')}`);
  try {
    const fh = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await fh.writeFile(text, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, switchesPath(dataDir));
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export function switchedOn(drivers, switches) {
  return drivers.filter((driver) => switches?.[driver.id] ?? true);
}
