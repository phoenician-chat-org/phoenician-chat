import { createHash } from 'node:crypto';
import { CONTAINER_PAYLOAD_BYTES } from '../../lib/phoenician-core/js/lib/container.js';
import { VaultError } from '../../lib/phoenician-core/js/lib/vault.js';
import { MIRROR_LIST_MAX_BYTES } from '../../lib/phoenician-core/js/core/mirror.js';

export const TRANSFER_SAVE_BYTES = 16 * 1024 * 1024;
export const STREAM_ID_BYTES = 32;
export const STORE_ID_BYTES = 16;
const STORE_ID_RE = /^[0-9a-f]{32}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

export function streamIdOf(storeId) {
  if (typeof storeId !== 'string' || !STORE_ID_RE.test(storeId)) throw new VaultError('NOT_AVAILABLE');
  const id = new Uint8Array(STREAM_ID_BYTES);
  id.set(Buffer.from(storeId, 'hex'));
  return id;
}

export function storeIdOfStream(id) {
  if (!(id instanceof Uint8Array) || id.length !== STREAM_ID_BYTES) return null;
  if (id.subarray(STORE_ID_BYTES).some((byte) => byte !== 0)) return null;
  return Buffer.from(id.subarray(0, STORE_ID_BYTES)).toString('hex');
}

const keyOf = (laneId, ref, file) => `${laneId}\u0000${ref}\u0000${file}`;
const blockLength = (n, at) => Math.min(CONTAINER_PAYLOAD_BYTES, n - at * CONTAINER_PAYLOAD_BYTES);
const hexOf = (bytes) => Buffer.from(bytes).toString('hex');
const isThenable = (value) => value !== null && typeof value === 'object' && typeof value.then === 'function';

function storeRule(rule) {
  if (!rule || typeof rule !== 'object' || typeof rule.h !== 'string' || !HASH_RE.test(rule.h) || !(rule.key instanceof Uint8Array)) return null;
  return rule;
}

const asksMemory = (rule) => rule !== null && typeof rule === 'object' && rule.memory === true;
const memoryRule = (rule, size) => asksMemory(rule) && typeof rule.h === 'string' && HASH_RE.test(rule.h) && size <= MIRROR_LIST_MAX_BYTES;

