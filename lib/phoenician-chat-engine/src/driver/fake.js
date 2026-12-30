import { EventEmitter } from 'node:events';
import { randomBytes, createHash } from 'node:crypto';

export const FAKE_FILE_CHUNK_BYTES = 1371;
export const FAKE_MAX_FILE_BYTES = 1024 * 1024;
export const FAKE_MAX_STREAM_BYTES = 17_179_869_184;
export const FILE_STREAM_ID_BYTES = 32;
const SECRET_BYTES = 32;

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const publicIdOf = (secret) => createHash('sha256').update(secret).digest('hex').slice(0, 32);
const utf8Length = (text) => Buffer.byteLength(text, 'utf8');

export function fakeCapabilities({
  storeAndForward = false, maxTextBytes = 1372, media = 'file', handshake = 'records', reactions = true, outboxRetryMs = [5000, 15000, 60000], invite = true,
  fileStream = media === 'file',
} = {}) {
  return Object.freeze({
    ...(fileStream ? { fileStream: Object.freeze({ maxFileBytes: FAKE_MAX_STREAM_BYTES }) } : {}),
    presence: !storeAndForward,
    history: true,
    retention: true,
    addById: true,
    invite,
    address: true,
    images: true,
    reactions,
    storeAndForward,
    maxTextBytes,
    reassemblyTimeoutMs: storeAndForward ? 600_000 : 120_000,
    outboxRetryMs: Object.freeze([...outboxRetryMs]),
    media,
    groupIntroduction: storeAndForward ? 'link' : 'address',
    handshake,
  });
}

