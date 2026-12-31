import { EventEmitter } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { toHex, utf8Bytes, toBase64 } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/bytes.js';
import { checkNetwork, socksAddress } from './proxy.js';

export const FAKE_MAX_TEXT_BYTES = 15000;

const ROOM_DATABASE_FILES = ['_chat.db', '_agent.db'];
const DATABASE_SALT_BYTES = 16;

const FAKE_ADDRESS_PREFIX = 'https://fake.simplex/a#';
const FAKE_INVITATION_PREFIX = 'https://fake.simplex/i#';
const LINK_FORMS = [
  [FAKE_ADDRESS_PREFIX, 'a'],
  [FAKE_INVITATION_PREFIX, 'i'],
  ['simplex:/contact#', 'a'],
  ['simplex:/invitation#', 'i'],
];

function linkKey(link) {
  const text = String(link).trim();
  for (const [prefix, kind] of LINK_FORMS) {
    if (text.startsWith(prefix)) return `${kind}#${text.slice(prefix.length)}`;
  }
  return null;
}

function keyId(dbKey) {
  if (!(dbKey instanceof Uint8Array) || dbKey.length === 0) throw new Error('dbKey must be bytes');
  return toBase64(dbKey);
}

class FakeSimplex extends EventEmitter {
  #network;
  #db;
  #dbPrefix;
  #proxy;
  #running = false;
  #closed = false;

  constructor(network, {
    dbPrefix, dbKey, fresh = false, makeDirectory = true, network: proxy,
  } = {}) {
    super();
    if (typeof dbPrefix !== 'string' || !dbPrefix) throw new Error('dbPrefix is required');
    this.#proxy = checkNetwork(proxy);
    this.#network = network;
    this.#dbPrefix = dbPrefix;
    const roomFiles = makeDirectory ? [] : ROOM_DATABASE_FILES.map((name) => `${dbPrefix}${name}`);
    const emptied = roomFiles.some((file) => !existsSync(file));
    this.#db = network._openStore(dbPrefix, keyId(dbKey), fresh || emptied);
    for (const file of roomFiles) {
      if (!existsSync(file)) writeFileSync(file, randomBytes(DATABASE_SALT_BYTES), { mode: 0o600 });
    }
  }

  #assertOpen() {
    if (this.#closed) throw new Error('simplex instance is closed');
  }

  #assertRunning() {
    this.#assertOpen();
    if (!this.#running) throw new Error('simplex instance is not started');
  }

