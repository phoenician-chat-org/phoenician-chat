import { EventEmitter } from 'node:events';
import { parseToxAddress, normalizePublicKey } from './address.js';
import { encodeKeyPackets, createKeyReassembler } from '../wire/keyPacket.js';
import { TOX_MAX_STREAM_FILE_BYTES, TOX_FILE_ID_BYTES } from './limits.js';
import { toBase64, fromBase64, utf8Bytes } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/bytes.js';

export const TOX_DRIVER_ID = 'tox';
export const TOX_RECORD_TYPE = 'encrypted-tox';
export const TOX_RECORD_BYTES = 4096;
export const TOX_FRIEND_REQUEST_MESSAGE = '𐤔𐤋𐤌';
export const TOX_RELINK_AFTER_PAUSE_MS = 20_000;
export const TOX_RELINK_RETRY_MS = 1000;

export const TOX_CAPABILITIES = Object.freeze({
  presence: true,
  history: true,
  retention: true,
  addById: true,
  invite: false,
  address: false,
  images: true,
  reactions: true,
  storeAndForward: false,
  maxTextBytes: 1372,
  reassemblyTimeoutMs: 120_000,
  outboxRetryMs: Object.freeze([5000, 15000, 60000]),
  media: 'file',
  groupIntroduction: 'address',
  handshake: 'records',
  fileStream: Object.freeze({ maxFileBytes: TOX_MAX_STREAM_FILE_BYTES }),
});

function attempt(fn) {
  try {
    fn();
  } catch {
    return false;
  }
  return true;
}

const INCOMING_FILE_BASE = 1 << 16;
const fileId = (owner, number) => `${owner}:${number}`;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function decodeIdentity(plain) {
  if (!isPlainObject(plain) || typeof plain.savedata !== 'string') return null;
  try {
    return { savedata: fromBase64(plain.savedata), settings: isPlainObject(plain.settings) ? plain.settings : {} };
  } catch {
    return null;
  }
}

class ToxConnection extends EventEmitter {
  #tox;
  #settings;
  #bootstrapNodes;
  #started = false;
  #stopped = false;
  #keyRecords = new Map();
  #restoring = new Set();
  #restoreTimer = null;

  constructor(createTox, bootstrapNodes, { identity }) {
    super();
    this.#tox = createTox({ savedata: identity.savedata });
    this.#settings = identity.settings ?? {};
    this.#bootstrapNodes = bootstrapNodes;
  }

  #live() {
    if (this.#stopped) throw new Error('The Tox connection is stopped.');
    return this.#tox;
  }

