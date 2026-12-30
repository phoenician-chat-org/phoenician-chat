const MESSAGES = Object.freeze({
  BAD_ARGUMENT: 'An argument is missing or has the wrong type or value.',
  BAD_RECORD: 'That is not a saved record, or it is damaged.',
  NEWER_VERSION: 'That comes from a newer version. Update this program, then try again.',
  OLDER_VERSION: 'That comes from a version this program no longer takes. It has to be made again.',
  OTHER_DEVICE: 'That record is locked to the device that wrote it.',
  CLOSED: 'This contact was closed.',
  SAVE_FAILED: 'The record could not be saved, so nothing changed and nothing was given out.',
  INTERNAL: 'Something failed inside the library.',
  NOT_PARSEABLE: 'That is not a key text, a sealed text or a recipient text, or it is incomplete.',
  INVALID_KEY: 'That is not a valid public key.',
  PRIVATE_KEY: 'That is a private key. Do not share it.',
  OWN_KEY: 'That is your own key for this contact.',
  CORRUPT_REPLY: 'That reply does not fit your key. Wait for a correct one.',
  CLOCK_BEHIND: 'The clock is behind the time the keys have reached. Check the date and time.',
  CLOCK_JUMPED: 'The clock is more than 30 days past the last use of this contact. Check the date, then confirm it.',
  NO_KEY_CHANGE: 'This contact has no key change waiting.',
  KEY_CHANGE_REPLACED: 'Another key arrived since that change was shown. Look at the new one.',
  NOT_READY: 'The exchange of keys with this contact is not complete.',
  KEY_CHANGE_PENDING: 'This contact offered a new key. Accept or reject it first.',
  TOO_LONG: 'The text is too long for one message.',
  UNREADABLE: 'The message did not open.',
  EXPIRED: 'The time limit has passed.',
  UNSUPPORTED: 'The message needs a newer version of this program.',
  WRONG_FINGERPRINT: 'The recipient does not have the expected fingerprint.',
  BAD_LABEL: 'That label cannot be used.',
  BAD_COMMAND: 'That command cannot be used.',
  EMPTY_SECRET: 'The secret is empty.',
  TOO_LARGE: 'The secret or the sealed text is too large.',
  WRONG_RECIPIENT: 'The secret was sealed for another identity.',
  WRONG_COMMAND: 'The secret was sealed for another command.',
  CORRUPT: 'The sealed text is damaged or was changed.',
});

const PUBLIC_CODES = Object.freeze({
  NOT_PARSEABLE: 'NOT_PARSEABLE',
  NEWER_VERSION: 'NEWER_VERSION',
  OLDER_VERSION: 'OLDER_VERSION',
  PRIVATE_KEY: 'PRIVATE_KEY',
  OWN_KEY: 'OWN_KEY',
  CORRUPT_REPLY: 'CORRUPT_REPLY',
  EXPIRED: 'EXPIRED',
  BAD_LABEL: 'BAD_LABEL',
  EMPTY_SECRET: 'EMPTY_SECRET',
  TOO_LARGE: 'TOO_LARGE',
  WRONG_RECIPIENT: 'WRONG_RECIPIENT',
  CORRUPT: 'CORRUPT',
  INVALID_EC_KEY: 'INVALID_KEY',
  INVALID_KEM_KEY: 'INVALID_KEY',
  SCOPE_MISMATCH: 'WRONG_COMMAND',
  BAD_PURPOSE: 'BAD_COMMAND',
  MESSAGE_UNREADABLE: 'UNREADABLE',
  LIFETIME_MISMATCH: 'UNREADABLE',
  MESSAGE_TOO_SHORT: 'UNREADABLE',
  MALFORMED_PAYLOAD: 'UNREADABLE',
  UNSUPPORTED_FRAME: 'UNSUPPORTED',
  MESSAGE_TOO_LONG: 'TOO_LONG',
  KEY_FORMAT_OLD: 'OLDER_VERSION',
  HANDSHAKE_INCOMPLETE: 'NOT_READY',
  BAD_LIFETIME: 'BAD_ARGUMENT',
  BAD_WIRE: 'BAD_ARGUMENT',
  PART_SIZE_TOO_SMALL: 'BAD_ARGUMENT',
  TOO_MANY_PARTS: 'BAD_ARGUMENT',
});

export class PhoenicianError extends Error {
  constructor(code) {
    super(MESSAGES[code]);
    this.name = 'PhoenicianError';
    this.code = code;
  }
}

export function fail(code) {
  throw new PhoenicianError(code);
}

export function publicError(error) {
  if (error instanceof PhoenicianError) return error;
  const code = error?.code;
  return new PhoenicianError(Object.hasOwn(PUBLIC_CODES, code) ? PUBLIC_CODES[code] : 'INTERNAL');
}

export async function withPublicErrors(task) {
  try {
    return await task();
  } catch (error) {
    throw publicError(error);
  }
}

export function requireOptions(options) {
  return options !== null && typeof options === 'object' ? options : fail('BAD_ARGUMENT');
}
