import {
  MEDIA_MAX_BYTES, MEDIA_TEXT_MAX_BYTES, MEDIA_TEXT_PIECE_BYTES, MEDIA_TEXT_PIECE_BYTES_FOR, MEDIA_FRAME_PREFIX, MediaError, newMediaId, readImageHeader, sealMedia, openMedia,
  encodeAnnounce, decodeAnnounce, encodeFetch, decodeFetch, encodePiece, decodePiece, decodeExport, decodeExportRequest, splitIntoPieces,
  createPieceCollector, mediaFrameKind, generateMediaKey, MEDIA_MAX_PENDING_PER_PEER,
} from '../../lib/phoenician-core/js/core/media.js';
import { MESSAGE_OVERHEAD_BYTES } from '../../lib/phoenician-core/js/lib/crypto.js';
import { bucketLength, paddingStep } from '../../lib/phoenician-core/js/lib/envelope.js';

export const MAX_HELD_PER_CONTACT = 8;
export const MAX_HELD_BYTES = 32 * 1024 * 1024;
export const MAX_SERVES = 3;
export const MAX_PENDING_ANNOUNCEMENTS = 16;
export const MAX_SEEN_IMAGE_FRAMES = 512;

const SEALED_FRAMING_BYTES = 6;

export const isMediaFrameText = (text) => typeof text === 'string' && text.startsWith(`${MEDIA_FRAME_PREFIX}{`);

export function imageMaxBytes({ id, capabilities }) {
  if (!capabilities?.images) return null;
  const caps = capabilities.media === 'file' ? MEDIA_MAX_BYTES : capabilities.media === 'pieces' ? MEDIA_TEXT_MAX_BYTES : {};
  return Object.hasOwn(caps, id) ? caps[id] : null;
}

export function textPieceBytes(id) {
  return Object.hasOwn(MEDIA_TEXT_PIECE_BYTES_FOR, id) ? MEDIA_TEXT_PIECE_BYTES_FOR[id] : MEDIA_TEXT_PIECE_BYTES;
}

export function largestImageMaxBytes(drivers) {
  const caps = drivers.map(imageMaxBytes).filter((n) => n !== null);
  return caps.length > 0 ? Math.max(...caps) : null;
}

export function sealedSizeRange(imageBytes) {
  const bucket = bucketLength(SEALED_FRAMING_BYTES + imageBytes);
  return { min: MESSAGE_OVERHEAD_BYTES + bucket, max: MESSAGE_OVERHEAD_BYTES + bucket + paddingStep(bucket) - 1 };
}

const keyOf = (contactId, part) => `${contactId}\n${part}`;

export const NO_KEEP = Object.freeze({
  announced: async () => {},
  received: async () => {},
  blob: async () => null,
});

async function kept(warn, hook, contactId) {
  try {
    await hook();
  } catch (error) {
    warn({ code: 'IMAGE_NOT_KEPT', contactId, message: error.message });
  }
}

function createSeenFrames() {
  const seen = new Map();
  return {
    isReplay(contactId, cacheKey) {
      if (cacheKey === null || cacheKey === undefined) return false;
      let keys = seen.get(contactId);
      if (!keys) {
        keys = new Set();
        seen.set(contactId, keys);
      }
      if (keys.has(cacheKey)) return true;
      keys.add(cacheKey);
      if (keys.size > MAX_SEEN_IMAGE_FRAMES) keys.delete(keys.values().next().value);
      return false;
    },
    drop: (contactId) => seen.delete(contactId),
    clear: () => seen.clear(),
  };
}

function checkedBytes(bytes, maxBytes) {
  if (!(bytes instanceof Uint8Array)) throw new MediaError('NOT_BYTES');
  if (bytes.length < 1 || bytes.length > maxBytes) throw new MediaError('TOO_LARGE');
  return readImageHeader(bytes);
}

const NO_HOOK = async () => {};
const NO_DIVERT = () => null;

