import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { parseToxAddress, normalizePublicKey } from './address.js';
import { keepIdentity } from './savedata.js';
import { toHex, fromHex, utf8Bytes } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/bytes.js';

const require = createRequire(import.meta.url);
const ADDON_PATH = '../../build/tox.node';

let addon = null;
let loadError = null;
let addonPath = null;

// Android ships the addon as lib*.so, which require() won't load. Call before createTox().
export function setAddonPath(file) {
  if (addon) {
    if (file === addonPath) return;
    throw new Error('the Tox addon is already loaded');
  }
  if (typeof file !== 'string' || !file.startsWith('/')) throw new Error('setAddonPath takes an absolute path');
  addonPath = file;
  loadError = null;
}

function loadAddon() {
  if (addon) return addon;
  if (loadError) throw loadError;
  try {
    if (addonPath) {
      const module = { exports: {} };
      process.dlopen(module, addonPath);
      addon = module.exports;
    } else {
      addon = require(ADDON_PATH);
    }
  } catch (err) {
    loadError = new Error(`Tox native addon not available (run \`npm run build:native\` on Linux): ${err.message}`);
    throw loadError;
  }
  return addon;
}

export function nativeAvailable() {
  try {
    loadAddon();
    return true;
  } catch {
    return false;
  }
}

export function nativeConstants() {
  return { ...loadAddon().constants };
}

// Peer text is untrusted: invalid UTF-8 becomes U+FFFD instead of throwing in the loop.
const decoder = new TextDecoder('utf-8', { fatal: false });

const keyBytes = (hex) => fromHex(normalizePublicKey(hex));
const RESUMED_AFTER_MS = 5000;
const streamKey = (friend, fileNumber) => `${friend}:${fileNumber}`;

class NativeTox extends EventEmitter {
  #addon;
  #h;
  #timer = null;
  #lastIterationAt = null;
  #running = false;
  #killed = false;
  #streams = new Map();