  #refOf(n) {
    try {
      return this.#tox.friendPublicKey(n);
    } catch {
      return null;
    }
  }

  #acceptKeyPacket(n, bytes) {
    if (!this.#keyRecords.has(n)) this.#keyRecords.set(n, createKeyReassembler());
    const record = this.#keyRecords.get(n).accept(bytes);
    if (record !== null) this.#emitPeer('handshake', n, { payload: record });
  }

  #emitPeer(name, n, event) {
    const ref = this.#refOf(n);
    if (ref !== null) this.emit(name, { ref, ...event });
  }

  #emitFile(name, n, fileNumber, event) {
    const ref = this.#refOf(n);
    if (ref === null) return;
    const incoming = fileNumber >= INCOMING_FILE_BASE;
    const file = incoming ? fileId(ref, (fileNumber >> 16) - 1) : fileId(this.#tox.publicKey(), fileNumber);
    this.emit(name, { ref, file, ...event });
  }

  #toxFileNumber(ref, file) {
    const [owner, number, extra] = String(file).split(':');
    const n = Number(number);
    if (extra !== undefined || !Number.isInteger(n) || n < 0 || n >= INCOMING_FILE_BASE) throw new Error('Not a Tox file of this friend.');
    if (owner === this.#tox.publicKey()) return n;
    if (owner === normalizePublicKey(ref)) return (n + 1) << 16;
    throw new Error('Not a Tox file of this friend.');
  }

  #friend(ref) {
    let n = null;
    try {
      n = this.#live().friendByPublicKey(normalizePublicKey(ref));
    } catch {
      n = null;
    }
    if (n === null) throw new Error('No Tox friend with that public key.');
    return n;
  }

  #reachableFriend(ref) {
    const n = this.#friend(ref);
    if (!this.#tox.friendConnected(n)) throw new Error('That Tox friend is not connected.');
    return n;
  }

  #relinkConnectedFriends() {
    const tox = this.#tox;
    let friends = [];
    attempt(() => { friends = tox.friendList(); });
    for (const n of friends) {
      let ref = null;
      if (!attempt(() => { if (tox.friendConnected(n)) ref = tox.friendPublicKey(n); }) || ref === null) continue;
      if (!attempt(() => tox.friendDelete(n))) continue;
      this.#keyRecords.delete(n);
      this.#restoring.add(ref);
    }
    this.#restoreFriends();
  }

  #restoreFriends() {
    this.#restoreTimer = null;
    if (this.#stopped) return;
    for (const ref of [...this.#restoring]) {
      if (!attempt(() => { if (this.#tox.friendByPublicKey(ref) === null) this.#tox.friendAddNorequest(ref); })) continue;
      this.#restoring.delete(ref);
      this.emit('reachable', { ref, reachable: false });
    }
    if (this.#restoring.size > 0) this.#restoreTimer = setTimeout(() => this.#restoreFriends(), TOX_RELINK_RETRY_MS);
  }

  async start() {
    const tox = this.#live();
    if (this.#started) return;
    this.#started = true;
    tox.on('selfConnection', (online) => this.emit('online', { online: !!online }));
    tox.on('friendRequest', (publicKey) => this.emit('request', { request: publicKey, view: { publicKey } }));
    tox.on('friendConnection', (n, up) => {
      this.#keyRecords.delete(n);
      this.#emitPeer('reachable', n, up ? { reachable: true, fields: { toxRequestAddress: null } } : { reachable: false });
    });
    tox.on('friendMessage', (n, text) => this.#emitPeer('text', n, { text, ack() {} }));
    tox.on('lossless', (n, bytes) => this.#acceptKeyPacket(n, bytes));
    tox.on('readReceipt', (n, receiptId) => this.#emitPeer('receipt', n, { receiptId }));
    tox.on('resumed', (pausedMs) => { if (pausedMs >= TOX_RELINK_AFTER_PAUSE_MS) this.#relinkConnectedFriends(); });
    tox.on('file-request', ({
      friend, fileNumber, size, name, id = null,
    }) => this.#emitFile('fileOffer', friend, fileNumber, { size, name, id }));
    tox.on('file-chunk', ({ friend, fileNumber, position, data }) => this.#emitFile('fileChunk', friend, fileNumber, { position, data }));
    tox.on('file-done', ({ friend, fileNumber }) => this.#emitFile('fileDone', friend, fileNumber, {}));
    tox.on('file-cancel', ({ friend, fileNumber, reason }) => this.#emitFile('fileCancel', friend, fileNumber, { reason }));
    for (const { host, port, publicKey, tcpPorts = [] } of this.#bootstrapNodes) {
      attempt(() => tox.bootstrap(host, port, publicKey));
      for (const tcpPort of tcpPorts) attempt(() => tox.addTcpRelay(host, tcpPort, publicKey));
    }
  }

  async reconcile(peers) {
    const tox = this.#live();
    if (!this.#started) throw new Error('Start the Tox connection before reconciling it.');
    for (const { ref, pending } of peers) {
      if (typeof ref !== 'string' || tox.friendByPublicKey(ref) !== null) continue;
      if (!pending || !attempt(() => tox.friendAdd(pending, TOX_FRIEND_REQUEST_MESSAGE))) tox.friendAddNorequest(ref);
    }
    tox.start();
    return { ready: [] };
  }

  async address() {
    return this.#live().address();
  }

  parseAddress(text) {
    const { address, publicKey } = parseToxAddress(text);
    if (publicKey === this.#live().publicKey()) throw new Error('That is your own Tox ID.');
    return { ref: publicKey, address };
  }

  async addById(text, { accepting = false } = {}) {
    const { ref, address } = this.parseAddress(text);
    const tox = this.#live();
    if (accepting) tox.friendAddNorequest(ref);
    else tox.friendAdd(address, TOX_FRIEND_REQUEST_MESSAGE);
    return { ref, fields: { toxPublicKey: ref, toxRequestAddress: accepting ? null : address, toxAddress: address } };
  }

  normalizeRequest(input) {
    return normalizePublicKey(input);
  }

  async acceptRequest(request) {
    const ref = normalizePublicKey(request);
    this.#live().friendAddNorequest(ref);
    return { ref, fields: { toxPublicKey: ref } };
  }

  async declineRequest(request) {
    normalizePublicKey(request);
    this.#live();
  }

  async createInvitation() {
    throw new Error('Tox has no invitation links.');
  }

  async connect() {
    throw new Error('Tox has no invitation links.');
  }

  async remove(ref) {
    const n = this.#friend(ref);
    this.#keyRecords.delete(n);
    this.#live().friendDelete(n);
  }

  async sendText(ref, text) {
    const bytes = utf8Bytes(text).length;
    if (bytes > TOX_CAPABILITIES.maxTextBytes) throw new Error(`Tox message too long (${bytes} > ${TOX_CAPABILITIES.maxTextBytes} bytes)`);
    const n = this.#reachableFriend(ref);
    return { receiptId: this.#tox.sendMessage(n, text) };
  }

  async sendHandshake(ref, items) {
    const n = this.#reachableFriend(ref);
    for (const record of items) for (const packet of encodeKeyPackets(record)) this.#tox.sendLossless(n, packet);
  }

  async fileSend(ref, name, bytes) {
    const n = this.#reachableFriend(ref);
    return fileId(this.#tox.publicKey(), this.#tox.fileSend(n, name, bytes));
  }

  async fileSendStream(ref, { id, size, read } = {}) {
    if (!(id instanceof Uint8Array) || id.length !== TOX_FILE_ID_BYTES) throw new Error(`A streamed file needs a ${TOX_FILE_ID_BYTES}-byte id.`);
    if (!Number.isSafeInteger(size) || size < 1 || size > TOX_MAX_STREAM_FILE_BYTES) throw new Error('A streamed file must be 1 byte to maxFileBytes.');
    if (typeof read !== 'function') throw new Error('A streamed file needs a read function.');
    const n = this.#reachableFriend(ref);
    return fileId(this.#tox.publicKey(), this.#tox.fileSendStream(n, { id, size, read }));
  }

  async fileControl(ref, file, control, options) {
    const position = options?.position ?? 0;
    const n = this.#friend(ref);
    const fileNumber = this.#toxFileNumber(ref, file);
    if (control === 'resume') {
      if (!Number.isSafeInteger(position) || position < 0) throw new Error('A resume position is a whole number of bytes.');
      if (position > 0) this.#tox.fileSeek(n, fileNumber, position);
    }
    this.#tox.fileControl(n, fileNumber, control);
  }

  snapshot() {
    return { savedata: this.#live().savedata(), settings: this.#settings };
  }

  async stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    clearTimeout(this.#restoreTimer);
    this.#tox.kill();
    this.removeAllListeners();
  }
}

export function createToxDriver({ createTox, bootstrapNodes = [] }) {
  if (typeof createTox !== 'function') throw new Error('createToxDriver: createTox is required');
  const nodes = Object.freeze([...bootstrapNodes]);
  return Object.freeze({
    id: TOX_DRIVER_ID,
    recordBytes: TOX_RECORD_BYTES,
    recordType: TOX_RECORD_TYPE,
    capabilities: TOX_CAPABILITIES,
    async mintIdentity() {
      const tox = createTox({});
      try {
        return { savedata: tox.savedata(), settings: {} };
      } finally {
        tox.kill();
      }
    },
    encodeIdentity: ({ savedata, settings = {} }) => ({ savedata: toBase64(savedata), settings }),
    decodeIdentity,
    refOf: (contact) => (typeof contact?.toxPublicKey === 'string' ? contact.toxPublicKey : null),
    pendingOf: (contact) => (typeof contact?.toxRequestAddress === 'string' ? contact.toxRequestAddress : null),
    contactView: (contact) => ({ toxPublicKey: contact?.toxPublicKey ?? null }),
    shareableAddress: (contact) => (typeof contact?.toxAddress === 'string' && contact.toxAddress ? contact.toxAddress : null),
    open: (context) => new ToxConnection(createTox, nodes, context),
  });
}