export function createMediaSession({
  emit, warn, connection, maxBytes, keep = NO_KEEP, onExport = NO_HOOK, onExportRequest = NO_HOOK, divert = NO_DIVERT,
}) {
  const held = new Map();
  let heldBytes = 0;
  const announced = new Map();
  const incomingFiles = new Map();
  const outgoingFiles = new Map();
  const keptServes = new Map();
  const seen = createSeenFrames();

  function cancelFile(ref, file) {
    Promise.resolve().then(() => connection().fileControl(ref, file, 'cancel')).catch(() => {});
  }

  function release(key) {
    const entry = held.get(key);
    if (!entry) return;
    held.delete(key);
    heldBytes -= entry.blob.length;
  }

  function evictHeld(contactId) {
    const mine = [...held].filter(([, e]) => e.contactId === contactId);
    for (const [key] of mine.slice(0, Math.max(0, mine.length - MAX_HELD_PER_CONTACT))) release(key);
    for (const key of held.keys()) {
      if (heldBytes <= MAX_HELD_BYTES) break;
      release(key);
    }
  }

  async function prepare(bytes, { id = newMediaId() } = {}) {
    const { mime, width, height } = checkedBytes(bytes, maxBytes);
    const k = generateMediaKey();
    try {
      return {
        id,
        blob: await sealMedia(k, { mime, bytes }),
        announce: encodeAnnounce({
          id, mime, bytes: bytes.length, w: width, h: height, k,
        }),
      };
    } finally {
      k.fill(0);
    }
  }

  function hold(contactId, { id, blob }) {
    held.set(keyOf(contactId, id), {
      contactId, id, blob, served: 0,
    });
    heldBytes += blob.length;
    evictHeld(contactId);
  }

  function unhold(contactId, id) {
    release(keyOf(contactId, id));
    for (const [key, out] of outgoingFiles) {
      if (out.id !== id || !key.startsWith(keyOf(contactId, ''))) continue;
      cancelFile(out.ref, Number(key.slice(contactId.length + 1)));
      outgoingFiles.delete(key);
    }
  }

  function stopReceiving(entry) {
    if (entry.file === null) return;
    incomingFiles.delete(keyOf(entry.contactId, entry.file));
    entry.file = null;
    entry.buffer = null;
    entry.at = 0;
  }

  function forget(entry, reason) {
    if (entry.file !== null) cancelFile(entry.ref, entry.file);
    stopReceiving(entry);
    announced.get(entry.contactId)?.delete(entry.id);
    if (!reason) return;
    if (entry.sink) entry.sink.failed(reason);
    else emit('imageFailed', { contactId: entry.contactId, id: entry.id, reason });
  }

  function interrupted(entry) {
    stopReceiving(entry);
    if (entry.sink) {
      forget(entry, 'interrupted');
      return;
    }
    entry.state = 'announced';
    emit('imageFailed', { contactId: entry.contactId, id: entry.id, reason: 'interrupted' });
  }

  async function onAnnounce(contactId, frame, { x, expiring, message }) {
    const sink = divert(contactId, frame.id, { expiring: !!expiring });
    if (sink?.ignored) return;
    if (frame.bytes > maxBytes) {
      warn({ code: 'OVERSIZE_IMAGE', contactId });
      sink?.failed('invalid');
      return;
    }
    let mine = announced.get(contactId);
    if (!mine) {
      mine = new Map();
      announced.set(contactId, mine);
    }
    if (mine.has(frame.id)) {
      sink?.failed('invalid');
      return;
    }
    mine.set(frame.id, {
      contactId, ...frame, state: 'announced', ref: null, file: null, buffer: null, at: 0, sink,
    });
    if (mine.size > MAX_PENDING_ANNOUNCEMENTS) forget(mine.values().next().value, 'dropped');
    if (sink) return;
    emit('imageAnnounced', {
      contactId, id: frame.id, mime: frame.mime, bytes: frame.bytes, w: frame.w, h: frame.h, expiring: !!expiring,
    });
    await kept(warn, () => keep.announced({
      contactId, frame, x, message,
    }), contactId);
  }

  function restore(contactId, frame) {
    let mine = announced.get(contactId);
    if (!mine) {
      mine = new Map();
      announced.set(contactId, mine);
    }
    if (mine.has(frame.id)) return;
    mine.set(frame.id, {
      contactId, ...frame, state: 'announced', ref: null, file: null, buffer: null, at: 0, sink: null,
    });
    if (mine.size > MAX_PENDING_ANNOUNCEMENTS) forget(mine.values().next().value, null);
  }

  async function keptBlob(contactId, id) {
    try {
      return await keep.blob(contactId, id);
    } catch {
      return null;
    }
  }

  async function servable(contactId, id) {
    const key = keyOf(contactId, id);
    const entry = held.get(key);
    if (entry) return entry.served < MAX_SERVES ? entry : null;
    const served = keptServes.get(key) ?? 0;
    if (served >= MAX_SERVES) return null;
    const blob = await keptBlob(contactId, id);
    if (!blob) return null;
    return {
      blob,
      get served() { return keptServes.get(key) ?? 0; },
      set served(n) { keptServes.set(key, n); },
    };
  }

  async function serve(contactId, ref, { id }) {
    const entry = await servable(contactId, id);
    if (!entry) {
      warn({ code: 'IMAGE_FETCH_REFUSED', contactId });
      return;
    }
    let file;
    try {
      file = await connection().fileSend(ref, id, entry.blob);
    } catch {
      return;
    }
    entry.served += 1;
    outgoingFiles.set(keyOf(contactId, file), { id, size: entry.blob.length, ref });
  }

  async function receive(contact, ref, text, cacheKey, announceOf = {}) {
    if (seen.isReplay(contact.id, cacheKey)) return;
    let kind;
    try {
      kind = mediaFrameKind(text);
    } catch {
      warn({ code: 'BAD_IMAGE_FRAME', contactId: contact.id });
      return;
    }
    if (kind === 'announce') await onAnnounce(contact.id, decodeAnnounce(text), announceOf);
    else if (kind === 'fetch') await serve(contact.id, ref, decodeFetch(text));
    else if (kind === 'export') await onExport(contact.id, decodeExport(text));
    else if (kind === 'request') await onExportRequest(contact.id, decodeExportRequest(text));
    else warn({ code: 'IMAGE_PIECE', contactId: contact.id });
  }

  function fetchFrame(contactId, id) {
    const entry = announced.get(contactId)?.get(id);
    if (!entry) {
      emit('imageFailed', { contactId, id, reason: 'not-available' });
      throw new MediaError('NOT_AVAILABLE');
    }
    if (entry.state === 'receiving') throw new MediaError('NOT_READY');
    return encodeFetch({ id });
  }

  function requested(contactId, id) {
    const entry = announced.get(contactId)?.get(id);
    if (entry) entry.state = 'requested';
  }

  async function fileOffer(contact, {
    ref, file, size, name,
  }) {
    const entry = announced.get(contact.id)?.get(name);
    if (!entry || entry.state !== 'requested') {
      cancelFile(ref, file);
      warn({ code: 'UNSOLICITED_FILE', contactId: contact.id });
      return;
    }
    const { min, max } = sealedSizeRange(entry.bytes);
    if (!Number.isSafeInteger(size) || size < min || size > max) {
      cancelFile(ref, file);
      warn({ code: 'IMAGE_FILE_SIZE', contactId: contact.id });
      forget(entry, 'mismatch');
      return;
    }
    Object.assign(entry, {
      state: 'receiving', ref, file, buffer: new Uint8Array(size), at: 0,
    });
    incomingFiles.set(keyOf(contact.id, file), entry);
    await connection().fileControl(ref, file, 'resume');
  }

  function fileChunk(contact, { file, position, data }) {
    const entry = incomingFiles.get(keyOf(contact.id, file));
    if (!entry) return;
    if (position !== entry.at || !(data instanceof Uint8Array) || entry.at + data.length > entry.buffer.length) {
      warn({ code: 'IMAGE_TRUNCATED', contactId: contact.id });
      forget(entry, 'mismatch');
      return;
    }
    entry.buffer.set(data, entry.at);
    entry.at += data.length;
    if (entry.sink) {
      entry.sink.progress();
      return;
    }
    emit('imageProgress', {
      contactId: contact.id, id: entry.id, received: entry.at, total: entry.buffer.length,
    });
  }

  async function fileDone(contact, { file }) {
    const key = keyOf(contact.id, file);
    const out = outgoingFiles.get(key);
    if (out) {
      outgoingFiles.delete(key);
      emit('imageProgress', {
        contactId: contact.id, id: out.id, sent: out.size, total: out.size,
      });
    }
    const entry = incomingFiles.get(key);
    if (!entry) return;
    const { buffer, at } = entry;
    if (at !== buffer.length) {
      warn({ code: 'IMAGE_TRUNCATED', contactId: contact.id });
      interrupted(entry);
      return;
    }
    stopReceiving(entry);
    let image;
    try {
      image = await openMedia(entry.k, buffer);
      readImageHeader(image.bytes, entry);
      if (image.mime !== entry.mime) throw new MediaError('MISMATCH');
    } catch {
      warn({ code: 'BAD_IMAGE_FILE', contactId: contact.id });
      forget(entry, 'invalid');
      return;
    }
    forget(entry, null);
    if (entry.sink) {
      entry.sink.done({ mime: image.mime, bytes: image.bytes });
      return;
    }
    await kept(warn, () => keep.received({ contactId: contact.id, id: entry.id, blob: buffer }), contact.id);
    emit('imageData', {
      contactId: contact.id, id: entry.id, mime: image.mime, bytes: image.bytes,
    });
  }

  function fileCancel(contact, { file }) {
    const key = keyOf(contact.id, file);
    outgoingFiles.delete(key);
    const entry = incomingFiles.get(key);
    if (!entry) return;
    warn({ code: 'IMAGE_TRUNCATED', contactId: contact.id });
    interrupted(entry);
  }

  function dropOutgoingFiles(contactId, { cancel }) {
    for (const [key, out] of outgoingFiles) {
      if (!key.startsWith(`${contactId}\n`)) continue;
      if (cancel) cancelFile(out.ref, Number(key.slice(contactId.length + 1)));
      else refundServe(contactId, out.id);
      outgoingFiles.delete(key);
    }
  }

  function refundServe(contactId, id) {
    const key = keyOf(contactId, id);
    const entry = held.get(key);
    if (entry && entry.served > 0) entry.served -= 1;
    else if (!entry && keptServes.get(key) > 0) keptServes.set(key, keptServes.get(key) - 1);
  }

  function interrupt(contactId) {
    for (const entry of [...(announced.get(contactId)?.values() ?? [])]) {
      if (entry.state === 'receiving') interrupted(entry);
    }
    dropOutgoingFiles(contactId, { cancel: false });
  }

  function drop(contactId) {
    for (const entry of [...(announced.get(contactId)?.values() ?? [])]) forget(entry, null);
    announced.delete(contactId);
    dropOutgoingFiles(contactId, { cancel: true });
    for (const [key, entry] of held) if (entry.contactId === contactId) release(key);
    for (const key of keptServes.keys()) if (key.startsWith(`${contactId}\n`)) keptServes.delete(key);
    seen.drop(contactId);
  }

  function clear() {
    held.clear();
    heldBytes = 0;
    announced.clear();
    incomingFiles.clear();
    outgoingFiles.clear();
    keptServes.clear();
    seen.clear();
  }

  return {
    prepare, hold, unhold, restore, receive, fetchFrame, requested, fileOffer, fileChunk, fileDone, fileCancel, interrupt, drop, clear,
    get heldBytes() { return heldBytes; },
    heldIds: (contactId) => [...held.values()].filter((e) => e.contactId === contactId).map((e) => e.id),
  };
}