export function createStoreTransfers({
  session, accept = null, connectionOf, emit = () => {}, later = (fn) => { fn(); }, onBytes = null, onMove = () => {},
}) {
  const incoming = new Map();
  const outgoing = new Map();
  const silenced = new Map();
  const deciding = new Map();
  const ended = new Map();

  const cancelOffer = (connection, ref, file) => Promise.resolve()
    .then(() => connection.fileControl(ref, file, 'cancel'))
    .catch(() => {});

  function forget(key) {
    const state = incoming.get(key);
    incoming.delete(key);
    state?.key?.fill(0);
    state?.buffer.fill(0);
    return state;
  }

  async function keep(state) {
    if (state.memory) return;
    await session.container?.saveTransfer(state.id, state.got).catch(() => {});
  }

  function reportIn(state, outcome) {
    onMove({
      contactId: state.contactId, stream: state.stream, direction: 'in', state: outcome,
    });
    if (!state.memory) emit('storeTransfer', { contactId: state.contactId, id: state.id, direction: 'in', state: outcome });
  }

  function askRule(event, contact) {
    if (typeof accept !== 'function') return null;
    try {
      return accept({
        ref: event.ref, contactId: contact.id, id: new Uint8Array(event.id), size: event.size,
      }, contact);
    } catch {
      return null;
    }
  }

  async function takeIntoMemory({
    laneId, connection, contact, event, key,
  }, rule) {
    incoming.set(key, {
      laneId,
      ref: event.ref,
      file: event.file,
      connection,
      contactId: contact.id,
      stream: hexOf(event.id),
      id: null,
      memory: true,
      h: rule.h,
      n: event.size,
      position: 0,
      buffer: new Uint8Array(event.size),
    });
    try {
      await connection.fileControl(event.ref, event.file, 'resume', { position: 0 });
    } catch {
      forget(key);
    }
  }

  async function takeIntoStore({
    laneId, connection, contact, event, key,
  }, rule) {
    const { ref, file, size } = event;
    const id = storeIdOfStream(event.id);
    const busy = [...incoming.values()].some((state) => state.id === id);
    if (id === null || busy || !rule) {
      await cancelOffer(connection, ref, file);
      return;
    }
    let got;
    try {
      ({ got } = await session.container.beginTransfer({
        id, h: rule.h, n: size, from: contact.id,
      }));
    } catch (error) {
      onMove({
        contactId: contact.id, stream: hexOf(event.id), direction: 'in', state: error?.code === 'CONTAINER_FULL' ? 'full' : 'refused',
      });
      await cancelOffer(connection, ref, file);
      return;
    }
    incoming.set(key, {
      laneId,
      ref,
      file,
      connection,
      contactId: contact.id,
      stream: hexOf(event.id),
      id,
      n: size,
      got,
      saved: got,
      position: got,
      filled: 0,
      buffer: new Uint8Array(CONTAINER_PAYLOAD_BYTES),
      key: new Uint8Array(rule.key),
      title: typeof rule.title === 'string' ? rule.title : '',
      mime: typeof rule.mime === 'string' ? rule.mime : null,
      into: rule.into,
    });
    try {
      await connection.fileControl(ref, file, 'resume', { position: got });
    } catch {
      forget(key);
    }
  }

  async function decide(context, rule) {
    if (!session.container) {
      await cancelOffer(context.connection, context.event.ref, context.event.file);
      return;
    }
    if (rule === 'silent' || (asksMemory(rule) && !memoryRule(rule, context.event.size))) {
      silenced.set(context.key, { laneId: context.laneId, ref: context.event.ref, contactId: context.contact.id });
      return;
    }
    if (!context.valid) {
      await cancelOffer(context.connection, context.event.ref, context.event.file);
      return;
    }
    if (memoryRule(rule, context.event.size)) {
      await takeIntoMemory(context, rule);
      return;
    }
    await takeIntoStore(context, storeRule(rule));
  }

  async function offer({
    laneId, connection, capabilities, contact, event,
  }) {
    const { ref, file, size } = event;
    const maxFileBytes = capabilities.fileStream?.maxFileBytes ?? 0;
    if (!session.container || !(event.id instanceof Uint8Array)) {
      await cancelOffer(connection, ref, file);
      return;
    }
    const valid = event.id.length === STREAM_ID_BYTES && Number.isSafeInteger(size) && size >= 1 && size <= maxFileBytes;
    const context = {
      laneId, connection, contact, event, valid, key: keyOf(laneId, ref, file),
    };
    const answer = askRule(event, contact);
    if (!isThenable(answer)) {
      await decide(context, answer);
      return;
    }
    const waiting = {
      laneId, ref, contactId: contact.id, stream: hexOf(event.id),
    };
    deciding.set(context.key, waiting);
    Promise.resolve(answer).catch(() => null).then((rule) => later(async () => {
      if (deciding.get(context.key) !== waiting) return;
      deciding.delete(context.key);
      await decide(context, rule);
    }));
  }

  async function failIncoming(key) {
    const state = forget(key);
    if (!state) return;
    await cancelOffer(state.connection, state.ref, state.file);
    await keep(state);
    reportIn(state, 'cut');
  }

  const fitsAt = (state, { position, data }) => data instanceof Uint8Array && position === state.position
    && data.length > 0 && position + data.length <= state.n;

  async function chunk(laneId, event) {
    const key = keyOf(laneId, event.ref, event.file);
    const state = incoming.get(key);
    if (!fitsAt(state, event)) {
      await failIncoming(key);
      return;
    }
    const { data } = event;
    if (state.memory) {
      state.buffer.set(data, state.position);
    } else {
      for (let done = 0; done < data.length;) {
        const at = state.got / CONTAINER_PAYLOAD_BYTES;
        const length = blockLength(state.n, at);
        const take = Math.min(length - state.filled, data.length - done);
        state.buffer.set(data.subarray(done, done + take), state.filled);
        state.filled += take;
        done += take;
        if (state.filled === length) {
          await session.container.writeTransfer(state.id, at, state.buffer.subarray(0, length));
          state.got += length;
          state.filled = 0;
        }
      }
    }
    state.position += data.length;
    onMove({
      contactId: state.contactId, stream: state.stream, direction: 'in', state: 'chunk',
    });
    if (!state.memory && state.got - state.saved >= TRANSFER_SAVE_BYTES && state.got < state.n) {
      await session.container.saveTransfer(state.id, state.got);
      state.saved = state.got;
    }
  }

  async function doneMemory(key) {
    const state = incoming.get(key);
    incoming.delete(key);
    const whole = state.position === state.n && createHash('sha256').update(state.buffer).digest('hex') === state.h;
    if (whole && typeof onBytes === 'function') {
      await Promise.resolve().then(() => onBytes({
        ref: state.ref, contactId: state.contactId, id: new Uint8Array(Buffer.from(state.stream, 'hex')), bytes: state.buffer,
      })).catch(() => {});
    }
    state.buffer.fill(0);
    reportIn(state, whole ? 'stored' : 'failed');
  }

  async function doneIncoming(key) {
    if (incoming.get(key).memory) {
      await doneMemory(key);
      return;
    }
    const fileKey = new Uint8Array(incoming.get(key).key);
    const state = forget(key);
    if (state.got !== state.n) {
      fileKey.fill(0);
      await keep(state);
      reportIn(state, 'cut');
      return;
    }
    try {
      await session.container.finishTransfer(state.id, {
        key: fileKey, title: state.title, into: state.into, ...(state.mime === null ? {} : { mime: state.mime }),
      });
      reportIn(state, 'stored');
    } catch {
      reportIn(state, 'failed');
    } finally {
      fileKey.fill(0);
    }
  }

  async function settleOutgoing(key, state, from = outgoing) {
    const sent = from.get(key);
    from.delete(key);
    onMove({
      contactId: sent.contactId, stream: sent.stream, direction: 'out', state,
    });
    if (!sent.memory) emit('storeTransfer', { contactId: sent.contactId, id: sent.id, direction: 'out', state });
  }

  async function offerOut(contactId, {
    id, size, read, memory,
  }) {
    const {
      laneId, connection, ref, capabilities,
    } = await connectionOf(contactId);
    if (!capabilities.fileStream || size > capabilities.fileStream.maxFileBytes) throw new VaultError('NOT_AVAILABLE', 'This network does not stream files.');
    const stream = hexOf(id);
    const reading = (position, length) => {
      onMove({
        contactId, stream, direction: 'out', state: 'chunk',
      });
      return read(position, length);
    };
    const file = await connection.fileSendStream(ref, { id, size, read: reading });
    const key = keyOf(laneId, ref, file);
    if (outgoing.has(key)) {
      ended.set(key, outgoing.get(key));
      outgoing.delete(key);
    }
    outgoing.set(key, {
      laneId, ref, file, connection, contactId, stream, memory, id: memory ? null : storeIdOfStream(id),
    });
    return stream;
  }

  const forgetWhere = (map, match) => {
    for (const [key, value] of [...map]) if (match(value)) map.delete(key);
  };

  function forgetUndecided(match) {
    for (const [key, waiting] of [...deciding]) {
      if (!match(waiting)) continue;
      deciding.delete(key);
      onMove({
        contactId: waiting.contactId, stream: waiting.stream, direction: 'in', state: 'cut',
      });
    }
  }

  async function settleEnded(match, state) {
    for (const [key, sent] of [...ended]) if (match(sent)) await settleOutgoing(key, state, ended);
  }

  return {
    owns: (laneId, { ref, file }) => {
      const key = keyOf(laneId, ref, file);
      return incoming.has(key) || outgoing.has(key) || silenced.has(key) || deciding.has(key) || ended.has(key);
    },
    offer,
    async fileChunk(laneId, event) {
      const key = keyOf(laneId, event.ref, event.file);
      if (!incoming.has(key)) return;
      try {
        await chunk(laneId, event);
      } catch {
        await failIncoming(key);
      }
    },
    async fileDone(laneId, { ref, file }) {
      const key = keyOf(laneId, ref, file);
      if (ended.has(key)) await settleOutgoing(key, 'sent', ended);
      else if (incoming.has(key)) await doneIncoming(key);
      else if (outgoing.has(key)) await settleOutgoing(key, 'sent');
    },
    async fileCancel(laneId, { ref, file }) {
      const key = keyOf(laneId, ref, file);
      if (ended.has(key)) {
        await settleOutgoing(key, 'cancelled', ended);
        return;
      }
      silenced.delete(key);
      forgetUndecided((waiting) => waiting === deciding.get(key));
      if (incoming.has(key)) {
        const state = forget(key);
        await keep(state);
        reportIn(state, 'cut');
      } else if (outgoing.has(key)) {
        await settleOutgoing(key, 'cancelled');
      }
    },
    async unreachable(laneId, ref = null) {
      const onRef = (value) => value.laneId === laneId && (ref === null || value.ref === ref);
      forgetWhere(silenced, onRef);
      forgetUndecided(onRef);
      await settleEnded(onRef, 'cut');
      for (const [key, state] of [...incoming]) {
        if (!onRef(state)) continue;
        forget(key);
        await keep(state);
        reportIn(state, 'cut');
      }
      for (const [key, sent] of [...outgoing]) {
        if (onRef(sent)) await settleOutgoing(key, 'cut');
      }
    },
    async send(contactId, id) {
      const container = session.container;
      if (!container) throw new VaultError('NOT_AVAILABLE', 'The store is not open.');
      const entry = (await container.index()).files.find((f) => f.id === id);
      if (!entry) throw new VaultError('NOT_AVAILABLE');
      await offerOut(contactId, {
        id: streamIdOf(entry.id),
        size: entry.n,
        read: (position, length) => container.body(entry.id, { from: position, to: position + length }),
        memory: false,
      });
      return { id: entry.id };
    },
    async sendBytes(contactId, { id, bytes } = {}) {
      if (!(id instanceof Uint8Array) || id.length !== STREAM_ID_BYTES) throw new VaultError('NOT_AVAILABLE');
      if (!(bytes instanceof Uint8Array) || bytes.length < 1) throw new VaultError('NOT_AVAILABLE');
      const copy = new Uint8Array(bytes);
      const stream = await offerOut(contactId, {
        id,
        size: copy.length,
        read: async (position, length) => copy.slice(position, position + length),
        memory: true,
      });
      return { id: stream };
    },
    async cancelAll(contactId) {
      const ofContact = (value) => value.contactId === contactId;
      forgetWhere(silenced, ofContact);
      forgetUndecided(ofContact);
      await settleEnded(ofContact, 'cancelled');
      for (const [key, state] of [...incoming]) {
        if (!ofContact(state)) continue;
        forget(key);
        await cancelOffer(state.connection, state.ref, state.file);
        await keep(state);
        reportIn(state, 'cut');
      }
      for (const [key, sent] of [...outgoing]) {
        if (!ofContact(sent)) continue;
        await cancelOffer(sent.connection, sent.ref, sent.file);
        await settleOutgoing(key, 'cancelled');
      }
    },
    pending() {
      return [
        ...[...incoming.values()].filter((state) => !state.memory).map(({
          contactId, id, n, got,
        }) => ({
          contactId, id, direction: 'in', bytes: n, got,
        })),
        ...[...outgoing.values()].filter((sent) => !sent.memory).map(({ contactId, id }) => ({ contactId, id, direction: 'out' })),
      ];
    },
    async stop() {
      for (const [key, state] of [...incoming]) {
        forget(key);
        await keep(state);
      }
      outgoing.clear();
      silenced.clear();
      deciding.clear();
      ended.clear();
    },
  };
}
