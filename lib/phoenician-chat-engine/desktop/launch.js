import electron from 'electron';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createDesktopHost } from './host.js';
import { MIME, contentTypeOf, createAssetResolver } from './assets.js';
import { defaultDataDir } from '../src/session/session.js';
import { readDriverSwitches } from '../src/session/switches.js';
import { readPolicyOverrides, resolvePolicy } from '../src/policy/policy.js';
import { parseIdleLockMinutes } from '../src/flags/idleLock.js';
import { checkBrand, brandNetwork, brandDrivers, windowIconOption } from './brand.js';
import { bundledTorFor } from './tor.js';
import { BRAND_MODULE_PATH, brandModuleOf } from './rendererBrand.js';
import { guardDownloads } from './downloads.js';
import { QR_CLIPBOARD_CHANNEL, handleQrClipboard } from './qrClipboard.js';
import { TEXT_CLIPBOARD_CHANNEL, handleTextClipboard } from './textClipboard.js';
import {
  UPDATE_INSTALL_CHANNEL, appVersionOf, desktopUpdatesOf, handleUpdateInstall, packagedCandidate, packagedInstall, readAppPackage,
} from './updates.js';
import { CONTENT_SECURITY_POLICY, windowSessionFor } from './windowSession.js';
import {
  DESKTOP_ENTRY_DECLINED_FILE, DESKTOP_ENTRY_READ_CHANNEL, DESKTOP_ENTRY_SET_CHANNEL, desktopDataHome, desktopEntryOffered, handleDesktopEntry, refreshDesktopEntry,
} from './desktopEntry.js';

const IDLE_POLL_MS = 15_000;
const CLOSED_ADDRESS = '127.0.0.1:9';
const CLOSED_PROXY = `socks5://${CLOSED_ADDRESS}`;
const NO_LOOPBACK_BYPASS = '<-loopback>';
const WEBRTC_POLICY = 'disable_non_proxied_udp';
const OTHER_PROXY_SWITCHES = Object.freeze(['no-proxy-server', 'proxy-pac-url', 'proxy-auto-detect']);
const NETWORK_URLS = Object.freeze(['*://*/*', 'ws://*/*', 'wss://*/*']);

function torNetworkOf({ status, probe }) {
  return { torNetwork: Object.freeze({ mode: 'tor', proxy: status.proxy }), torProbe: probe };
}

