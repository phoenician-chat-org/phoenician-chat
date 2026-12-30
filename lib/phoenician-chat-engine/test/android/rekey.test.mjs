import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createDispatcher } from '../../android/node/dispatch.js';
import { MAX_REKEY_PROFILES, MIN_NEW_PIN_LENGTH } from '../../desktop/host.js';
import { CREDENTIAL_WORDS, PROFILE_FILE_UNREADABLE } from '../../src/text/credentials.js';
import { roomUnlockText } from '../../src/text/warnings.js';
import { MODES, modesFor } from '../engine/helpers.mjs';
import { tempDir, slotPath } from '../helpers.mjs';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import { openProfiles, createDesktopHost } from '../fast-kdf.mjs';

const utf8 = (s) => new TextEncoder().encode(s);
const zeroed = (bytes) => bytes.every((b) => b === 0);
const oldKey = (pin) => `old-binding:${pin}`;
const newKey = (pin) => `new-binding:${pin}`;

function framed(...fields) {
  const parts = fields.map(utf8);
  const out = [];
  parts.forEach((p, i) => {
    if (i < parts.length - 1) out.push(p.length >> 8, p.length & 0xff);
    out.push(...p);
  });
  return new Uint8Array(out);
}

const rekeySecret = (...profiles) => framed(...profiles.flatMap(([pin, duress = null]) => [oldKey(pin), newKey(pin), duress ? newKey(duress) : '']));
const rekeyArg = (profiles, screenLock) => JSON.stringify({ profiles, screenLock });

