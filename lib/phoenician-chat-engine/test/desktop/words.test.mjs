import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HALF_WORDS, NEXT_UNLOCK_WORDS, UNLOCK_PROGRESS_WORDS, torPercent, unlockStageWords, halvesWords, groupNetworkWords, keepMessagesWords, newNetworkGroupTitle, newNetworkGroupWords, stateWords, switchWords,
  keysChangedAgainWords, keysKeepChangingWords, safetyNumberRows,
} from '../../desktop/renderer/words.js';

test('keepMessagesWords: one sentence per keep time, and an unknown value reads as a day', () => {
  const kinds = ['1h', '1d', '1w', 'forever', 'off'];
  assert.equal(new Set(kinds.map(keepMessagesWords)).size, kinds.length);
  for (const unknown of [undefined, null, '2d', 'constructor']) assert.equal(keepMessagesWords(unknown), keepMessagesWords('1d'));
});

const PENDING = { handshake: 'pending', connected: false, verified: false, keyChangePending: false };
const UNCHECKED = { handshake: 'complete', connected: true, verified: false, keyChangePending: false };
const CHECKED = { handshake: 'complete', connected: true, verified: true, keyChangePending: false };
const KEY_CHANGED = { handshake: 'complete', connected: true, verified: true, keyChangePending: true };
const INVITED_MEMBER = { status: 'pending', paired: false };

test('a contact that has not accepted yet is waiting for them', () => {
  assert.deepEqual(stateWords(PENDING), { bar: 'waiting for them to accept', sheet: 'waiting for them to accept', warn: false });
  assert.deepEqual(stateWords(PENDING, { newKeyMade: true }), { bar: 'new key sent', sheet: 'new key sent', warn: false });
});

test('an invited group member reads as an unused link', () => {
  assert.deepEqual(stateWords(INVITED_MEMBER), { bar: 'link not used yet', sheet: 'link not used yet', warn: false });
});

test('an unverified contact shows no words in the bar or the sheet', () => {
  assert.deepEqual(stateWords(UNCHECKED), { bar: null, sheet: null, warn: false });
});

test('a verified contact reads as safety number checked', () => {
  assert.deepEqual(stateWords(CHECKED), { bar: 'safety number checked', sheet: 'safety number checked', warn: false });
});

test('a pending key change keeps "new key" and is the only warning', () => {
  assert.deepEqual(stateWords(KEY_CHANGED), { bar: 'new key', sheet: 'new key', warn: true });
  assert.equal(stateWords({ ...PENDING, keyChangePending: true }).warn, true);
  for (const c of [PENDING, UNCHECKED, CHECKED, INVITED_MEMBER]) assert.equal(stateWords(c).warn, false);
});

test('keys that keep changing read as keys changing, not as a new key waiting', () => {
  assert.deepEqual(stateWords({ ...CHECKED, keysKeepChanging: true }), { bar: 'keys changing', sheet: 'keys changing', warn: true });
  assert.deepEqual(stateWords({ ...CHECKED, keysKeepChanging: true, keyChangePending: true }).bar, 'new key');
});

test('the keys-keep-changing words say what happened and the one step', () => {
  assert.equal(keysChangedAgainWords('Bob'), "Bob's key changed again before the last change finished.");
  assert.equal(keysKeepChangingWords('Bob'), "Bob's key changed again before the last change finished. Make a new key, and ask Bob by voice or in person to accept it.");
});

test('a safety number splits into three rows of four groups', () => {
  const digits = Array.from({ length: 12 }, (_, i) => String(10000 + i)).join(' ');
  assert.deepEqual(safetyNumberRows(digits), [
    ['10000', '10001', '10002', '10003'], ['10004', '10005', '10006', '10007'], ['10008', '10009', '10010', '10011'],
  ]);
});

test('no state word says unverified', () => {
  for (const c of [PENDING, UNCHECKED, CHECKED, KEY_CHANGED, INVITED_MEMBER]) {
    const { bar, sheet } = stateWords(c);
    for (const word of [bar, sheet]) assert.doesNotMatch(String(word), /unverified/i);
  }
});