  constructor(options = {}) {
    super();
    this.#addon = loadAddon();
    const { savedata, ...network } = options;
    this.#h = this.#addon.create({
      ...network,
      ...(savedata && savedata.length > 0 ? { savedata: Uint8Array.from(savedata) } : {}),
    });
  }

  #assertAlive() {
    if (this.#killed) throw new Error('tox instance was killed');
  }

  get running() { return this.#running && !this.#killed; }

  start() {
    this.#assertAlive();
    if (this.#running) return;
    this.#running = true;
    this.#schedule(0);
  }

  stop() {
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  kill() {
    if (this.#killed) return;
    this.stop();
    this.#killed = true;
    this.#streams.clear();
    this.#addon.kill(this.#h);
    this.removeAllListeners();
  }

  #schedule(ms) {
    this.#timer = setTimeout(() => this.#tick(), ms);
  }

  #tick() {
    this.#timer = null;
    if (!this.running) return;
    const now = Date.now();
    const pausedMs = this.#lastIterationAt === null ? 0 : now - this.#lastIterationAt;
    this.#lastIterationAt = now;
    if (pausedMs >= RESUMED_AFTER_MS) {
      try {
        this.emit('resumed', pausedMs);
      } catch {
        // a listener's failure must not stop iteration (docs/DESIGN.md, "Relink after a pause")
      }
    }
    if (this.#killed || !this.running) return;
    const events = this.#addon.iterate(this.#h);
    this.#schedule(this.#addon.iterationInterval(this.#h));
    for (const event of events) {
      if (this.#killed) return; // a listener killed us
      this.#dispatch(event);
    }
  }

  #dispatch([name, ...args]) {
    switch (name) {
      case 'friendRequest': {
        const [publicKey, message] = args;
        this.emit('friendRequest', toHex(publicKey).toUpperCase(), decoder.decode(message));
        break;
      }
      case 'friendMessage': {
        const [n, text] = args;
        this.emit('friendMessage', n, decoder.decode(text));
        break;
      }
      case 'lossless': {
        const [n, bytes] = args;
        this.emit('lossless', n, new Uint8Array(bytes));
        break;
      }
      case 'file-request': {
        const [friend, fileNumber, size, name, id] = args;
        this.emit('file-request', {
          friend, fileNumber, size, name: decoder.decode(name), id: id ? new Uint8Array(id) : null,
        });
        break;
      }
      case 'file-read': {
        const [friend, fileNumber, position, length] = args;
        this.#readStream(friend, fileNumber, position, length);
        break;
      }
      case 'file-chunk': {
        const [friend, fileNumber, position, data] = args;
        this.emit('file-chunk', { friend, fileNumber, position, data: new Uint8Array(data) });
        break;
      }
      case 'file-done': {
        const [friend, fileNumber] = args;
        this.#endStream(friend, fileNumber);
        this.emit('file-done', { friend, fileNumber });
        break;
      }
      case 'file-cancel': {
        const [friend, fileNumber, reason] = args;
        this.#endStream(friend, fileNumber);
        this.emit('file-cancel', { friend, fileNumber, reason });
        break;
      }
      default:
        this.emit(name, ...args);
    }
  }

  #endStream(friend, fileNumber) {
    this.#streams.delete(streamKey(friend, fileNumber));
  }

  #readStream(friend, fileNumber, position, length) {
    const key = streamKey(friend, fileNumber);
    const stream = this.#streams.get(key);
    if (!stream) return;
    const current = () => !this.#killed && this.#streams.get(key) === stream;
    Promise.resolve().then(() => stream.read(position, length)).then((bytes) => {
      if (!current()) return;
      if (!(bytes instanceof Uint8Array)) throw new TypeError('read must return a Uint8Array');
      this.#addon.fileStreamWrite(this.#h, friend, fileNumber, position, bytes);
    }).catch(() => {
      if (!current()) return;
      this.#streams.delete(key);
      try { this.#addon.fileControl(this.#h, friend, fileNumber, 'cancel'); } catch {}
      this.emit('file-cancel', { friend, fileNumber, reason: 'read' });
    });
  }

  bootstrap(host, port, publicKeyHex) {
    this.#assertAlive();
    this.#addon.bootstrap(this.#h, String(host), port, keyBytes(publicKeyHex));
  }

  addTcpRelay(host, port, publicKeyHex) {
    this.#assertAlive();
    this.#addon.addTcpRelay(this.#h, String(host), port, keyBytes(publicKeyHex));
  }

  address() {
    this.#assertAlive();
    return toHex(this.#addon.selfAddress(this.#h)).toUpperCase();
  }

  publicKey() {
    this.#assertAlive();
    return toHex(this.#addon.selfPublicKey(this.#h)).toUpperCase();
  }

  dhtId() {
    this.#assertAlive();
    return toHex(this.#addon.selfDhtId(this.#h)).toUpperCase();
  }

  udpPort() {
    this.#assertAlive();
    return this.#addon.selfUdpPort(this.#h);
  }

  selfConnected() {
    this.#assertAlive();
    return this.#addon.selfConnected(this.#h);
  }

  savedata() {
    this.#assertAlive();
    return keepIdentity(new Uint8Array(this.#addon.savedata(this.#h)));
  }

  // Includes friends: tests and diagnostics only, never persist it.
  fullSavedata() {
    this.#assertAlive();
    return new Uint8Array(this.#addon.savedata(this.#h));
  }

  friendAdd(address, message) {
    this.#assertAlive();
    const { address: hex } = parseToxAddress(address);
    return this.#addon.friendAdd(this.#h, fromHex(hex), utf8Bytes(String(message ?? '')));
  }

  friendAddNorequest(publicKey) {
    this.#assertAlive();
    return this.#addon.friendAddNorequest(this.#h, keyBytes(publicKey));
  }

  friendDelete(n) {
    this.#assertAlive();
    this.#addon.friendDelete(this.#h, n);
    for (const key of [...this.#streams.keys()]) if (key.startsWith(`${n}:`)) this.#streams.delete(key);
  }

  friendList() {
    this.#assertAlive();
    return this.#addon.friendList(this.#h);
  }

  friendPublicKey(n) {
    this.#assertAlive();
    return toHex(this.#addon.friendPublicKey(this.#h, n)).toUpperCase();
  }

  friendByPublicKey(publicKey) {
    this.#assertAlive();
    let bytes;
    try {
      bytes = keyBytes(publicKey);
    } catch {
      return null;
    }
    return this.#addon.friendByPublicKey(this.#h, bytes);
  }

  friendConnected(n) {
    this.#assertAlive();
    return this.#addon.friendConnected(this.#h, n);
  }

  sendMessage(n, text) {
    this.#assertAlive();
    return this.#addon.sendMessage(this.#h, n, utf8Bytes(String(text)));
  }

  sendLossless(n, bytes) {
    this.#assertAlive();
    if (!(bytes instanceof Uint8Array)) throw new TypeError('packet must be a Uint8Array');
    this.#addon.sendLossless(this.#h, n, bytes);
  }

  fileSend(friend, name, bytes) {
    this.#assertAlive();
    if (!(bytes instanceof Uint8Array)) throw new TypeError('file must be a Uint8Array');
    return this.#addon.fileSend(this.#h, friend, utf8Bytes(String(name)), bytes);
  }

  fileSendStream(friend, { id, size, read } = {}) {
    this.#assertAlive();
    if (!(id instanceof Uint8Array)) throw new TypeError('file id must be a Uint8Array');
    if (typeof read !== 'function') throw new TypeError('read must be a function');
    const fileNumber = this.#addon.fileSendStream(this.#h, friend, id, size);
    this.#streams.set(streamKey(friend, fileNumber), { read });
    return fileNumber;
  }

  fileControl(friend, fileNumber, action) {
    this.#assertAlive();
    if (action === 'cancel') this.#endStream(friend, fileNumber);
    this.#addon.fileControl(this.#h, friend, fileNumber, action);
  }

  fileSeek(friend, fileNumber, position) {
    this.#assertAlive();
    this.#addon.fileSeek(this.#h, friend, fileNumber, position);
  }
}

export function createTox(options) {
  return new NativeTox(options);
}
