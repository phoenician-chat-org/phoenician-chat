import { MIRROR_VERSION, encodeMirrorFrame, decodeMirrorFrame } from '../../lib/phoenician-core/js/core/mirror.js';
import { MEDIA_MIME_TYPES, readImageHeader } from '../../lib/phoenician-core/js/core/media.js';
import { chunkedBodyBytes } from '../../lib/phoenician-core/js/lib/vault.js';
import { MIRROR_WINDOW_MS } from './mirror.js';

export const DEVICE_FILES_PER_DEVICE = 4;
export const DEVICE_FILES_MAX = 8;

const DEVICE_FILE_TAG = Buffer.from('ownfile1', 'ascii');
const IGNORED = Object.freeze({ ignored: true });

export function deviceFileMediaId(addId) {
  return Buffer.concat([Buffer.from(addId, 'hex').subarray(DEVICE_FILE_TAG.length), DEVICE_FILE_TAG]).toString('base64url');
}

export function isDeviceFileMediaId(id) {
  return typeof id === 'string' && Buffer.from(id, 'base64url').subarray(DEVICE_FILE_TAG.length).equals(DEVICE_FILE_TAG);
}

function decoded(text) {
  try {
    return decodeMirrorFrame(text);
  } catch {
    return null;
  }
}

function answerCode(add, { hasVault, maxBytes }) {
  if (!hasVault || maxBytes === null) return 'unsupported';
  if (!MEDIA_MIME_TYPES.includes(add.mime)) return 'type';
  if (add.n > chunkedBodyBytes({ mime: add.mime, size: maxBytes })) return 'size';
  return 'ok';
}

function headerOf(image, arrival) {
  try {
    if (image.mime !== arrival.mime) return null;
    if (chunkedBodyBytes({ mime: image.mime, size: image.bytes.length }) !== arrival.n) return null;
    const header = readImageHeader(image.bytes);
    return header.mime === image.mime ? header : null;
  } catch {
    return null;
  }
}

export function createDeviceFiles(host) {
  const sources = new Set();
  const arrivals = new Map();
  const waiting = [];

  function close(contactId) {
    const arrival = arrivals.get(contactId);
    if (!arrival) return;
    arrivals.delete(contactId);
    clearTimeout(arrival.timer);
  }

  const isOpen = (contactId, arrival) => arrivals.get(contactId) === arrival;

  function end(contactId) {
    const arrival = arrivals.get(contactId);
    if (!arrival) return;
    close(contactId);
    if (arrival.diverted) host.emit({ contactId, taken: false });
  }

  function arm(contactId, arrival) {
    clearTimeout(arrival.timer);
    arrival.timer = setTimeout(() => host.later(() => {
      if (isOpen(contactId, arrival)) end(contactId);
    }), MIRROR_WINDOW_MS);
    arrival.timer.unref?.();
  }

  function open(contactId, add) {
    const arrival = {
      mediaId: deviceFileMediaId(add.id), mime: add.mime, n: add.n, exportable: add.o === 1, diverted: false, laneId: null, fetched: false, timer: null,
    };
    arrivals.set(contactId, arrival);
    arm(contactId, arrival);
  }

  function arrived(contactId, arrival, image) {
    if (!isOpen(contactId, arrival)) {
      image.bytes.fill(0);
      return;
    }
    close(contactId);
    const header = headerOf(image, arrival);
    const fromDevice = waiting.filter((file) => file.contactId === contactId).length;
    const taken = header !== null && fromDevice < DEVICE_FILES_PER_DEVICE && waiting.length < DEVICE_FILES_MAX;
    if (taken) {
      waiting.push({
        id: host.newId(), contactId, mime: image.mime, bytes: image.bytes, w: header.width, h: header.height, exportable: arrival.exportable,
      });
    } else {
      image.bytes.fill(0);
    }
    host.emit({ contactId, taken });
  }

  function failed(contactId, arrival) {
    if (isOpen(contactId, arrival)) end(contactId);
  }

  function moved(contactId, arrival) {
    if (isOpen(contactId, arrival)) arm(contactId, arrival);
  }

  function forget(file) {
    file.bytes.fill(0);
    waiting.splice(waiting.indexOf(file), 1);
  }

  return {
    async frame(contactId, text, { expiring, maxBytes }) {
      const frame = decoded(text);
      if (frame?.k === 'hello' && frame.role === 'source') {
        if (frame.v === MIRROR_VERSION && !expiring) sources.add(contactId);
        else sources.delete(contactId);
        return;
      }
      if (frame?.k !== 'add' || expiring || !sources.has(contactId) || arrivals.has(contactId)) return;
      const code = answerCode(frame, { hasVault: host.vault() !== null, maxBytes });
      if (code === 'ok') open(contactId, frame);
      const answer = encodeMirrorFrame({
        k: 'answer', id: frame.id, code, kind: 'messenger',
      });
      if (!(await host.queueFrame(contactId, answer))) close(contactId);
    },
    divert(contactId, mediaId, { expiring = false, laneId = null } = {}) {
      if (!isDeviceFileMediaId(mediaId)) return null;
      const arrival = arrivals.get(contactId);
      if (expiring || !arrival || arrival.diverted || arrival.mediaId !== mediaId) return IGNORED;
      arrival.diverted = true;
      arrival.laneId = laneId;
      arm(contactId, arrival);
      return {
        done: (image) => arrived(contactId, arrival, image),
        failed: () => failed(contactId, arrival),
        progress: () => moved(contactId, arrival),
      };
    },
    async announced(contactId, laneId) {
      const arrival = arrivals.get(contactId);
      if (!arrival || !arrival.diverted || arrival.fetched || arrival.laneId !== laneId) return;
      arrival.fetched = true;
      if (!(await host.fetch(contactId, arrival.mediaId, laneId)) && isOpen(contactId, arrival)) end(contactId);
    },
    list: () => waiting.map(({
      id, contactId, mime, bytes,
    }) => ({
      id, contactId, mime, bytes: bytes.length,
    })),
    get: (id) => waiting.find((file) => file.id === id) ?? null,
    remove(id) {
      const file = waiting.find((entry) => entry.id === id);
      if (file) forget(file);
    },
    unreachable(contactId) {
      end(contactId);
      sources.delete(contactId);
    },
    cut(contactId) {
      end(contactId);
      sources.delete(contactId);
      const dropped = waiting.filter((file) => file.contactId === contactId);
      for (const file of dropped) forget(file);
      if (dropped.length > 0) host.emit({ contactId });
    },
    stop() {
      for (const contactId of [...arrivals.keys()]) close(contactId);
      sources.clear();
      for (const file of waiting.splice(0)) file.bytes.fill(0);
    },
  };
}