export function createFakeDriverNetwork({
  id = 'fake', recordBytes = 1024, storeAndForward = false, maxTextBytes = 1372, media = 'file', handshake = 'records', reactions, outboxRetryMs, flaws = {},
  prefix = 'fake', invite = true, fileStream, notices = false,
} = {}) {
  if (!/^[a-z]{1,16}$/.test(prefix)) throw new Error('fake driver: the prefix is lower-case letters');
  const ADDRESS_RE = new RegExp(`^${prefix}:([0-9a-f]{32})$`);
  const INVITATION_RE = new RegExp(`^${prefix}-invite:([0-9a-f]{32})$`);
  const REF = `${prefix}Ref`;
  const PENDING = `${prefix}Pending`;
  const ADDRESS = `${prefix}Address`;
  const capabilities = fakeCapabilities({
    storeAndForward, maxTextBytes, media, handshake, reactions, outboxRetryMs, invite, ...(fileStream === undefined ? {} : { fileStream }),
  });
  const streamHooks = { pauseAt: null, alterAt: null, beforeChunk: null };
  const nodes = new Map();
  const invitations = new Map();
  const transfers = new Map();
  const noticeWatchers = [];
  const wire = [];
  const losses = new Map();
  const refusing = new Set();
  let pending = 0;
  let injectedFiles = 1_000_000;

  function later(fn) {
    pending += 1;
    setImmediate(() => {
      try {
        fn();
      } finally {
        pending -= 1;
      }
    });
  }

  async function settle() {
    for (let quiet = 0; quiet < 3;) {
      await new Promise((resolve) => { setImmediate(resolve); });
      quiet = pending === 0 ? quiet + 1 : 0;
    }
  }

  function nodeOf(pub) {
    let node = nodes.get(pub);
    if (!node) {
      node = {
        friends: new Set(), requests: new Set(), mailbox: [], conn: null,
      };
      nodes.set(pub, node);
    }
    return node;
  }

  const live = (pub) => {
    const conn = nodes.get(pub)?.conn;
    return conn && conn.isLive() ? conn : null;
  };
  const mutual = (a, b) => !!nodes.get(a)?.friends.has(b) && !!nodes.get(b)?.friends.has(a);
  const reachable = (a, b) => (storeAndForward ? mutual(a, b) : mutual(a, b) && !!live(a)?.online && !!live(b)?.online);

  function breakFiles(a, b) {
    for (const [key, transfer] of transfers) {
      if ((transfer.from === a && transfer.to === b) || (transfer.from === b && transfer.to === a)) transfers.delete(key);
    }
  }

  function nextFileNumber(from, to) {
    let file = from < to ? 1 : 2;
    while (transfers.has(`${to}:${from}:${file}`)) file += 2;
    return file;
  }

  function refreshReach() {
    for (const [pub, node] of nodes) {
      const conn = live(pub);
      if (!conn) continue;
      const refs = new Set([...node.friends, ...conn.reach]);
      for (const ref of refs) {
        const now = reachable(pub, ref);
        const was = conn.reach.has(ref);
        if (now === was) continue;
        if (now) {
          conn.reach.add(ref);
          if (flaws.textBeforeReachable) later(() => conn.emitPeer('text', { ref, text: '\u{10900}', ack() {} }));
          later(() => conn.emitPeer('reachable', { ref, reachable: true, fields: { [PENDING]: null } }));
        } else if (!storeAndForward) {
          conn.reach.delete(ref);
          breakFiles(pub, ref);
          later(() => conn.emitPeer('reachable', { ref, reachable: false }));
        }
      }
    }
    for (const pub of nodes.keys()) flushMailbox(pub);
  }

  function arrive(to, item) {
    const conn = live(to);
    if (item.kind === 'text') {
      const sender = item.from;
      let acked = false;
      later(() => conn.emitPeer('text', {
        ref: sender,
        text: item.text,
        ack() {
          if (acked) return;
          acked = true;
          network.acks += 1;
        },
      }));
      if (item.receiptId !== null && losses.get(to) !== 'receipts') {
        later(() => live(sender)?.emitPeer('receipt', { ref: to, receiptId: item.receiptId }));
      }
    } else {
      later(() => conn.emitPeer('handshake', { ref: item.from, payload: item.payload }));
    }
  }

  function offerFile(from, to, file, name, bytes) {
    const copy = new Uint8Array(bytes);
    return offerTransfer(from, to, file, {
      name: String(name), size: copy.length, id: null, read: async (position, length) => copy.slice(position, position + length),
    });
  }

  function offerTransfer(from, to, file, {
    name, size, id, read,
  }) {
    wire.push({
      kind: 'file', from, to, file, name, size, ...(id ? { id: new Uint8Array(id) } : {}),
    });
    transfers.set(`${to}:${from}:${file}`, {
      from, to, file, size, read, streamed: id !== null,
    });
    const target = live(to);
    if (target) {
      later(() => target.emitPeer('fileOffer', {
        ref: from, file, size, name, id: id ? new Uint8Array(id) : null,
      }));
    }
    return file;
  }

  function streamChunk(transfer, position, data) {
    if (!transfer.streamed) return data;
    wire.push({
      kind: 'chunk', from: transfer.from, to: transfer.to, file: transfer.file, position, length: data.length,
    });
    const { alterAt } = streamHooks;
    if (alterAt !== null && position + data.length > alterAt) {
      streamHooks.alterAt = null;
      const altered = new Uint8Array(data);
      altered[Math.max(0, alterAt - position)] ^= 0xff;
      return altered;
    }
    return data;
  }

  function flushMailbox(pub) {
    const node = nodes.get(pub);
    const conn = live(pub);
    if (!node || !conn || !conn.reconciled || !conn.online || node.mailbox.length === 0) return;
    for (const item of node.mailbox.splice(0)) arrive(pub, item);
  }

  function deliver(to, item) {
    wire.push({ to, ...item });
    if (item.kind === 'text' && losses.get(to) === 'messages') return;
    const conn = live(to);
    if (conn && conn.reconciled && conn.online) arrive(to, item);
    else if (storeAndForward) nodeOf(to).mailbox.push(item);
  }

  class FakeConnection extends EventEmitter {
    #pub;
    #identity;
    #running = false;
    #stopped = false;
    #nextReceipt = 0;
    reach = new Set();
    reconciled = false;
    online = false;

    constructor({ identity, fresh, notices: asked }) {
      super();
      this.noticesAsked = asked === true;
      this.#identity = identity;
      this.#pub = publicIdOf(identity.secret);
      if (fresh) nodes.delete(this.#pub);
    }

    isLive() {
      return this.#running && !this.#stopped;
    }

    emitPeer(name, event) {
      if (this.isLive() && this.reconciled) this.emit(name, event);
    }

    #assertLive() {
      if (!this.isLive()) throw new Error('fake driver: not running');
    }

    #assertPeer(ref) {
      this.#assertLive();
      if (flaws.deliverUnknownRef) return;
      if (!nodeOf(this.#pub).friends.has(ref)) throw new Error('fake driver: unknown peer');
      if (!reachable(this.#pub, ref)) throw new Error('fake driver: peer not reachable');
    }

    noticeTaken = false;

    noticeWatcher(onActivity) {
      const watcher = {
        owner: this.#pub,
        entries: this.noticeTaken || !this.noticesAsked || !this.isLive() ? [] : [...nodeOf(this.#pub).friends],
        state: 'new',
        onActivity,
        start() { if (watcher.state === 'new') watcher.state = 'running'; },
        stop() { watcher.state = 'stopped'; watcher.entries = []; },
      };
      this.noticeTaken = true;
      noticeWatchers.push(watcher);
      return watcher;
    }

    async start() {
      if (this.#stopped) throw new Error('fake driver: a stopped connection cannot start again');
      if (flaws.fatalStart || flaws.closeFailedStart) {
        this.#stopped = true;
        throw Object.assign(new Error('fake driver: the start failed'), flaws.fatalStart
          ? { code: 'controllerNotStopped', fatal: true } : { code: 'closeFailed' });
      }
      const node = nodeOf(this.#pub);
      if (live(this.#pub)) throw new Error('fake driver: identity already running');
      node.conn = this;
      this.#running = true;
      this.online = true;
      later(() => { if (this.isLive()) this.emit('online', { online: true }); });
    }

    async reconcile(peers) {
      this.#assertLive();
      const node = nodeOf(this.#pub);
      const refs = new Set(peers.map((p) => p.ref).filter((ref) => typeof ref === 'string'));
      for (const ref of [...node.friends]) if (!refs.has(ref)) node.friends.delete(ref);
      if (!storeAndForward) for (const ref of refs) node.friends.add(ref);
      const ready = storeAndForward ? [...refs].filter((ref) => mutual(this.#pub, ref)) : [];
      for (const ref of ready) this.reach.add(ref);
      this.reconciled = true;
      for (const request of node.requests) {
        later(() => this.emitPeer('request', { request, view: { requester: request } }));
      }
      refreshReach();
      return { ready };
    }

    async address() {
      this.#assertLive();
      return `${prefix}:${this.#pub}`;
    }

    parseAddress(address) {
      const match = ADDRESS_RE.exec(String(address ?? '').trim());
      if (!match) throw new Error('That is not an address this network knows.');
      if (match[1] === this.#pub) throw new Error('That is your own address.');
      return { ref: match[1], address: match[0] };
    }

    async addById(address, { accepting = false } = {}) {
      this.#assertLive();
      const { ref, address: clean } = this.parseAddress(address);
      nodeOf(this.#pub).friends.add(ref);
      if (accepting) {
        nodeOf(this.#pub).requests.delete(ref);
      } else if (!mutual(this.#pub, ref)) {
        const target = nodeOf(ref);
        const isNew = !target.requests.has(this.#pub);
        target.requests.add(this.#pub);
        const conn = live(ref);
        if (isNew && conn) later(() => conn.emitPeer('request', { request: this.#pub, view: { requester: this.#pub } }));
      }
      refreshReach();
      return { ref, fields: { [REF]: ref, [PENDING]: accepting ? null : clean, [ADDRESS]: clean } };
    }

    normalizeRequest(input) {
      const clean = String(input ?? '').trim().toLowerCase();
      if (!/^[0-9a-f]{32}$/.test(clean)) throw new Error('That is not a request this network knows.');
      return clean;
    }

    async acceptRequest(request) {
      this.#assertLive();
      const node = nodeOf(this.#pub);
      if (!node.requests.has(request)) throw new Error('No such pending request.');
      node.requests.delete(request);
      node.friends.add(request);
      refreshReach();
      return { ref: request, fields: { [REF]: request, [PENDING]: null } };
    }

    async declineRequest(request) {
      this.#assertLive();
      nodeOf(this.#pub).requests.delete(request);
    }

    async createInvitation() {
      if (!invite) throw new Error('fake driver: no invitation links');
      this.#assertLive();
      const token = hex(randomBytes(16));
      invitations.set(token, this.#pub);
      return { pending: token, link: `${prefix}-invite:${token}`, fields: { [REF]: null, [PENDING]: token } };
    }

    async connect(link) {
      if (!invite) throw new Error('fake driver: no invitation links');
      this.#assertLive();
      const match = INVITATION_RE.exec(String(link ?? '').trim());
      const owner = match ? invitations.get(match[1]) : undefined;
      if (!owner) throw new Error('unknown or expired link');
      if (owner === this.#pub) throw new Error('That is your own link.');
      invitations.delete(match[1]);
      const mine = hex(randomBytes(16));
      nodeOf(this.#pub).friends.add(owner);
      nodeOf(owner).friends.add(this.#pub);
      const ownerConn = live(owner);
      const fields = (ref) => ({ [REF]: ref, [PENDING]: null });
      later(() => this.emitPeer('linked', { pending: mine, ref: owner, fields: fields(owner) }));
      if (ownerConn) later(() => ownerConn.emitPeer('linked', { pending: match[1], ref: this.#pub, fields: fields(this.#pub) }));
      later(() => refreshReach());
      return { pending: mine, fields: { [REF]: null, [PENDING]: mine } };
    }

    async remove(ref) {
      this.#assertLive();
      nodeOf(this.#pub).friends.delete(ref);
      this.reach.delete(ref);
      refreshReach();
    }

    async sendText(ref, text) {
      this.#assertPeer(ref);
      if (refusing.has(this.#pub)) throw new Error('fake driver: send refused');
      if (typeof text !== 'string' || text.length === 0) throw new Error('fake driver: nothing to send');
      if (!flaws.ignoreMaxTextBytes && utf8Length(text) > capabilities.maxTextBytes) throw new Error('fake driver: text too long');
      this.#nextReceipt += 1;
      const receiptId = this.#nextReceipt;
      if (nodes.has(ref)) {
        deliver(ref, {
          kind: 'text', from: this.#pub, text, receiptId,
        });
      }
      return { receiptId };
    }

    async sendHandshake(ref, items) {
      this.#assertPeer(ref);
      for (const item of items) {
        const isRecord = item instanceof Uint8Array;
        if (isRecord !== (capabilities.handshake === 'records')) throw new Error('fake driver: wrong handshake carrier');
        deliver(ref, { kind: 'handshake', from: this.#pub, payload: isRecord ? new Uint8Array(item) : item });
      }
    }

    async fileSend(ref, name, bytes) {
      if (capabilities.media !== 'file') throw new Error('fake driver: no file transfer');
      this.#assertPeer(ref);
      if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > FAKE_MAX_FILE_BYTES) throw new Error('fake driver: bad file');
      return offerFile(this.#pub, ref, nextFileNumber(this.#pub, ref), name, bytes);
    }

    async fileSendStream(ref, { id, size, read } = {}) {
      if (!capabilities.fileStream) throw new Error('fake driver: no streamed file transfer');
      this.#assertPeer(ref);
      if (!(id instanceof Uint8Array) || id.length !== FILE_STREAM_ID_BYTES) throw new Error('fake driver: bad file id');
      if (!Number.isSafeInteger(size) || size < 1 || size > capabilities.fileStream.maxFileBytes) throw new Error('fake driver: bad file size');
      if (typeof read !== 'function') throw new Error('fake driver: no read');
      return offerTransfer(this.#pub, ref, nextFileNumber(this.#pub, ref), {
        name: '', size, id, read,
      });
    }

    async fileControl(ref, file, control, { position: from = 0 } = {}) {
      if (capabilities.media !== 'file') throw new Error('fake driver: no file transfer');
      this.#assertLive();
      const key = `${this.#pub}:${ref}:${file}`;
      const transfer = transfers.get(key);
      const sending = `${ref}:${this.#pub}:${file}`;
      if (!transfer && control === 'cancel' && transfers.get(sending)?.from === this.#pub) {
        transfers.delete(sending);
        later(() => live(ref)?.emitPeer('fileCancel', { ref: this.#pub, file, reason: 'peer' }));
        return;
      }
      if (!transfer) return;
      if (control === 'cancel') {
        transfers.delete(key);
        later(() => live(ref)?.emitPeer('fileCancel', { ref: this.#pub, file, reason: 'peer' }));
        return;
      }
      if (control !== 'resume') throw new Error('fake driver: resume or cancel');
      if (!Number.isSafeInteger(from) || from < 0 || from > transfer.size) throw new Error('fake driver: bad resume position');
      if (transfer.resumed) return;
      transfer.resumed = true;
      if (transfer.streamed) {
        wire.push({
          kind: 'resume', from: transfer.from, to: transfer.to, file, position: from,
        });
      }
      const gone = () => !live(ref)?.online || !reachable(this.#pub, ref);
      const step = (position) => later(() => {
        if (transfers.get(key) !== transfer) return;
        if (gone()) {
          transfers.delete(key);
          if (storeAndForward) this.emitPeer('fileCancel', { ref, file, reason: 'gone' });
          return;
        }
        if (position < transfer.size) {
          if (transfer.streamed && streamHooks.pauseAt !== null && position >= streamHooks.pauseAt) {
            streamHooks.pauseAt = null;
            transfers.delete(key);
            return;
          }
          if (transfer.streamed) streamHooks.beforeChunk?.(position);
          pending += 1;
          const length = Math.min(FAKE_FILE_CHUNK_BYTES, transfer.size - position);
          Promise.resolve().then(() => transfer.read(position, length)).then((bytes) => {
            if (transfers.get(key) !== transfer || gone()) return;
            if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new Error('fake driver: short read');
            const data = streamChunk(transfer, position, new Uint8Array(bytes));
            this.emitPeer('fileChunk', {
              ref, file, position, data,
            });
            step(position + data.length);
          }).catch(() => {
            transfers.delete(key);
            this.emitPeer('fileCancel', { ref, file, reason: 'read' });
          }).finally(() => { pending -= 1; });
          return;
        }
        transfers.delete(key);
        this.emitPeer('fileDone', { ref, file });
        live(ref)?.emitPeer('fileDone', { ref: this.#pub, file });
      });
      step(from);
    }

    snapshot() {
      return storeAndForward ? null : { secret: new Uint8Array(this.#identity.secret) };
    }

    async stop() {
      if (this.#stopped) return;
      this.#stopped = true;
      network.stops += 1;
      this.#running = false;
      this.online = false;
      const node = nodes.get(this.#pub);
      if (node?.conn === this) node.conn = null;
      this.reach.clear();
      refreshReach();
      this.removeAllListeners();
      if (flaws.fatalStop) throw Object.assign(new Error('fake driver: the stop was not confirmed'), { code: 'controllerNotStopped', fatal: true });
      if (flaws.closeFailedStop) throw Object.assign(new Error('fake driver: the close failed'), { code: 'closeFailed' });
    }
  }

  const driver = Object.freeze({
    id,
    recordBytes,
    recordType: `encrypted-${id}`,
    capabilities,
    mintIdentity: async () => ({ secret: new Uint8Array(randomBytes(SECRET_BYTES)), settings: {} }),
    encodeIdentity: ({ secret, settings = {} }) => ({ secret: Buffer.from(secret).toString('base64'), settings }),
    decodeIdentity(plain) {
      if (!plain || typeof plain !== 'object' || typeof plain.secret !== 'string') return null;
      const secret = new Uint8Array(Buffer.from(plain.secret, 'base64'));
      if (secret.length !== SECRET_BYTES) return null;
      return { secret, settings: plain.settings && typeof plain.settings === 'object' ? plain.settings : {} };
    },
    refOf: (contact) => (typeof contact?.[REF] === 'string' ? contact[REF] : null),
    pendingOf: (contact) => (typeof contact?.[PENDING] === 'string' ? contact[PENDING] : null),
    contactView: (contact) => ({ [REF]: contact?.[REF] ?? null }),
    shareableAddress: (contact) => (typeof contact?.[ADDRESS] === 'string' ? contact[ADDRESS] : null),
    open: (context) => new FakeConnection(context),
  });

  if (notices) {
    FakeConnection.prototype.takeNoticeWatcher = function takeNoticeWatcher(onActivity) {
      return this.noticeWatcher(onActivity);
    };
  }

  const network = {
    driver,
    noticeWatchers,
    notice(who) {
      const owner = network.pubOf(who);
      for (const watcher of noticeWatchers) {
        if (watcher.owner === owner && watcher.state === 'running' && watcher.entries.length > 0) watcher.onActivity();
      }
    },
    wire,
    acks: 0,
    stops: 0,
    settle,
    pubOf: (who) => (typeof who === 'string' ? who : publicIdOf(who.identity.secret)),
    inject(from, to, text) {
      const target = network.pubOf(to);
      const item = {
        kind: 'text', from: network.pubOf(from), text, receiptId: null,
      };
      const conn = live(target);
      if (conn && conn.reconciled && conn.online) arrive(target, item);
      else if (storeAndForward) nodeOf(target).mailbox.push(item);
    },
    injectFile(from, to, name, bytes) {
      injectedFiles += 1;
      return offerFile(network.pubOf(from), network.pubOf(to), injectedFiles, name, bytes);
    },
    injectStream(from, to, { id, bytes, size = bytes.length }) {
      injectedFiles += 1;
      const copy = new Uint8Array(bytes);
      return offerTransfer(network.pubOf(from), network.pubOf(to), injectedFiles, {
        name: '', size, id, read: async (position, length) => copy.slice(position, position + length),
      });
    },
    pauseStreamAt(position) {
      streamHooks.pauseAt = position;
    },
    alterStreamAt(position) {
      streamHooks.alterAt = position;
    },
    beforeStreamChunk(fn) {
      streamHooks.beforeChunk = typeof fn === 'function' ? fn : null;
    },
    lose(who, kind) {
      if (kind) losses.set(network.pubOf(who), kind);
      else losses.delete(network.pubOf(who));
    },
    refuse(who, on) {
      if (on) refusing.add(network.pubOf(who));
      else refusing.delete(network.pubOf(who));
    },
    crash(who) {
      const conn = live(network.pubOf(who));
      if (conn) later(() => conn.emit('error', new Error('fake driver: crashed')));
    },
    setOnline(who, online) {
      const conn = live(network.pubOf(who));
      if (!conn) return;
      conn.online = !!online;
      later(() => conn.emitPeer('online', { online: !!online }));
      refreshReach();
    },
  };
  return network;
}