test('without presence, a contact whose link is not used yet reads as an unused link', () => {
  const unused = { handshake: 'pending', connected: false, ready: false, verified: false, keyChangePending: false };
  assert.deepEqual(stateWords(unused, { presence: false }), { bar: 'link not used yet', sheet: 'link not used yet', warn: false });
  assert.deepEqual(stateWords({ ...unused, connected: true }, { presence: false }), { bar: 'waiting for them to accept', sheet: 'waiting for them to accept', warn: false });
  assert.equal(stateWords({ ...unused, keyChangePending: true }, { presence: false }).warn, true);
  assert.deepEqual(stateWords(unused), stateWords(PENDING), 'with presence, connected is not read');
});

test('a saved Networks change says it applies the next time you unlock, never at the next app start', () => {
  assert.equal(NEXT_UNLOCK_WORDS, 'A change takes effect the next time you unlock.');
  assert.equal(switchWords({ on: true, startedOn: true, running: true }), 'On.');
  assert.equal(switchWords({ on: true, startedOn: false, running: false }), 'Starts the next time you unlock.');
  assert.equal(switchWords({ on: true, startedOn: true, running: false }), 'On, but it is not running. Lock and unlock to try it again.');
  assert.equal(switchWords({ on: false, startedOn: true, running: true }), 'Stops the next time you unlock.');
  assert.equal(switchWords({ on: false, startedOn: false, running: false }), 'Off.');
  const all = [true, false].flatMap((on) => [true, false].flatMap((startedOn) => [true, false].map((running) => switchWords({ on, startedOn, running }))));
  for (const words of [NEXT_UNLOCK_WORDS, ...all]) assert.doesNotMatch(words, /restart|app starts|next start/i, words);
});

test('every setting with words covers each of its policy values once, with a terminal word and screen words', async () => {
  const { POLICY_VALUES } = await import('../../src/policy/policy.js');
  const { SETTING_WORDS, settingWords, shownSettings } = await import('../../desktop/renderer/words.js');
  assert.deepEqual(Object.keys(SETTING_WORDS), ['verificationProminent', 'retentionDefault', 'offerTox']);
  for (const [key, words] of Object.entries(SETTING_WORDS)) {
    assert.deepEqual(words.values.map(([v]) => v), [...POLICY_VALUES[key]], key);
    assert.match(words.name, /^[a-z-]+$/);
    for (const [, word, shown] of words.values) assert.ok(/^[a-z0-9]+$/.test(word) && shown.length > 0, key);
  }
  assert.equal(settingWords('suggestTor'), null);
  assert.equal(settingWords('constructor'), null);
  assert.deepEqual(shownSettings(['suggestTor', 'retentionDefault', 'firstFallback', 'offerTox']), ['retentionDefault', 'offerTox']);
  assert.deepEqual(shownSettings(undefined), []);
});

test('the direct route offer words carry the direct delivery sentence word for word', async () => {
  const {
    DELIVERY_WORDS, DIRECT_ADDRESS_WORDS, OFFER_DIRECT_WORDS, WITHDRAW_OFFER_WORDS, directOfferShown, offerDirectWords, outgoingOfferWords, withdrawOfferWords,
  } = await import('../../desktop/renderer/words.js');
  assert.equal(OFFER_DIRECT_WORDS, 'Offer direct route');
  assert.equal(
    offerDirectWords({ name: 'Alice', label: 'Taw' }),
    `Alice gets your Taw address, the same one your other Taw contacts have, and can accept or decline it. ${DELIVERY_WORDS.direct} ${DIRECT_ADDRESS_WORDS}`,
  );
  assert.ok(offerDirectWords({ name: 'Alice', label: 'Taw', half: 'direct' }).endsWith('A contact\'s device can see the IP address this app connects from.'));
  assert.equal(
    offerDirectWords({ name: 'Alice', label: 'Taw', half: 'tor' }),
    `Alice gets your Taw address, the same one your other Taw contacts have, and can accept or decline it. ${DELIVERY_WORDS.direct}`,
  );
  assert.equal(outgoingOfferWords({ name: 'Alice', label: 'Taw' }), 'Offered Alice a Taw route. Waiting for their answer.');
  assert.equal(WITHDRAW_OFFER_WORDS, 'Withdraw');
  assert.equal(
    withdrawOfferWords({ name: 'Alice', label: 'Taw' }),
    'Alice already has your Taw address. If they accept after this, their answer is shown to you as an offer to accept or decline.',
  );
  assert.equal(directOfferShown({ offerTox: 'offer' }), true);
  for (const policy of [{ offerTox: 'off' }, {}, undefined, null]) assert.equal(directOfferShown(policy), false);
  const words = [OFFER_DIRECT_WORDS, outgoingOfferWords({ name: 'A', label: 'T' }), withdrawOfferWords({ name: 'A', label: 'T' })];
  for (const text of words) {
    assert.doesNotMatch(text, /safe(ly|r)?\b|secure|private|privacy|anonym|hid(e|den|ing)|protect|guarantee|always|never|better|best|recommend|faster|slower/i, text);
  }
});

