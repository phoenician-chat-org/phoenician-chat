import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const TOR_SETTINGS_FILE = 'tor.json';
export const TOR_PROVIDERS = Object.freeze(['bundled', 'external']);
export const TOR_BRIDGE_CHOICES = Object.freeze(['none', 'obfs4', 'snowflake']);
export const DEFAULT_TOR_SETTINGS = Object.freeze({ provider: 'bundled', bridge: 'none', keepState: true });
const MAX_SETTINGS_BYTES = 4096;

const settingsPath = (dataDir) => path.join(dataDir, TOR_SETTINGS_FILE);

function valid(settings) {
  return settings !== null && typeof settings === 'object' && !Array.isArray(settings)
    && TOR_PROVIDERS.includes(settings.provider)
    && TOR_BRIDGE_CHOICES.includes(settings.bridge)
    && typeof settings.keepState === 'boolean';
}

const picked = ({ provider, bridge, keepState }) => Object.freeze({ provider, bridge, keepState });

export function checkTorSettings(settings) {
  if (!valid(settings)) throw new TypeError('tor settings are { provider, bridge, keepState }');
  const unknown = Object.keys(settings).filter((key) => !Object.hasOwn(DEFAULT_TOR_SETTINGS, key));
  if (unknown.length > 0) throw new TypeError(`unknown tor setting: ${unknown.join(', ')}`);
  return picked(settings);
}

export async function readTorSettings(dataDir) {
  try {
    const text = await fs.readFile(settingsPath(dataDir), 'utf8');
    if (text.length > MAX_SETTINGS_BYTES) return DEFAULT_TOR_SETTINGS;
    const stored = JSON.parse(text)?.tor;
    return valid(stored) ? picked(stored) : DEFAULT_TOR_SETTINGS;
  } catch {
    return DEFAULT_TOR_SETTINGS;
  }
}

export function torSettingsText(settings) {
  const { provider, bridge, keepState } = checkTorSettings(settings);
  return `${JSON.stringify({ v: 1, tor: { provider, bridge, keepState } })}\n`;
}

export async function writeTorSettings(dataDir, settings) {
  const text = torSettingsText(settings);
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dataDir, `.tmp-tor-${crypto.randomBytes(8).toString('hex')}`);
  try {
    const fh = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await fh.writeFile(text, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, settingsPath(dataDir));
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}
