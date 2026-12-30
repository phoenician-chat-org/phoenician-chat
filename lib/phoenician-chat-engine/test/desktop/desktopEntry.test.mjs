import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from '../helpers.mjs';
import {
  DESKTOP_ENTRY_READ_CHANNEL, DESKTOP_ENTRY_SET_CHANNEL, desktopDataHome, desktopEntryOffered, desktopEntryPath, desktopEntryState, desktopEntryText,
  desktopIconPath, declineDesktopEntry, entryTryExec, handleDesktopEntry, refreshDesktopEntry, removeDesktopEntry, writeDesktopEntry,
} from '../../desktop/desktopEntry.js';

const ID = 'phoenician-chat';
const ORIGIN = 'app://phoenician';
const ICON = Buffer.from('a png, for the test');
const read = (rel) => fs.readFile(new URL(`../../${rel}`, import.meta.url), 'utf8');

async function setUp(t, appImage = '/home/someone/Apps/Phoenician.AppImage') {
  const root = await tempDir();
  const iconFile = path.join(root, 'icon.png');
  await fs.writeFile(iconFile, ICON);
  const dataHome = path.join(root, 'share');
  return {
    entry: {
      dataHome, id: ID, name: 'Phoenician', appImage, version: '0.9.0', iconFile,
    },
    declinedFile: path.join(root, 'electron', 'desktop-entry-declined'),
    root,
  };
}