test('route policy choices name each route by what its network does, then either', async () => {
  const { routePolicyChoices } = await import('../../desktop/renderer/words.js');
  const routes = [{ id: 'tox', label: 'Taw', delivery: 'direct' }, { id: 'simplex', label: 'Relays', delivery: 'relays' }];
  assert.deepEqual(routePolicyChoices(routes), [
    ['tox', 'Taw only: direct to the contact'],
    ['simplex', 'Relays only: through a relay'],
    ['auto', 'Either: direct to the contact when it can be reached, otherwise through a relay'],
  ]);
  assert.deepEqual(routePolicyChoices([routes[1], routes[0]]).map(([v]) => v), ['simplex', 'tox', 'auto']);
  assert.deepEqual(routePolicyChoices([{ id: 'a', label: 'A', delivery: 'relays' }, { id: 'b', label: 'B', delivery: 'other' }]), [
    ['a', 'A only: through a relay'],
    ['b', 'B only'],
    ['auto', 'Either route'],
  ]);
});

test('the route policy words rank no route and name no situation', async () => {
  const { ROUTE_POLICY_WORDS, routePolicyChoices } = await import('../../desktop/renderer/words.js');
  const routes = [{ id: 'tox', label: 'Taw', delivery: 'direct' }, { id: 'simplex', label: 'Relays', delivery: 'relays' }];
  for (const words of [ROUTE_POLICY_WORDS, ...routePolicyChoices(routes).map(([, shown]) => shown)]) {
    assert.doesNotMatch(words, /safe(ly|r)?\b|secure|private|privacy|anonym|hid(e|den|ing)|protect|guarantee|always|never|better|best|recommend|faster|slower/i, words);
  }
});

test('the fall-back consent words reuse the relay delivery words, rank no route and name no situation', async () => {
  const { CONFIRM_FALLBACK_WORDS, FALLBACK_PENDING_WORDS, fallbackAsked } = await import('../../desktop/renderer/words.js');
  assert.equal(FALLBACK_PENDING_WORDS, 'Messages go through a relay until you confirm.');
  assert.equal(CONFIRM_FALLBACK_WORDS, 'Confirm');
  for (const words of [FALLBACK_PENDING_WORDS, CONFIRM_FALLBACK_WORDS]) {
    assert.doesNotMatch(words, /safe(ly|r)?\b|secure|private|privacy|anonym|hid(e|den|ing)|protect|guarantee|always|never|better|best|recommend|faster|slower/i, words);
  }
  assert.equal(fallbackAsked({ firstFallback: 'ask' }), true);
  for (const policy of [{ firstFallback: 'silent' }, {}, undefined, null]) assert.equal(fallbackAsked(policy), false);
});

test('the settings words make no promise and name no situation', async () => {
  const { NEXT_START_WORDS, NOT_VERIFIED_WORDS, SETTING_WORDS } = await import('../../desktop/renderer/words.js');
  const all = [NEXT_START_WORDS, NOT_VERIFIED_WORDS, ...Object.values(SETTING_WORDS).flatMap((w) => [w.label, ...w.values.map(([, , shown]) => shown)])];
  for (const words of all) assert.doesNotMatch(words, /safe(ly|r)?\b|secure|private|privacy|anonym|hid(e|den|ing)|protect|guarantee|always|never|unverified/i, words);
});

