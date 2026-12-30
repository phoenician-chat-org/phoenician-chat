import test from 'node:test';
import assert from 'node:assert/strict';
import {
  messageWarningText, engineWarningText, groupWarningText, keysUnavailableText, sendAgainTime, strandedText,
} from '../../src/text/warnings.js';

test('warning words name no network', () => {
  const codes = ['UNSEALED_MESSAGE', 'SEND_FAILED', 'IMAGE_PIECE', 'OVERSIZE_IMAGE', 'BAD_KEY_PACKET', 'BAD_KEY_MESSAGE', 'BAD_ROUTE_OFFER', 'ROUTE_OFFER_REFUSED',
    'UNDECRYPTABLE', 'EXPIRED', 'LIFETIME_MISMATCH', 'UNSUPPORTED_FRAME', 'OLDER_APP', 'NEWER_APP', 'KEPT_LOST'];
  for (const code of codes) assert.doesNotMatch(engineWarningText({ code }, 'Bob'), /\bTox\b|SimpleX/, code);
  assert.doesNotMatch(groupWarningText({ code: 'UNKNOWN_SENDER' }, 'Bob'), /\bTox\b|SimpleX/);
});

test('a kept message that was lost is told in one plain sentence', () => {
  assert.equal(engineWarningText({ code: 'KEPT_LOST' }, 'Bob'), "A message from Bob couldn't be saved and was lost.");
});

test('the image limit in a warning is the build driver\'s', () => {
  assert.equal(engineWarningText({ code: 'OVERSIZE_IMAGE' }, 'Bob', { imageMaxBytes: 262144 }), 'Bob announced an image larger than 256 KB; ignored.');
  assert.equal(engineWarningText({ code: 'OVERSIZE_IMAGE' }, 'Bob', { imageMaxBytes: 65536 }), 'Bob announced an image larger than 64 KB; ignored.');
  assert.equal(engineWarningText({ code: 'OVERSIZE_IMAGE' }, 'Bob', { imageMaxBytes: null }), 'Bob announced an image larger than this app takes; ignored.');
});

test('names and unknown codes are made safe lines', () => {
  assert.doesNotMatch(engineWarningText({ code: 'UNDECRYPTABLE' }, 'B‮ob\u001b[2J'), /[\u001b‮]/);
  assert.doesNotMatch(engineWarningText({ code: 'NEW\u001b[2J', message: 'x‮y' }), /[\u001b‮]/);
  assert.doesNotMatch(groupWarningText({ code: 'NEW\u001b' }, 'x'), /\u001b/);
  assert.doesNotMatch(groupWarningText({ code: 'NOT_OWNER' }, 'B‮ob'), /‮/);
  assert.doesNotMatch(messageWarningText({ code: 'ODD\u001b[2J' }), /\u001b/);
});

test('both apps\' message warnings are worded', () => {
  for (const code of ['TIMESTAMP_STALE', 'TIMESTAMP_FUTURE', 'REPLAY', 'HIDDEN_CHARACTERS']) {
    assert.doesNotMatch(messageWarningText({ code }), /^warning:/, code);
  }
  for (const code of ['LINK_FAILED', 'BAD_GROUP_ADDRESS', 'REPLAY']) {
    assert.doesNotMatch(groupWarningText({ code }, 'Bob'), /^Group warning:/, code);
  }
});

test('the lifetime and version warnings say what happened, and a message that could not be opened is not called tampered', () => {
  const text = (code) => engineWarningText({ code }, 'Bob');
  assert.equal(text('UNDECRYPTABLE'), 'A message from Bob could not be opened: wrong key, too old, or damaged. Not shown.');
  assert.equal(text('EXPIRED'), 'A message from Bob expired before it was opened, or a clock is wrong. Not shown.');
  assert.equal(text('LIFETIME_MISMATCH'), 'A message from Bob did not match its lifetime and was refused.');
  assert.equal(text('UNSUPPORTED_FRAME'), 'A message from Bob needs a newer version of this app. Not shown.');
  assert.equal(text('OLDER_APP'), 'Bob uses an older version of this app. You can exchange messages again once they update.');
  assert.equal(text('NEWER_APP'), 'Bob uses a newer version of this app. Update this app to exchange messages.');
  for (const code of ['UNDECRYPTABLE', 'EXPIRED', 'LIFETIME_MISMATCH', 'UNSUPPORTED_FRAME']) assert.doesNotMatch(text(code), /tamper|integrity/i, code);
});

test('key notices: a key from before this side\'s new key is told calmly, an old replaced key without remove-and-add until it repeats, and a silent new key once', () => {
  const text = (code) => engineWarningText({ code }, 'Bob');
  assert.equal(text('OLD_KEY_IGNORED'), 'Bob sent a key older than your new key. It was ignored.');
  assert.equal(text('STALE_KEY'), 'Bob sent a key that was already replaced. It was ignored.');
  assert.equal(text('STALE_KEY_AGAIN'), 'Bob again sent a key that was already replaced. It was ignored. If this keeps happening, remove Bob and add them again.');
  assert.match(text('STALE_KEY_AGAIN'), /remove Bob and add them again/);
  assert.equal(text('REFUSED_KEY'), 'Bob sent the key you refused. It was ignored. To accept it after all, use Undo refusal.');
  assert.equal(text('REFUSED_KEY_AGAIN'), 'Bob again sent the key you refused. It was ignored. To accept it after all, use Undo refusal.');
  assert.equal(text('MINT_FAILED'), 'Some contacts could not get their new keys. They will get them the next time you unlock.');
  assert.equal(text('ROUTE_OFFER_TOO_LARGE'), "Bob's offered route is too large to keep with this contact's keys. Decline the route offer to free the space.");
  assert.equal(text('NEW_KEY_MADE'), 'A key reply from Bob failed its check, so this device made a new key for Bob and sent it.');
  for (const code of ['OLD_KEY_IGNORED', 'STALE_KEY', 'REFUSED_KEY', 'REFUSED_KEY_AGAIN', 'NEW_KEY_MADE']) assert.doesNotMatch(text(code), /remove|malformed/, code);
});

test('the stranded text does not promise a safety number in the key prompt', () => {
  assert.doesNotMatch(strandedText('Bob'), /asked to compare/);
});

test('KEYS_UNAVAILABLE text: the contact name goes through safeLine and the text carries the send-again time', () => {
  const now = new Date(2027, 0, 1, 9, 0, 0).getTime();
  const at = new Date(2027, 0, 1, 21, 10, 1).getTime();
  const text = keysUnavailableText('Bob‮', at, now);
  assert.ok(!text.includes('‮'));
  assert.ok(text.includes(sendAgainTime(at, now)));
});

test('sendAgainTime rounds up to the minute, and adds the date when the time is a day or more away', () => {
  const now = new Date(2027, 0, 1, 9, 0, 0).getTime();
  assert.equal(sendAgainTime(new Date(2027, 0, 1, 21, 10, 1).getTime(), now), '21:11');
  assert.equal(sendAgainTime(new Date(2027, 0, 4, 9, 0).getTime(), now), '2027-01-04 09:00');
});