export function launchDesktop(brand) {
  if (process.env.ELECTRON_RUN_AS_NODE) {
    console.error('Refusing to start: ELECTRON_RUN_AS_NODE is set.');
    process.exit(1);
  }
  checkBrand(brand);

  const {
    app, BrowserWindow, ClipboardItem, clipboard, ipcMain, nativeImage, protocol, session, Menu, powerMonitor,
  } = electron;
  const ORIGIN = brand.origin;
  const resolveAsset = createAssetResolver(brand);

  const { values: flags } = parseArgs({
    args: process.argv.slice(app.isPackaged ? 1 : 2),
    options: {
      'data-dir': { type: 'string' },
      tor: { type: 'boolean', default: false },
      proxy: { type: 'string' },
      'idle-lock': { type: 'string', default: '10' },
    },
    strict: false,
  });
  const DATA_DIR = flags['data-dir'] ?? process.env[brand.dataDirEnv] ?? defaultDataDir(brand.dataDirName);
  const PROXY_GIVEN = flags.proxy !== undefined;
  const EXTERNAL_TOR_FLAGS = Object.freeze(PROXY_GIVEN ? { proxy: flags.proxy } : { tor: true });
  const IDLE_LOCK_SECONDS = parseIdleLockMinutes(flags['idle-lock']) * 60;

  if (app.isPackaged && ['remote-debugging-port', 'remote-debugging-pipe', 'inspect', 'inspect-brk'].some((s) => app.commandLine.hasSwitch(s))) {
    console.error('Refusing to start with debugging switches.');
    process.exit(1);
  }

  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('disable-domain-reliability');
  app.commandLine.appendSwitch('disable-breakpad');
  app.commandLine.appendSwitch('disable-crash-reporter');
  app.commandLine.appendSwitch('no-pings');
  app.commandLine.appendSwitch(
    'disable-features',
    'MediaRouter,DialMediaRouteProvider,OptimizationHints,NetworkTimeServiceQuerying,SafeBrowsing',
  );
  for (const name of OTHER_PROXY_SWITCHES) app.commandLine.removeSwitch(name);
  app.commandLine.appendSwitch('proxy-server', CLOSED_PROXY);
  app.commandLine.appendSwitch('proxy-bypass-list', NO_LOOPBACK_BYPASS);
  app.commandLine.appendSwitch('host-resolver-rules', `MAP * ${CLOSED_ADDRESS}`);
  app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', WEBRTC_POLICY);
  app.setPath('userData', path.join(DATA_DIR, 'electron'));

  protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false } },
  ]);

  let mainWindow = null;
  let host = null;
  let brandModule = null;
  const APP_IMAGE = process.env.APPIMAGE ?? null;
  const DESKTOP_ENTRY = desktopEntryOffered({ platform: process.platform, appImage: APP_IMAGE, brand });
  let appVersion = null;

  function desktopEntryOf(version) {
    return {
      dataHome: desktopDataHome(process.env, os.homedir()),
      id: brand.desktopId,
      name: brand.productName,
      appImage: APP_IMAGE,
      version,
      iconFile: brand.windowIcon,
    };
  }

  async function refreshEntryAfterSwap() {
    if (!DESKTOP_ENTRY) return;
    const read = host.channels.includes('updates:read') ? await host.handlers['updates:read']() : null;
    await refreshDesktopEntry(desktopEntryOf(read?.ok ? read.value.offer?.version ?? appVersion : appVersion));
  }

  function send(event) {
    mainWindow?.webContents.send('app:event', event);
  }

  async function lockAndReset() {
    if (!host) return;
    await host.lock();
    mainWindow?.webContents.reload();
  }

  function startAutoLock() {
    powerMonitor.on('suspend', lockAndReset);
    powerMonitor.on('lock-screen', lockAndReset);
    if (IDLE_LOCK_SECONDS > 0) {
      setInterval(() => {
        if (host?.unlocked && powerMonitor.getSystemIdleTime() >= IDLE_LOCK_SECONDS) lockAndReset();
      }, IDLE_POLL_MS);
    }
  }

  function registerAppProtocol(ses) {
    ses.protocol.handle('app', async (request) => {
      if (request.url === `${ORIGIN}${BRAND_MODULE_PATH}`) return new Response(brandModule, { headers: { 'Content-Type': MIME['.js'] } });
      const file = resolveAsset(request.url);
      if (!file) return new Response('Not found', { status: 404 });
      try {
        const data = await fs.readFile(file);
        return new Response(data, { headers: { 'Content-Type': contentTypeOf(file) } });
      } catch {
        return new Response('Not found', { status: 404 });
      }
    });
  }

  function registerIpc() {
    for (const channel of host.channels) {
      ipcMain.handle(channel, async (event, arg) => {
        if (!event.senderFrame?.url?.startsWith(`${ORIGIN}/`)) return { ok: false, error: 'forbidden' };
        if (channel === 'session:lock') {
          await lockAndReset();
          return { ok: true, value: true };
        }
        return host.handlers[channel](arg);
      });
    }
    ipcMain.handle(QR_CLIPBOARD_CHANNEL, (event, arg) => handleQrClipboard(event.senderFrame?.url, arg, {
      origin: ORIGIN, clipboard, nativeImage, ClipboardItem,
    }));
    ipcMain.handle(TEXT_CLIPBOARD_CHANNEL, (event, text) => handleTextClipboard(event.senderFrame?.url, text, {
      origin: ORIGIN, clipboard, unlocked: host.unlocked,
    }));
    ipcMain.handle(UPDATE_INSTALL_CHANNEL, (event) => handleUpdateInstall(event.senderFrame?.url, {
      origin: ORIGIN,
      host,
      appImage: APP_IMAGE,
      downloadsDir: app.getPath('downloads'),
      afterSwap: refreshEntryAfterSwap,
      relaunch: () => {
        app.relaunch({ execPath: APP_IMAGE });
        app.quit();
      },
    }));
    if (DESKTOP_ENTRY) {
      const declinedFile = path.join(app.getPath('userData'), DESKTOP_ENTRY_DECLINED_FILE);
      ipcMain.handle(DESKTOP_ENTRY_READ_CHANNEL, (event) => handleDesktopEntry(event.senderFrame?.url, null, {
        origin: ORIGIN, entry: desktopEntryOf(appVersion), declinedFile, read: true,
      }));
      ipcMain.handle(DESKTOP_ENTRY_SET_CHANNEL, (event, action) => handleDesktopEntry(event.senderFrame?.url, action, {
        origin: ORIGIN, entry: desktopEntryOf(appVersion), declinedFile,
      }));
    }
  }

  function createWindow(ses) {
    const win = new BrowserWindow({
      width: 980,
      height: 680,
      minWidth: 640,
      minHeight: 480,
      title: brand.productName,
      ...windowIconOption(brand),
      backgroundColor: '#0f1115',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        experimentalFeatures: false,
        webviewTag: false,
        spellcheck: false,
        session: ses,
        devTools: !app.isPackaged,
        preload: path.join(path.dirname(fileURLToPath(import.meta.url)), 'preload.cjs'),
        additionalArguments: [`--phoenician-bridge=${brand.bridgeName}`],
      },
    });
    win.setContentProtection(true);
    win.loadURL(`${ORIGIN}/index.html`);
    return win;
  }

  function lockdownWebContents(contents) {
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.on('devtools-opened', () => {
      if (app.isPackaged) contents.closeDevTools();
    });
    contents.setWebRTCIPHandlingPolicy(WEBRTC_POLICY);
  }

  function installSessionHardening(ses) {
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    guardDownloads(ses, ORIGIN);

    ses.webRequest.onHeadersReceived((details, callback) => {
      callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [CONTENT_SECURITY_POLICY] } });
    });

    ses.webRequest.onBeforeRequest({ urls: [...NETWORK_URLS] }, (_details, callback) => callback({ cancel: true }));
  }

  async function closeSessionNetwork(sessions) {
    for (const ses of new Set(sessions)) {
      await ses.setProxy({ mode: 'fixed_servers', proxyRules: CLOSED_PROXY, proxyBypassRules: NO_LOOPBACK_BYPASS });
    }
  }

  function installMenu() {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'editMenu' }]));
  }

  async function main() {
    app.enableSandbox();
    if (!app.requestSingleInstanceLock()) {
      app.quit();
      return;
    }
    app.on('second-instance', () => {
      if (mainWindow?.isMinimized()) mainWindow.restore();
      mainWindow?.focus();
    });

    await app.whenReady();

    const switches = await readDriverSwitches(DATA_DIR, brand);
    const policy = resolvePolicy(brand, await readPolicyOverrides(DATA_DIR, brand));
    const drivers = brandDrivers(brand, { dataDir: DATA_DIR, network: {} });
    brandModule = brandModuleOf(brand, drivers);
    const bundled = brand.network ? await bundledTorFor(brand, { dataDir: DATA_DIR, proxyGiven: PROXY_GIVEN }) : null;
    const torFlags = bundled?.flags ?? EXTERNAL_TOR_FLAGS;
    const torHalfAt = (at) => ({
      torDrivers: brandDrivers(brand, { dataDir: DATA_DIR, network: at }),
      ...torNetworkOf(brandNetwork(brand, at)),
    });
    const torHalf = brand.network ? {
      ...torHalfAt(torFlags),
      torHalfAt: bundled.tor ? torHalfAt : null,
      defaultHalf: flags.tor ? 'tor' : 'direct',
      tor: bundled.tor,
      torAvailable: bundled.available,
      pastedBridges: bundled.pastedBridges,
    } : {};
    const appPackage = await readAppPackage(app.getAppPath(), fs.readFile);
    appVersion = appVersionOf(appPackage, app.getVersion());
    host = createDesktopHost({
      dataDir: DATA_DIR,
      drivers,
      switches,
      send,
      ...torHalf,
      groupInvitePolicy: brand.groupInvitePolicy,
      policy,
      userSettings: brand.userSettings ?? [],
      vaultMode: brand.vaultMode === true,
      appVersion,
      updates: desktopUpdatesOf(brand, {
        appVersion,
        candidate: packagedCandidate(appPackage),
        appImage: APP_IMAGE,
        install: packagedInstall(appPackage),
      }),
    });
    const state = await host.handlers['app:state']();
    if (!state.ok) throw new Error(state.error);

    const windowSession = windowSessionFor(brand, session);
    registerAppProtocol(windowSession);
    registerIpc();
    installSessionHardening(windowSession);
    await closeSessionNetwork([session.defaultSession, windowSession]);
    installMenu();
    app.on('web-contents-created', (_event, contents) => lockdownWebContents(contents));

    mainWindow = createWindow(windowSession);
    startAutoLock();
    app.on('window-all-closed', () => app.quit());
  }

  let closing = false;
  app.on('before-quit', (event) => {
    if (closing || !host) return;
    closing = true;
    event.preventDefault();
    host.close().finally(() => app.quit());
  });

  main().catch((err) => {
    console.error(err);
    app.exit(1);
  });
}
