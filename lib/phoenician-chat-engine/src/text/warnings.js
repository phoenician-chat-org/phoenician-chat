import { safeLine } from '../../lib/phoenician-core/js/lib/text.js';

const MESSAGE_WARNINGS = {
  TIMESTAMP_STALE: (w) => `sent ${w.days ?? 'many'} day(s) ago - it may be an old message replayed`,
  TIMESTAMP_FUTURE: () => "dated in the future - the sender's clock is off, or the message was tampered with",
  REPLAY: () => 'this exact message was received before - possible replay',
  HIDDEN_CHARACTERS: () => 'contained hidden characters, which were replaced',
};

export function messageWarningText(warning) {
  return MESSAGE_WARNINGS[warning.code]?.(warning) ?? `warning: ${safeLine(warning.code)}`;
}

const kilobytes = (bytes) => `${Math.floor(bytes / 1024)} KB`;

const ENGINE_WARNINGS = {
  UNSEALED_MESSAGE: (name) => `${name} sent something that isn't a sealed message (from another app?). Not shown.`,
  UNDECRYPTABLE: (name) => `A message from ${name} could not be opened: wrong key, too old, or damaged. Not shown.`,
  EXPIRED: (name) => `A message from ${name} expired before it was opened, or a clock is wrong. Not shown.`,
  LIFETIME_MISMATCH: (name) => `A message from ${name} did not match its lifetime and was refused.`,
  UNSUPPORTED_FRAME: (name) => `A message from ${name} needs a newer version of this app. Not shown.`,
  INCOMPLETE_MESSAGE: (name) => `A message from ${name} arrived incomplete and was dropped.`,
  OVERSIZE_MESSAGE: (name) => `${name} sent an oversized message; dropped.`,
  OLDER_APP: (name) => `${name} uses an older version of this app. You can exchange messages again once they update.`,
  NEWER_APP: (name) => `${name} uses a newer version of this app. Update this app to exchange messages.`,
  BAD_KEY_PACKET: (name) => `${name} sent a malformed key packet; ignored.`,
  BAD_KEY_MESSAGE: (name) => `${name} sent a malformed key message; ignored.`,
  STALE_KEY: (name) => `${name} sent a key that was already replaced. It was ignored.`,
  STALE_KEY_AGAIN: (name) => `${name} again sent a key that was already replaced. It was ignored. If this keeps happening, remove ${name} and add them again.`,
  REFUSED_KEY: (name) => `${name} sent the key you refused. It was ignored. To accept it after all, use Undo refusal.`,
  REFUSED_KEY_AGAIN: (name) => `${name} again sent the key you refused. It was ignored. To accept it after all, use Undo refusal.`,
  OLD_KEY_IGNORED: (name) => `${name} sent a key older than your new key. It was ignored.`,
  NEW_KEY_MADE: (name) => `A key reply from ${name} failed its check, so this device made a new key for ${name} and sent it.`,
  KEY_CONFIRMATION_MISMATCH: (name) => `The key exchange with ${name} did not confirm. Compare safety numbers with ${name} before you trust this contact.`,
  SEND_FAILED: (name) => `A message to ${name} could not be handed to the network; it is still queued.`,
  BAD_IMAGE_FRAME: (name) => `${name} sent a malformed image message; dropped.`,
  OVERSIZE_IMAGE: (name, { imageMaxBytes }) => (Number.isSafeInteger(imageMaxBytes)
    ? `${name} announced an image larger than ${kilobytes(imageMaxBytes)}; ignored.`
    : `${name} announced an image larger than this app takes; ignored.`),
  IMAGE_PIECE: (name) => `${name} sent an image piece, which this app does not take on this network; ignored.`,
  IMAGE_FETCH: (name) => `${name} asked for an image to be sent again, which this app does not do; ignored.`,
  IMAGE_FETCH_REFUSED: (name) => `${name} asked for an image this app no longer holds or has already sent 3 times; not sent.`,
  UNSOLICITED_FILE: (name) => `${name} sent a file you did not ask for; refused.`,
  IMAGE_FILE_SIZE: (name) => `${name} sent an image file whose size does not match what was announced; refused.`,
  IMAGE_TRUNCATED: (name) => `An image from ${name} stopped before it was complete; tap it to try again.`,
  BAD_IMAGE_FILE: (name) => `An image from ${name} could not be opened or did not match its announcement; dropped.`,
  DRIVER_FAILED: () => 'A network could not start or stopped working. Lock and unlock to try it again.',
  DRIVER_CLOSE_FAILED: () => 'A network did not close cleanly. Restart the app before using it again.',
  BAD_ROUTE_OFFER: (name) => `${name} sent a malformed route offer; ignored.`,
  ROUTE_OFFER_REFUSED: (name) => `${name} offered a route this app cannot add; ignored.`,
  MINT_FAILED: () => 'Some contacts could not get their new keys. They will get them the next time you unlock.',
  ROUTE_OFFER_TOO_LARGE: (name) => `${name}'s offered route is too large to keep with this contact's keys. Decline the route offer to free the space.`,
  KEPT_LOST: (name) => `A message from ${name} couldn't be saved and was lost.`,
};

