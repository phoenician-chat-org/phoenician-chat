import {
  MIRROR_VERSION, MIRROR_REMOVED_MAX, encodeMirrorFrame, decodeMirrorFrame, sealManifestList, openManifestList, manifestDigest,
} from '../../lib/phoenician-core/js/core/mirror.js';
import { fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { STREAM_ID_BYTES, STORE_ID_BYTES, storeIdOfStream, streamIdOf } from './transfer.js';

export const OWN_DEVICES_MAX = 4;
export const MIRROR_WINDOW_MS = 120_000;
export const MIRROR_EARLY_ADDS_MAX = 1024;
const LIST_MARK = 0x01;

const MESSAGES = Object.freeze({
  WRONG_DIGITS: 'The digits do not match this device\'s safety number.',
  OWN_DEVICES_FULL: `At most ${OWN_DEVICES_MAX} devices can be paired.`,
  KEY_CHANGE_PENDING: 'This device sent a new key. Accept it or keep the old key first.',
  NOT_OWN_DEVICE: 'That contact is not one of your paired devices.',
  DEVICE_UNREACHABLE: 'That device is not reachable now.',
  EXCHANGE_OPEN: 'A sync is already open.',
  NO_CONTAINER: 'This profile has no store to sync.',
  SEND_OPEN: 'A file is already being sent.',
  SEND_CUT: 'The connection was cut before the file was sent.',
  NO_ANSWER: 'The device did not answer.',
  INTRODUCED: 'A contact added through a group cannot be paired. Add the device by its own link.',
  NO_CARRIER: 'The network that device is on does not carry files.',
  TOO_LARGE: 'This file is too large for that device.',
  WRONG_TYPE: 'That device takes only JPEG and PNG images.',
  CANNOT_RECEIVE: 'That device cannot take files from your devices.',
});

export function mirrorError(code) {
  return Object.assign(new Error(MESSAGES[code] ?? code), { code });
}

export function listStreamIdOf(listId) {
  const id = new Uint8Array(STREAM_ID_BYTES);
  id.set(Buffer.from(listId, 'hex'));
  id[STORE_ID_BYTES] = LIST_MARK;
  return id;
}

export function listIdOfStream(id) {
  if (!(id instanceof Uint8Array) || id.length !== STREAM_ID_BYTES || id[STORE_ID_BYTES] !== LIST_MARK) return null;
  if (id.subarray(STORE_ID_BYTES + 1).some((byte) => byte !== 0)) return null;
  return Buffer.from(id.subarray(0, STORE_ID_BYTES)).toString('hex');
}

export function withRemoved(removed, ids) {
  const out = [...(removed ?? [])];
  const known = new Set(out);
  for (const id of ids) {
    if (known.has(id)) continue;
    known.add(id);
    out.push(id);
  }
  return out.slice(Math.max(0, out.length - MIRROR_REMOVED_MAX));
}

const hexStream = (bytes) => Buffer.from(bytes).toString('hex');
const storeStreamHex = (id) => hexStream(streamIdOf(id));
const listStreamHex = (listId) => hexStream(listStreamIdOf(listId));
const decoded = (text) => {
  try {
    return decodeMirrorFrame(text);
  } catch {
    return null;
  }
};

export function createMirror(host) {
  let open = null;
  let last = null;
  const sources = new Map();
  const held = new Map();

  const changed = (contactId) => host.emit({ contactId });

  function view() {
    if (open) return { contactId: open.contactId, state: open.state };
    return last ? { ...last } : null;
  }

  function arm(w) {
    clearTimeout(w.timer);
    w.timer = setTimeout(() => host.later(() => stall(w)), MIRROR_WINDOW_MS);
    w.timer.unref?.();
  }

  function release(contactId, answer) {
    const hold = held.get(contactId);
    if (!hold) return;
    held.delete(contactId);
    clearTimeout(hold.timer);
    hold.resolve(answer);
  }

  function hold(contactId, stream, retry, otherwise) {
    if (held.has(contactId)) return otherwise;
    return new Promise((resolve) => {
      const timer = setTimeout(() => host.later(() => release(contactId, otherwise)), MIRROR_WINDOW_MS);
      timer.unref?.();
      held.set(contactId, {
        resolve, timer, retry, stream, otherwise,
      });
    });
  }

  function storeAnswer(frame, h) {
    return {
      h, key: fromBase64(frame.key), title: host.title(frame.title ?? ''), mime: frame.mime,
    };
  }

  function reconsider(contactId) {
    const waiting = held.get(contactId);
    if (!waiting) return;
    const answer = waiting.retry();
    if (answer !== undefined) release(contactId, answer);
  }

  async function dropTransfersFrom(contactId, { emptyRemoved = false } = {}) {
    const container = host.container();
    if (!container) return;
    const index = await container.index();
    const stays = index.transfers.filter((entry) => entry.from !== contactId);
    const clearsRemoved = emptyRemoved && (index.removed ?? []).length > 0;
    if (stays.length === index.transfers.length && !clearsRemoved) return;
    await container.saveIndex((doc) => ({
      ...doc,
      transfers: doc.transfers.filter((entry) => entry.from !== contactId),
      ...(clearsRemoved ? { removed: [] } : {}),
    }));
  }

  async function end(w, reason) {
    if (open !== w) return;
    open = null;
    clearTimeout(w.timer);
    last = { contactId: w.contactId, state: 'ended', ended: reason };
    release(w.contactId, 'silent');
    host.dropFrames(w.contactId);
    await host.transfers.cancelAll(w.contactId);
    changed(w.contactId);
  }

  async function stall(w) {
    if (open !== w) return;
    await end(w, w.heard ? 'stalled' : 'no-answer');
  }

  async function check(w) {
    if (open !== w || !w.listTaken || w.listSending || w.sendingFile || w.toSend.length > 0) return;
    if ([...w.awaited.values()].some((entry) => !entry.done)) return;
    await end(w, w.full ? 'full' : 'done');
  }

  async function sendManifest(w) {
    const container = host.container();
    const index = await container.index();
    const removed = index.removed ?? [];
    const gone = new Set(removed);
    const live = index.files.filter((file) => !gone.has(file.id)).map(({ id, h }) => ({ id, h }));
    const list = { live, removed };
    const digest = await manifestDigest(list);
    const { bytes, list: ref } = await sealManifestList(list);
    w.mine = { digest, live: new Map(live.map((entry) => [entry.id, entry.h])) };
    const taken = await host.queueFrame(w.contactId, encodeMirrorFrame({ k: 'manifest', digest, list: ref }));
    if (open !== w) return;
    if (!taken) {
      await end(w, 'cut');
      return;
    }
    w.listSending = listStreamHex(ref.id);
    try {
      await host.transfers.sendBytes(w.contactId, { id: listStreamIdOf(ref.id), bytes });
    } catch {
      w.listSending = null;
    } finally {
      bytes.fill(0);
    }
  }

  async function sendNext(w) {
    while (open === w && !w.sendingFile && w.toSend.length > 0) {
      const id = w.toSend.shift();
      const entry = (await host.container().index()).files.find((file) => file.id === id);
      if (!entry) continue;
      let text;
      try {
        text = encodeMirrorFrame({
          k: 'add', id, h: entry.h, n: entry.n, mime: entry.mime, key: entry.k, ...(entry.title ? { title: entry.title } : {}),
        });
      } catch {
        continue;
      }
      const taken = await host.queueFrame(w.contactId, text);
      if (open !== w) return;
      if (!taken) {
        await end(w, 'cut');
        return;
      }
      w.sendingFile = storeStreamHex(id);
      try {
        await host.transfers.send(w.contactId, id);
      } catch {
        w.sendingFile = null;
      }
    }
    await check(w);
  }

  function takeAdd(w, frame) {
    const awaited = w.awaited.get(frame.id);
    if (awaited && !awaited.add && !awaited.done && awaited.h === frame.h) awaited.add = frame;
  }

  async function apply(w, peer) {
    const container = host.container();
    const index = await container.index();
    const peerLive = new Map(peer.live.map((entry) => [entry.id, entry.h]));
    const peerRemoved = new Set(peer.removed);
    const removed = withRemoved(index.removed, peer.removed);
    const removedFrom = (doc) => withRemoved(doc.removed, peer.removed);
    const gone = new Set([...(index.removed ?? []), ...peer.removed]);
    const keepsFile = (file) => !gone.has(file.id);
    const keepsTransfer = (entry) => !gone.has(entry.id) && (entry.from !== w.contactId || peerLive.get(entry.id) === entry.h);
    const files = index.files.filter(keepsFile);
    const lostFiles = files.length !== index.files.length;
    const sameRemoved = removed.length === (index.removed ?? []).length && removed.every((id, i) => id === index.removed[i]);
    if (!sameRemoved || lostFiles || !index.transfers.every(keepsTransfer)) {
      await container.saveIndex((doc) => ({
        ...doc, files: doc.files.filter(keepsFile), transfers: doc.transfers.filter(keepsTransfer), removed: removedFrom(doc),
      }));
    }
    if (open !== w) return;
    const holding = new Set([...files.map((file) => file.id), ...index.quarantine.map((entry) => entry.id)]);
    const removedNow = new Set(removed);
    for (const [id, h] of peerLive) {
      if (!holding.has(id) && !removedNow.has(id)) w.awaited.set(id, { h, add: null, done: false });
    }
    const holdingNow = new Set(files.map((file) => file.id));
    w.toSend = [...w.mine.live.keys()].filter((id) => holdingNow.has(id) && !peerLive.has(id) && !peerRemoved.has(id));
    w.listTaken = true;
    for (const frame of w.early.values()) takeAdd(w, frame);
    w.early.clear();
    if (lostFiles) changed(w.contactId);
    reconsider(w.contactId);
    await sendNext(w);
  }

  async function windowFrame(w, frame) {
    w.heard = true;
    arm(w);
    if (w.state === 'waiting') {
      w.state = 'running';
      changed(w.contactId);
    }
    if (frame.k === 'hello') {
      if (frame.v !== MIRROR_VERSION) {
        await end(w, 'version');
        return;
      }
      if (!w.mine) await sendManifest(w);
      return;
    }
    if (frame.k === 'manifest') {
      if (w.peerManifest) return;
      w.peerManifest = frame;
      if (!w.mine) await sendManifest(w);
      if (open !== w) return;
      if (frame.digest === w.mine.digest) {
        w.equal = true;
        w.listTaken = true;
        await dropTransfersFrom(w.contactId);
      }
      reconsider(w.contactId);
      await check(w);
      return;
    }
    if (!w.listTaken) {
      if (w.peerManifest && w.early.size < MIRROR_EARLY_ADDS_MAX) w.early.set(frame.id, frame);
      return;
    }
    takeAdd(w, frame);
    reconsider(w.contactId);
  }

  async function sourceAdd(contactId, source, frame, expiring) {
    const answered = source.ok && !expiring && frame?.k === 'add' && source.arriving === null;
    let ok = answered;
    if (ok) {
      const container = host.container();
      const index = await container.index();
      const known = [...index.files, ...index.quarantine, ...index.transfers].some((entry) => entry.id === frame.id);
      const arriving = [...sources.values()].filter((other) => other !== source && (other.add?.ok || other.arriving !== null)).length;
      ok = !known && !(index.removed ?? []).includes(frame.id) && index.quarantine.length + arriving < host.quarantineMax
        && (await container.free()) >= frame.n;
    }
    source.add = { ok, frame };
    reconsider(contactId);
    if (!answered) return;
    const taken = await host.queueFrame(contactId, encodeMirrorFrame({
      k: 'answer', id: frame.id, code: 'ok', kind: 'vault',
    }), { orDrop: true });
    if (!taken && source.add?.frame === frame) source.add = null;
  }

  function sourceAnswer(source, id, size) {
    const add = source.add;
    source.add = null;
    if (!add?.ok || add.frame.id !== id || add.frame.n !== size) return null;
    source.arriving = storeStreamHex(id);
    return { ...storeAnswer(add.frame, add.frame.h), into: 'quarantine' };
  }

  function listAnswer(w, listId, size) {
    const ref = w.peerManifest.list;
    if (w.listOffered || listId !== ref.id || size !== ref.n) return 'silent';
    w.listOffered = true;
    if (w.equal) return null;
    return { h: ref.h, memory: true };
  }

  function fileAnswer(w, id, size) {
    const awaited = w.awaited.get(id);
    if (!awaited?.add || awaited.add.n !== size || awaited.taken) return 'silent';
    awaited.taken = true;
    return storeAnswer(awaited.add, awaited.h);
  }

  function windowAnswer(w, id, size) {
    const stream = hexStream(id);
    const listId = listIdOfStream(id);
    if (listId !== null) {
      if (w.peerManifest) return listAnswer(w, listId, size);
      return hold(w.contactId, stream, () => (open !== w ? 'silent' : w.peerManifest ? listAnswer(w, listId, size) : undefined), 'silent');
    }
    const storeId = storeIdOfStream(id);
    if (storeId === null) return 'silent';
    const decide = () => {
      if (open !== w) return 'silent';
      const awaited = w.awaited.get(storeId);
      if (awaited?.add) return fileAnswer(w, storeId, size);
      if (w.listTaken && !awaited) return 'silent';
      return undefined;
    };
    return decide() ?? hold(w.contactId, stream, decide, 'silent');
  }

  return {
    view,
    isOpen: () => open !== null,
    async press(contactId) {
      if (open) throw mirrorError('EXCHANGE_OPEN');
      const w = {
        contactId,
        state: 'waiting',
        heard: false,
        mine: null,
        peerManifest: null,
        equal: false,
        listTaken: false,
        listOffered: false,
        listSending: null,
        sendingFile: null,
        toSend: [],
        awaited: new Map(),
        early: new Map(),
        full: false,
        timer: null,
      };
      open = w;
      last = null;
      arm(w);
      changed(contactId);
      await host.queueFrame(contactId, encodeMirrorFrame({ k: 'hello', v: MIRROR_VERSION, role: 'vault' }));
      return view();
    },
    async frame(contactId, text, { expiring }) {
      const frame = decoded(text);
      if (frame?.k === 'hello' && frame.role === 'source') {
        sources.set(contactId, {
          ok: frame.v === MIRROR_VERSION && !expiring, add: null, arriving: sources.get(contactId)?.arriving ?? null,
        });
        return;
      }
      const source = sources.get(contactId);
      if (source) {
        if (frame === null || frame.k === 'add') await sourceAdd(contactId, source, frame, expiring);
        return;
      }
      const w = open?.contactId === contactId ? open : null;
      if (!w || frame === null || expiring) return;
      await windowFrame(w, frame);
    },
    accept(contactId, { id, size }) {
      const source = sources.get(contactId);
      if (source) {
        const storeId = storeIdOfStream(id);
        if (storeId === null) return null;
        if (source.add) return sourceAnswer(source, storeId, size);
        return hold(contactId, hexStream(id), () => (source.add ? sourceAnswer(source, storeId, size) : undefined), null);
      }
      const w = open?.contactId === contactId ? open : null;
      return w ? windowAnswer(w, id, size) : 'silent';
    },
    async listBytes({ contactId, id, bytes }) {
      const w = open?.contactId === contactId ? open : null;
      if (!w || !w.peerManifest || w.listTaken || listIdOfStream(id) !== w.peerManifest.list.id) return;
      const peer = await openManifestList({ bytes, list: w.peerManifest.list });
      if (await manifestDigest(peer) !== w.peerManifest.digest) return;
      await apply(w, peer);
    },
    moved({
      contactId, stream, direction, state,
    }) {
      const source = sources.get(contactId);
      if (direction === 'in' && state !== 'chunk' && source?.arriving === stream) source.arriving = null;
      const waiting = held.get(contactId);
      if (direction === 'in' && state === 'cut' && waiting?.stream === stream) release(contactId, waiting.otherwise);
      const w = open?.contactId === contactId ? open : null;
      if (!w) return;
      arm(w);
      if (state === 'chunk') return;
      if (direction === 'out') {
        if (stream === w.listSending) w.listSending = null;
        if (stream === w.sendingFile) w.sendingFile = null;
        host.later(() => sendNext(w));
        return;
      }
      const storeId = storeIdOfStream(new Uint8Array(Buffer.from(stream, 'hex')));
      const awaited = storeId === null ? null : w.awaited.get(storeId);
      if (awaited && !awaited.done) {
        awaited.done = true;
        if (state === 'full') w.full = true;
        if (state === 'stored') changed(contactId);
      }
      host.later(() => check(w));
    },
    async unreachable(contactId) {
      if (open?.contactId === contactId) await end(open, 'cut');
      release(contactId, sources.has(contactId) ? null : 'silent');
      if (sources.delete(contactId)) await dropTransfersFrom(contactId);
    },
    async cut(contactId, { lastDevice = false } = {}) {
      if (open?.contactId === contactId) await end(open, 'cut');
      else await host.transfers.cancelAll(contactId);
      release(contactId, null);
      sources.delete(contactId);
      await dropTransfersFrom(contactId, { emptyRemoved: lastDevice });
    },
    stop() {
      if (open) clearTimeout(open.timer);
      open = null;
      last = null;
      for (const contactId of [...held.keys()]) release(contactId, 'silent');
      sources.clear();
    },
  };
}
