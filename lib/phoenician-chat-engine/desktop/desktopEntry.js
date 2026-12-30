import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const DESKTOP_ENTRY_READ_CHANNEL = 'desktop-entry:read';
export const DESKTOP_ENTRY_SET_CHANNEL = 'desktop-entry:set';
export const DESKTOP_ENTRY_ACTIONS = Object.freeze(['add', 'decline', 'remove']);
export const DESKTOP_ENTRY_DECLINED_FILE = 'desktop-entry-declined';
export const DESKTOP_ICON_SIZE = '512x512';

const CONTROL = /[\u0000-\u001f\u007f]/;

export function desktopDataHome(env, homedir) {
  const given = env.XDG_DATA_HOME;
  if (typeof given === 'string' && path.isAbsolute(given)) return given;
  return path.join(homedir, '.local', 'share');
}

export function desktopEntryPath(dataHome, id) {
  return path.join(dataHome, 'applications', `${id}.desktop`);
}

export function desktopIconPath(dataHome, id) {
  return path.join(dataHome, 'icons', 'hicolor', DESKTOP_ICON_SIZE, 'apps', `${id}.png`);
}

function checkValue(what, value) {
  if (typeof value !== 'string' || value === '' || CONTROL.test(value)) throw new TypeError(`${what} is a non-empty string without control characters`);
  return value;
}

const escapeString = (value) => value.replace(/\\/g, '\\\\');
const unescapeString = (value) => value.replace(/\\(.)/g, (_, c) => ({ s: ' ', n: '\n', t: '\t', r: '\r' })[c] ?? c);

export function execQuoted(file) {
  return escapeString(`"${file.replace(/["`$\\]/g, '\\$&').replace(/%/g, '%%')}"`);
}

export function desktopEntryText({
  id, name, appImage, version,
}) {
  checkValue('id', id);
  checkValue('name', name);
  checkValue('appImage', appImage);
  checkValue('version', version);
  if (!path.isAbsolute(appImage)) throw new TypeError('appImage is an absolute path');
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${escapeString(name)}`,
    `Exec=${execQuoted(appImage)} %U`,
    `TryExec=${escapeString(appImage)}`,
    `Icon=${id}`,
    `StartupWMClass=${id}`,
    'Categories=Network;',
    'Terminal=false',
    `X-AppImage-Version=${escapeString(version)}`,
    '',
  ].join('\n');
}

export function entryTryExec(text) {
  let inMain = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('[')) inMain = line.trim() === '[Desktop Entry]';
    else if (inMain && line.startsWith('TryExec=')) return unescapeString(line.slice('TryExec='.length));
  }
  return null;
}

async function readText(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

export async function desktopEntryState({
  dataHome, id, appImage, declinedFile,
}) {
  const text = await readText(desktopEntryPath(dataHome, id));
  if (text !== null && entryTryExec(text) === appImage) return 'present';
  return await exists(declinedFile) ? 'declined' : 'absent';
}

async function writeAtomically(file, data, mode) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.writeFile(temp, data, { mode, flag: 'wx' });
    await fs.rename(temp, file);
  } catch (err) {
    await fs.rm(temp, { force: true });
    throw err;
  }
}

export async function writeDesktopEntry({
  dataHome, id, name, appImage, version, iconFile,
}) {
  const text = desktopEntryText({
    id, name, appImage, version,
  });
  const icon = await fs.readFile(iconFile);
  await writeAtomically(desktopIconPath(dataHome, id), icon, 0o644);
  try {
    await writeAtomically(desktopEntryPath(dataHome, id), text, 0o644);
  } catch (err) {
    await fs.rm(desktopIconPath(dataHome, id), { force: true });
    throw err;
  }
}

export async function removeDesktopEntry({ dataHome, id }) {
  await fs.rm(desktopEntryPath(dataHome, id), { force: true });
  await fs.rm(desktopIconPath(dataHome, id), { force: true });
}

export async function declineDesktopEntry(declinedFile) {
  await writeAtomically(declinedFile, '', 0o600);
}

export async function clearDeclinedDesktopEntry(declinedFile) {
  await fs.rm(declinedFile, { force: true });
}

export async function refreshDesktopEntry(entry) {
  const text = await readText(desktopEntryPath(entry.dataHome, entry.id));
  if (text === null || entryTryExec(text) !== entry.appImage) return false;
  await writeDesktopEntry(entry);
  return true;
}

export async function setDesktopEntry(action, entry, declinedFile) {
  if (action === 'add') {
    await writeDesktopEntry(entry);
    await clearDeclinedDesktopEntry(declinedFile);
  } else if (action === 'decline') {
    await declineDesktopEntry(declinedFile);
  } else if (action === 'remove') {
    await removeDesktopEntry(entry);
    await declineDesktopEntry(declinedFile);
  } else {
    throw new TypeError(`a desktop entry action is one of ${DESKTOP_ENTRY_ACTIONS.join(', ')}`);
  }
  return desktopEntryState({ ...entry, declinedFile });
}

export function desktopEntryOffered({
  platform, appImage, brand,
}) {
  return platform === 'linux' && typeof appImage === 'string' && path.isAbsolute(appImage)
    && typeof brand.desktopId === 'string' && typeof brand.windowIcon === 'string'
    && typeof brand.productName === 'string' && brand.productName !== '';
}

export async function handleDesktopEntry(senderUrl, action, {
  origin, entry, declinedFile, read = false,
}) {
  if (typeof senderUrl !== 'string' || !senderUrl.startsWith(`${origin}/`)) return { ok: false, error: 'forbidden' };
  try {
    if (read) return { ok: true, value: { state: await desktopEntryState({ ...entry, declinedFile }) } };
    if (!DESKTOP_ENTRY_ACTIONS.includes(action)) return { ok: false, error: 'Unknown desktop entry action.' };
    return { ok: true, value: { state: await setDesktopEntry(action, entry, declinedFile) } };
  } catch {
    return { ok: false, error: 'The apps menu entry could not be changed.' };
  }
}
