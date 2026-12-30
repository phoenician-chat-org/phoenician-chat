export const IMAGE_INPUT_TYPES = Object.freeze(['image/jpeg', 'image/png']);
export const PICKER_ACCEPT = IMAGE_INPUT_TYPES.join(',');
export const SENT_IMAGE_TYPE = 'image/jpeg';

export const IMAGE_LIMITS = Object.freeze({
  maxBytes: 262_144,
  maxSide: 1600,
  maxPixels: 2_000_000,
  maxInputBytes: 32 * 1024 * 1024,
  maxInputPixels: 50_000_000,
});

export function imageLimits(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return Object.freeze({ ...IMAGE_LIMITS, maxBytes: 0 });
  return Object.freeze({ ...IMAGE_LIMITS, maxBytes: Math.min(maxBytes, IMAGE_LIMITS.maxBytes) });
}

export const FIRST_QUALITIES = Object.freeze([0.85, 0.75, 0.65, 0.55, 0.45]);
export const SCALED_QUALITIES = Object.freeze([0.75, 0.65, 0.55, 0.45]);
export const SCALE_STEP = 0.8;
export const MIN_QUALITY = 0.4;
export const MIN_SIDE = 160;
export const MAX_CACHED_IMAGES = 32;

const ERROR_TEXT = Object.freeze({
  FORMAT: 'Only JPEG and PNG images can be sent.',
  TOO_LARGE_INPUT: 'This image is too large to open.',
  TOO_LARGE: 'Image too large for this contact.',
  DECODE: 'This image could not be opened.',
});

export class ImageError extends Error {
  constructor(code) {
    super(ERROR_TEXT[code] ?? ERROR_TEXT.DECODE);
    this.name = 'ImageError';
    this.code = code;
  }
}

export function canShowPicker(capabilities) {
  return capabilities?.images === true;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR = [0x49, 0x48, 0x44, 0x52];
const JPEG_STANDALONE_MARKERS = new Set([0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8]);
const JPEG_START_OF_SCAN = 0xda;
const JPEG_END_OF_IMAGE = 0xd9;

const startsWith = (bytes, prefix, at = 0) => bytes.length >= at + prefix.length && prefix.every((b, i) => bytes[at + i] === b);
const u16 = (bytes, at) => (bytes[at] << 8) | bytes[at + 1];
const u32 = (bytes, at) => ((bytes[at] << 24) >>> 0) + (bytes[at + 1] << 16) + (bytes[at + 2] << 8) + bytes[at + 3];
const isStartOfFrame = (marker) => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

function readPng(bytes) {
  if (bytes.length < 24 || !startsWith(bytes, IHDR, 12)) throw new ImageError('FORMAT');
  return { mime: 'image/png', width: u32(bytes, 16), height: u32(bytes, 20) };
}

function readJpeg(bytes) {
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) throw new ImageError('FORMAT');
    while (bytes[at] === 0xff && at < bytes.length) at += 1;
    const marker = bytes[at];
    at += 1;
    if (JPEG_STANDALONE_MARKERS.has(marker)) continue;
    if (marker === JPEG_START_OF_SCAN || marker === JPEG_END_OF_IMAGE || at + 2 > bytes.length) break;
    const length = u16(bytes, at);
    if (length < 2) break;
    if (isStartOfFrame(marker)) {
      if (at + 7 > bytes.length) break;
      return { mime: 'image/jpeg', width: u16(bytes, at + 5), height: u16(bytes, at + 3) };
    }
    at += length;
  }
  throw new ImageError('FORMAT');
}

export function readImageHeader(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new ImageError('FORMAT');
  let header;
  if (startsWith(bytes, PNG_SIGNATURE)) header = readPng(bytes);
  else if (startsWith(bytes, [0xff, 0xd8, 0xff])) header = readJpeg(bytes);
  else throw new ImageError('FORMAT');
  if (header.width < 1 || header.height < 1) throw new ImageError('FORMAT');
  return header;
}

export function* qualityLadder(width, height, limits = IMAGE_LIMITS) {
  let scale = Math.min(1, limits.maxSide / Math.max(width, height), Math.sqrt(limits.maxPixels / (width * height)));
  let qualities = FIRST_QUALITIES;
  for (;;) {
    const w = Math.max(1, Math.floor(width * scale));
    const h = Math.max(1, Math.floor(height * scale));
    for (const quality of qualities) if (quality >= MIN_QUALITY) yield { width: w, height: h, quality };
    if (Math.max(w, h) * SCALE_STEP < MIN_SIDE) return;
    scale *= SCALE_STEP;
    qualities = SCALED_QUALITIES;
  }
}

