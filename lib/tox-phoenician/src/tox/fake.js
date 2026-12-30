import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { makeToxAddress, parseToxAddress, normalizePublicKey } from './address.js';
import { TOX_MAX_BUFFERED_FILE_BYTES, TOX_MAX_STREAM_FILE_BYTES, TOX_FILE_ID_BYTES } from './limits.js';
import { toHex, utf8Bytes, utf8Text } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/bytes.js';

const MAX_MESSAGE_BYTES = 1372;
const MAX_CUSTOM_PACKET_BYTES = 1373;
const MAX_REQUEST_MESSAGE_BYTES = 921;
const MAX_FILE_BYTES = TOX_MAX_BUFFERED_FILE_BYTES;
const MAX_FILENAME_BYTES = 255;
const FILE_CHUNK_BYTES = 1371;
const MAX_SENDING_FILES = 256;

function isLosslessId(id) {
  return id === 69 || (id >= 160 && id <= 191);
}

class FakeTox extends EventEmitter {
  #network;
  #publicKey;
  #nospam;
  #friends = new Map();
  #nextFriend = 0;
  #nextMessageId = 0;
  #running = false;
  #killed = false;

  constructor(network, { savedata } = {}) {
    super();
    this.#network = network;
    if (savedata && savedata.length > 0) {
      const state = JSON.parse(utf8Text(savedata));
      if (state.fake !== 1) throw new Error('fake tox: unrecognised savedata');
      this.#publicKey = state.publicKey;
      this.#nospam = state.nospam;
    } else {
      this.#publicKey = toHex(randomBytes(32)).toUpperCase();
      this.#nospam = toHex(randomBytes(4)).toUpperCase();
    }
  }

  #assertAlive() {
    if (this.#killed) throw new Error('tox instance was killed');
  }

