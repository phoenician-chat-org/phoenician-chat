import { EventEmitter } from 'node:events';
import path from 'node:path';
import { rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { toBase64, fromBase64 } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/bytes.js';
import { checkNetwork } from './proxy.js';
import { databaseFiles } from './binding.js';
import { MAX_KEY_TEXT_BYTES } from '../wire/keyText.js';
import {
  connectRelay, enableNotifications, newNotifierKeys, createNoticeWatcher, NOTICE_RETRY_FIRST_MS, NOTICE_RETRY_MAX_MS,
} from './notifier.js';

const NOTICES = Object.freeze({
  connectRelay, enableNotifications, newNotifierKeys, createNoticeWatcher,
});

export const SIMPLEX_DRIVER_ID = 'simplex';
export const SIMPLEX_RECORD_TYPE = 'encrypted-simplex';
export const SIMPLEX_RECORD_BYTES = 1024;
export const SIMPLEX_DB_KEY_BYTES = 32;
export const SIMPLEX_MAX_LINK_LENGTH = 4096;

export const SIMPLEX_CAPABILITIES = Object.freeze({
  presence: false,
  history: true,
  retention: true,
  addById: false,
  invite: true,
  address: true,
  images: true,
  reactions: false,
  storeAndForward: true,
  maxTextBytes: 12000,
  reassemblyTimeoutMs: 600_000,
  outboxRetryMs: Object.freeze([5000, 15000, 60000]),
  media: 'pieces',
  groupIntroduction: 'link',
  handshake: 'text',
});

const UNREADABLE_HISTORY = new Set(['historyPageFull', 'responseTooLarge']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPositiveInt = (n) => Number.isSafeInteger(n) && n > 0;
const utf8Length = (text) => Buffer.byteLength(text, 'utf8');

const HALF_DB_SUFFIX = Object.freeze({ direct: '', tor: '-tor' });
export const SIMPLEX_DB_HALVES = Object.freeze(Object.keys(HALF_DB_SUFFIX));

export function simplexDbPrefix(dataDir, slotId, half = 'direct') {
  if (!Object.hasOwn(HALF_DB_SUFFIX, half)) throw new Error(`No SimpleX database for the half "${half}".`);
  return path.join(dataDir, 'db', `${slotId}${HALF_DB_SUFFIX[half]}`);
}

function databaseOptions({
  identity, fresh, dataDir, slotId, half = 'direct', database,
}) {
  if (database === undefined) {
    return { dbPrefix: simplexDbPrefix(dataDir, slotId, half), dbKey: identity.dbKey, fresh: !!fresh };
  }
  if (!isPlainObject(database) || typeof database.dir !== 'string' || !database.dir.startsWith('/')) {
    throw new Error('A room database needs an absolute directory.');
  }
  if (!(database.key instanceof Uint8Array) || database.key.length !== SIMPLEX_DB_KEY_BYTES) {
    throw new Error(`A room database key is ${SIMPLEX_DB_KEY_BYTES} bytes.`);
  }
  return {
    dbPrefix: `${database.dir}/`, dbKey: database.key, fresh: false, makeDirectory: false,
  };
}

function isJsonObjectText(text) {
  if (typeof text !== 'string' || text[0] !== '{') return false;
  try {
    return isPlainObject(JSON.parse(text));
  } catch {
    return false;
  }
}

export function isHandshakeText(text) {
  return typeof text === 'string' && text.length <= MAX_KEY_TEXT_BYTES && isJsonObjectText(text);
}

function refFor(contactId) {
  return isPositiveInt(contactId) ? String(contactId) : null;
}

function contactIdOf(ref) {
  const n = typeof ref === 'string' && /^[1-9][0-9]{0,15}$/.test(ref) ? Number(ref) : NaN;
  if (!isPositiveInt(n)) throw new Error('No SimpleX contact with that id.');
  return n;
}

function decodeIdentity(plain) {
  if (!isPlainObject(plain) || typeof plain.dbKey !== 'string') return null;
  try {
    const dbKey = fromBase64(plain.dbKey);
    if (dbKey.length !== SIMPLEX_DB_KEY_BYTES) return null;
    return { dbKey, settings: isPlainObject(plain.settings) ? plain.settings : {} };
  } catch {
    return null;
  }
}

function validLink(link) {
  const clean = String(link ?? '').trim();
  if (!clean) throw new Error('A SimpleX link is needed.');
  if (clean.length > SIMPLEX_MAX_LINK_LENGTH || /\s/.test(clean)) throw new Error('That is not a SimpleX link.');
  return clean;
}

const UNREACHED_REASONS = new Set(['NETWORK', 'TIMEOUT', 'HOST']);

function relayUnreached(err) {
  if (err?.code !== 'BROKER' || !UNREACHED_REASONS.has(err.reason)) return err;
  const plain = new Error(`SimpleX could not reach its relay (${err.reason}). Your network or a firewall may be blocking it. Check your connection and try again.`, { cause: err });
  return Object.assign(plain, { code: err.code, reason: err.reason });
}

class SimplexConnection extends EventEmitter {
  #createSimplex;
  #network;
  #context;
  #sx = null;
  #stopped = false;
  #openGate;
  #tail;
  #notices;
  #noticeEntries = new Map();
  #noticeOpen;
  #noticeRun = 0;
  #noticeBusy = false;
  #noticeAgain = false;
  #noticeFailures = 0;
  #noticeTimer = null;
  #online = false;
  #idle = false;
  #idleRun = 0;
  #relayFailed = false;

  constructor(createSimplex, network, context, notices) {
    super();
    this.#createSimplex = createSimplex;
    this.#network = network;
    this.#context = context;
    this.#notices = notices;
    this.#noticeOpen = context?.notices === true;
    this.#tail = new Promise((resolve) => { this.#openGate = resolve; });
  }

  #live() {
    if (this.#stopped) throw new Error('The SimpleX connection is stopped.');
    if (!this.#sx) throw new Error('Start the SimpleX connection first.');
    return this.#sx;
  }

  #later(work) {
    this.#tail = this.#tail.then(async () => {
      if (!this.#stopped) await work();
    }).catch(() => {});
  }

  #emitPeer(name, event) {
    if (!this.#stopped) this.emit(name, event);
  }

  #onOnline(online) {
    if (this.#stopped) return;
    this.#idleRun += 1;
    this.#online = online;
    this.#idle = false;
    if (online) this.#relayFailed = false;
    this.emit('online', { online });
    if (!online) this.#checkIdle();
  }

  #setIdle(idle) {
    this.#idleRun += 1;
    if (this.#idle === idle) return;
    this.#idle = idle;
    this.emit('online', { online: this.#online, idle });
  }

  async #checkIdle() {
    if (this.#stopped || this.#online || this.#relayFailed || !this.#sx) return;
    this.#idleRun += 1;
    const run = this.#idleRun;
    const connections = await this.#sx.hasConnections().catch(() => true);
    if (run === this.#idleRun && !this.#stopped) this.#setIdle(!connections);
  }

  async #connecting(work) {
    this.#setIdle(false);
    try {
      const made = await work();
      this.#relayFailed = false;
      return made;
    } catch (err) {
      if (err?.code !== 'ownLink') this.#relayFailed = true;
      throw relayUnreached(err);
    } finally {
      this.#checkIdle();
    }
  }

  async #forget(contactId, itemId) {
    try {
      await this.#sx.deleteItem(contactId, itemId);
    } catch {
      return false;
    }
    return true;
  }

  async #forgetAll(contactId) {
    let items;
    try {
      items = await this.#sx.items(contactId);
    } catch (err) {
      if (!UNREADABLE_HISTORY.has(err?.code)) throw err;
      await this.#sx.clearItems(contactId).catch(() => {});
      return;
    }
    for (const { itemId } of items) await this.#forget(contactId, itemId);
  }

  #registerSoon() {
    if (!this.#noticeOpen || this.#stopped || typeof this.#sx?.receiveQueues !== 'function') return;
    if (this.#noticeBusy) {
      this.#noticeAgain = true;
      return;
    }
    this.#register().catch(() => {});
  }

  async #register() {
    const run = this.#noticeRun;
    const current = () => run === this.#noticeRun;
    this.#noticeBusy = true;
    let failed = false;
    try {
      const relays = new Map();
      for (const queue of await this.#sx.receiveQueues()) {
        if (this.#noticeEntries.has(queue.rcvId.toString('hex'))) continue;
        const key = `${queue.host}:${queue.port}:${queue.keyHash.toString('hex')}`;
        if (!relays.has(key)) relays.set(key, []);
        relays.get(key).push(queue);
      }
      for (const queues of relays.values()) {
        if (!current()) return;
        let relay = null;
        try {
          const {
            host, onionHost, port, keyHash,
          } = queues[0];
          relay = await this.#notices.connectRelay({
            host, onionHost, port, keyHash, proxy: this.#network,
          });
          for (const queue of queues) {
            const notifier = this.#notices.newNotifierKeys();
            const { notifierId } = await this.#notices.enableNotifications(relay, { rcvId: queue.rcvId, rcvPrivateKey: queue.rcvPrivateKey, notifier });
            if (!current()) return;
            this.#noticeEntries.set(queue.rcvId.toString('hex'), {
              host, onionHost, port, keyHash, notifierId, notifier,
            });
          }
        } catch {
          failed = true;
        } finally {
          relay?.close();
        }
      }
    } catch {
      failed = true;
    } finally {
      this.#noticeBusy = false;
    }
    if (!current()) return;
    if (this.#noticeAgain) {
      this.#noticeAgain = false;
      this.#registerSoon();
      return;
    }
    this.#noticeFailures = failed ? this.#noticeFailures + 1 : 0;
    if (!failed) return;
    const wait = Math.min(NOTICE_RETRY_FIRST_MS * 2 ** (this.#noticeFailures - 1), NOTICE_RETRY_MAX_MS);
    this.#noticeTimer = setTimeout(() => {
      this.#noticeTimer = null;
      this.#registerSoon();
    }, Math.round(wait * (0.5 + Math.random() / 2)));
    this.#noticeTimer.unref?.();
  }

  #closeNotices() {
    this.#noticeOpen = false;
    this.#noticeRun += 1;
    this.#noticeAgain = false;
    this.#noticeEntries.clear();
    if (this.#noticeTimer !== null) clearTimeout(this.#noticeTimer);
    this.#noticeTimer = null;
  }

  takeNoticeWatcher(onActivity) {
    const entries = [...this.#noticeEntries.values()];
    this.#closeNotices();
    return this.#notices.createNoticeWatcher({ entries, proxy: this.#network, onActivity });
  }

  #onMessage(contactId, text, itemId) {
    const ref = refFor(contactId);
    if (isJsonObjectText(text)) {
      this.#later(async () => {
        await this.#forget(contactId, itemId);
        if (isHandshakeText(text)) this.#emitPeer('handshake', { ref, payload: text });
      });
      return;
    }
    let acked = null;
    const ack = () => {
      acked ??= this.#forget(contactId, itemId);
      return acked;
    };
    this.#later(() => this.#emitPeer('text', { ref, text, ack }));
  }

  async start() {
    if (this.#stopped) throw new Error('The SimpleX connection is stopped.');
    if (this.#sx) return;
    const sx = this.#createSimplex({
      ...databaseOptions(this.#context),
      ...(this.#network ? { network: this.#network } : {}),
    });
    sx.on('online', (online) => this.#onOnline(!!online));
    sx.on('request', (requestId) => this.#later(() => this.#emitPeer('request', { request: requestId, view: { requestId } })));
    sx.on('connected', (contactId, connId) => this.#later(() => this.#emitPeer('linked', {
      pending: refFor(connId),
      ref: refFor(contactId),
      fields: { simplexContactId: contactId, simplexConnId: null },
    })));
    sx.on('ready', (contactId) => this.#later(() => this.#emitPeer('reachable', { ref: refFor(contactId), reachable: true })));
    sx.on('connected', () => this.#registerSoon());
    sx.on('ready', () => this.#registerSoon());
    sx.on('message', (contactId, text, itemId) => this.#onMessage(contactId, text, itemId));
    sx.on('unsupported', (contactId, itemId) => this.#later(() => this.#forget(contactId, itemId)));
    sx.on('receipt', (contactId, itemId) => this.#later(async () => {
      await this.#forget(contactId, itemId);
      this.#emitPeer('receipt', { ref: refFor(contactId), receiptId: itemId });
    }));
    try {
      await sx.start();
    } catch (err) {
      this.#stopped = true;
      sx.removeAllListeners();
      throw err;
    }
    this.#sx = sx;
    this.#registerSoon();
  }

  async reconcile(peers) {
    const sx = this.#live();
    const known = new Set(peers.map((p) => p.ref).filter((ref) => typeof ref === 'string'));
    const ready = [];
    for (const contactId of await sx.contactIds()) {
      if (!known.has(refFor(contactId))) {
        await sx.deleteContact(contactId);
        continue;
      }
      ready.push(refFor(contactId));
      await this.#forgetAll(contactId);
    }
    setImmediate(this.#openGate);
    this.#checkIdle();
    return { ready };
  }

  async address() {
    const sx = this.#live();
    return this.#connecting(() => sx.address());
  }

  parseAddress(text) {
    return { ref: null, address: validLink(text) };
  }

  async addById() {
    throw new Error('SimpleX adds contacts by link, not by id.');
  }

  normalizeRequest(input) {
    const n = typeof input === 'string' && /^[1-9][0-9]{0,15}$/.test(input.trim()) ? Number(input.trim()) : input;
    if (!isPositiveInt(n)) throw new Error('That is not a SimpleX request number.');
    return n;
  }

  async acceptRequest(request) {
    const { contactId } = await this.#live().acceptRequest(this.normalizeRequest(request));
    return { ref: refFor(contactId), fields: { simplexContactId: contactId, simplexConnId: null } };
  }

  async declineRequest(request) {
    await this.#live().rejectRequest(this.normalizeRequest(request));
  }

  async createInvitation() {
    const sx = this.#live();
    const { connId, link } = await this.#connecting(() => sx.createInvitation());
    return { pending: refFor(connId), link, fields: { simplexContactId: null, simplexConnId: connId } };
  }

  async connect(link) {
    const sx = this.#live();
    const clean = validLink(link);
    const { connId } = await this.#connecting(() => sx.connect(clean));
    return { pending: refFor(connId), fields: { simplexContactId: null, simplexConnId: connId } };
  }

  async remove(ref) {
    const sx = this.#live();
    try {
      await sx.deleteContact(contactIdOf(ref));
    } catch {
      return;
    }
    this.#checkIdle();
  }

  async sendText(ref, text) {
    const sx = this.#live();
    const contactId = contactIdOf(ref);
    if (typeof text !== 'string' || text.length === 0) throw new Error('Nothing to send.');
    if (utf8Length(text) > SIMPLEX_CAPABILITIES.maxTextBytes) throw new Error(`A SimpleX message holds at most ${SIMPLEX_CAPABILITIES.maxTextBytes} bytes.`);
    const { itemId } = await sx.sendText(contactId, text);
    return { receiptId: itemId };
  }

  async sendHandshake(ref, items) {
    const sx = this.#live();
    const contactId = contactIdOf(ref);
    for (const item of items) {
      if (!isHandshakeText(item)) throw new Error('A SimpleX handshake is JSON text.');
      await sx.sendText(contactId, item);
    }
  }

  snapshot() {
    return null;
  }

  async stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#closeNotices();
    this.#openGate();
    this.removeAllListeners();
    await this.#sx?.stop();
  }
}

export function createSimplexDriver({ createSimplex, network, notices = NOTICES } = {}) {
  if (typeof createSimplex !== 'function') throw new Error('createSimplexDriver: createSimplex is required');
  const proxy = checkNetwork(network);
  return Object.freeze({
    id: SIMPLEX_DRIVER_ID,
    recordBytes: SIMPLEX_RECORD_BYTES,
    recordType: SIMPLEX_RECORD_TYPE,
    capabilities: SIMPLEX_CAPABILITIES,
    mintIdentity: async () => ({ dbKey: new Uint8Array(randomBytes(SIMPLEX_DB_KEY_BYTES)), settings: {} }),
    encodeIdentity: ({ dbKey, settings = {} }) => ({ dbKey: toBase64(dbKey), settings }),
    decodeIdentity,
    refOf: (contact) => refFor(contact?.simplexContactId),
    pendingOf: (contact) => refFor(contact?.simplexConnId),
    contactView: () => ({}),
    open: (context) => new SimplexConnection(createSimplex, proxy, context, notices),
    deleteData: async ({ dataDir, slotId }) => {
      for (const half of SIMPLEX_DB_HALVES) {
        for (const file of databaseFiles(simplexDbPrefix(dataDir, slotId, half))) await rm(file, { force: true });
      }
    },
  });
}
