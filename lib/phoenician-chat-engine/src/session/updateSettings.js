import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const UPDATE_SETTINGS_FILE = 'updates.json';
export const DEFAULT_UPDATE_SETTINGS = Object.freeze({ asked: false, on: false, testBuilds: false });
export const SEQ_CHANNELS = Object.freeze(['release', 'rc']);
export const NO_SEQ_FLOOR = Object.freeze({ release: 0, rc: 0 });
const SETTING_KEYS = Object.freeze(Object.keys(DEFAULT_UPDATE_SETTINGS));
const MAX_SETTINGS_BYTES = 4096;
export const MAX_SEQ_AHEAD_SECONDS = 366 * 24 * 60 * 60;
const writeQueues = new Map();

const settingsPath = (dataDir) => path.join(dataDir, UPDATE_SETTINGS_FILE);

function valid(settings) {
  return settings !== null && typeof settings === 'object' && !Array.isArray(settings)
    && SETTING_KEYS.every((key) => typeof settings[key] === 'boolean');
}

const picked = ({ asked, on, testBuilds }) => Object.freeze({ asked, on, testBuilds });

const latestPlausibleSeq = (nowMs) => Math.floor(nowMs / 1000) + MAX_SEQ_AHEAD_SECONDS;

function seqFloorOf(seen, nowMs = Date.now()) {
  const floor = {};
  for (const channel of SEQ_CHANNELS) {
    const seq = seen !== null && typeof seen === 'object' ? seen[channel] : undefined;
    floor[channel] = Number.isSafeInteger(seq) && seq > 0 && seq <= latestPlausibleSeq(nowMs) ? seq : 0;
  }
  return Object.freeze(floor);
}

export function checkUpdateSettings(settings) {
  if (!valid(settings)) throw new TypeError('update settings are { asked, on, testBuilds }');
  const unknown = Object.keys(settings).filter((key) => !SETTING_KEYS.includes(key));
  if (unknown.length > 0) throw new TypeError(`unknown update setting: ${unknown.join(', ')}`);
  return picked(settings);
}

async function readStored(dataDir) {
  try {
    const text = await fs.readFile(settingsPath(dataDir), 'utf8');
    if (text.length > MAX_SETTINGS_BYTES) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const settingsOf = (stored) => (valid(stored?.updates) ? picked(stored.updates) : DEFAULT_UPDATE_SETTINGS);

export async function readUpdateSettings(dataDir) {
  return settingsOf(await readStored(dataDir));
}

export async function readSeqFloor(dataDir, nowMs = Date.now()) {
  return seqFloorOf((await readStored(dataDir))?.highestSeq, nowMs);
}

export function updateSettingsText(settings, highestSeq = NO_SEQ_FLOOR) {
  return `${JSON.stringify({ v: 1, updates: checkUpdateSettings(settings), highestSeq: seqFloorOf(highestSeq) })}\n`;
}

function queuedWrite(dataDir, task) {
  const key = path.resolve(dataDir);
  const run = (writeQueues.get(key) ?? Promise.resolve()).then(task);
  const tail = run.catch(() => {});
  writeQueues.set(key, tail);
  tail.then(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key);
  });
  return run;
}

async function writeText(dataDir, text) {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dataDir, `.tmp-updates-${crypto.randomBytes(8).toString('hex')}`);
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

export async function writeUpdateSettings(dataDir, settings) {
  const checked = checkUpdateSettings(settings);
  await queuedWrite(dataDir, async () => {
    const floor = seqFloorOf((await readStored(dataDir))?.highestSeq);
    await writeText(dataDir, updateSettingsText(checked, floor));
  });
}

export async function raiseSeqFloor(dataDir, channel, seq) {
  if (!SEQ_CHANNELS.includes(channel)) throw new TypeError(`channel is one of ${SEQ_CHANNELS.join(', ')}`);
  if (!Number.isSafeInteger(seq) || seq < 1) throw new TypeError('seq is a positive integer');
  if (seq > latestPlausibleSeq(Date.now())) throw new RangeError('seq is more than MAX_SEQ_AHEAD_SECONDS ahead of now');
  return queuedWrite(dataDir, async () => {
    const stored = await readStored(dataDir);
    const floor = seqFloorOf(stored?.highestSeq);
    if (seq <= floor[channel]) return floor;
    const raised = seqFloorOf({ ...floor, [channel]: seq });
    await writeText(dataDir, updateSettingsText(settingsOf(stored), raised));
    return raised;
  });
}