const stateOf = ({ entry, declinedFile }) => desktopEntryState({ ...entry, declinedFile });
const entryLines = (text) => Object.fromEntries(text.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

test('the data home is XDG_DATA_HOME when absolute, else ~/.local/share', () => {
  assert.equal(desktopDataHome({ XDG_DATA_HOME: '/x/share' }, '/home/a'), '/x/share');
  for (const env of [{}, { XDG_DATA_HOME: '' }, { XDG_DATA_HOME: 'relative/share' }]) {
    assert.equal(desktopDataHome(env, '/home/a'), path.join('/home/a', '.local', 'share'), JSON.stringify(env));
  }
});

test('the entry names the app ID as icon and window class, launches the AppImage and never turns the sandbox off', () => {
  const lines = entryLines(desktopEntryText({
    id: ID, name: 'Phoenician', appImage: '/opt/Phoenician.AppImage', version: '0.9.0',
  }));
  assert.deepEqual(lines, {
    Type: 'Application',
    Name: 'Phoenician',
    Exec: '"/opt/Phoenician.AppImage" %U',
    TryExec: '/opt/Phoenician.AppImage',
    Icon: ID,
    StartupWMClass: ID,
    Categories: 'Network;',
    Terminal: 'false',
    'X-AppImage-Version': '0.9.0',
  });
  assert.doesNotMatch(desktopEntryText({
    id: ID, name: 'Phoenician', appImage: '/opt/a b.AppImage', version: '1.0.0',
  }), /no-sandbox/);
});

test('the Exec line quotes a path with a space, a quote, a percent, a dollar, a backtick and a backslash, per the Desktop Entry spec', () => {
  const appImage = '/home/a b/x"y%z$`\\w.AppImage';
  const text = desktopEntryText({
    id: ID, name: 'Phoenician', appImage, version: '0.9.0',
  });
  assert.equal(entryLines(text).Exec, '"/home/a b/x\\\\"y%%z\\\\$\\\\`\\\\\\\\w.AppImage" %U');
  assert.equal(entryTryExec(text), appImage);
});

test('a relative path, an empty field or a line break in any field is refused', () => {
  const good = {
    id: ID, name: 'Phoenician', appImage: '/opt/P.AppImage', version: '0.9.0',
  };
  for (const bad of [{ appImage: 'P.AppImage' }, { appImage: '/opt/a\nExec=evil' }, { name: '' }, { name: 'P\nExec=x' }, { version: undefined }]) {
    assert.throws(() => desktopEntryText({ ...good, ...bad }), TypeError, JSON.stringify(bad));
  }
});

test('write then the state is present; decline then declined; remove deletes the entry and the icon', async (t) => {
  const s = await setUp(t);
  assert.equal(await stateOf(s), 'absent');
  await writeDesktopEntry(s.entry);
  assert.equal(await stateOf(s), 'present');
  assert.deepEqual(await fs.readFile(desktopIconPath(s.entry.dataHome, ID)), ICON);
  assert.equal(desktopIconPath(s.entry.dataHome, ID), path.join(s.entry.dataHome, 'icons/hicolor/512x512/apps/phoenician-chat.png'));
  assert.equal(desktopEntryPath(s.entry.dataHome, ID), path.join(s.entry.dataHome, 'applications/phoenician-chat.desktop'));

  await removeDesktopEntry(s.entry);
  await assert.rejects(fs.access(desktopEntryPath(s.entry.dataHome, ID)));
  await assert.rejects(fs.access(desktopIconPath(s.entry.dataHome, ID)));
  assert.equal(await stateOf(s), 'absent');
  await declineDesktopEntry(s.declinedFile);
  assert.equal(await stateOf(s), 'declined');
});

test('an entry for another copy of the AppImage reads absent, and adding overwrites it', async (t) => {
  const s = await setUp(t);
  await writeDesktopEntry({ ...s.entry, appImage: '/old/Phoenician.AppImage' });
  assert.equal(await stateOf(s), 'absent');
  await writeDesktopEntry(s.entry);
  assert.equal(await stateOf(s), 'present');
});

test('refresh rewrites the version only when the entry is present and points at this AppImage', async (t) => {
  const s = await setUp(t);
  assert.equal(await refreshDesktopEntry({ ...s.entry, version: '1.0.0' }), false);
  await assert.rejects(fs.access(desktopEntryPath(s.entry.dataHome, ID)), 'refresh never creates an entry');

  await writeDesktopEntry({ ...s.entry, appImage: '/elsewhere/P.AppImage' });
  assert.equal(await refreshDesktopEntry({ ...s.entry, version: '1.0.0' }), false);
  assert.equal(entryLines(await fs.readFile(desktopEntryPath(s.entry.dataHome, ID), 'utf8'))['X-AppImage-Version'], '0.9.0');
  assert.equal(entryTryExec(await fs.readFile(desktopEntryPath(s.entry.dataHome, ID), 'utf8')), '/elsewhere/P.AppImage');

  await writeDesktopEntry(s.entry);
  assert.equal(await refreshDesktopEntry({ ...s.entry, version: '1.0.0' }), true);
  assert.equal(entryLines(await fs.readFile(desktopEntryPath(s.entry.dataHome, ID), 'utf8'))['X-AppImage-Version'], '1.0.0');
});

test('a failed write leaves no temp file and no entry', async (t) => {
  const s = await setUp(t);
  await fs.mkdir(path.join(s.entry.dataHome, 'applications', `${ID}.desktop`), { recursive: true });
  await assert.rejects(writeDesktopEntry(s.entry));
  assert.deepEqual(await fs.readdir(path.join(s.entry.dataHome, 'applications')), [`${ID}.desktop`]);
  const iconDir = path.dirname(desktopIconPath(s.entry.dataHome, ID));
  assert.deepEqual(await fs.readdir(iconDir), [], 'no temp file and no icon without its entry');
  await assert.rejects(writeDesktopEntry({ ...s.entry, iconFile: path.join(s.root, 'missing.png') }));
  assert.equal(await stateOf(s), 'absent');
});

test('the channels answer only the app\'s own page and take add, decline and remove', async (t) => {
  const s = await setUp(t);
  const ask = (action, senderUrl = `${ORIGIN}/index.html`) => handleDesktopEntry(senderUrl, action, { origin: ORIGIN, entry: s.entry, declinedFile: s.declinedFile });
  for (const senderUrl of ['https://example.com/', `${ORIGIN}.evil/index.html`, null]) {
    assert.deepEqual(await ask('add', senderUrl), { ok: false, error: 'forbidden' });
    assert.deepEqual(await handleDesktopEntry(senderUrl, null, {
      origin: ORIGIN, entry: s.entry, declinedFile: s.declinedFile, read: true,
    }), { ok: false, error: 'forbidden' });
  }
  assert.equal(await stateOf(s), 'absent', 'a refused call writes nothing');
  assert.equal((await ask('delete')).ok, false);
  assert.deepEqual(await ask('add'), { ok: true, value: { state: 'present' } });
  assert.deepEqual(await ask('remove'), { ok: true, value: { state: 'declined' } });
  assert.deepEqual(await ask('add'), { ok: true, value: { state: 'present' } });
  await assert.rejects(fs.access(s.declinedFile), 'adding clears an earlier decline');
});

test('the entry is offered only to a Linux AppImage run of a brand with a desktop ID and a window icon', () => {
  const brand = { desktopId: ID, windowIcon: '/opt/icon.png', productName: 'Phoenician' };
  assert.equal(desktopEntryOffered({ platform: 'linux', appImage: '/opt/P.AppImage', brand }), true);
  for (const [what, args] of [
    ['not linux', { platform: 'win32', appImage: '/opt/P.AppImage', brand }],
    ['no AppImage', { platform: 'linux', appImage: null, brand }],
    ['a relative AppImage', { platform: 'linux', appImage: 'P.AppImage', brand }],
    ['no desktopId', { platform: 'linux', appImage: '/opt/P.AppImage', brand: { windowIcon: '/opt/icon.png' } }],
    ['no windowIcon', { platform: 'linux', appImage: '/opt/P.AppImage', brand: { desktopId: ID, productName: 'Phoenician' } }],
    ['no productName', { platform: 'linux', appImage: '/opt/P.AppImage', brand: { desktopId: ID, windowIcon: '/opt/icon.png' } }],
  ]) assert.equal(desktopEntryOffered(args), false, what);
});

test('only the launcher touches the desktop entry: the host never imports it, and the launcher registers it behind the gate', async () => {
  const host = await read('desktop/host.js');
  assert.doesNotMatch(host, /desktopEntry/);
  const launch = await read('desktop/launch.js');
  assert.match(launch, /if \(DESKTOP_ENTRY\) \{\r?\n\s+const declinedFile = path\.join\(app\.getPath\('userData'\), DESKTOP_ENTRY_DECLINED_FILE\);/);
  assert.equal(DESKTOP_ENTRY_READ_CHANNEL, 'desktop-entry:read');
  assert.equal(DESKTOP_ENTRY_SET_CHANNEL, 'desktop-entry:set');
  for (const file of ['src/session/session.js', 'desktop/host.js', 'src/engine/engine.js']) {
    assert.doesNotMatch(await read(file), /desktop-entry|desktopEntry/, file);
  }
});
