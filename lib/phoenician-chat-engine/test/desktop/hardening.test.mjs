import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { guardDownloads, isOwnBlobUrl } from '../../desktop/downloads.js';
import {
  CONTENT_SECURITY_POLICY, CSP_DIRECTIVES, VAULT_PARTITION, isVaultMode, windowSessionFor,
} from '../../desktop/windowSession.js';
import { modesFor, ROUTE_METHODS } from './helpers.mjs';
import { createDesktopHost } from '../fast-kdf.mjs';
import { QR_CLIPBOARD_CHANNEL } from '../../desktop/qrClipboard.js';
import { TEXT_CLIPBOARD_CHANNEL } from '../../desktop/textClipboard.js';
import { UPDATE_INSTALL_CHANNEL } from '../../desktop/updates.js';
import { DESKTOP_ENTRY_READ_CHANNEL, DESKTOP_ENTRY_SET_CHANNEL } from '../../desktop/desktopEntry.js';
import { updatesFor } from '../updates/release-server.mjs';

const read = (rel) => fs.readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(?<!:)\/\/.*$/gm, '');
}

const LAUNCH = stripComments(read('desktop/launch.js'));
const PRELOAD_SOURCE = read('desktop/preload.cjs');
const PRELOAD = stripComments(PRELOAD_SOURCE);
const HOST = stripComments(read('desktop/host.js'));

test('the window keeps every isolation flag on', () => {
  assert.doesNotMatch(LAUNCH, /nodeIntegration\s*:\s*true/);
  assert.doesNotMatch(LAUNCH, /contextIsolation\s*:\s*false/);
  assert.doesNotMatch(LAUNCH, /\bsandbox\s*:\s*false/);
  assert.doesNotMatch(LAUNCH, /webSecurity\s*:\s*false/);
  assert.doesNotMatch(LAUNCH, /webviewTag\s*:\s*true/);
  assert.match(LAUNCH, /contextIsolation\s*:\s*true/);
  assert.match(LAUNCH, /sandbox\s*:\s*true/);
  assert.match(LAUNCH, /nodeIntegration\s*:\s*false/);
  assert.match(LAUNCH, /webSecurity\s*:\s*true/);
  assert.match(LAUNCH, /enableSandbox/);
});