const COPY_RULES_BANNED = [
  'never', 'nothing', 'permanently', 'forever', 'untraceable', 'undetectable', "can't be linked", 'cannot be linked', 'no way to tell',
  'nothing to subpoena', 'plausible deniability is complete', 'military-grade', 'unbreakable', 'NSA-proof', 'evade', 'evasion',
  'seized', 'seizure', 'expect bugs',
];

test('the copy rules\' banned words still hold seizure and evasion, not audiences', () => {
  assert.ok(COPY_RULES_BANNED.includes('seized'));
  assert.ok(COPY_RULES_BANNED.includes('evade'));
  assert.ok(!COPY_RULES_BANNED.includes('journalists'));
});

test('the halves\' words hold none of the copy rules\' banned words', () => {
  const forms = [halvesWords(['Tox', 'SimpleX']), halvesWords(['Tox']), halvesWords([]), halvesWords()];
  const words = [...forms, ...Object.values(HALF_WORDS).flatMap(({ label, hint }) => [label, hint])];
  assert.deepEqual(Object.keys(HALF_WORDS).sort(), ['direct', 'tor']);
  for (const text of words) {
    for (const banned of COPY_RULES_BANNED) {
      assert.doesNotMatch(text, new RegExp(`(^|\\W)${banned}($|\\W)`, 'i'), `${banned} in ${text}`);
    }
  }
  for (const text of forms) assert.doesNotMatch(text, /half/i, text);
});

test('halvesWords names each of the brand\'s networks, and the forms differ by label count', () => {
  const two = halvesWords(['Tox', 'SimpleX']);
  const one = halvesWords(['Tox']);
  const none = halvesWords([]);
  assert.ok(two.includes('Tox') && two.includes('SimpleX'));
  assert.ok(one.includes('Tox') && !one.includes('SimpleX'));
  assert.equal(new Set([two, one, none]).size, 3);
  assert.equal(halvesWords(), none);
});

test('the per-network group words name the network', () => {
  assert.equal(newNetworkGroupWords('SimpleX'), '+ New SimpleX Group');
  assert.equal(newNetworkGroupTitle('Tox'), 'New Tox Group');
  assert.equal(groupNetworkWords('Tox'), 'Group messages go over Tox.');
});

test('unlockStageWords: one line per stage, the create words before the host answers, a whole percent from 0 to 100', () => {
  assert.equal(unlockStageWords('unlock', null), 'Unlocking profile…');
  assert.equal(unlockStageWords('create', { stage: null }), 'Creating profile…');
  assert.equal(unlockStageWords('create', { stage: 'profile' }), 'Creating profile…');
  assert.equal(unlockStageWords('unlock', { stage: 'tor', bootstrap: 45 }), 'Starting Tor… 45%');
  assert.deepEqual([-5, 12.7, 250, NaN, undefined, '40'].map(torPercent), [0, 12, 100, 0, 0, 0]);
});

test('the direct route offer question names the IP address only outside the Tor half', async () => {
  const { DELIVERY_WORDS, DIRECT_ADDRESS_WORDS, routeOfferWords } = await import('../../desktop/renderer/words.js');
  const offer = { name: 'Alice', label: 'Taw', delivery: 'direct', byAddress: true };
  assert.equal(routeOfferWords({ ...offer, half: 'direct' }).at(-1), `${DELIVERY_WORDS.direct} ${DIRECT_ADDRESS_WORDS}`);
  assert.equal(routeOfferWords(offer).at(-1), `${DELIVERY_WORDS.direct} ${DIRECT_ADDRESS_WORDS}`);
  assert.equal(routeOfferWords({ ...offer, half: 'tor' }).at(-1), DELIVERY_WORDS.direct);
  assert.equal(routeOfferWords({ ...offer, delivery: 'relays', half: 'direct' }).at(-1), DELIVERY_WORDS.relays);
});