function canvasBlob(scope, image, width, height, type, quality) {
  const canvas = scope.document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (type === SENT_IMAGE_TYPE) {
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
  }
  context.drawImage(image, 0, 0, width, height);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new ImageError('DECODE'))), type, quality);
  });
}

export function browserCodec(scope = globalThis) {
  return {
    async decode(bytes, mime) {
      try {
        return await scope.createImageBitmap(new scope.Blob([bytes], { type: mime }), { imageOrientation: 'from-image' });
      } catch {
        throw new ImageError('DECODE');
      }
    },
    async encode(image, { width, height, quality }) {
      const blob = await canvasBlob(scope, image, width, height, SENT_IMAGE_TYPE, quality);
      return new Uint8Array(await blob.arrayBuffer());
    },
    reencode: (image) => canvasBlob(scope, image, image.width, image.height, 'image/png'),
  };
}

export async function prepareImage(file, limits = IMAGE_LIMITS, codec = browserCodec()) {
  if (!file || typeof file.arrayBuffer !== 'function') throw new ImageError('FORMAT');
  if (!(file.size >= 1 && file.size <= limits.maxInputBytes)) throw new ImageError('TOO_LARGE_INPUT');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const header = readImageHeader(bytes);
  if (header.width * header.height > limits.maxInputPixels) throw new ImageError('TOO_LARGE_INPUT');
  const image = await codec.decode(bytes, header.mime);
  try {
    for (const step of qualityLadder(image.width, image.height, limits)) {
      const out = await codec.encode(image, step);
      if (out.length >= 1 && out.length <= limits.maxBytes) {
        return {
          bytes: out, mime: SENT_IMAGE_TYPE, width: step.width, height: step.height, quality: step.quality,
        };
      }
    }
  } finally {
    image.close?.();
  }
  throw new ImageError('TOO_LARGE');
}

export async function displayImage({ mime, bytes }, limits = IMAGE_LIMITS, codec = browserCodec()) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > limits.maxBytes) throw new ImageError('TOO_LARGE');
  const header = readImageHeader(bytes);
  if (header.mime !== mime || Math.max(header.width, header.height) > limits.maxSide
    || header.width * header.height > limits.maxPixels) {
    throw new ImageError('FORMAT');
  }
  const image = await codec.decode(bytes, mime);
  try {
    return await codec.reencode(image);
  } finally {
    image.close?.();
  }
}

export const imageKey = (contactId, id) => `${contactId}\n${id}`;

const SAVED_EXTENSIONS = Object.freeze({ 'image/jpeg': 'jpg', 'image/png': 'png' });