export function imageFrames(bytes, maxBytes, { id = newMediaId(), pieceBytes = MEDIA_TEXT_PIECE_BYTES } = {}) {
  const { mime, width, height } = checkedBytes(bytes, maxBytes);
  const pieces = splitIntoPieces(bytes, maxBytes, pieceBytes);
  return {
    id,
    announce: encodeAnnounce({
      id, mime, bytes: bytes.length, w: width, h: height, k: generateMediaKey(),
    }),
    pieces: pieces.map((data, i) => encodePiece({
      id, i, n: pieces.length, data,
    })),
  };
}

export function createImageInbox({
  now, emit, warn, maxBytes, pieceBytes = MEDIA_TEXT_PIECE_BYTES, keep = NO_KEEP, onExport = NO_HOOK, onExportRequest = NO_HOOK, divert = NO_DIVERT,
}) {
  const collector = createPieceCollector({ now, maxBytes, pieceBytes });
  const receiving = new Set();
  const sinks = new Map();
  const done = new Map();
  const seen = createSeenFrames();

  function holdDone(contactId, id, image) {
    done.set(keyOf(contactId, id), { contactId, id, image });
    const mine = [...done.values()].filter((d) => d.contactId === contactId);
    for (const old of mine.slice(0, Math.max(0, mine.length - MEDIA_MAX_PENDING_PER_PEER))) {
      done.delete(keyOf(old.contactId, old.id));
      fail(old.contactId, old.id, 'dropped');
    }
  }

  function fail(contactId, id, reason) {
    const key = keyOf(contactId, id);
    receiving.delete(key);
    const sink = sinks.get(key);
    sinks.delete(key);
    if (sink) sink.failed(reason);
    else emit('imageFailed', { contactId, id, reason });
  }

  function expire() {
    for (const { peer, id } of collector.expire()) fail(peer, id, 'timeout');
  }

  async function onAnnounce(contactId, frame, { x, expiring, message }) {
    const sink = divert(contactId, frame.id, { expiring: !!expiring });
    if (sink?.ignored) return;
    if (frame.bytes > maxBytes) {
      warn({ code: 'OVERSIZE_IMAGE', contactId });
      sink?.failed('invalid');
      return;
    }
    const { accepted, dropped } = collector.announce(contactId, frame);
    if (dropped) fail(contactId, dropped, 'dropped');
    if (!accepted) {
      sink?.failed('invalid');
      return;
    }
    if (sink) {
      sinks.set(keyOf(contactId, frame.id), sink);
      return;
    }
    receiving.add(keyOf(contactId, frame.id));
    emit('imageAnnounced', {
      contactId, id: frame.id, mime: frame.mime, bytes: frame.bytes, w: frame.w, h: frame.h, expiring: !!expiring,
    });
    await kept(warn, () => keep.announced({
      contactId, frame, x, message,
    }), contactId);
  }

  async function onPiece(contactId, frame) {
    const key = keyOf(contactId, frame.id);
    const sink = sinks.get(key);
    const { status, received, total } = collector.add(contactId, frame);
    if (status === 'invalid') fail(contactId, frame.id, 'mismatch');
    else if (sink && status === 'partial') sink.progress();
    else if (!sink && (status === 'partial' || status === 'complete')) {
      emit('imageProgress', {
        contactId, id: frame.id, received, total,
      });
    }
    if (status !== 'complete') return;
    const taken = collector.take(contactId, frame.id);
    if (!taken) return;
    const image = { mime: taken.mime, bytes: taken.bytes };
    if (sink) {
      sinks.delete(key);
      sink.done(image);
      return;
    }
    holdDone(contactId, frame.id, image);
    await kept(warn, () => keep.received({ contactId, id: frame.id, image }), contactId);
  }

  async function receive(contactId, text, cacheKey, announceOf = {}) {
    expire();
    if (seen.isReplay(contactId, cacheKey)) return;
    let kind;
    try {
      kind = mediaFrameKind(text);
    } catch {
      warn({ code: 'BAD_IMAGE_FRAME', contactId });
      return;
    }
    if (kind === 'announce') await onAnnounce(contactId, decodeAnnounce(text), announceOf);
    else if (kind === 'piece') await onPiece(contactId, decodePiece(text));
    else if (kind === 'export') await onExport(contactId, decodeExport(text));
    else if (kind === 'request') await onExportRequest(contactId, decodeExportRequest(text));
    else warn({ code: 'IMAGE_FETCH', contactId });
  }

  function fetch(contactId, id) {
    expire();
    const key = keyOf(contactId, id);
    const held = done.get(key);
    if (held) {
      done.delete(key);
      receiving.delete(key);
      emit('imageData', {
        contactId, id, mime: held.image.mime, bytes: held.image.bytes,
      });
      return { mime: held.image.mime, bytes: held.image.bytes };
    }
    if (receiving.has(keyOf(contactId, id))) throw new MediaError('NOT_READY');
    emit('imageFailed', { contactId, id, reason: 'not-available' });
    throw new MediaError('NOT_AVAILABLE');
  }

  function drop(contactId) {
    collector.drop(contactId);
    for (const key of receiving) if (key.startsWith(`${contactId}\n`)) receiving.delete(key);
    for (const key of sinks.keys()) if (key.startsWith(`${contactId}\n`)) sinks.delete(key);
    for (const key of done.keys()) if (key.startsWith(`${contactId}\n`)) done.delete(key);
    seen.drop(contactId);
  }

  function clear() {
    collector.clear();
    receiving.clear();
    sinks.clear();
    done.clear();
    seen.clear();
  }

  return {
    receive, fetch, expire, drop, clear,
  };
}
