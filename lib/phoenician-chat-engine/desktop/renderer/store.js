import { IMAGE_LIMITS, readImageHeader } from './image.js';

export const STORE_TYPES = Object.freeze([
  Object.freeze({ mime: 'application/pdf', magic: Object.freeze([0x25, 0x50, 0x44, 0x46, 0x2d]), words: 'PDF' }),
  Object.freeze({ mime: 'image/png', magic: Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), words: 'PNG image' }),
  Object.freeze({ mime: 'image/jpeg', magic: Object.freeze([0xff, 0xd8, 0xff]), words: 'JPEG image' }),
]);
export const STORE_PICKER_ACCEPT = 'application/pdf,image/jpeg,image/png,.pdf,.jpg,.jpeg,.png';
export const SEALED_PICKER_ACCEPT = '.phv';
export const STORE_FILE_MAX_BYTES = 64 * 1024 * 1024;
export const STORE_ADD_MAX_BYTES = 60 * 1024 * 1024;
export const STORE_READ_STEP_BYTES = 4 * 1024 * 1024;
export const STORE_TITLE_MAX = 80;
export const STORE_IMAGE_MAX_SIDE = 16_384;
export const STORE_IMAGE_LIMITS = Object.freeze({
  ...IMAGE_LIMITS, maxBytes: IMAGE_LIMITS.maxInputBytes, maxSide: STORE_IMAGE_MAX_SIDE, maxPixels: IMAGE_LIMITS.maxInputPixels,
});

const REFUSAL_WORDS = Object.freeze({
  EMPTY: 'This file is empty.',
  TOO_LARGE: 'This file is too large for the vault.',
  BAD_TYPE: 'Only PDF, JPEG and PNG files can be added.',
  IMAGE_TOO_LARGE: 'This image is too large to show in the vault.',
  FULL: 'The vault has no room left for this file.',
  EXPIRING: 'This sealed file is expiring. Only non-expiring files can be opened into the vault.',
  WRONG_VAULT: 'This sealed file was not sealed for this vault.',
  CORRUPT: 'This file could not be opened.',
  QUARANTINE_FULL: 'Too many files are waiting. Accept or discard some first.',
  EXISTS: 'This file is already in the vault.',
  OLDER_IDENTITY: 'This vault\'s key is from an older version, so its card can no longer be used. Upgrade the key to get a new card.',
});

export const STORE_UPGRADE_WORDS = Object.freeze({
  title: 'Upgrade this vault\'s key?',
  body: 'This vault gets a new key and a new card. Give the new card to anyone who seals files for this vault. Files sealed for the old card still open.',
  button: 'Upgrade key',
});

const HOST_CODES = Object.freeze({
  TOO_LARGE: 'TOO_LARGE',
  CONTAINER_FULL: 'FULL',
  VAULT_FULL: 'FULL',
  EXPIRING: 'EXPIRING',
  EXPIRED: 'EXPIRING',
  WRONG_VAULT: 'WRONG_VAULT',
  WRONG_RECIPIENT: 'WRONG_VAULT',
  CORRUPT: 'CORRUPT',
  NEWER_VERSION: 'CORRUPT',
  BAD_TYPE: 'BAD_TYPE',
  QUARANTINE_FULL: 'QUARANTINE_FULL',
  EXISTS: 'EXISTS',
  OLDER_IDENTITY: 'OLDER_IDENTITY',
});

export class StoreRefusal extends Error {
  constructor(code) {
    super(REFUSAL_WORDS[code]);
    this.name = 'StoreRefusal';
    this.code = code;
  }
}

export function storeRefusalOf(message) {
  const code = HOST_CODES[message];
  return code ? new StoreRefusal(code) : null;
}

export const storeTypeOf = (bytes) => STORE_TYPES.find(({ magic }) => magic.every((b, i) => bytes[i] === b))?.mime ?? null;

export const storeTypeWords = (mime) => STORE_TYPES.find((type) => type.mime === mime)?.words ?? 'File';

export function checkStoreFileSize(size) {
  if (size === 0) throw new StoreRefusal('EMPTY');
  if (!Number.isSafeInteger(size) || size < 0 || size > STORE_ADD_MAX_BYTES) throw new StoreRefusal('TOO_LARGE');
}

export function checkStoreFile(bytes) {
  checkStoreFileSize(bytes.length);
  const mime = storeTypeOf(bytes);
  if (!mime) throw new StoreRefusal('BAD_TYPE');
  if (mime === 'application/pdf') return mime;
  if (bytes.length > STORE_IMAGE_LIMITS.maxBytes) throw new StoreRefusal('IMAGE_TOO_LARGE');
  let header;
  try {
    header = readImageHeader(bytes);
  } catch {
    throw new StoreRefusal('CORRUPT');
  }
  if (header.mime !== mime) throw new StoreRefusal('CORRUPT');
  if (Math.max(header.width, header.height) > STORE_IMAGE_LIMITS.maxSide || header.width * header.height > STORE_IMAGE_LIMITS.maxPixels) {
    throw new StoreRefusal('IMAGE_TOO_LARGE');
  }
  return mime;
}