test('every window takes the brand window icon', () => {
  const windows = LAUNCH.match(/new BrowserWindow\(/g) ?? [];
  const withIcon = LAUNCH.match(/\.\.\.windowIconOption\(brand\)/g) ?? [];
  assert.equal(withIcon.length, windows.length);
});

test('every window turns on content protection', () => {
  const windows = LAUNCH.match(/new BrowserWindow\(/g) ?? [];
  const protectedWindows = LAUNCH.match(/\.setContentProtection\(true\)/g) ?? [];
  assert.ok(windows.length > 0);
  assert.equal(protectedWindows.length, windows.length);
  assert.doesNotMatch(LAUNCH, /setContentProtection\(false\)/);
});

test('sleep and the OS screen lock lock the app and reset the window', () => {
  const autoLock = LAUNCH.match(/function startAutoLock\(\) \{([\s\S]*?)\n {2}\}/);
  assert.ok(autoLock, 'startAutoLock found');
  assert.match(autoLock[1], /powerMonitor\.on\('suspend', lockAndReset\);/);
  assert.match(autoLock[1], /powerMonitor\.on\('lock-screen', lockAndReset\);/);
  assert.match(LAUNCH, /async function lockAndReset\(\) \{\r?\n\s+if \(!host\) return;\r?\n\s+await host\.lock\(\);\r?\n\s+mainWindow\?\.webContents\.reload\(\);\r?\n\s+\}/);
  assert.match(LAUNCH, /mainWindow = createWindow\(windowSession\);\s+startAutoLock\(\);/);
});

test('desktop parses --idle-lock with the shared strict parser', () => {
  assert.match(LAUNCH, /IDLE_LOCK_SECONDS = parseIdleLockMinutes\(flags\['idle-lock'\]\) \* 60/);
  assert.doesNotMatch(LAUNCH, /Number\(flags\['idle-lock'\]\)/);
});

test('no auto-updater, no crash reporter', () => {
  assert.doesNotMatch(LAUNCH, /autoUpdater|electron-updater/);
  assert.doesNotMatch(LAUNCH, /crashReporter\.start/);
});

test('launchDesktop refuses ELECTRON_RUN_AS_NODE before it touches electron, then checks the brand', () => {
  const body = LAUNCH.slice(LAUNCH.indexOf('export function launchDesktop(brand)'));
  assert.ok(body.indexOf('ELECTRON_RUN_AS_NODE') >= 0);
  assert.ok(body.indexOf('ELECTRON_RUN_AS_NODE') < body.indexOf('= electron;'));
  assert.ok(body.indexOf('checkBrand(brand)') < body.indexOf('= electron;'));
});

test('a packaged build refuses debugging switches', () => {
  assert.match(LAUNCH, /isPackaged[\s\S]{0,200}remote-debugging-port/);
});

function policyOf(header) {
  return new Map(header.split(';').map((d) => d.trim().split(/\s+/)).map(([name, ...sources]) => [name, sources]));
}

function scriptSources(header) {
  const policy = policyOf(header);
  return policy.get('script-src') ?? policy.get('default-src');
}

test('the renderer cannot reach the network and gets a strict CSP', () => {
  assert.match(LAUNCH, /webRequest\.onBeforeRequest/);
  assert.match(LAUNCH, /cancel:\s*true/);
  assert.match(LAUNCH, /'Content-Security-Policy': \[CONTENT_SECURITY_POLICY\]/);
  const policy = policyOf(CONTENT_SECURITY_POLICY);
  assert.deepEqual(policy.get('connect-src'), ["'none'"]);
  assert.deepEqual(policy.get('default-src'), ["'none'"]);
  for (const sources of policy.values()) assert.ok(!sources.some((s) => /unsafe-inline|unsafe-eval/.test(s)));
  assert.match(LAUNCH, /setPermissionRequestHandler\(\([^)]*\) => callback\(false\)\)/);
  assert.match(LAUNCH, /setPermissionCheckHandler\(\(\) => false\)/);
});

function fakeElectronSession() {
  const made = [];
  return {
    made,
    defaultSession: { name: 'default' },
    fromPartition: (partition, options) => {
      const ses = { name: partition, options };
      made.push(ses);
      return ses;
    },
  };
}

test('the vault window\'s policy refuses eval: script runs only from the app, with no eval source', () => {
  assert.deepEqual(scriptSources(CONTENT_SECURITY_POLICY), ["'self'"]);
  for (const sources of policyOf(CONTENT_SECURITY_POLICY).values()) {
    assert.ok(!sources.some((s) => ["'unsafe-eval'", "'wasm-unsafe-eval'", "'unsafe-inline'"].includes(s)), sources.join(' '));
  }
  const electronSession = fakeElectronSession();
  const ses = windowSessionFor({ vaultMode: true }, electronSession);
  assert.equal(ses, electronSession.made[0]);
  assert.match(LAUNCH, /const windowSession = windowSessionFor\(brand, session\);\s*registerAppProtocol\(windowSession\);\s*registerIpc\(\);\s*installSessionHardening\(windowSession\);/);
  assert.match(LAUNCH, /mainWindow = createWindow\(windowSession\);/);
  assert.match(LAUNCH, /webPreferences: \{[^}]*\bsession: ses,/);
});

test('the vault window\'s session is not persisted, and other brands keep the default session', () => {
  const electronSession = fakeElectronSession();
  const ses = windowSessionFor({ vaultMode: true }, electronSession);
  assert.equal(ses.name, VAULT_PARTITION);
  assert.ok(!ses.name.startsWith('persist:'), 'a partition without persist: lives in memory');
  assert.equal(ses.options.cache, false);
  for (const brand of [{}, { vaultMode: false }, { vaultMode: 'yes' }]) {
    assert.equal(windowSessionFor(brand, electronSession), electronSession.defaultSession, JSON.stringify(brand));
  }
  assert.equal(electronSession.made.length, 1);
  assert.equal(isVaultMode({ vaultMode: true }), true);
  assert.match(LAUNCH, /ses\.protocol\.handle\('app'/);
});

test('the CSP lets images come only from the app and blob: URLs, nothing broader', () => {
  const csp = CSP_DIRECTIVES;
  assert.ok(csp.includes("img-src 'self' blob:"));
  assert.ok(csp.includes("connect-src 'none'"));
  for (const directive of csp) assert.doesNotMatch(directive, /\bdata:|\*|https?:|filesystem:|mediastream:/, directive);
  assert.equal(csp.filter((d) => d.includes('blob:')).length, 1, 'blob: only for images');
});

test('will-download lets only the app\'s own blob: URLs through, into a save dialog, and the launcher installs it', () => {
  const origin = 'app://phoenician';
  const listeners = {};
  guardDownloads({ on: (name, listener) => { listeners[name] = listener; } }, origin);
  const attempt = (url) => {
    const outcome = { cancelled: false, dialog: null };
    listeners['will-download']({ preventDefault: () => { outcome.cancelled = true; } }, {
      getURL: () => url,
      getFilename: () => 'phoenician-20261123-090507.png',
      setSaveDialogOptions: (options) => { outcome.dialog = options; },
    });
    return outcome;
  };
  assert.deepEqual(attempt(`blob:${origin}/5d1c`), { cancelled: false, dialog: { defaultPath: 'phoenician-20261123-090507.png' } });
  for (const url of ['https://example.com/x.png', 'blob:https://example.com/5d1c', `blob:${origin}.evil/5d1c`, `${origin}/x.png`, 'data:image/png;base64,AA', 'file:///etc/passwd']) {
    assert.deepEqual(attempt(url), { cancelled: true, dialog: null }, url);
  }
  assert.equal(isOwnBlobUrl(undefined, origin), false);
  assert.match(LAUNCH, /guardDownloads\(ses, ORIGIN\);/);
});

test('navigation, new windows and webviews are denied', () => {
  assert.match(LAUNCH, /will-navigate[^\n]*preventDefault/);
  assert.match(LAUNCH, /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
  assert.match(LAUNCH, /will-attach-webview[^\n]*preventDefault/);
});

test('IPC answers only our own page, on exactly the host channels', () => {
  assert.match(LAUNCH, /senderFrame\?\.url\?\.startsWith\(`\$\{ORIGIN\}\/`\)/);
  assert.match(LAUNCH, /for \(const channel of host\.channels\)/);
});

test('the launcher builds the drivers from the brand and passes the brand policy and bridge name', () => {
  assert.match(LAUNCH, /const drivers = brandDrivers\(brand, \{ dataDir: DATA_DIR, network: \{\} \}\);/);
  assert.match(LAUNCH, /EXTERNAL_TOR_FLAGS = Object\.freeze\(PROXY_GIVEN \? \{ proxy: flags\.proxy \} : \{ tor: true \}\)/);
  assert.match(LAUNCH, /const torFlags = bundled\?\.flags \?\? EXTERNAL_TOR_FLAGS;/);
  assert.match(LAUNCH, /const torHalfAt = \(at\) => \(\{\s*torDrivers: brandDrivers\(brand, \{ dataDir: DATA_DIR, network: at \}\),\s*\.\.\.torNetworkOf\(brandNetwork\(brand, at\)\),\s*\}\);/);
  assert.equal((LAUNCH.match(/brandDrivers\(/g) ?? []).length, 2, 'two driver sets');
  assert.equal((LAUNCH.match(/\btorFlags\b/g) ?? []).length, 2, 'torFlags reaches only the Tor half');
  assert.match(LAUNCH, /const torHalf = brand\.network \? \{\s*\.\.\.torHalfAt\(torFlags\),\s*torHalfAt: bundled\.tor \? torHalfAt : null,\s*defaultHalf: flags\.tor \? 'tor' : 'direct',\s*tor: bundled\.tor,\s*torAvailable: bundled\.available,\s*pastedBridges: bundled\.pastedBridges,\s*\} : \{\};/);
  assert.match(LAUNCH, /createDesktopHost\(\{\s*dataDir: DATA_DIR,\s*drivers,/);
  assert.match(LAUNCH, /groupInvitePolicy: brand\.groupInvitePolicy/);
  assert.match(LAUNCH, /additionalArguments: \[`--phoenician-bridge=\$\{brand\.bridgeName\}`\]/);
  assert.doesNotMatch(LAUNCH, /\btox\b|\bsimplex\b/i, 'the launcher names no network');
});

test('the host names no network and reads only capabilities', () => {
  assert.doesNotMatch(HOST, /'tox'|'simplex'|"tox"|"simplex"|Tox ID|SimpleX/);
});

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: the preload exposes exactly the channels of a host with updates and the launcher's QR clipboard, text clipboard, install and desktop entry channels`, () => {
    const host = createDesktopHost({
      dataDir: '/nonexistent', drivers: [makeNet().driver], send: () => {}, updates: updatesFor('linux'),
    });
    const launcherOnly = [QR_CLIPBOARD_CHANNEL, TEXT_CLIPBOARD_CHANNEL, UPDATE_INSTALL_CHANNEL, DESKTOP_ENTRY_READ_CHANNEL, DESKTOP_ENTRY_SET_CHANNEL];
    const exposed = [...PRELOAD.matchAll(/call\('([^']+)'\)/g)].map((m) => m[1]).sort();
    for (const channel of launcherOnly) assert.ok(!host.channels.includes(channel), channel);
    assert.deepEqual(exposed, [...host.channels, ...launcherOnly].sort());
    for (const [method, channel] of Object.entries(ROUTE_METHODS)) {
      assert.match(PRELOAD, new RegExp(`^\\s*${method}: call\\('${channel}'\\),$`, 'm'), channel);
    }
  });
}

test('the preload requires nothing but electron and never hands the IPC event to the page', () => {
  assert.equal((PRELOAD.match(/exposeInMainWorld/g) ?? []).length, 1);
  assert.match(PRELOAD, /const \{ contextBridge, ipcRenderer \} = require\('electron'\);/);
  assert.doesNotMatch(PRELOAD, /require\((?!'electron'\))/);
  assert.doesNotMatch(PRELOAD, /ipcRenderer\.send\b|ipcRenderer\.sendSync|\bsendToHost\b/);
  assert.match(PRELOAD, /ipcRenderer\.on\('app:event', \(_event, payload\) => callback\(payload\)\)/);
});

test('the preload keeps the method names every brand\'s app calls', () => {
  for (const [method, channel] of [
    ['addFriend', 'chat:add'], ['myAddress', 'chat:address'], ['invite', 'chat:invite'], ['connect', 'chat:connect'],
    ['acceptRequest', 'chat:accept'], ['declineRequest', 'chat:decline'], ['react', 'chat:react'],
    ['sendImage', 'image:send'], ['fetchImage', 'image:fetch'], ['history', 'chat:history'],
    ['clearHistory', 'chat:clear'], ['clearAllHistory', 'chat:clear-all'], ['newIdentity', 'profile:new-identity'], ['setRetention', 'chat:retention'],
    ['groupHistory', 'group:history'], ['proposeToGroup', 'group:propose'],
    ['deleteMessage', 'chat:delete'], ['deleteGroupMessage', 'group:delete'], ['overview', 'chat:overview'], ['state', 'app:state'],
  ]) assert.match(PRELOAD, new RegExp(`\\b${method}: call\\('${channel}'\\)`), method);
});

function runPreload(argv) {
  const exposed = [];
  const invoked = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => exposed.push([name, api]) },
    ipcRenderer: { invoke: async (channel, arg) => invoked.push([channel, arg]), on: () => {} },
  };
  const required = [];
  const sandboxRequire = (name) => {
    required.push(name);
    if (name !== 'electron') throw new Error(`the sandboxed preload cannot require ${name}`);
    return electron;
  };
  vm.runInNewContext(PRELOAD_SOURCE, { require: sandboxRequire, process: { argv } });
  return { exposed, invoked, required };
}

test('the preload runs: it exposes the API once, under the bridge name the launcher passed', async () => {
  for (const name of ['toxPhoenician', 'simplexPhoenician']) {
    const { exposed, invoked, required } = runPreload(['electron', '--type=renderer', `--phoenician-bridge=${name}`]);
    assert.deepEqual(required, ['electron']);
    assert.equal(exposed.length, 1);
    assert.equal(exposed[0][0], name);
    assert.equal(typeof exposed[0][1].onEvent, 'function');
    await exposed[0][1].unlock({ pin: 'x' });
    assert.deepEqual(invoked, [['profile:unlock', { pin: 'x' }]]);
  }
});

test('the preload refuses a missing or odd bridge name and exposes nothing', () => {
  for (const argv of [[], ['--phoenician-bridge='], ['--phoenician-bridge=window.top'], ['--phoenician-bridge=__proto__'], ['--phoenician-bridge=1x']]) {
    let exposed = null;
    assert.throws(() => { exposed = runPreload(argv).exposed; }, /bridge name/, JSON.stringify(argv));
    assert.equal(exposed, null);
  }
});

test('the launcher gives the host the app version whether or not updates are on', () => {
  assert.match(LAUNCH, /createDesktopHost\(\{[^{}]*\r?\n {6}appVersion,\r?\n/);
});

test('the launcher tells the update check how the app was installed', () => {
  assert.match(LAUNCH, /updates: desktopUpdatesOf\(brand, \{[^}]*\binstall: packagedInstall\(appPackage\)/);
});
