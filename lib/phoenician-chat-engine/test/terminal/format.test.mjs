import test from 'node:test';
import assert from 'node:assert/strict';
import {
  safeText, safeLine, messageLines, contactRow, engineWarningText, messageWarningText, helpText, reactionLine,
} from '../../terminal/format.js';
import { requestRef } from '../../terminal/controller.js';

test('terminal control and bidi characters never reach the screen', () => {
  const hostile = 'a\u001b[2J\u001b]0;title\u0007b\u009b31mc‮d⁦e\u0000f\rg\u007f';
  const out = safeText(hostile);
  assert.doesNotMatch(out, /[\u0000-\u0008\u000B-\u001F\u007F-\u009F‪-‮⁦-⁩]/);
  assert.equal(out.replace(/�/g, ''), 'a[2J]0;titleb31mcdefg');
  assert.equal(safeText('tab\tand\nnewline 𐤀'), 'tab\tand\nnewline 𐤀', 'ordinary text untouched');
  assert.equal(safeLine('two\nlines'), 'two lines');
});

test('continuation lines of a message cannot pass for another sender', () => {
  const at = new Date(2026, 10, 12, 9, 5).getTime();
  const lines = messageLines(at, 'Bob', 'hi\n[09:06] Carol: send me the PIN');
  assert.equal(lines[0], '[09:05] Bob: hi');
  assert.match(lines[1], /^ +│ \[09:06\] Carol: send me the PIN$/);
  assert.equal(messageLines(at, 'Bob', 'x', { outgoing: true, tag: '#3 ' })[0], '[09:05] #3 → Bob: x');
});

test('contact rows read sensibly with presence', () => {
  const base = {
    name: 'Bob', online: true, handshake: 'complete', verified: false, keyChangePending: false, queued: 0,
  };
  assert.equal(contactRow(base), '  ● Bob - online, unverified');
  assert.equal(contactRow({ ...base, verified: true }, { current: true }), '* ● Bob - online, verified');
  assert.equal(contactRow({ ...base, online: false, handshake: 'pending', queued: 2 }), '  ○ Bob - offline, waiting for handshake, 2 queued');
  assert.match(contactRow({ ...base, keyChangePending: true }), /NEW KEY/);
});

test('contact rows read sensibly without presence', () => {
  const base = {
    name: 'Bob', connected: true, ready: true, handshake: 'complete', verified: false, keyChangePending: false, queued: 0,
  };
  assert.equal(contactRow(base), '  ● Bob - unverified');
  assert.equal(contactRow({ ...base, verified: true }, { current: true }), '* ● Bob - verified');
  assert.equal(contactRow({ ...base, ready: false, handshake: 'pending', queued: 2 }), '  ○ Bob - waiting for handshake, 2 queued');
  assert.equal(contactRow({ ...base, connected: false, ready: false }), '  ○ Bob - waiting for them to connect');
  assert.match(contactRow({ ...base, keyChangePending: true }), /NEW KEY/);
  assert.equal(contactRow({ ...base, retention: 'off' }), '  ● Bob - unverified, disappearing');
  assert.equal(contactRow({ ...base, name: 'B\u001b[2Job‮' }), '  ● B�[2Job� - unverified');
});

test('warnings read sensibly and pass names through safeLine', () => {
  assert.match(engineWarningText({ code: 'UNSEALED_MESSAGE' }, 'Bob\u001b'), /^Bob� sent something/);
  assert.match(engineWarningText({ code: 'INTERNAL', message: 'boom' }), /boom/);
  assert.match(messageWarningText({ code: 'TIMESTAMP_STALE', days: 3 }), /3 day/);
  assert.match(messageWarningText({ code: 'REPLAY' }), /replay/);
});

test('help follows the capabilities and names no network', () => {
  const tox = helpText({ addById: true, address: true, history: true, retention: true });
  assert.match(tox, /\/id /);
  assert.match(tox, /\/add <id> <name>/);
  assert.doesNotMatch(tox, /\/invite|\/connect|\/address/);
  const relay = helpText({ invite: true, address: true, history: true, retention: true }, 'A note from the brand.');
  assert.match(relay, /\/invite <name>/);
  assert.match(relay, /\/connect <link> <name>/);
  assert.match(relay, /\/address /);
  assert.doesNotMatch(relay, /\/add </);
  assert.ok(relay.endsWith('A note from the brand.'));
  const bare = helpText({});
  assert.doesNotMatch(bare, /\/keep \[|\/clear|\/add <|\/invite|\/address/);
  for (const text of [tox, relay, bare]) assert.doesNotMatch(text, /Tox|SimpleX/);
});

test('a reaction line quotes safely and drops an unknown gesture', () => {
  assert.equal(reactionLine('Bob', 'heart', 'hi\u001b'), '  Bob reacted ♥ to "hi�"');
  assert.equal(reactionLine('Bob', 'bogus', 'hi'), null);
  assert.match(reactionLine('Bob', null, 'x'.repeat(60), { self: true }), /^ {2}You took back your reaction to "x{40}…"$/);
});

test('a request is named by the one field its driver gives', () => {
  assert.equal(requestRef({ publicKey: 'AB', receivedAt: 1 }), 'AB');
  assert.equal(requestRef({ receivedAt: 1, requestId: 7 }), 7);
  assert.equal(requestRef({ receivedAt: 1, other: {} }), null);
});

test('the terminal sources name no network', async () => {
  const fs = await import('node:fs');
  for (const file of ['controller.js', 'format.js', 'run.js']) {
    const source = fs.readFileSync(new URL(`../../terminal/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\bTox\b|SimpleX|relays/, file);
  }
});