async function device(t, makeNet, pins, { bind = oldKey, failureDelayMs = 0 } = {}) {
  const net = makeNet();
  const dataDir = await tempDir();
  const hardware = createFakeHardware();
  const profiles = await openProfiles(dataDir, { drivers: [net.driver], hardware });
  const slotIds = [];
  for (const { normal, duress = null } of pins) {
    const session = await profiles.create({ normalPin: utf8(bind(normal)), duressPin: duress && utf8(bind(duress)) });
    slotIds.push(session.slotId);
    session.lock();
  }
  await profiles.close();
  const host = createDesktopHost({
    dataDir, drivers: [net.driver], send: () => {}, unlockFailureDelayMs: failureDelayMs, nativeCredentials: true, hardware,
  });
  t.after(() => host.close());
  const dispatch = createDispatcher(host);
  const state = async () => (await dispatch('app:state', '')).value;
  const unlock = (pin) => dispatch('profile:unlock', '', utf8(pin));
  return {
    dispatch, state, unlock, dataDir, hardware, slotIds,
  };
}

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: the re-key over the bridge needs an unlocked session, then moves every profile, locks and reports the setting`, async (t) => {
    const { dispatch, state, unlock } = await device(t, makeNet,[{ normal: '111111', duress: '999999' }, { normal: '222222' }]);
    assert.deepEqual(await state(), {
      hasProfiles: true, unlocked: false, credentials: 'native', profileCount: 2, screenLockAtUnlock: false,
    });

    const whileLocked = rekeySecret(['111111'], ['222222']);
    assert.equal((await dispatch('profile:rekey', rekeyArg(2, true), whileLocked)).ok, false);
    assert.ok(zeroed(whileLocked));

    assert.equal((await unlock(oldKey('222222'))).value, true);
    const secret = rekeySecret(['111111', '888888'], ['222222']);
    assert.deepEqual(await dispatch('profile:rekey', rekeyArg(2, true), secret), { ok: true, value: true });
    assert.ok(zeroed(secret));
    assert.deepEqual(await state(), {
      hasProfiles: true, unlocked: false, credentials: 'native', profileCount: 2, screenLockAtUnlock: true,
    });

    for (const stale of [oldKey('111111'), oldKey('222222'), oldKey('999999'), newKey('999999')]) {
      assert.equal((await unlock(stale)).value, false, stale);
    }
    for (const pin of [newKey('111111'), newKey('222222'), newKey('888888')]) {
      assert.equal((await unlock(pin)).value, true, pin);
      await dispatch('session:lock', '');
    }
  });

  test(`${mode}: an unlock or a re-key whose key store doesn't answer says to try again, alike for both PINs, and the next one works`, async (t) => {
    const { dispatch, state, unlock, hardware } = await device(t, makeNet, [{ normal: '111111', duress: '999999' }]);
    const { unwrap } = hardware;
    const silentOnce = () => {
      hardware.unwrap = (blob) => {
        hardware.unwrap = unwrap;
        unwrap(blob);
        return null;
      };
    };
    const tryAgain = { ok: false, error: roomUnlockText('UNLOCK_ERROR') };
    for (const pin of ['111111', '999999']) {
      silentOnce();
      assert.deepEqual(await unlock(oldKey(pin)), tryAgain, pin);
    }
    assert.equal((await unlock(oldKey('111111'))).value, true);
    silentOnce();
    assert.deepEqual(await dispatch('profile:rekey', rekeyArg(1, true), rekeySecret(['111111', '888888'])), tryAgain);
    assert.equal((await state()).screenLockAtUnlock, false);
    assert.equal((await unlock(oldKey('111111'))).value, true);
    assert.deepEqual(await dispatch('profile:rekey', rekeyArg(1, true), rekeySecret(['111111', '888888'])), { ok: true, value: true });
    assert.equal((await unlock(newKey('111111'))).value, true);
  });

  test(`${mode}: the setting is one for the install: turning it on again, or to what it is, changes nothing`, async (t) => {
    const { dispatch, state, unlock } = await device(t, makeNet,[{ normal: '111111' }]);
    await unlock(oldKey('111111'));
    assert.equal((await dispatch('profile:rekey', rekeyArg(1, false), rekeySecret(['111111']))).ok, false);
    assert.equal((await state()).unlocked, true);
    assert.equal((await unlock(oldKey('111111'))).ok, false);
  });

  test(`${mode}: an install with no profile switches the setting from the locked screen, one with a profile does not`, async (t) => {
    const empty = await device(t, makeNet,[]);
    assert.deepEqual(await empty.dispatch('profile:rekey', rekeyArg(0, true), new Uint8Array(0)), { ok: true, value: true });
    assert.equal((await empty.state()).screenLockAtUnlock, true);
    assert.deepEqual(await empty.dispatch('profile:rekey', rekeyArg(0, false), new Uint8Array(0)), { ok: true, value: true });
    assert.equal((await empty.state()).screenLockAtUnlock, false);

    const used = await device(t, makeNet,[{ normal: '111111' }]);
    assert.deepEqual(await used.dispatch('profile:rekey', rekeyArg(0, true), new Uint8Array(0)), { ok: true, value: false });
    assert.equal((await used.state()).screenLockAtUnlock, false);
    assert.equal((await used.unlock(oldKey('111111'))).value, true);
  });

  test(`${mode}: the page cannot re-key, and malformed re-key requests are refused and wiped`, async (t) => {
    const { dispatch, state, unlock } = await device(t, makeNet,[{ normal: '111111' }]);
    await unlock(oldKey('111111'));
    assert.equal((await dispatch('profile:rekey', rekeyArg(1, true))).ok, false);
    for (const [json, secret] of [
      [rekeyArg(2, true), rekeySecret(['111111'])],
      [rekeyArg(-1, true), rekeySecret(['111111'])],
      [rekeyArg(1.5, true), rekeySecret(['111111'])],
      [rekeyArg(MAX_REKEY_PROFILES + 1, true), rekeySecret(['111111'])],
      [rekeyArg(0, true), utf8('x')],
      [rekeyArg(1, 'yes'), rekeySecret(['111111'])],
      [JSON.stringify({ profiles: 1 }), rekeySecret(['111111'])],
      ['', rekeySecret(['111111'])],
      [rekeyArg(1, true), framed('', newKey('111111'), '')],
      [rekeyArg(1, true), framed(oldKey('111111'), '', '')],
    ]) {
      assert.equal((await dispatch('profile:rekey', json, secret)).ok, false, json);
      assert.ok(zeroed(secret), json);
    }
    assert.deepEqual(await state(), {
      hasProfiles: true, unlocked: true, credentials: 'native', profileCount: 1, screenLockAtUnlock: false,
    });
  });

  test(`${mode}: a short PIN replaced in a re-key stays as it was when another profile's PIN is wrong`, async (t) => {
    const asTyped = (pin) => pin;
    const { dispatch, state, unlock } = await device(t, makeNet,[{ normal: '1111' }, { normal: '333333' }], { bind: asTyped });
    await unlock('1111');
    assert.deepEqual(await dispatch('profile:rekey', rekeyArg(2, true), framed('1111', '222222', '', '777777', '777777', '')), { ok: true, value: false });
    assert.equal((await state()).screenLockAtUnlock, false);
    await dispatch('session:lock', '');
    assert.equal((await unlock('222222')).value, false);
    assert.equal((await unlock('1111')).value, true);
  });
}

