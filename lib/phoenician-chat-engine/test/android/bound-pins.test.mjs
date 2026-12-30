import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CREDENTIAL_WORDS, SCREEN_LOCK_PENDING } from '../../src/text/credentials.js';
import { SAVE_FAILED_WORDS } from '../../desktop/renderer/words.js';

const read = (rel) => fs.readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(?<![:"])\/\/.*$/gm, '');
const KT = 'android/app/src/main/kotlin/chat/phoenician/engine/';
const kotlin = (name) => stripComments(read(`${KT}${name}`));
const AUTH = kotlin('ScreenLockAuth.kt');
const BOUND = kotlin('BoundPins.kt');
const PIN = kotlin('PinActivity.kt');
const KEEP = kotlin('KeepWipePinActivity.kt');
const DURESS = kotlin('DuressActivity.kt');
const CREDENTIALS = kotlin('CredentialsActivity.kt');
const REKEY = kotlin('RekeyActivity.kt');
const STRINGS = read('android/app/src/main/res/values/strings.xml');
const KOTLIN_FILES = fs.readdirSync(fileURLToPath(new URL(`../../${KT}`, import.meta.url)));

const between = (src, from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from) + 1));
const stringOf = (name) => new RegExp(`<string name="${name}">([^<]*)</string>`).exec(STRINGS)?.[1].replace(/\\'/g, "'");

test('every typed PIN is bound under each listed id, and an id is left out only when its key is invalidated or it is the pending target', () => {
  const under = between(AUTH, 'fun bindUnder(', 'fun bindEach(');
  assert.match(under, /if \(ids == null\) \{\s*bind\(activity, pins\.filter \{ it\.isNotEmpty\(\) \}, screenLock,/, 'without rooms the old single bind stays');
  assert.match(under, /bindEach\(activity, ids\.ids, screenLock, typed\[perPin\.size\], ids\.newId,/);
  assert.match(under, /val kept = ids\.ids\.indices\.filter \{ j -> perPin\.all \{ it\[j\] is DeviceKeys\.Bind\.Bound \} \}/, 'an id left out for one PIN is left out for all');
  assert.match(under, /if \(kept\.isEmpty\(\)\) \{\s*wipe\(\)\s*return onFailure\(Failure\.KEY_INVALIDATED\)/);
  assert.match(under, /if \(j !in kept && it is DeviceKeys\.Bind\.Bound\) it\.hex\.fill\(0\)/, 'a value bound under a dropped id is wiped');
  assert.match(under, /if \(pin\.isEmpty\(\)\) kept\.map \{ ByteArray\(0\) \}/, 'a PIN not given is one empty field per id');
  assert.match(under, /onBound\(BoundPins\(kept\.map \{ ids\.ids\[it\] \}, fields\)\)/);

  const each = between(AUTH, 'fun bindEach(', 'private fun authorisedMac(');
  assert.match(each, /if \(ids\[results\.size\] == triedOnly\) \{\s*results\.add\(DeviceKeys\.Bind\.Skipped\)/, 'only the pending target may fail without ending the attempt');
  assert.equal((each.match(/results\.add\(DeviceKeys\.Bind\.Invalidated\)/g) ?? []).length, 3);
  assert.equal((each.match(/fail\((Failure\.REFUSED|failure)\) \{ bindNext\(\) \}/g) ?? []).length, 4);
  assert.match(each, /HardwareKeys\.bindPin\(pin, mac\)/);

  assert.match(BOUND, /fun from\(state: JSONObject\?\): BindingIds\?/);
  assert.match(BOUND, /NodeRuntime\.request\("profile:binding-ids", ""\)/);
  assert.match(BOUND, /val all = \(1\.\.copies\)\.flatMap \{ fields \}\s*return CredentialsActivity\.frame\(all\)\.also \{ wipe\(\) \}/);
  assert.match(BOUND, /if \(bindings != null\) put\("bindings", JSONArray\(bindings\)\)/);
});

test('every PIN screen reads the ids to bind under, binds before Node sees the PIN, and sends the ids beside the framed fields', () => {
  for (const name of ['PinActivity.kt', 'NormalPinActivity.kt', 'DuressActivity.kt', 'NewIdentityActivity.kt', 'KeepWipePinActivity.kt']) {
    const src = kotlin(name);
    const read = src.indexOf('BindingIds.read {');
    const bind = src.indexOf('ScreenLockAuth.bindUnder(');
    assert.ok(read > 0 && read < bind, `${name} reads the ids first`);
    assert.match(src, /\.withBindings\(/, name);
    assert.match(src, /\.secret\((copies = [^)]*)?\)/, name);
    assert.doesNotMatch(src, /String\(raw|String\(typed|toString\(Charsets/, name);
  }
});

test('after an unlock that asks, the keep-Wipe-PIN screen opens above the app; Skip and Back answer with an empty secret, Keep with the PIN bound per id', () => {
  const after = between(PIN, 'private fun openAfterUnlock()', 'private fun openAfterCreate()');
  assert.match(after, /optBoolean\("keepWipePin"\) == true/);
  assert.match(after, /startActivities\(arrayOf\(main, Intent\(this, KeepWipePinActivity::class\.java\)\)\)/);
  for (const guard of [/FLAG_SECURE/, /if \(!Session\.unlocked\) return finish\(\)/, /Session\.onLock\(onLock\)/, /Session\.offLock\(onLock\)/, /Session\.touch\(\)/, /private val onLock: \(\) -> Unit = \{ finish\(\) \}/]) {
    assert.match(KEEP, guard);
  }
  assert.match(KEEP, /NodeRuntime\.request\("profile:keep-wipe-pin", "", ByteArray\(0\)\) \{ finish\(\) \}/);
  assert.match(KEEP, /OnBackInvokedCallback \{ skip\(\) \}/);
  assert.match(between(KEEP, 'override fun onBackPressed()', 'private fun buildUi('), /skip\(\)/);
  assert.match(KEEP, /NodeRuntime\.request\("profile:keep-wipe-pin", if \(arg\.length\(\) == 0\) "" else arg\.toString\(\), bound\.secret\(\)\)/);
  assert.match(KEEP, /reply\.optBoolean\("value"\) -> \{\s*Attempts\.reset\(this\)\s*finish\(\)\s*\}\s*else -> showError\(getString\(R\.string\.incorrect_pin\)\)/);
});

test('the keep-Wipe-PIN screen shares the unlock screen\'s wrong-PIN count: wait check, count before the request, uncount on an error reply, reset when kept; Skip and Back never count or wait', () => {
  const keep = between(KEEP, 'private fun keep()', 'private fun send(');
  const wait = keep.indexOf('Attempts.waitSeconds(this)');
  assert.ok(wait > 0 && wait < keep.indexOf('PinActivity.takeUtf8(pin.text)'), 'the wait check comes before the PIN is taken');
  assert.match(keep, /if \(wait > 0\) \{\s*pin\.text\.clear\(\)\s*return showError\(getString\(R\.string\.too_many_attempts, wait\)\)\s*\}/);
  assert.doesNotMatch(keep, /Attempts\.count/);
  const send = between(KEEP, 'private fun send(', 'private fun skip(');
  assert.ok(send.indexOf('val before = Attempts.count(this)') >= 0 && send.indexOf('val before = Attempts.count(this)') < send.indexOf('NodeRuntime.request('), 'counted before the request');
  assert.match(send, /!reply\.optBoolean\("ok"\) -> \{\s*Attempts\.uncount\(this, before\)\s*showError\(/);
  assert.equal((send.match(/Attempts\.reset\(this\)/g) ?? []).length, 1);
  assert.doesNotMatch(between(KEEP, 'private fun skip()', 'private fun showError('), /Attempts\./);
  assert.doesNotMatch(between(KEEP, 'override fun onBackPressed()', 'private fun buildUi('), /Attempts\./);
  assert.equal((KEEP.match(/Attempts\./g) ?? []).length, 4);
  const session = stripComments(read(`${KT}Session.kt`));
  assert.match(session, /private const val BACKOFF_FREE_ATTEMPTS = 5\b/, 'six wrong PINs give the first wait');
  assert.match(session, /private const val BACKOFF_FIRST_WAIT_MS = 30_000L/);
});

test('the lost-Wipe-PIN notice shows on the Wipe PIN page only, and the PIN screen shows the save-failed line from app:state', () => {
  const users = KOTLIN_FILES.filter((f) => /R\.string\.wipe_pin_lost|"wipePinLost"/.test(kotlin(f)));
  assert.deepEqual(users, ['DuressActivity.kt']);
  assert.match(DURESS, /wipePinLost = JSONObject\(json\)\.optJSONObject\("value"\)\?\.optBoolean\("wipePinLost"\) == true/);
  assert.match(DURESS, /lost\.visibility = if \(wipePinLost\) View\.VISIBLE else View\.GONE/);
  assert.match(between(DURESS, 'private fun showNewStep()', 'private fun '), /showLost\(\)/);
  assert.match(PIN, /if \(state\.optBoolean\("saveFailed"\)\) error\.text = getString\(R\.string\.save_failed\)/);
});

test('the native words are the host\'s words', () => {
  const words = CREDENTIAL_WORDS.native;
  assert.equal(stringOf('keep_wipe_title'), words.keepTitle);
  assert.equal(stringOf('keep_wipe_text'), words.keepText);
  assert.equal(stringOf('wipe_pin_lost'), words.lostText);
  assert.equal(stringOf('save_failed'), SAVE_FAILED_WORDS);
  assert.equal(words.lostText, "Your Wipe PIN wasn't kept and doesn't wipe anything now. Set it again, or remove it.");
  assert.equal(SCREEN_LOCK_PENDING, 'Open each profile once to finish the last screen-lock change first.');
  assert.equal(stringOf('screen_lock_pending'), 'The last screen-lock change finishes when each profile has been opened once.');
  assert.equal(stringOf('rekey_rooms_note'), 'Each profile on this phone switches to this setting the next time it is opened. The app then locks.');
});

test('with rooms the screen-lock switch shows the room setting, is locked while a change can\'t go either way, and its screen sends no PIN', () => {
  assert.match(CREDENTIALS, /val screenLockOn = rooms\?\.optBoolean\("on"\) \?: Settings\.screenLockAtUnlock\(this\)/);
  assert.match(CREDENTIALS, /toggle\.isEnabled = rooms\?\.optBoolean\("toggles", true\) \?: true/);
  assert.match(CREDENTIALS, /if \(pending\) text\(R\.string\.screen_lock_pending, color = R\.color\.text\) else null/);
  assert.match(CREDENTIALS, /\.putExtra\(RekeyActivity\.EXTRA_ROOMS, rooms != null\)/);
  assert.match(REKEY, /if \(rooms\) return buildRoomsUi\(\)/);
  const toggle = between(REKEY, 'private fun toggleRooms()', 'private fun pinField(');
  assert.match(toggle, /JSONObject\(\)\.put\("profiles", 0\)\.put\("screenLock", turnOn\)/);
  assert.match(toggle, /NodeRuntime\.request\("profile:rekey", arg, ByteArray\(0\)\)/);
  assert.doesNotMatch(toggle, /ScreenLockAuth|takeUtf8|collected/);
  const saved = between(PIN, 'private fun screenLockSaved(', 'private fun ');
  assert.match(saved, /if \(roomScreenLock == null\) Settings\.setScreenLockAtUnlock\(this, on\) else roomScreenLock = on/, 'with rooms the old file\'s setting, which picks id 0\'s key, is left alone');
});