export function savedImageName(mime, at) {
  const extension = SAVED_EXTENSIONS[mime];
  if (!extension) return null;
  const d = new Date(at);
  const two = (n) => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}`;
  return `phoenician-${day}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}.${extension}`;
}

export const SEALED_FILE_TYPE = 'application/octet-stream';

export function sealedFileName(at) {
  return savedImageName('image/png', at).replace(/\.png$/, '.phv');
}

export function canSealImage(line, entry) {
  return shouldShowImage(entry) || (line.historyId != null && entry?.state !== 'failed');
}

export function canKeepInVault(line, entry) {
  return line.expiring === false && canSealImage(line, entry);
}

export function canExport(line, entry) {
  return line.expiring === false && (line.own === true || line.exportable === true) && canSealImage(line, entry);
}

export function canAllowExport(line, entry) {
  return line.expiring === false && line.own === true && canSealImage(line, entry);
}

export function canAskExport(line, entry) {
  return line.expiring === false && line.kind === 'in' && line.own !== true && line.exportable !== true && canSealImage(line, entry);
}

export function canTap(entry) {
  return entry?.state === 'announced' || (entry?.state === 'failed' && entry.reason === 'interrupted');
}

export function shouldShowImage(entry) {
  return (entry?.state === 'ready' || entry?.state === 'sending') && typeof entry.url === 'string' && entry.url.startsWith('blob:');
}

export const STALL_MS = 60_000;

const nonNegative = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
const progressAt = (action, entry) => (Number.isFinite(action.at) ? action.at : entry?.lastProgressAt ?? null);

export function imageState(entry, action) {
  switch (action.type) {
    case 'announced':
      return entry ?? {
        contactId: action.contactId,
        id: action.id,
        bytes: nonNegative(action.bytes),
        state: 'announced',
        received: 0,
        total: 0,
        url: null,
        reason: null,
        outgoing: false,
        lastProgressAt: null,
      };
    case 'sending':
      return {
        contactId: action.contactId,
        id: action.id,
        bytes: nonNegative(action.bytes),
        state: 'sending',
        received: 0,
        total: nonNegative(action.total),
        url: action.url,
        reason: null,
        outgoing: true,
        lastProgressAt: progressAt(action, entry),
      };
    case 'sent-progress': {
      if (entry?.state !== 'sending') return entry;
      const total = nonNegative(action.total) || entry.total;
      const received = Math.min(nonNegative(action.sent), total);
      return {
        ...entry, received, total, state: received >= total ? 'ready' : 'sending', lastProgressAt: progressAt(action, entry),
      };
    }
    case 'sent':
      return {
        contactId: action.contactId,
        id: action.id,
        bytes: nonNegative(action.bytes),
        state: 'ready',
        received: 0,
        total: 0,
        url: action.url,
        reason: null,
        outgoing: true,
      };
    case 'tap':
      return canTap(entry) ? {
        ...entry, state: 'loading', reason: null, lastProgressAt: progressAt(action, entry),
      } : entry;
    case 'progress':
      return entry?.state === 'loading' || entry?.state === 'announced' ? {
        ...entry, received: nonNegative(action.received), total: nonNegative(action.total), lastProgressAt: progressAt(action, entry),
      } : entry;
    case 'data':
      return entry?.state === 'loading' ? { ...entry, state: 'decoding' } : entry;
    case 'shown':
      return entry?.state === 'decoding' ? { ...entry, state: 'ready', url: action.url } : entry;
    case 'failed':
      return entry && entry.state !== 'ready' ? {
        ...entry, state: 'failed', reason: action.reason, url: null,
      } : entry;
    case 'evicted':
      return entry ? {
        ...entry, state: 'failed', reason: 'evicted', url: null,
      } : entry;
    default:
      return entry;
  }
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  return `${Math.round(bytes / 1024)} KB`;
}

const FAILURE_TEXT = Object.freeze({
  dropped: 'No longer available.',
  'not-available': 'No longer available.',
  mismatch: 'It did not match what was announced.',
  invalid: 'It could not be opened.',
  interrupted: 'The transfer stopped. Tap to try again.',
  timeout: 'The rest of it never arrived.',
  decode: 'It could not be shown.',
  evicted: 'Shown earlier; no longer held.',
});

const percent = (entry) => `${Math.min(100, Math.floor((entry.received / entry.total) * 100))}%`;
const partial = (entry) => entry.total > 0 && entry.received < entry.total;

export function isStalled(entry, now = Date.now()) {
  return (entry?.state === 'loading' || entry?.state === 'sending') && partial(entry)
    && Number.isFinite(entry.lastProgressAt) && now - entry.lastProgressAt >= STALL_MS;
}

export function imageLabel(entry, now = Date.now()) {
  const size = `Image, ${formatSize(entry?.bytes ?? 0)}`;
  if (isStalled(entry, now)) return `${size}. Stalled at ${percent(entry)}.`;
  switch (entry?.state) {
    case 'announced':
      return partial(entry) ? `${size}. Arriving ${percent(entry)}. Tap to load.` : `${size}. Tap to load.`;
    case 'loading':
      return entry.total > 0 ? `${size}. Loading ${percent(entry)}` : `${size}. Asking for it…`;
    case 'sending':
      return entry.total > 0 ? `Sending ${percent(entry)}` : 'Sending…';
    case 'decoding':
      return `${size}. Opening…`;
    case 'failed':
      if (entry.outgoing) return `${size}. Not sent.`;
      return `${size}. ${FAILURE_TEXT[entry.reason] ?? FAILURE_TEXT.invalid}`;
    default:
      return size;
  }
}

export function createImageCache({ createUrl, revokeUrl, max = MAX_CACHED_IMAGES }) {
  const entries = new Map();
  const drop = (key) => {
    if (!entries.has(key)) return;
    revokeUrl(entries.get(key).url);
    entries.delete(key);
  };
  return {
    put(key, blob) {
      drop(key);
      const url = createUrl(blob);
      entries.set(key, { url, blob });
      const evicted = [];
      for (const oldKey of entries.keys()) {
        if (entries.size <= max) break;
        drop(oldKey);
        evicted.push(oldKey);
      }
      return { url, evicted };
    },
    blob(key) {
      return entries.get(key)?.blob;
    },
    drop,
    get size() {
      return entries.size;
    },
    clear() {
      for (const key of [...entries.keys()]) drop(key);
    },
  };
}