for (const [mode, makeNet] of Object.entries(MODES)) {
  test(`${mode}: a refused re-key leaves the session open and the profiles as they were`, async (t) => {
    const answers = [];
    for (const typed of ['333333', '999999']) {
      const { dispatch, state, unlock } = await device(t, makeNet,[{ normal: '111111', duress: '999999' }]);
      await unlock(oldKey('111111'));
      const secret = rekeySecret([typed]);
      answers.push(await dispatch('profile:rekey', rekeyArg(1, true), secret));
      assert.ok(zeroed(secret));
      assert.deepEqual(await state(), {
        hasProfiles: true, unlocked: true, credentials: 'native', profileCount: 1, screenLockAtUnlock: false,
      });
      await dispatch('session:lock', '');
      assert.equal((await unlock(oldKey('111111'))).value, true);
    }
    assert.deepEqual(answers, [{ ok: true, value: false }, { ok: true, value: false }]);
  });

  test(`${mode}: a re-key takes no new credential under the new-credential minimum, normal or duress alike, and changes nothing when it refuses`, async (t) => {
    const asTyped = (pin) => pin;
    const { dispatch, state, unlock } = await device(t, makeNet,[{ normal: '1111' }, { normal: '333333' }], { bind: asTyped });
    const words = CREDENTIAL_WORDS.native;
    await unlock('333333');
    for (const fields of [
      ['1111', '1111', '', '333333', '333333', ''],
      ['1111', '222222', '4444', '333333', '333333', ''],
      ['1111', '222222', '', '333333', '333333', '55555'],
    ]) {
      const secret = framed(...fields);
      assert.deepEqual(await dispatch('profile:rekey', rekeyArg(2, true), secret), { ok: false, error: words.tooShort(MIN_NEW_PIN_LENGTH) });
      assert.ok(zeroed(secret));
    }
    assert.deepEqual(await state(), {
      hasProfiles: true, unlocked: true, credentials: 'native', profileCount: 2, screenLockAtUnlock: false,
    });

    assert.deepEqual(await dispatch('profile:rekey', rekeyArg(2, true), framed('1111', '222222', '666666', '333333', '333333', '')), { ok: true, value: true });
    assert.equal((await state()).screenLockAtUnlock, true);
    assert.equal((await unlock('1111')).value, false);
    for (const pin of ['222222', '333333', '666666']) {
      assert.equal((await unlock(pin)).value, true, pin);
      await dispatch('session:lock', '');
    }
  });

  test(`${mode}: a duress PIN equal to the profile's own or another profile's PIN is refused before anything changes`, async (t) => {
    const { dispatch, state, unlock } = await device(t, makeNet,[{ normal: '111111' }, { normal: '222222' }]);
    await unlock(oldKey('111111'));
    for (const profiles of [[['111111', '111111'], ['222222']], [['111111', '222222'], ['222222']]]) {
      assert.equal((await dispatch('profile:rekey', rekeyArg(2, true), rekeySecret(...profiles))).ok, false);
    }
    assert.equal((await state()).unlocked, true);
    await dispatch('session:lock', '');
    assert.equal((await unlock(oldKey('222222'))).value, true);
  });
}

function filesOf(dataDir) {
  const out = {};
  const walk = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) walk(full);
      else out[path.relative(dataDir, full)] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  walk(dataDir);
  return out;
}

function recordDelays(t) {
  const delays = [];
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', function recordedTimeout(fn, ms, ...rest) {
    delays.push(ms);
    return real.call(this, fn, ms, ...rest);
  });
  return delays;
}

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: with a profile file unreadable, the re-key gives one refusal for every PIN, at once, and writes nothing`, async (t) => {
    const failureDelayMs = 437;
    const env = await device(t, makeNet, [{ normal: '111111', duress: '999999' }, { normal: '222222' }], { failureDelayMs });
    const delays = recordDelays(t);
    assert.equal((await env.unlock(oldKey('111111'))).value, true);
    assert.deepEqual(await env.dispatch('profile:rekey', rekeyArg(2, true), rekeySecret(['111111'], ['333333'])), { ok: true, value: false });
    assert.ok(delays.includes(failureDelayMs));

    const original = await fs.readFile(slotPath(env.dataDir, env.slotIds[1]));
    await fs.writeFile(slotPath(env.dataDir, env.slotIds[1]), '{not json');
    const replies = [];
    for (const [session, typed] of [['111111', '111111'], ['999999', '999999'], ['111111', '333333']]) {
      await env.dispatch('session:lock', '');
      assert.equal((await env.unlock(oldKey(session))).value, true, session);
      const files = filesOf(env.dataDir);
      const counts = env.hardware.counts();
      const keys = [...env.hardware.keys.keys()].sort();
      delays.length = 0;
      const secret = rekeySecret([typed]);
      const reply = await env.dispatch('profile:rekey', rekeyArg(1, true), secret);
      assert.ok(zeroed(secret));
      assert.equal(delays.includes(failureDelayMs), false, typed);
      assert.deepEqual(filesOf(env.dataDir), files, typed);
      assert.deepEqual(env.hardware.counts(), counts, typed);
      assert.deepEqual([...env.hardware.keys.keys()].sort(), keys, typed);
      assert.equal((await env.state()).unlocked, true, typed);
      replies.push(reply);
    }
    assert.equal(replies[0].ok, false);
    assert.deepEqual(replies[1], replies[0]);
    assert.deepEqual(replies[2], replies[0]);
    assert.equal(replies[0].error, PROFILE_FILE_UNREADABLE);

    await env.dispatch('session:lock', '');
    await fs.writeFile(slotPath(env.dataDir, env.slotIds[1]), original);
    assert.equal((await env.state()).screenLockAtUnlock, false);
    for (const pin of ['111111', '999999', '222222']) {
      assert.equal((await env.unlock(oldKey(pin))).value, true, pin);
      await env.dispatch('session:lock', '');
    }
  });
}
