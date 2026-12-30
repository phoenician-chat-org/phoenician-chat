import { EventEmitter } from 'node:events';

const electron = {};
export default electron;

function fakeSession(name, order, { proxyFails = false } = {}) {
  const ses = new EventEmitter();
  return Object.assign(ses, {
    name,
    proxies: [],
    requestFilters: [],
    schemes: new Map(),
    protocol: { handle: (scheme, handler) => ses.schemes.set(scheme, handler) },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    webRequest: {
      onHeadersReceived() {},
      onBeforeRequest: (filter, listener) => ses.requestFilters.push({ filter, listener }),
    },
    setProxy: (config) => new Promise((resolve, reject) => {
      setImmediate(() => {
        if (proxyFails) {
          reject(new Error('the proxy was not set'));
          return;
        }
        ses.proxies.push(config);
        order.push(`proxy:${name}`);
        resolve();
      });
    }),
  });
}

export function installFakeElectron({ appPath, givenSwitches = {}, proxyFails = false }) {
  const order = [];
  const switches = new Map(Object.entries(givenSwitches));
  const defaultSession = fakeSession('default', order, { proxyFails });
  const partitions = [];
  let opened;
  let failed;
  const windowLoaded = new Promise((resolve, reject) => {
    opened = resolve;
    failed = reject;
  });
  let quitted;
  const quit = new Promise((resolve) => {
    quitted = resolve;
  });

  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    commandLine: {
      appendSwitch: (name, value = '') => switches.set(name, value),
      removeSwitch: (name) => switches.delete(name),
      hasSwitch: (name) => switches.has(name),
    },
    setPath() {},
    getPath: () => appPath,
    getAppPath: () => appPath,
    getVersion: () => '0.0.0',
    enableSandbox() {},
    requestSingleInstanceLock: () => true,
    whenReady: () => {
      order.push('ready');
      state.switchesAtReady = new Map(switches);
      return Promise.resolve();
    },
    relaunch() {},
    quit: () => quitted(),
    exit: (code) => failed(new Error(`the launcher exited with ${code}`)),
  });

  class BrowserWindow {
    constructor(options) {
      this.options = options;
      this.webContents = { send() {}, reload() {} };
    }

    setContentProtection() {}

    loadURL(url) {
      order.push('window');
      opened({ url, session: this.options.webPreferences.session });
    }
  }

  const state = { app, order, switches, switchesAtReady: null, defaultSession, partitions, windowLoaded, quit };

  for (const key of Object.keys(electron)) delete electron[key];
  Object.assign(electron, {
    app,
    BrowserWindow,
    ClipboardItem: class {},
    clipboard: {},
    ipcMain: { handle() {} },
    nativeImage: {},
    protocol: { registerSchemesAsPrivileged() {} },
    session: {
      defaultSession,
      fromPartition: (name) => {
        const ses = fakeSession(name, order);
        partitions.push(ses);
        return ses;
      },
    },
    Menu: { setApplicationMenu() {}, buildFromTemplate: () => ({}) },
    powerMonitor: { on() {}, getSystemIdleTime: () => 0 },
  });
  return state;
}