  #friendKey(n) {
    const pk = this.#friends.get(n);
    if (pk === undefined) throw new Error(`friend ${n} not found`);
    return pk;
  }

  get running() { return this.#running && !this.#killed; }

  hasFriendKey(pk) { return this.friendByPublicKey(pk) !== null; }

  start() {
    this.#assertAlive();
    if (this.#running) return;
    this.#running = true;
    this.#network._join(this);
  }

  stop() {
    if (!this.#running) return;
    this.#running = false;
    this.#network._leave(this);
  }

  kill() {
    this.stop();
    this.#killed = true;
    this.removeAllListeners();
  }

  bootstrap(host, port, publicKey) {
    this.#assertAlive();
    this.bootstrapped.push({ kind: 'udp', host, port, publicKey: normalizePublicKey(publicKey) });
  }

  addTcpRelay(host, port, publicKey) {
    this.#assertAlive();
    this.bootstrapped.push({ kind: 'tcp', host, port, publicKey: normalizePublicKey(publicKey) });
  }

  bootstrapped = [];

  address() {
    return makeToxAddress(Buffer.from(this.#publicKey, 'hex'), Buffer.from(this.#nospam, 'hex'));
  }

  publicKey() { return this.#publicKey; }

  savedata() {
    this.#assertAlive();
    return utf8Bytes(JSON.stringify({ fake: 1, publicKey: this.#publicKey, nospam: this.#nospam }));
  }

  #addFriendKey(pk) {
    if (pk === this.#publicKey) throw new Error('cannot add yourself as a friend');
    if (this.hasFriendKey(pk)) throw new Error('already a friend');
    const n = this.#nextFriend;
    this.#nextFriend += 1;
    this.#friends.set(n, pk);
    return n;
  }

  friendAdd(address, message) {
    this.#assertAlive();
    const { publicKey } = parseToxAddress(address);
    const size = utf8Bytes(String(message ?? '')).length;
    if (size === 0) throw new Error('friend request message is empty');
    if (size > MAX_REQUEST_MESSAGE_BYTES) throw new Error('friend request message too long');
    const n = this.#addFriendKey(publicKey);
    this.#network._request(this.#publicKey, publicKey, message);
    this.#network._recompute();
    return n;
  }

  friendAddNorequest(publicKey) {
    this.#assertAlive();
    const n = this.#addFriendKey(normalizePublicKey(publicKey));
    this.#network._recompute();
    return n;
  }

  friendDelete(n) {
    this.#assertAlive();
    this.#friendKey(n);
    this.#friends.delete(n);
    this.#network._recompute();
  }

  friendList() { return [...this.#friends.keys()]; }

  friendPublicKey(n) { return this.#friendKey(n); }

  friendByPublicKey(pk) {
    const want = String(pk).toUpperCase();
    for (const [n, key] of this.#friends) if (key === want) return n;
    return null;
  }

  friendConnected(n) {
    return this.#network._connected(this.#publicKey, this.#friendKey(n));
  }

  #assertConnected(n) {
    if (!this.friendConnected(n)) throw new Error(`friend ${n} is not connected`);
  }

  sendMessage(n, text) {
    this.#assertAlive();
    const size = utf8Bytes(String(text)).length;
    if (size === 0) throw new Error('message is empty');
    if (size > MAX_MESSAGE_BYTES) throw new Error(`message too long (${size} > ${MAX_MESSAGE_BYTES} bytes)`);
    this.#assertConnected(n);
    this.#nextMessageId += 1;
    const id = this.#nextMessageId;
    this.#network._deliverMessage(this, this.#friendKey(n), String(text), id, n);
    return id;
  }

  sendLossless(n, bytes) {
    this.#assertAlive();
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new Error('packet is empty');
    if (!isLosslessId(bytes[0])) throw new Error(`invalid lossless packet id ${bytes[0]}`);
    if (bytes.length > MAX_CUSTOM_PACKET_BYTES) throw new Error('packet too long');
    this.#assertConnected(n);
    this.#network._deliverLossless(this.#publicKey, this.#friendKey(n), bytes.slice());
  }

  fileSend(n, name, bytes) {
    this.#assertAlive();
    if (!(bytes instanceof Uint8Array)) throw new TypeError('file must be a Uint8Array');
    if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES) throw new Error(`file size must be 1 to ${MAX_FILE_BYTES} bytes`);
    const nameBytes = utf8Bytes(String(name));
    if (nameBytes.length > MAX_FILENAME_BYTES) throw new Error('file name too long');
    this.#assertConnected(n);
    return this.#network._fileOffer(this, this.#friendKey(n), { name: utf8Text(nameBytes), data: bytes.slice() });
  }

  fileSendStream(n, { id, size, read } = {}) {
    this.#assertAlive();
    if (!(id instanceof Uint8Array) || id.length !== TOX_FILE_ID_BYTES) throw new TypeError(`file id must be ${TOX_FILE_ID_BYTES} bytes`);
    if (!Number.isSafeInteger(size) || size < 1 || size > TOX_MAX_STREAM_FILE_BYTES) {
      throw Object.assign(new Error(`file size must be 1 to ${TOX_MAX_STREAM_FILE_BYTES} bytes`), { code: 'FILE_SIZE' });
    }
    if (typeof read !== 'function') throw new TypeError('read must be a function');
    this.#assertConnected(n);
    return this.#network._fileOffer(this, this.#friendKey(n), { name: '', size, id: id.slice(), read });
  }

  fileControl(n, fileNumber, action) {
    this.#assertAlive();
    if (action !== 'resume' && action !== 'cancel') throw new TypeError("file control must be 'resume' or 'cancel'");
    this.#network._fileControl(this, this.#friendKey(n), fileNumber, action);
  }

  fileSeek(n, fileNumber, position) {
    this.#assertAlive();
    this.#network._fileSeek(this, this.#friendKey(n), fileNumber, position);
  }
}

export function createFakeNetwork() {
  const members = new Map();
  const offline = new Set();
  const connected = new Set();
  const requests = [];
  const wire = [];
  const losing = new Map();
  const files = new Set();
  let misplaceNextChunk = false;
  let pending = 0;

  function later(fn) {
    pending += 1;
    setImmediate(() => {
      pending -= 1;
      fn();
    });
  }

  function pairKey(a, b) {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  function reachable(pk) {
    return members.has(pk) && !offline.has(pk);
  }

  function recompute() {
    const now = new Set();
    for (const [pk, tox] of members) {
      if (!reachable(pk)) continue;
      for (const n of tox.friendList()) {
        const other = tox.friendPublicKey(n);
        const peer = members.get(other);
        if (reachable(other) && peer.hasFriendKey(pk)) now.add(pairKey(pk, other));
      }
    }
    const changes = [];
    for (const key of now) if (!connected.has(key)) changes.push([key, true]);
    for (const key of connected) if (!now.has(key)) changes.push([key, false]);
    for (const [key, isUp] of changes) {
      if (isUp) connected.add(key); else connected.delete(key);
      const [a, b] = key.split('|');
      if (!isUp) breakFiles(a, b);
      for (const [self, other] of [[a, b], [b, a]]) {
        const tox = members.get(self);
        const n = tox?.friendByPublicKey(other);
        if (tox && n !== null) later(() => tox.emit('friendConnection', n, isUp));
      }
    }
    flushRequests();
  }

  function flushRequests() {
    for (let i = requests.length - 1; i >= 0; i -= 1) {
      const { from, to, message } = requests[i];
      const target = members.get(to);
      if (!reachable(to) || !reachable(from) || !target) continue;
      requests.splice(i, 1);
      if (!target.hasFriendKey(from)) later(() => target.emit('friendRequest', from, message));
    }
  }

  function deliverTo(toPk, fromPk, event, ...args) {
    const target = members.get(toPk);
    const n = target?.friendByPublicKey(fromPk);
    if (target && n !== null) target.emit(event, n, ...args);
  }

  function emitFile(selfPk, otherPk, event, fileNumber, extra = {}) {
    const tox = members.get(selfPk);
    const friend = tox?.friendByPublicKey(otherPk);
    if (tox && friend !== null) tox.emit(event, { friend, fileNumber, ...extra });
  }

  function findFile(selfPk, otherPk, fileNumber) {
    for (const file of files) {
      if (file.from === selfPk && file.to === otherPk && file.fromNumber === fileNumber) return { file, outgoing: true };
      if (file.to === selfPk && file.from === otherPk && file.toNumber === fileNumber) return { file, outgoing: false };
    }
    throw new Error(`file ${fileNumber} not found`);
  }

  function endFile(file, reasonForSender, reasonForReceiver) {
    files.delete(file);
    if (reasonForSender) later(() => emitFile(file.from, file.to, 'file-cancel', file.fromNumber, { reason: reasonForSender }));
    if (reasonForReceiver) later(() => emitFile(file.to, file.from, 'file-cancel', file.toNumber, { reason: reasonForReceiver }));
  }

  function deliverChunk(file, sentAt, data) {
    const position = misplaceNextChunk ? sentAt + 1 : sentAt;
    misplaceNextChunk = false;
    file.sent = position + data.length;
    if (position !== file.expected) {
      endFile(file, 'peer', 'bad-position');
      return;
    }
    file.expected += data.length;
    emitFile(file.to, file.from, 'file-chunk', file.toNumber, { position, data });
    if (!files.has(file)) return;
    if (file.sent < file.size) {
      pumpFile(file);
      return;
    }
    files.delete(file);
    emitFile(file.to, file.from, 'file-done', file.toNumber);
    emitFile(file.from, file.to, 'file-done', file.fromNumber);
  }

  function readChunk(file, position, length) {
    pending += 1;
    Promise.resolve().then(() => file.read(position, length)).then((bytes) => {
      if (!files.has(file)) return;
      if (!(bytes instanceof Uint8Array) || bytes.length !== length) {
        endFile(file, 'read', 'peer');
        return;
      }
      deliverChunk(file, position, bytes.slice());
    }, () => {
      if (files.has(file)) endFile(file, 'read', 'peer');
    }).finally(() => { pending -= 1; });
  }

  function pumpFile(file) {
    later(() => {
      if (!files.has(file)) return;
      const position = file.sent;
      const length = Math.min(FILE_CHUNK_BYTES, file.size - position);
      if (file.read) readChunk(file, position, length);
      else deliverChunk(file, position, file.data.slice(position, position + length));
    });
  }

  function breakFiles(a, b) {
    for (const file of [...files]) {
      if ((file.from === a && file.to === b) || (file.from === b && file.to === a)) endFile(file, 'offline', 'offline');
    }
  }

  const network = {
    createTox: (options) => new FakeTox(network, options),

    setOnline(publicKey, online) {
      if (online) offline.delete(publicKey); else offline.add(publicKey);
      const tox = members.get(publicKey);
      if (tox) later(() => tox.emit('selfConnection', online));
      recompute();
    },

    inject(fromPk, toPk, text) {
      later(() => deliverTo(toPk, fromPk, 'friendMessage', text));
    },

    injectFile(fromPk, toPk, name, bytes) {
      return network._fileOffer(members.get(fromPk), toPk, { name, data: bytes.slice() });
    },

    injectStream(fromPk, toPk, { id, size, read }) {
      return network._fileOffer(members.get(fromPk), toPk, { name: '', size, id: id.slice(), read });
    },
    resume(publicKey, pausedMs) {
      const tox = members.get(publicKey);
      if (tox) later(() => tox.emit('resumed', pausedMs));
    },
    misplaceNextChunk() {
      misplaceNextChunk = true;
    },
    lose(publicKey, what) {
      if (what === 'messages' || what === 'receipts') losing.set(publicKey, what);
      else losing.delete(publicKey);
    },

    get wire() { return wire; },
    get pending() { return pending; },

    _join(tox) {
      members.set(tox.publicKey(), tox);
      later(() => tox.emit('selfConnection', !offline.has(tox.publicKey())));
      recompute();
    },
    _leave(tox) {
      const pk = tox.publicKey();
      members.delete(pk);
      // Like Tox: an undelivered request dies with the sender's instance.
      for (let i = requests.length - 1; i >= 0; i -= 1) if (requests[i].from === pk) requests.splice(i, 1);
      recompute();
    },
    _connected(a, b) {
      return connected.has(pairKey(a, b));
    },
    _request(from, to, message) {
      requests.push({ from, to, message });
    },
    _recompute: recompute,
    _deliverMessage(sender, toPk, text, id, senderFriendNumber) {
      const fromPk = sender.publicKey();
      wire.push({ kind: 'message', from: fromPk, to: toPk, data: text });
      const lost = losing.get(toPk);
      if (lost === 'messages') return;
      later(() => {
        deliverTo(toPk, fromPk, 'friendMessage', text);
        if (lost !== 'receipts') sender.emit('readReceipt', senderFriendNumber, id);
      });
    },
    _deliverLossless(fromPk, toPk, bytes) {
      wire.push({ kind: 'lossless', from: fromPk, to: toPk, data: bytes });
      later(() => {
        if (connected.has(pairKey(fromPk, toPk))) deliverTo(toPk, fromPk, 'lossless', bytes);
      });
    },
    _fileOffer(sender, toPk, {
      name, data = null, size = data.length, id = null, read = null,
    }) {
      const from = sender.publicKey();
      const used = new Set([...files].filter((f) => f.from === from && f.to === toPk).map((f) => f.fromNumber));
      let fromNumber = 0;
      while (used.has(fromNumber)) fromNumber += 1;
      if (fromNumber >= MAX_SENDING_FILES) throw new Error('too many file transfers');
      const toNumber = (fromNumber + 1) << 16;
      const file = {
        from, to: toPk, fromNumber, toNumber, name, data, size, id, read, sent: 0, expected: 0, accepted: false,
      };
      files.add(file);
      wire.push({ kind: 'file', from, to: toPk, data: name, size, ...(id ? { id: id.slice() } : {}) });
      const limit = read ? TOX_MAX_STREAM_FILE_BYTES : MAX_FILE_BYTES;
      later(() => {
        if (!files.has(file)) return;
        if (!Number.isSafeInteger(size) || size < 1 || size > limit) {
          endFile(file, 'peer', null);
          return;
        }
        emitFile(toPk, from, 'file-request', toNumber, { size, name, id: id ? id.slice() : null });
      });
      return fromNumber;
    },
    _fileControl(tox, otherPk, fileNumber, action) {
      const { file, outgoing } = findFile(tox.publicKey(), otherPk, fileNumber);
      if (action === 'cancel') {
        endFile(file, outgoing ? null : 'peer', outgoing ? 'peer' : null);
        return;
      }
      if (outgoing || file.accepted) throw new Error('file control denied');
      file.accepted = true;
      pumpFile(file);
    },
    _fileSeek(tox, otherPk, fileNumber, position) {
      const { file, outgoing } = findFile(tox.publicKey(), otherPk, fileNumber);
      if (outgoing || file.accepted || !Number.isSafeInteger(position) || position < 0 || position >= file.size) throw new Error('file seek denied');
      file.sent = position;
      file.expected = position;
    },
  };
  return network;
}