  #contact(contactId) {
    const c = this.#db.contacts.get(contactId);
    if (!c) throw new Error(`contact ${contactId} not found`);
    return c;
  }

  get dbPrefix() { return this.#dbPrefix; }

  get proxy() { return this.#proxy ? socksAddress(this.#proxy) : null; }

  get running() { return this.#running && !this.#closed; }

  async start() {
    this.#assertOpen();
    if (this.#running) return;
    this.#running = true;
    this.#network._join(this);
  }

  async stop() {
    if (!this.#running) return;
    this.#running = false;
    this.#closed = true;
    this.#network._leave(this);
    this.removeAllListeners();
  }

  kill() {
    this.stop();
  }

  async address() {
    this.#assertRunning();
    if (!this.#db.address) {
      this.#db.address = `${FAKE_ADDRESS_PREFIX}${toHex(randomBytes(16))}`;
      this.#network._registerLink(this.#db.address, { kind: 'address', dbPrefix: this.#dbPrefix });
    }
    return this.#db.address;
  }

  async createInvitation() {
    this.#assertRunning();
    const connId = this.#db.nextConnId++;
    const link = `${FAKE_INVITATION_PREFIX}${toHex(randomBytes(16))}`;
    this.#db.pending.set(connId, { link });
    this.#network._registerLink(link, { kind: 'invitation', dbPrefix: this.#dbPrefix, connId });
    return { connId, link };
  }

  async connect(link) {
    this.#assertRunning();
    const target = this.#network._lookupLink(link);
    if (!target) throw new Error('unknown or expired link');
    if (target.dbPrefix === this.#dbPrefix) throw new Error('cannot connect to yourself');
    const connId = this.#db.nextConnId++;
    this.#db.pending.set(connId, { link });
    if (target.kind === 'invitation') {
      this.#network._unregisterLink(link);
      this.#network._pair(
        { dbPrefix: this.#dbPrefix, connId },
        { dbPrefix: target.dbPrefix, connId: target.connId },
      );
    } else {
      this.#network._request({ dbPrefix: this.#dbPrefix, connId }, target.dbPrefix);
    }
    return { connId };
  }

  async acceptRequest(requestId) {
    this.#assertRunning();
    const req = this.#db.requests.get(requestId);
    if (!req) throw new Error(`request ${requestId} not found`);
    this.#db.requests.delete(requestId);
    const contactId = this._addContact(null);
    this.#network._pair(
      { dbPrefix: this.#dbPrefix, connId: null, contactId },
      req.from,
    );
    return { contactId };
  }

  async rejectRequest(requestId) {
    this.#assertRunning();
    if (!this.#db.requests.delete(requestId)) throw new Error(`request ${requestId} not found`);
  }

  async deleteContact(contactId) {
    this.#assertRunning();
    this.#contact(contactId);
    this.#db.contacts.delete(contactId);
    this.#db.deletedContacts.add(contactId);
  }

  async contactIds() {
    this.#assertRunning();
    return [...this.#db.contacts].filter(([, c]) => c.ready).map(([id]) => id);
  }

  async hasConnections() {
    this.#assertRunning();
    return this.#db.address !== null || this.#db.contacts.size > 0 || this.#db.pending.size > 0;
  }

  async receiveQueues() {
    this.#assertRunning();
    return [...this.#db.contacts].filter(([, c]) => c.ready).map(([id]) => ({
      host: 'relay.fake', onionHost: null, port: 5223, keyHash: Buffer.alloc(32, 1), rcvId: Buffer.from(`queue-${id}`), rcvPrivateKey: null,
    }));
  }

  async sendText(contactId, text) {
    this.#assertRunning();
    const c = this.#contact(contactId);
    if (typeof text !== 'string' || text.length === 0) throw new Error('message is empty');
    const size = utf8Bytes(text).length;
    if (size > FAKE_MAX_TEXT_BYTES) throw new Error(`message too long (${size} > ${FAKE_MAX_TEXT_BYTES} bytes)`);
    if (!c.ready) throw new Error(`contact ${contactId} is not ready`);
    const itemId = this.#db.nextItemId++;
    c.items.push({ itemId, text, sent: true });
    this.#network._deliverText(this.#dbPrefix, contactId, itemId, c.peer, text);
    return { itemId };
  }

  async deleteItem(contactId, itemId) {
    this.#assertRunning();
    const c = this.#contact(contactId);
    const i = c.items.findIndex((item) => item.itemId === itemId);
    if (i < 0) throw new Error(`item ${itemId} not found`);
    c.items.splice(i, 1);
  }

  async clearItems(contactId) {
    this.#assertRunning();
    this.#contact(contactId).items.length = 0;
  }

  async items(contactId) {
    this.#assertOpen();
    return this.#contact(contactId).items.map((item) => ({ ...item }));
  }

  _addContact(peer) {
    const contactId = this.#db.nextContactId++;
    this.#db.contacts.set(contactId, { peer, ready: false, items: [] });
    return contactId;
  }

  _contactByPeer(peer) {
    for (const [id, c] of this.#db.contacts) {
      if (c.peer && c.peer.dbPrefix === peer.dbPrefix && c.peer.contactId === peer.contactId) return id;
    }
    return null;
  }

  _setPeer(contactId, peer) {
    this.#contact(contactId).peer = peer;
  }

  _receiveText(contactId, text) {
    const c = this.#contact(contactId);
    const itemId = this.#db.nextItemId++;
    c.items.push({ itemId, text, sent: false });
    this.emit('message', contactId, text, itemId);
  }

  _ready(contactId) {
    if (this.#db.deletedContacts.has(contactId)) return;
    this.#contact(contactId).ready = true;
    this.emit('ready', contactId);
  }

  _newRequest(from) {
    const requestId = this.#db.nextRequestId++;
    this.#db.requests.set(requestId, { from });
    this.emit('request', requestId);
  }

  _pendingConn(connId) {
    const p = this.#db.pending.get(connId);
    this.#db.pending.delete(connId);
    return p;
  }
}

export function createFakeNetwork() {
  const stores = new Map(); // dbPrefix -> { keyId, address, contacts, pending, requests, counters }
  const members = new Map(); // dbPrefix -> running FakeSimplex
  const offline = new Set(); // dbPrefixes cut off by setOnline(false)
  const links = new Map(); // link -> { kind, dbPrefix, connId? }
  const queues = new Map(); // dbPrefix -> [fn]: work waiting for that peer to be reachable
  const wire = []; // every text sent, for inspection
  let pending = 0;

  function later(fn) {
    pending += 1;
    setImmediate(() => {
      pending -= 1;
      fn();
    });
  }

  function reachable(dbPrefix) {
    return members.has(dbPrefix) && !offline.has(dbPrefix);
  }

  // Runs fn against the peer's instance once it is reachable, in order.
  function whenReachable(dbPrefix, fn) {
    const queue = queues.get(dbPrefix) ?? [];
    queue.push(fn);
    queues.set(dbPrefix, queue);
    drain(dbPrefix);
  }

  function drain(dbPrefix) {
    if (!reachable(dbPrefix)) return;
    const queue = queues.get(dbPrefix);
    if (!queue?.length) return;
    queues.set(dbPrefix, []);
    later(() => {
      const sx = members.get(dbPrefix);
      if (!sx || !reachable(dbPrefix)) {
        // Went away again: put the work back, in order.
        queues.set(dbPrefix, [...queue, ...(queues.get(dbPrefix) ?? [])]);
        return;
      }
      for (const fn of queue) fn(sx);
    });
  }

  function newStore(keyId) {
    return {
      keyId,
      address: null,
      contacts: new Map(),
      deletedContacts: new Set(),
      pending: new Map(),
      requests: new Map(),
      nextContactId: 1,
      nextConnId: 1,
      nextItemId: 1,
      nextRequestId: 1,
    };
  }

  function pair(a, b) {
    const contactIds = {};
    const complete = (side, other) => (sx) => {
      let { contactId } = side;
      if (contactId === undefined || contactId === null) {
        contactId = sx._addContact(null);
        sx._pendingConn(side.connId);
      }
      contactIds[side.dbPrefix] = contactId;
      sx._setPeer(contactId, { dbPrefix: other.dbPrefix, get contactId() { return contactIds[other.dbPrefix]; } });
      sx.emit('connected', contactId, side.connId ?? null);
      // Ready follows once the other side has completed too.
      whenReachable(other.dbPrefix, () => whenReachable(side.dbPrefix, (self) => {
        self._ready(contactId);
      }));
    };
    whenReachable(a.dbPrefix, complete(a, b));
    whenReachable(b.dbPrefix, complete(b, a));
  }

  const network = {
    createSimplex: (options) => new FakeSimplex(network, options),

    setOnline(dbPrefix, online) {
      if (online) offline.delete(dbPrefix); else offline.add(dbPrefix);
      const sx = members.get(dbPrefix);
      if (sx) later(() => sx.emit('online', online));
      if (online) drain(dbPrefix);
    },

    inject(dbPrefix, contactId, text) {
      whenReachable(dbPrefix, (sx) => sx._receiveText(contactId, text));
    },

    get wire() { return wire; },
    get pending() { return pending; },
    get stores() { return stores; },
    proxyOf(dbPrefix) { return members.get(dbPrefix)?.proxy ?? null; },

    _openStore(dbPrefix, keyId, fresh) {
      if (fresh) stores.delete(dbPrefix);
      let store = stores.get(dbPrefix);
      if (!store) {
        store = newStore(keyId);
        stores.set(dbPrefix, store);
      }
      if (store.keyId !== keyId) throw new Error('not a database (wrong key)');
      return store;
    },
    _join(sx) {
      members.set(sx.dbPrefix, sx);
      later(() => sx.emit('online', !offline.has(sx.dbPrefix)));
      drain(sx.dbPrefix);
    },
    _leave(sx) {
      if (members.get(sx.dbPrefix) === sx) members.delete(sx.dbPrefix);
    },
    _registerLink(link, target) {
      links.set(linkKey(link), target);
    },
    _unregisterLink(link) {
      links.delete(linkKey(link));
    },
    _lookupLink(link) {
      const key = linkKey(link);
      return key === null ? null : links.get(key) ?? null;
    },
    _pair: pair,
    _request(from, toDbPrefix) {
      whenReachable(toDbPrefix, (sx) => sx._newRequest(from));
    },
    _deliverText(fromDbPrefix, fromContactId, itemId, peer, text) {
      wire.push({ from: fromDbPrefix, to: peer.dbPrefix, text });
      whenReachable(peer.dbPrefix, (sx) => {
        const contactId = sx._contactByPeer({ dbPrefix: fromDbPrefix, contactId: fromContactId });
        if (contactId === null) return; // they deleted us
        sx._receiveText(contactId, text);
        whenReachable(fromDbPrefix, (sender) => sender.emit('receipt', fromContactId, itemId));
      });
    },
  };
  return network;
}
