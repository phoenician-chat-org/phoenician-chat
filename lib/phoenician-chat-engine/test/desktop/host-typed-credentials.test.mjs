import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePassphraseCredential } from '../../lib/phoenician-core/js/lib/strength.js';
import { CREDENTIAL_WORDS } from '../../src/text/credentials.js';
import { makeHost, modesFor } from './helpers.mjs';

const utf8 = (s) => new TextEncoder().encode(s);
const zeroed = (...buffers) => buffers.every((bytes) => bytes.every((b) => b === 0));
const NORMAL = 'harbour lantern copper 7';
const DURESS = 'orchard falcon marble 3';
const NEXT = 'meadow kettle signal 9';
const weakScorer = async (pass) => ({ score: pass === NEXT ? 0 : 4, warning: '' });

async function typedHost(t, makeNet, options = {}) {
  const h = await makeHost(t, makeNet(), options);
  await h.value('profile:create', { pin: NORMAL, confirm: NORMAL });
  const change = (arg) => h.host.handlers['profile:change-credentials'](arg);
  const address = async () => (await h.value('chat:overview')).myToxId;
  const unlockWith = async (pin) => {
    await h.value('session:lock');
    return h.value('profile:unlock', { pin });
  };
  return {
    ...h, change, address, unlockWith,
  };
}

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: typed credentials get the change channel and never the rekey channel`, async (t) => {
    const { host } = await makeHost(t, makeNet());
    assert.equal(host.channels.includes('profile:change-credentials'), true);
    assert.equal(host.channels.includes('profile:rekey'), false);
  });

  test(`${mode}: a typed passphrase changes with its confirm, and the old one stops opening the profile`, async (t) => {
    const h = await typedHost(t, makeNet);
    const before = await h.address();
    const given = [utf8(NORMAL), utf8(NEXT), utf8(NEXT)];
    assert.deepEqual(await h.change({
      current: given[0], normal: given[1], normalConfirm: given[2], duressMode: 'keep',
    }), { ok: true, value: true });
    assert.ok(zeroed(...given));
    assert.equal(await h.unlockWith(NORMAL), false);
    assert.equal(await h.value('profile:unlock', { pin: NEXT }), true);
    assert.equal(await h.address(), before);
  });

  test(`${mode}: a duress passphrase set with no new normal one opens the duress branch`, async (t) => {
    const h = await typedHost(t, makeNet);
    const before = await h.address();
    const given = [utf8(NORMAL), utf8(DURESS), utf8(DURESS)];
    assert.deepEqual(await h.change({
      current: given[0], duress: given[1], duressConfirm: given[2], duressMode: 'set',
    }), { ok: true, value: true });
    assert.ok(zeroed(...given));
    assert.equal(await h.unlockWith(DURESS), true);
    assert.notEqual(await h.address(), before);
  });

  test(`${mode}: removing the duress passphrase stops it opening the profile and keeps the normal one`, async (t) => {
    const h = await typedHost(t, makeNet);
    const before = await h.address();
    await h.value('profile:change-credentials', {
      current: utf8(NORMAL), duress: utf8(DURESS), duressConfirm: utf8(DURESS), duressMode: 'set',
    });
    const current = utf8(NORMAL);
    assert.deepEqual(await h.change({ current, duressMode: 'remove' }), { ok: true, value: true });
    assert.ok(zeroed(current));
    assert.equal(await h.unlockWith(DURESS), false);
    assert.equal(await h.value('profile:unlock', { pin: NORMAL }), true);
    assert.equal(await h.address(), before);
  });

  test(`${mode}: a short, weak or unconfirmed new passphrase is refused with create's message and changes nothing`, async (t) => {
    const h = await typedHost(t, makeNet);
    const refusal = async (pass, confirm) => (await validatePassphraseCredential({ pass, confirm, scoreFn: async () => ({ score: 4, warning: '' }) })).message;
    for (const [pass, confirm] of [['abc', 'abc'], [NEXT, `${NEXT}x`]]) {
      const expected = await refusal(pass, confirm);
      const normal = [utf8(NORMAL), utf8(pass), utf8(confirm)];
      assert.deepEqual(await h.change({
        current: normal[0], normal: normal[1], normalConfirm: normal[2], duressMode: 'keep',
      }), { ok: false, error: expected });
      const duress = [utf8(NORMAL), utf8(pass), utf8(confirm)];
      assert.deepEqual(await h.change({
        current: duress[0], duress: duress[1], duressConfirm: duress[2], duressMode: 'set',
      }), { ok: false, error: expected });
      assert.ok(zeroed(...normal, ...duress));
    }
    assert.deepEqual(await h.change({ current: utf8(NORMAL), normal: utf8(NEXT), duressMode: 'keep' }), { ok: false, error: await refusal(NEXT, null) });
    await h.value('session:lock');
    for (const pin of ['abc', NEXT]) assert.equal(await h.value('profile:unlock', { pin }), false);
    assert.equal(await h.value('profile:unlock', { pin: NORMAL }), true);

    const weak = await typedHost(t, makeNet, { scorePassphrase: weakScorer });
    const expected = (await validatePassphraseCredential({ pass: NEXT, confirm: NEXT, scoreFn: weakScorer })).message;
    assert.equal(typeof expected, 'string');
    assert.deepEqual(await weak.change({
      current: utf8(NORMAL), duress: utf8(NEXT), duressConfirm: utf8(NEXT), duressMode: 'set',
    }), { ok: false, error: expected });
  });

  test(`${mode}: a duress passphrase equal to the current one is refused with the different-credential words`, async (t) => {
    const h = await typedHost(t, makeNet, { rooms: false });
    const { error } = await h.change({
      current: utf8(NORMAL), duress: utf8(NORMAL), duressConfirm: utf8(NORMAL), duressMode: 'set',
    });
    assert.equal(error, CREDENTIAL_WORDS.typed.different);
  });

  test(`${mode}: a wrong current passphrase takes the unlock failure delay on every mode`, async (t) => {
    const delay = 150;
    const h = await typedHost(t, makeNet, { unlockFailureDelayMs: delay });
    for (const arg of [
      { normal: utf8(NEXT), normalConfirm: utf8(NEXT), duressMode: 'keep' },
      { duress: utf8(DURESS), duressConfirm: utf8(DURESS), duressMode: 'set' },
      { duressMode: 'remove' },
    ]) {
      const started = Date.now();
      assert.deepEqual(await h.change({ current: utf8('not the passphrase 1'), ...arg }), { ok: true, value: false });
      assert.ok(Date.now() - started >= delay - 5, arg.duressMode);
    }
  });

  test(`${mode}: confirms that are not bytes are refused as a malformed request`, async (t) => {
    const h = await typedHost(t, makeNet);
    for (const arg of [
      { normal: utf8(NEXT), normalConfirm: NEXT, duressMode: 'keep' },
      { duress: utf8(DURESS), duressConfirm: [1, 2], duressMode: 'set' },
    ]) assert.equal((await h.change({ current: utf8(NORMAL), ...arg })).error, 'invalid request');
  });
}