export function engineWarningText(warning, name = 'A contact', limits = {}) {
  const describe = ENGINE_WARNINGS[warning.code];
  if (describe) return describe(safeLine(name), limits);
  return `Internal error: ${safeLine(warning.message ?? warning.code)}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const twoDigits = (n) => String(n).padStart(2, '0');

export function sendAgainTime(at, now = Date.now()) {
  const when = new Date(Math.ceil(at / 60_000) * 60_000);
  const clock = `${twoDigits(when.getHours())}:${twoDigits(when.getMinutes())}`;
  if (at - now < DAY_MS) return clock;
  return `${when.getFullYear()}-${twoDigits(when.getMonth() + 1)}-${twoDigits(when.getDate())} ${clock}`;
}

export function contactsFullText(maxContacts) {
  return `You have ${maxContacts} contacts, the most a profile can hold. Delete one to add another.`;
}

export function strandedText(name) {
  return `Can't send to ${safeLine(name)} or read their new messages: this device's clock was ahead, so the keys for now are gone. `
    + 'Make a new key with them. They may be asked to accept it; compare safety numbers after that.';
}

export function keysUnavailableText(name, at, now = Date.now()) {
  return `Can't seal a message for ${safeLine(name)} yet. This device no longer has the keys it had prepared. `
    + `Sending works again by ${sendAgainTime(at, now)}, or make a new key to send now.`;
}

export function notNowSendText(name) {
  return `Can't send to ${safeLine(name)} right now. Try again in a moment.`;
}

export const NOT_OPENABLE_NOW_TEXT = "This message can't be opened right now.";

export const RESET_NOT_NOW_TEXT = "Expiring keys can't be reset right now. Try again in a moment.";

const GROUP_WARNINGS = {
  FRAME_INVALID: () => 'A group message was malformed and was dropped.',
  FRAME_FAILED: () => 'A group message could not be processed and was dropped.',
  UNKNOWN_SENDER: (name) => `${name} sent a group message but is not a member you are connected with. Not shown.`,
  MESSAGE_REFUSED: (name) => `${name} sent a group message they may not send. Not shown.`,
  SEND_FAILED: () => 'A group message could not be sent to one member.',
  MEMBER_DROPPED: () => 'A member was removed from a group because their contact was deleted.',
  NOT_OWNER: (name) => `${name} tried to change a group but is not its owner; ignored.`,
  PROPOSAL_REFUSED: (name) => `${name} proposed a member in a group that does not take proposals; ignored.`,
  LINK_REFUSED: (name) => `${name} sent a group link that was refused.`,
  INVITE_DUPLICATE: () => 'An invitation to a group you already have was ignored.',
  ACCEPT_UNEXPECTED: (name) => `${name} answered a group invitation that was not open; ignored.`,
  LINK_FAILED: () => 'A link to a new group member could not be used.',
  BAD_GROUP_ADDRESS: () => 'The address of a new group member could not be used.',
  REPLAY: (name) => `${name} sent a group message that was received before; dropped.`,
  CROSS_NETWORK: (name) => `${name} sent a message for a group on another network; dropped.`,
};

export function groupWarningText(warning, name = 'A member') {
  const describe = GROUP_WARNINGS[warning.code];
  return describe ? describe(safeLine(name)) : `Group warning: ${safeLine(warning.code)}`;
}

export const SAVE_FAILED_TEXT = "Couldn't save. Unlock again.";

export const START_FAILED_TEXT = 'A network could not start. Unlock to try again.';

const ROOM_UNLOCK_WORDS = Object.freeze({
  STORAGE_RESTART: 'Storage error. Restart the device.',
  STORAGE_UNWRITABLE: "Storage can't be written.",
  CORRUPT: "This profile's storage is damaged.",
  UNLOCK_ERROR: 'Something went wrong. Try again.',
});

export function roomUnlockText(code) {
  return ROOM_UNLOCK_WORDS[code] ?? ROOM_UNLOCK_WORDS.UNLOCK_ERROR;
}
