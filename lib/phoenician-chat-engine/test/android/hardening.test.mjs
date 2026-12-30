import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MIME as DESKTOP_MIME } from '../../desktop/assets.js';
import { CONTENT_SECURITY_POLICY as DESKTOP_CSP } from '../../desktop/windowSession.js';
import { LOCKED_EVENT, MIN_NEW_PIN_LENGTH } from '../../desktop/host.js';
import { START_FAILED_WORDS } from '../../desktop/renderer/words.js';
import { CREDENTIAL_WORDS } from '../../src/text/credentials.js';
import { MEDIA_MAX_BYTES, MEDIA_TEXT_MAX_BYTES } from '../../lib/phoenician-core/js/core/media.js';
import {
  CSP, ORIGIN, WEB_ASSETS, ROOT, LEGAL_FILES, BRAND_ASSET, nodeFiles, moduleGraph, stage,
} from '../../android/assets.mjs';
import { imageJsonChars, SEALED_FILE_JSON_CHARS } from '../../android/node/dispatch.js';
import { VAULT_FILE_MAX_BYTES } from '../../lib/phoenician-core/js/lib/vault.js';
import * as fixture from '../fixtures/android/brand-assets.mjs';
import { toxLikeDriver, tempDirSync } from '../helpers.mjs';
import { ROUTE_METHODS } from '../desktop/helpers.mjs';
import { createDesktopHost } from '../fast-kdf.mjs';
import { QR_CLIPBOARD_CHANNEL } from '../../desktop/qrClipboard.js';
import { TEXT_CLIPBOARD_CHANNEL } from '../../desktop/textClipboard.js';
import { UPDATE_INSTALL_CHANNEL } from '../../desktop/updates.js';
import { DESKTOP_ENTRY_READ_CHANNEL, DESKTOP_ENTRY_SET_CHANNEL } from '../../desktop/desktopEntry.js';
import { updatesFor } from '../updates/release-server.mjs';
import { SELF_TEST_FAILED_EXIT_CODE } from '../../android/node/run.js';

const read = (rel) => fs.readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/(?<![:"])\/\/.*$/gm, '');
}

const KT = 'android/app/src/main/kotlin/chat/phoenician/engine/';
const KOTLIN_FILES = fs.readdirSync(path.join(ROOT, KT)).sort();
const MANIFEST = stripComments(read('android/app/src/main/AndroidManifest.xml'));
const MAIN = stripComments(read(`${KT}MainActivity.kt`));
const PIN = stripComments(read(`${KT}PinActivity.kt`));
const CREDENTIALS = stripComments(read(`${KT}CredentialsActivity.kt`));
const NORMAL_PIN = stripComments(read(`${KT}NormalPinActivity.kt`));
const DURESS = stripComments(read(`${KT}DuressActivity.kt`));
const AFTER_CREATE = stripComments(read(`${KT}AfterCreateActivity.kt`));
const SCAN = stripComments(read(`${KT}ScanActivity.kt`));
const GRADLE = stripComments(read('android/app/build.gradle.kts'));
const RUNTIME = stripComments(read(`${KT}NodeRuntime.kt`));
const SERVICE = stripComments(read(`${KT}TransportService.kt`));
const SESSION = stripComments(read(`${KT}Session.kt`));
const BRIDGE_JS = stripComments(read('android/web/bridge.js'));
const BRIDGE_CPP = stripComments(read('android/native/bridge.cpp'));
const RUN_JS = stripComments(read('android/node/run.js'));
const PRELOAD = stripComments(read('desktop/preload.cjs'));
const STRINGS = read('android/app/src/main/res/values/strings.xml');
const INTEGERS = read('android/app/src/main/res/values/integers.xml');
const BOOLS = read('android/app/src/main/res/values/bools.xml');

const methods = (src) => [...src.matchAll(/^\s*(\w+): (?:\w+\()?call\('([^']+)'\)/gm)].map((m) => `${m[1]}=${m[2]}`).sort();
const anyHost = () => createDesktopHost({ dataDir: '/nonexistent', drivers: [toxLikeDriver()], send: () => {} });

test('one shell for every brand: the Kotlin sources, bridge, Gradle build and CMake name no network', () => {
  assert.deepEqual(KOTLIN_FILES, [
    'AfterCreateActivity.kt', 'BoundPins.kt', 'BridgeStore.kt', 'CredentialInput.kt', 'CredentialsActivity.kt', 'DeviceKeys.kt', 'DuressActivity.kt', 'HardwareKeys.kt', 'Insets.kt', 'KeepWipePinActivity.kt', 'MainActivity.kt', 'NewIdentityActivity.kt', 'NodeRuntime.kt',
    'NormalPinActivity.kt', 'Notifier.kt', 'PinActivity.kt', 'RekeyActivity.kt', 'ScanActivity.kt', 'ScreenLockAuth.kt', 'SelfTestFailedActivity.kt', 'Session.kt', 'SwitchRow.kt', 'TransportService.kt', 'UpdateActivity.kt',
  ]);
  for (const rel of [
    ...KOTLIN_FILES.map((f) => `${KT}${f}`), 'android/app/build.gradle.kts', 'android/app/proguard-rules.pro',
    'android/app/src/main/AndroidManifest.xml', 'android/app/src/updates/AndroidManifest.xml', 'android/native/bridge.cpp', 'android/native/CMakeLists.txt',
    'android/web/bridge.js', 'android/web/index.html', 'android/node/run.js', 'android/node/dispatch.js',
    'android/settings.gradle.kts', 'android/app/src/main/res/values/strings.xml', 'android/app/src/main/res/values/themes.xml',
  ]) assert.doesNotMatch(read(rel), /tox|simplex/i, rel);
  for (const f of KOTLIN_FILES) assert.match(read(`${KT}${f}`), /^package chat\.phoenician\.engine\n/, f);
  assert.match(SESSION, /TransportService\.start\(app\)/);
  assert.match(SESSION, /TransportService\.stop\(app\)/);
  assert.match(SESSION, /class PhoenicianApp : Application\(\)/);
});

test('bridge.js exposes exactly the channels of a host with updates, under the preload\'s names and the brand\'s bridge name', () => {
  const host = createDesktopHost({
    dataDir: '/nonexistent', drivers: [toxLikeDriver()], send: () => {}, updates: updatesFor('android'),
  });
  const launcherOnly = [QR_CLIPBOARD_CHANNEL, TEXT_CLIPBOARD_CHANNEL, UPDATE_INSTALL_CHANNEL, DESKTOP_ENTRY_READ_CHANNEL, DESKTOP_ENTRY_SET_CHANNEL];
  const channels = [...BRIDGE_JS.matchAll(/call\('([^']+)'\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(channels, [...host.channels].sort());
  assert.deepEqual(methods(BRIDGE_JS), methods(PRELOAD).filter((m) => !launcherOnly.some((c) => m.endsWith(`=${c}`))));
  for (const channel of launcherOnly) assert.ok(methods(PRELOAD).some((m) => m.endsWith(`=${channel}`)), channel);
  for (const [method, channel] of Object.entries(ROUTE_METHODS)) assert.ok(methods(BRIDGE_JS).includes(`${method}=${channel}`), channel);
  assert.match(BRIDGE_JS, /onEvent: \(callback\) =>/);
  assert.match(BRIDGE_JS, /^import BRAND from '\.\/brand\.js';/m);
  assert.match(BRIDGE_JS, /delete window\.phoenicianPort/, 'the raw port is taken off window');
  assert.equal((BRIDGE_JS.match(/window\[BRAND\.bridgeName\]\s*=/g) ?? []).length, 1);
  assert.equal((BRIDGE_JS.match(/window\.\w+\s*=/g) ?? []).length, 0);
});

test('the Android index.html is the desktop one plus the CSP and the bridge, loaded first', () => {
  const android = read('android/web/index.html');
  const desktop = read('desktop/renderer/index.html');
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(android);
  assert.equal(csp?.[1], CSP);
  const stripped = android
    .replace(/\s*<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
    .replace(/\s*<script type="module" src="bridge.js"><\/script>/, '');
  assert.equal(stripped, desktop);
  assert.ok(android.indexOf('src="bridge.js"') < android.indexOf('src="app.js"'));
});

test('the CSP matches the desktop app\'s, in assets.mjs and in WebAssets.kt', () => {
  assert.equal(CSP, DESKTOP_CSP);
  const kt = /CSP = ("[^"]*"(?:\s*\+\s*"[^"]*")*)/.exec(MAIN)[1];
  assert.equal([...kt.matchAll(/"([^"]*)"/g)].map((m) => m[1]).join(''), CSP);
});

test('manifest: the application opts its WebView out of usage statistics', () => {
  const application = /<application\b[^>]*>([\s\S]*)<\/application>/.exec(MANIFEST)[1];
  const applicationLevel = application.replace(/<(activity|service|receiver|provider)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1>)/g, '');
  const metaData = new Map([...applicationLevel.matchAll(/<meta-data\b([^>]*)\/>/g)].map(([, attributes]) => {
    const attribute = (name) => new RegExp(`\\bandroid:${name}="([^"]*)"`).exec(attributes)?.[1];
    return [attribute('name'), attribute('value')];
  }));
  assert.equal(metaData.get('android.webkit.WebView.MetricsOptOut'), 'true');
});

test('manifest: no backup, no cleartext, minimal permissions, only the launcher exported', () => {
  assert.match(MANIFEST, /android:allowBackup="false"/);
  assert.match(MANIFEST, /android:fullBackupContent="false"/);
  assert.match(MANIFEST, /android:dataExtractionRules="@xml\/data_extraction_rules"/);
  assert.match(MANIFEST, /android:usesCleartextTraffic="false"/);
  assert.match(MANIFEST, /android:extractNativeLibs="true"/);
  assert.doesNotMatch(MANIFEST, /android:debuggable="true"/);
  const permissions = [...MANIFEST.matchAll(/<uses-permission android:name="([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(permissions, [
    'android.permission.CAMERA',
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_SPECIAL_USE',
    'android.permission.INTERNET',
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.USE_BIOMETRIC',
  ]);
  const components = [...MANIFEST.matchAll(/<(activity|service|receiver|provider)\b([^>]*)>/g)];
  assert.equal(components.length, 12);
  for (const [, kind, attrs] of components) {
    const exported = /android:exported="(\w+)"/.exec(attrs)?.[1];
    assert.ok(exported, `${kind} declares exported`);
    assert.equal(exported, /\.PinActivity"/.test(attrs) ? 'true' : 'false', attrs);
  }
  const rules = read('android/app/src/main/res/xml/data_extraction_rules.xml');
  for (const section of ['cloud-backup', 'device-transfer']) {
    const body = new RegExp(`<${section}>([\\s\\S]*?)</${section}>`).exec(rules)[1];
    for (const domain of ['root', 'file', 'database', 'sharedpref', 'external']) assert.match(body, new RegExp(`<exclude domain="${domain}" />`));
  }
});

test('a failed crypto self-test opens a plain error screen: Node\'s exit code, the screen, and no PIN screen after it', () => {
  assert.match(RUNTIME, new RegExp(`const val SELF_TEST_FAILED_EXIT_CODE = ${SELF_TEST_FAILED_EXIT_CODE}\\n`));
  const thread = RUNTIME.slice(RUNTIME.indexOf('Thread(null, {'), RUNTIME.indexOf('"node", 64L * 1024 * 1024'));
  assert.match(thread, /val code = startNode\(args\)\n\s+if \(code == SELF_TEST_FAILED_EXIT_CODE\) \{\n\s+main\.post \{\n\s+selfTestFailed = true\n\s+SelfTestFailedActivity\.open\(app\)/);
  assert.match(thread, /\} else \{\n\s+android\.os\.Process\.killProcess\(android\.os\.Process\.myPid\(\)\)/, 'any other exit still kills the process');
  const start = RUNTIME.slice(RUNTIME.indexOf('fun start(context: Context) {'), RUNTIME.indexOf('val entry = NodeAssets.install(app)'));
  assert.match(start, /^fun start\(context: Context\) \{\n\s+if \(selfTestFailed\) return SelfTestFailedActivity\.open\(context\.applicationContext\)\n\s+if \(started\) return/, 'a relaunch shows the screen again, never a PIN screen waiting on a dead Node');
  assert.equal((RUNTIME.match(/selfTestFailed = true/g) ?? []).length, 1);

  const screen = stripComments(read(`${KT}SelfTestFailedActivity.kt`));
  assert.match(MANIFEST, /<activity\s+android:name="\.SelfTestFailedActivity"\s+android:exported="false" \/>/);
  assert.match(screen, /window\.addFlags\(WindowManager\.LayoutParams\.FLAG_SECURE\)/);
  assert.match(screen, /text = getString\(R\.string\.self_test_failed, getString\(R\.string\.app_name\)\)/);
  assert.match(screen, /text = getString\(R\.string\.close\)\n\s+setOnClickListener \{ finishAndRemoveTask\(\) \}/);
  assert.match(screen, /if \(isFinishing\) android\.os\.Process\.killProcess\(android\.os\.Process\.myPid\(\)\)/);
  assert.match(screen, /Intent\.FLAG_ACTIVITY_NEW_TASK or Intent\.FLAG_ACTIVITY_CLEAR_TASK/);
  assert.equal([...screen.matchAll(/getString\(R\.string\.(\w+)/g)].map((m) => m[1]).join(), 'self_test_failed,app_name,close', 'fixed texts only, from resources');
  assert.equal([...screen.matchAll(/(?:Button|TextView)\(this\)/g)].length, 2, 'one sentence and one button');
  assert.doesNotMatch(screen, /NodeRuntime|Session|PinActivity|"[^"]*"/, 'no Node call, no profile, no PIN screen and no literal text');
  assert.match(STRINGS, /<string name="self_test_failed">%1\$s can\\'t start safely on this phone: a check of its encryption code failed\. No profile was opened\. Please report this\.<\/string>/);
  assert.match(STRINGS, /<string name="close">Close<\/string>/);
});

test('one TransportService, whose special-use reason is a string resource a brand can override', () => {
  assert.match(MANIFEST, /<service\s+android:name="\.TransportService"\s+android:exported="false"\s+android:foregroundServiceType="specialUse">/);
  assert.match(MANIFEST, /android:name="android\.app\.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"\s+android:value="@string\/transport_service_reason"/);
  assert.match(STRINGS, /<string name="transport_service_reason">[^<]+<\/string>/);
  assert.match(MANIFEST, /android:name="\.PhoenicianApp"/);
  assert.match(MANIFEST, /android:theme="@style\/Theme\.Phoenician"/);
});

test('the WebView is locked down', () => {
  for (const pattern of [
    /FLAG_SECURE/,
    /WebView\.setWebContentsDebuggingEnabled\(false\)/,
    /allowFileAccess = false/,
    /allowContentAccess = false/,
    /domStorageEnabled = false/,
    /safeBrowsingEnabled = false/,
    /setSupportMultipleWindows\(false\)/,
    /setGeolocationEnabled\(false\)/,
    /MIXED_CONTENT_NEVER_ALLOW/,
    /shouldOverrideUrlLoading\([^)]*\) = true/,
    /onPermissionRequest\([^)]*\) = request\.deny\(\)/,
    /addWebMessageListener\(view, "phoenicianPort", setOf\(WebAssets\.ORIGIN\)\)/,
    /if \(!isMainFrame \|\| origin\.toString\(\) != WebAssets\.ORIGIN\)/,
  ]) assert.match(MAIN, pattern);
  for (const pattern of [
    /addJavascriptInterface/,
    /allowFileAccessFromFileURLs|allowUniversalAccessFromFileURLs/,
    /evaluateJavascript/,
    /loadDataWithBaseURL|loadData\(/,
    /setWebContentsDebuggingEnabled\(true\)/,
  ]) assert.doesNotMatch(MAIN, pattern);
  assert.match(MAIN, /const val ORIGIN = "https:\/\/appassets\.androidplatform\.net"/);
  assert.equal(ORIGIN, 'https://appassets.androidplatform.net');
  assert.match(MAIN, /NodeRuntime\.request\(channel, argJson\) \{/);
});

test('the PIN screen never turns the PIN into a String and blocks screenshots/IME learning', () => {
  assert.match(PIN, /FLAG_SECURE/);
  assert.match(PIN, /IME_FLAG_NO_PERSONALIZED_LEARNING/);
  assert.match(PIN, /IMPORTANT_FOR_AUTOFILL_NO/);
  assert.match(PIN, /customInsertionActionModeCallback = deny/);
  assert.doesNotMatch(PIN, /\.text\.toString\(\)|\btext\.toString\(\)|String\(out/);
  assert.match(PIN, /text\.clear\(\)/);
  assert.doesNotMatch(PIN, /duress/i, 'the screen has no notion of which PIN it was');
});

test('the native screens\' minimum length for a new PIN is the host\'s MIN_NEW_PIN_LENGTH', () => {
  const input = stripComments(read(`${KT}CredentialInput.kt`));
  assert.equal(Number(input.match(/const val MIN_NEW_PIN_LENGTH = (\d+)/)?.[1]), MIN_NEW_PIN_LENGTH);
  assert.match(input, /fun problem\(context: Context, raw: ByteArray, confirm: ByteArray, letters: Boolean\): String\? \{/, 'the rule takes nothing that says which credential it checks');
  for (const name of ['PinActivity.kt', 'NormalPinActivity.kt', 'DuressActivity.kt', 'RekeyActivity.kt']) {
    assert.doesNotMatch(stripComments(read(`${KT}${name}`)), /strength\s*=/, name);
  }
});

test('the background service shows nothing and never restarts itself', () => {
  assert.match(SERVICE, /VISIBILITY_SECRET/);
  assert.doesNotMatch(SERVICE, /START_STICKY|START_REDELIVER_INTENT/);
  assert.doesNotMatch(SERVICE, /setContentText\((?!getString\(R\.string\.notification_text\))/);
  assert.doesNotMatch(SERVICE, /contact|message|online/i);
});

function keyMakers(keys) {
  const constants = Object.fromEntries([...keys.matchAll(/private const val (\w+_ALIAS) = "([^"]+)"/g)].map((m) => [m[1], m[2]]));
  const found = [...keys.matchAll(/private fun (\w+)\(\): SecretKey = keyStore\.getKey\((\w+_ALIAS), null\)[^\n]*\n([\s\S]*?)\n\n/g)];
  return {
    aliasMadeBy: Object.fromEntries(found.map((m) => [m[1], constants[m[2]]])),
    specOf: Object.fromEntries(found.map((m) => [constants[m[2]], m[3]])),
  };
}

test('prepare() makes the PIN binding, the decoy and, from API 30 and only while per-use auth is off, the auth-bound PIN binding', () => {
  const keys = stripComments(read(`${KT}HardwareKeys.kt`));
  const { aliasMadeBy, specOf } = keyMakers(keys);
  const aliasesMadeIn = (code) => [...code.matchAll(/\b(\w+)\(\)/g)].map((m) => aliasMadeBy[m[1]]).filter(Boolean);
  const prepare = keys.slice(keys.indexOf('fun prepare('), keys.indexOf('fun bindPin('));
  assert.deepEqual(aliasesMadeIn(prepare), ['pin-binding', 'decoy-unwrap', 'pin-binding-auth']);
  const guard = 'if (Build.VERSION.SDK_INT >= 30 && !perUseAuth)';
  assert.ok(prepare.includes(guard));
  assert.deepEqual(aliasesMadeIn(prepare.slice(prepare.indexOf(guard))), ['pin-binding-auth']);

  assert.match(specOf['pin-binding'], /KeyProperties\.KEY_ALGORITHM_HMAC_SHA256, KeyProperties\.PURPOSE_SIGN\) \{\s*setUnlockedDeviceRequired\(true\)\s*\}/);
  assert.doesNotMatch(specOf['pin-binding'], /setUserAuthentication/);
  assert.match(specOf['pin-binding-auth'], /KeyProperties\.KEY_ALGORITHM_HMAC_SHA256, KeyProperties\.PURPOSE_SIGN\)/);
  assert.match(specOf['pin-binding-auth'], /setUnlockedDeviceRequired\(true\)/);
  assert.match(specOf['pin-binding-auth'], /setUserAuthenticationRequired\(true\)/);
  assert.match(specOf['pin-binding-auth'], /setUserAuthenticationParameters\(0, KeyProperties\.AUTH_DEVICE_CREDENTIAL or KeyProperties\.AUTH_BIOMETRIC_STRONG\)/);
  assert.doesNotMatch(specOf['decoy-unwrap'], /setUserAuthentication/);
  assert.doesNotMatch(keys, /setInvalidatedByBiometricEnrollment|setUserAuthenticationValidityDurationSeconds|Log\./);
  assert.match(keys, /setIsStrongBoxBacked\(strongBox\)/);
  assert.match(keys, /catch \(_: StrongBoxUnavailableException\)/);

  const authMac = keys.slice(keys.indexOf('fun authMac('), keys.indexOf('fun renewAuthKey('));
  assert.doesNotMatch(authMac, /generate\(|authPinKey\(\)/, 'a lost auth key is never remade under profiles bound to it');
});

const countsBeforeSending = (src) => src.includes('Attempts.count(this)') && src.indexOf('Attempts.count(this)') < src.indexOf('NodeRuntime.request(');

test('every PIN is bound to the hardware before it leaves a native screen, behind the same prompt whatever was typed', () => {
  const auth = stripComments(read(`${KT}ScreenLockAuth.kt`));
  assert.match(auth, /setAllowedAuthenticators\(BiometricManager\.Authenticators\.BIOMETRIC_STRONG or BiometricManager\.Authenticators\.DEVICE_CREDENTIAL\)/);
  assert.match(auth, /authenticate\(BiometricPrompt\.CryptoObject\(mac\),/);
  assert.match(auth, /HardwareKeys\.bindPin\(pin, mac\)/);
  assert.doesNotMatch(auth, /setNegativeButton|Attempts\.|NodeRuntime\./);

  const send = PIN.slice(PIN.indexOf('private fun send('), PIN.indexOf('private fun openMain('));
  assert.match(send, /try \{\s*HardwareKeys\.prepare\(perUseAuth\)\s*\} catch/, 'the keys exist before the first unlock of either kind');
  assert.ok(send.indexOf('HardwareKeys.prepare(') < send.indexOf('ScreenLockAuth.bindUnder('));
  assert.ok(send.indexOf('BindingIds.read {') < send.indexOf('ScreenLockAuth.bindUnder('), 'the ids to bind under are read before the bind');
  assert.ok(send.indexOf('ScreenLockAuth.bindUnder(') < send.indexOf('Session.unlock('), 'the prompt comes before Node decides anything');
  assert.match(send, /ScreenLockAuth\.bindUnder\(this, listOf\(raw\), ids, perUseAuth,/);
  assert.match(send, /val secret = bound\.secret\(copies = if \(create\) 2 else 1\)/);
  assert.doesNotMatch(send, /secret = takeUtf8|secret = raw|frame\(listOf\(raw/);
  assert.match(send, /UnlockRun\(create, clearsAttempts = !create \|\| !hadProfiles, lockAsks\)/);
  assert.doesNotMatch(PIN, /Attempts\.(count|uncount|reset)/, 'the count is kept by Session, whatever screen is there');
  const unlock = between(SESSION, 'fun unlock(', 'fun takeAnswer(');
  assert.ok(unlock.indexOf('Attempts.count(app)') > 0 && unlock.indexOf('Attempts.count(app)') < unlock.indexOf('NodeRuntime.request('), 'the attempt is counted before the PIN is sent');
  const submit = PIN.slice(PIN.indexOf('private fun submit()'), PIN.indexOf('private fun send('));
  assert.match(submit, /Attempts\.waitSeconds/);

  for (const name of ['NormalPinActivity.kt', 'DuressActivity.kt', 'NewIdentityActivity.kt', 'RekeyActivity.kt', 'PinActivity.kt', 'KeepWipePinActivity.kt']) {
    const src = stripComments(read(`${KT}${name}`));
    assert.doesNotMatch(src, /HardwareKeys\.bindPin|HardwareKeys\.authMac|BiometricPrompt/, `${name} binds only through ScreenLockAuth`);
    assert.match(src, /ScreenLockAuth\.bind(Under)?\(/, name);
  }
});

test('the hardware layer: a fresh key per slot write, only the previous one deleted, decoy for the rest', async () => {
  const keys = stripComments(read(`${KT}HardwareKeys.kt`));
  const { HARDWARE_BLOB_BYTES } = await import('../../src/session/session.js');
  const sizes = /ALIAS_CHARS = (\d+)[\s\S]*IV_BYTES = (\d+)[\s\S]*BLOB_BYTES = ALIAS_CHARS \+ IV_BYTES \+ 32 \+ 16/.exec(keys);
  assert.ok(sizes, 'blob layout');
  assert.equal(Number(sizes[1]) + Number(sizes[2]) + 32 + 16, HARDWARE_BLOB_BYTES, 'Kotlin and session.js agree');
  assert.deepEqual([...keys.matchAll(/^\s{4}fun (\w+)\(/gm)].map((m) => m[1]), ['prepare', 'bindPin', 'bindPin', 'authMac', 'renewAuthKey', 'retireUnboundPinKey', 'wrap', 'ringWrap', 'unwrap', 'ringUnwrap', 'bridgeSeal', 'bridgeOpen', 'commit', 'ringCommit']);
  assert.match(keys, /fun bindPin\(pin: ByteArray\): ByteArray \{\s*val mac = Mac\.getInstance\("HmacSHA256"\)\.apply \{ init\(pinKey\(\)\) \}/);
  assert.match(keys, /private fun decoy\(\): SecretKey = keyStore\.getKey\(DECOY_ALIAS, null\) as\? SecretKey\s*\?: generate\(DECOY_ALIAS,/);
  assert.match(keys, /fun wrap\(dataKey: ByteArray\): ByteArray = wrapUnder\(HISTORY_PREFIX, dataKey\)/);
  assert.match(keys, /fun ringWrap\(dataKey: ByteArray\): ByteArray = wrapUnder\(RING_PREFIX, dataKey\)/);
  assert.match(keys, /fun unwrap\(blob: ByteArray\): ByteArray = unwrapUnder\(HISTORY_PREFIX, blob\)/);
  assert.match(keys, /fun ringUnwrap\(blob: ByteArray\): ByteArray = unwrapUnder\(RING_PREFIX, blob\)/);
  assert.match(keys, /RING_PREFIX = "ringkey-"/);
  const wrap = keys.slice(keys.indexOf('private fun wrapUnder('), keys.indexOf('private fun unwrapUnder('));
  assert.match(wrap, /val alias = prefix \+ suffix/);
  assert.match(wrap, /generate\(alias,/, 'a new key every save');
  const commit = keys.slice(keys.indexOf('fun commit('), keys.indexOf('fun ringCommit('));
  assert.match(commit, /fun commit\(newBlob: ByteArray, previousBlob: ByteArray\?\) \{\s*val previous = aliasOf\(previousBlob \?: return\)\s*if \(previous\.startsWith\(HISTORY_PREFIX\) && previous != aliasOf\(newBlob\)\) keyStore\.deleteEntry\(previous\)\s*\}/);
  assert.doesNotMatch(commit, /keyStore\.aliases\(\)/, 'another profile\'s key is never deleted');
  const runtimeCommit = RUNTIME.slice(RUNTIME.indexOf('fun hwCommit('), RUNTIME.indexOf('object NodeAssets'));
  assert.match(runtimeCommit, /val previous = if \(blobs\.size == 2 \* size\) blobs\.copyOfRange\(size, 2 \* size\) else null\s*HardwareKeys\.commit\(blobs\.copyOfRange\(0, minOf\(size, blobs\.size\)\), previous\)/);
  assert.doesNotMatch(keys, /DECOY_ALIAS = "history-/, 'the decoy survives commit');
  const unwrap = keys.slice(keys.indexOf('private fun unwrapUnder('), keys.indexOf('fun bridgeSeal('));
  assert.match(unwrap, /alias\.startsWith\(prefix\)/);
  assert.match(unwrap, /\?: decoy\(\)/, 'a missing key costs the same');
  assert.match(unwrap, /return try \{\s*cipher\.doFinal\([^\n]*\)\s*\} catch \(_: AEADBadTagException\) \{\s*NO_KEY\s*\}/, 'a failed tag is the one failure that means no key');
  assert.equal((unwrap.match(/catch \(/g) ?? []).length, 1, 'every other Keystore error leaves unwrapUnder');
  assert.ok(unwrap.indexOf('init(Cipher.DECRYPT_MODE') < unwrap.indexOf('return try'), 'an error at init is not a failed tag');
  assert.match(keys, /NO_KEY = ByteArray\(0\)/);
  for (const [name, call] of [['hwUnwrap', 'unwrap'], ['hwRingUnwrap', 'ringUnwrap']]) {
    assert.match(RUNTIME, new RegExp(`fun ${name}\\(blob: ByteArray\\): ByteArray\\? = try \\{\\s*HardwareKeys\\.${call}\\(blob\\)\\s*\\} catch \\(_: Exception\\) \\{\\s*null\\s*\\}`), `${name} answers null for every other error`);
  }
  const ringCommit = keys.slice(keys.indexOf('fun ringCommit('), keys.indexOf('private val aes'));
  assert.match(ringCommit, /if \(!kept\.startsWith\(RING_PREFIX\)\) return/);
  assert.match(ringCommit, /if \(alias\.startsWith\(RING_PREFIX\) && alias != kept\) keyStore\.deleteEntry\(alias\)/, 'only other ring keys go');
  assert.doesNotMatch(ringCommit, /HISTORY_PREFIX/, 'a ring commit never touches a profile key');
});

test('the Node side hands the hardware wrapper to the host, the previous blob riding behind the new one, and the bridge zeroes key copies', () => {
  assert.match(RUN_JS, /hardware: \{\s*wrap: \(dataKey\) => bridge\.hwWrap\(dataKey\),\s*unwrap: \(blob\) => bridge\.hwUnwrap\(blob\),\s*commit: \(newBlob, previousBlob = null\) => bridge\.hwCommit\(previousBlob \? Uint8Array\.from\(\[\.\.\.newBlob, \.\.\.previousBlob\]\) : newBlob\),\s*ring: \{\s*wrap: \(dataKey\) => bridge\.hwRingWrap\(dataKey\),\s*unwrap: \(blob\) => bridge\.hwRingUnwrap\(blob\),\s*commit: \(blob\) => bridge\.hwRingCommit\(blob\),\s*\},\s*\}/);
  for (const name of ['hwRingWrap', 'hwRingUnwrap', 'hwRingCommit']) {
    assert.match(BRIDGE_CPP, new RegExp(`GetStaticMethodID\\(g_runtime, "${name}"`), name);
    assert.match(RUNTIME, new RegExp(`@JvmStatic fun ${name}\\(`), name);
  }
  const runtimeRingWrap = RUNTIME.slice(RUNTIME.indexOf('fun hwRingWrap('), RUNTIME.indexOf('fun hwRingUnwrap('));
  assert.match(runtimeRingWrap, /finally \{\s*dataKey\.fill\(0\)/);
  assert.match(BRIDGE_CPP, /wipe_java\(jenv, out\)/);
  assert.match(BRIDGE_CPP, /wipe_java\(jenv, in\)/);
  const runtimeWrap = RUNTIME.slice(RUNTIME.indexOf('fun hwWrap('), RUNTIME.indexOf('fun hwUnwrap('));
  assert.match(runtimeWrap, /finally \{\s*dataKey\.fill\(0\)/);
});

test('the new-activity notification says nothing about who or what', () => {
  const notifier = stripComments(read(`${KT}Notifier.kt`));
  assert.match(notifier, /VISIBILITY_SECRET/);
  assert.match(notifier, /setContentText\(app\.getString\(R\.string\.activity_text\)\)/);
  assert.equal([...notifier.matchAll(/setContent(Text|Title)\(/g)].length, 2, 'only the fixed title and text');
  assert.deepEqual([...notifier.matchAll(/\.opt\w*\("(\w+)"\)/g)].map((m) => m[1]), ['type']);
  assert.doesNotMatch(notifier, /setNumber|setSubText|setTicker|BigTextStyle|MessagingStyle|addPerson/);
  assert.match(notifier, /Session\.onLock \{ cancel\(\) \}/);
  assert.match(STRINGS, /name="activity_text">New activity</);
});

const sessionConstantMs = (name) => {
  const expression = new RegExp(`const val ${name} = ([0-9L* ]+)\\n`).exec(SESSION)?.[1];
  assert.ok(expression, `${name} is a product of numbers`);
  return expression.replaceAll('L', '').split('*').reduce((product, factor) => product * Number(factor), 1);
};

test('the idle lock is one timer whose delay depends only on whether the app is in front', () => {
  assert.equal(sessionConstantMs('IDLE_LOCK_MS'), 10 * 60 * 1000);
  assert.equal(sessionConstantMs('LEAVE_GRACE_MS'), 60 * 1000);
  assert.doesNotMatch(SESSION, /IDLE_LOCK_BACKGROUND_MS/);
  assert.match(SESSION, /fun lockDelayMs\(inFront: Boolean\): Long = if \(inFront\) IDLE_LOCK_MS else LEAVE_GRACE_MS\n/);
  const touch = SESSION.match(/fun touch\(\) \{([\s\S]*?)\n {4}\}/);
  assert.ok(touch, 'touch found');
  assert.match(touch[1], /main\.removeCallbacks\(idleLock\)\n\s+if \(unlocked\) main\.postDelayed\(idleLock, lockDelayMs\(started > 0\)\)/);
  const stopped = SESSION.match(/override fun onActivityStopped\(activity: Activity\) \{([\s\S]*?)\n {12}\}/);
  assert.ok(stopped, 'onActivityStopped found');
  assert.doesNotMatch(stopped[1], /lock\(\)/);
  assert.match(stopped[1], /if \(started == 0 && !activity\.isChangingConfigurations\) touch\(\)/);
  const startedBody = SESSION.match(/override fun onActivityStarted\(activity: Activity\) \{([\s\S]*?)\n {12}\}/);
  assert.ok(startedBody, 'onActivityStarted found');
  assert.match(startedBody[1], /started\+\+\n\s+touch\(\)/);
});

test('a lock asked while an unlock runs goes to Node at once and decides how the unlock ends, whatever Node answers', () => {
  assert.match(SESSION, /fun lockAsk\(unlocked: Boolean, unlocking: Boolean\): LockAsk = when \{\n\s+unlocked -> LockAsk\.LOCK_NOW\n\s+unlocking -> LockAsk\.LOCK_AT_ANSWER\n\s+else -> LockAsk\.NOTHING_OPEN\n\}/);
  assert.match(SESSION, /fun unlockEnd\(ok: Boolean, accepted: Boolean, lockAsked: Boolean\): UnlockEnd = when \{\n\s+lockAsked -> UnlockEnd\.LOCKED\n/);
  const ask = between(SESSION, 'fun askLock()', 'fun lock()');
  assert.match(ask, /lockAsks\+\+\n\s+when \(lockAsk\(unlocked, unlocking != null\)\) \{\n\s+LockAsk\.LOCK_NOW -> lock\(\)\n\s+LockAsk\.LOCK_AT_ANSWER -> lockAtAnswer\(\)/);
  assert.match(ask, /NodeRuntime\.request\("session:lock", ""\) \{ locking = false \}/);
  const answered = between(SESSION, 'private fun onUnlockReply(', 'private fun onUnlocked()');
  assert.match(answered, /unlocking = null\n\s+val end = unlockEnd\(ok, accepted, lockAsks != run\.lockAsks\)\n\s+if \(end == UnlockEnd\.OPENED\) onUnlocked\(\)/);
  assert.equal([...SESSION.matchAll(/\bonUnlocked\(\)/g)].length, 2, 'the definition and the one reply');
  for (const f of KOTLIN_FILES.filter((name) => !['Session.kt', 'TransportService.kt'].includes(name))) {
    assert.doesNotMatch(read(`${KT}${f}`), /askLock\(/, `${f} never asks a running unlock to lock`);
  }
});

test('the PIN screen rejoins a running unlock, and takes its answer only while in front', () => {
  const resume = between(PIN, 'override fun onResume()', 'private fun readState(');
  assert.match(resume, /if \(running != null\) \{\n\s+creating = running\.create\n\s+return showWorking\(\)/);
  assert.doesNotMatch(resume, /NodeRuntime\./, 'a resume during an unlock sends nothing');
  assert.match(between(PIN, 'private fun readState(', 'override fun onPause()'), /\{ json ->\n\s+if \(Session\.unlocked \|\| Session\.unlocking != null\) return@request\n/);
  assert.match(between(PIN, 'override fun onPause()', 'private fun buildUi('), /Session\.onAnswer = null/);
  assert.match(PIN, /UnlockEnd\.LOCKED -> readState\(\)/, 'a lock shows no error');
  assert.match(between(PIN, 'private fun request(', 'private fun showAnswer('), /if \(isDestroyed \|\| Session\.unlocking != null \|\| Session\.lockAsks != lockAsks\) \{\n\s+bound\.wipe\(\)/, 'a lock asked before the PIN is sent drops it');
});

test('a lock the host starts closes the session in Kotlin and sends no lock back', () => {
  assert.match(stripComments(read(`${KT}Notifier.kt`)), /"locked" -> Session\.onHostLocked\(\)/);
  const closed = between(SESSION, 'fun onHostLocked()', 'fun endWatch()');
  assert.match(closed, /if \(!unlocked\) return\n\s+unlocked = false\n/);
  assert.match(closed, /TransportService\.stop\(app\)\n\s+lockListeners\.toList\(\)\.forEach \{ it\(\) \}/);
  assert.doesNotMatch(closed, /NodeRuntime/);
  assert.equal(LOCKED_EVENT, 'locked');
});

test('a lock keeps the service only while watching, and the watch ends at the notice, at unlock and when the setting goes off', () => {
  assert.match(SESSION, /fun noticeWanted\(\) = Settings\.notices\(app\)\n/);
  const lock = SESSION.match(/fun lock\(\) \{([\s\S]*?)\n {4}\}/);
  assert.ok(lock, 'lock found');
  assert.match(lock[1], /watching = noticeWanted\(\) && !noticeServiceRefused\n\s+noticeServiceRefused = false\n\s+NodeRuntime\.request\("session:lock", if \(watching\) LOCK_AND_WATCH else ""\) \{ locking = false \}\n\s+if \(!watching\) TransportService\.stop\(app\)/);
  assert.match(SESSION, /private const val LOCK_AND_WATCH = "\{\\"notice\\":true\}"/);
  const unlocked = SESSION.match(/fun onUnlocked\(\) \{([\s\S]*?)\n {4}\}/);
  assert.ok(unlocked, 'onUnlocked found');
  assert.match(unlocked[1], /watching = false\n\s+Notifier\.clear\(\)/);
  assert.match(unlocked[1], /if \(noticeWanted\(\)\) startNoticeService\(\) else TransportService\.stop\(app\)/);
  const endWatch = SESSION.match(/fun endWatch\(\) \{([\s\S]*?)\n {4}\}/);
  assert.ok(endWatch, 'endWatch found');
  assert.match(endWatch[1], /if \(!watching \|\| unlocking != null\) return\n\s+watching = false\n\s+NodeRuntime\.request\("session:lock", ""\) \{ \}\n\s+TransportService\.stop\(app\)/);
  const reported = SESSION.match(/fun onActivityReported\(\) \{([\s\S]*?)\n {4}\}/);
  assert.ok(reported, 'onActivityReported found');
  assert.match(reported[1], /watching = false\n\s+TransportService\.stop\(app\)/);
  assert.match(SERVICE, /if \(intent\?\.action == ACTION_LOCK\) \{\n\s+if \(Session\.unlocked \|\| Session\.unlocking != null\) Session\.askLock\(\) else Session\.endWatch\(\)\n\s+\}\n\s+val wanted = Session\.unlocked \|\| Session\.watching\n/);
  const box = PIN.match(/noticesBox = noticesRow\.toggle\.apply \{([\s\S]*?)\n {8}\}/);
  assert.ok(box, 'noticesBox found');
  assert.match(box[1], /isChecked = Settings\.notices\(this@PinActivity\)/);
  assert.match(box[1], /Settings\.setNotices\(this@PinActivity, on\)\n\s+if \(!on\) Session\.endWatch\(\)/);
});

test('a refused service start is caught without naming a class Android 9 to 11 lack', () => {
  const start = between(SERVICE, 'fun start(context: Context): Boolean', 'fun stop(context: Context)');
  assert.match(start, /= try \{\n\s+val accepted = context\.startForegroundService\([^\n]+\) != null\n\s+if \(accepted\) starting = true\n\s+accepted\n\s+\} catch \(_: IllegalStateException\) \{\n\s+false\n\s+\}/);
  const enter = between(SERVICE, 'private fun enterForeground()', 'private fun notification()');
  assert.match(enter, /try \{\n\s+if \(Build\.VERSION\.SDK_INT >= 29\) \{\n\s+startForeground\(NOTIFICATION_ID, notification\(\), ServiceInfo\.FOREGROUND_SERVICE_TYPE_SPECIAL_USE\)\n\s+\} else \{\n\s+startForeground\(NOTIFICATION_ID, notification\(\)\)\n\s+\}\n\s+\} catch \(_: IllegalStateException\) \{\n\s+Session\.onServiceRefused\(\)\n\s+stopSelf\(\)\n\s+\}/);
  assert.equal([...SERVICE.matchAll(/\bstartForeground\(/g)].length, 2);
  for (const f of KOTLIN_FILES) {
    const source = stripComments(read(`${KT}${f}`));
    assert.doesNotMatch(source, /ServiceStartNotAllowedException/, f);
    if (f !== 'TransportService.kt') assert.doesNotMatch(source, /startForegroundService\(|startService\(/, f);
    if (f !== 'Session.kt') assert.doesNotMatch(source, /TransportService\.start\(/, f);
  }
});

test('a refused service start waits for the next activity in front, and a lock cancels it', () => {
  assert.equal([...SESSION.matchAll(/TransportService\.start\(/g)].length, 1);
  assert.match(SESSION, /private fun startNoticeService\(\) \{\n\s+noticeServiceRefused = !TransportService\.start\(app\)\n\s+\}/);
  assert.equal([...SESSION.matchAll(/\bstartNoticeService\(\)/g)].length, 3, 'the definition, the unlock and the next activity in front');
  assert.match(SESSION, /override fun onActivityResumed\(activity: Activity\) \{\n\s+if \(noticeServiceRefused && unlocked && noticeWanted\(\)\) startNoticeService\(\)\n\s+\}/);
  assert.match(SESSION, /fun onServiceRefused\(\) \{\n\s+noticeServiceRefused = unlocked\n\s+\}/);
  assert.match(between(SESSION, 'fun lock()', 'fun onHostLocked()'), /if \(!unlocked\) return\n\s+unlocked = false\n\s+locking = true\n[\s\S]*?\n\s+noticeServiceRefused = false\n/);
  assert.match(between(SESSION, 'fun onHostLocked()', 'fun endWatch()'), /if \(!unlocked\) return\n\s+unlocked = false\n\s+noticeServiceRefused = false\n/);
});

test('a refused service start leaves the idle lock timer alone', () => {
  assert.equal([...SESSION.matchAll(/\btouch\(\)/g)].length, 4, 'the definition, an activity started, the last one stopped, the unlock');
  assert.equal([...SESSION.matchAll(/postDelayed\(/g)].length, 1);
  assert.match(SESSION, /if \(unlocked\) main\.postDelayed\(idleLock, lockDelayMs\(started > 0\)\)/);
});

test('a service told to stop while it starts reaches the foreground first', () => {
  assert.match(SERVICE, /val wanted = Session\.unlocked \|\| Session\.watching\n\s+if \(wanted \|\| starting\) enterForeground\(\)\n\s+if \(!wanted\) stopSelf\(\)\n\s+return START_NOT_STICKY/);
  assert.match(between(SERVICE, 'private fun enterForeground()', 'private fun notification()'), /\{\n\s+starting = false\n\s+try \{/);
  assert.match(SERVICE, /fun stop\(context: Context\) \{\n\s+if \(!starting\) context\.stopService\(/);
});

test('one notices preference, unset, is on only where both old preferences were', () => {
  assert.match(SESSION, /fun notices\(context: Context\) = Notifier\.allowed\(context\) && prefs\(context\)\.let \{\n\s+it\.getBoolean\("notices", it\.getBoolean\("background", false\) && it\.getBoolean\("notify", false\)\)\n\s+\}/);
  assert.doesNotMatch(SESSION, /putBoolean\("(background|notify)"/);
  for (const f of KOTLIN_FILES) assert.doesNotMatch(read(`${KT}${f}`), /Settings\.(background|notify|setBackground|setNotify)\(/, f);
  assert.doesNotMatch(read('android/app/src/main/res/values/strings.xml'), /name="background_mode/);
});

test('a refused notification permission unticks the notices box', () => {
  const result = PIN.match(/override fun onRequestPermissionsResult\([\s\S]*?\) \{([\s\S]*?)\n {4}\}/);
  assert.ok(result, 'onRequestPermissionsResult found');
  assert.match(result[1], /if \(requestCode != NOTICES_PERMISSION_REQUEST \|\| Notifier\.allowed\(this\)\) return\n\s+noticesBox\.isChecked = false/);
});

test('the notifier posts the same fixed notice for an activity event while watching, and reads only the event type', () => {
  const notifier = stripComments(read(`${KT}Notifier.kt`));
  assert.match(notifier, /"message" -> if \(Session\.unlocked && !chatVisible\) notifyActivity\(\)/);
  assert.match(notifier, /"activity" -> if \(Session\.watching\) \{\n\s+notifyActivity\(\)\n\s+Session\.onActivityReported\(\)\n\s+\}/);
  assert.match(notifier, /fun clear\(\) = cancel\(\)/);
  assert.equal([...notifier.matchAll(/JSONObject\(/g)].length, 1);
  assert.match(read('android/node/run.js'), /noticeWhileLocked: true,/);
});

test('the notices box is ticked once as a first-run default, through its own listener, and no screen keeps the display on', () => {
  const defaults = PIN.match(/private fun applyLoginDefaults\(\) \{([\s\S]*?)\n {4}\}/);
  assert.ok(defaults, 'applyLoginDefaults found');
  assert.match(defaults[1], /^\s+if \(Settings\.loginDefaultsApplied\(this\)\) return\n\s+Settings\.setLoginDefaultsApplied\(this\)\n\s+if \(!noticesBox\.isChecked\) noticesBox\.isChecked = true\n/);
  assert.doesNotMatch(defaults[1], /setNotices|POST_NOTIFICATIONS/);
  assert.match(PIN, /if \(!hadProfiles\) applyLoginDefaults\(\)/);
  for (const f of KOTLIN_FILES) assert.doesNotMatch(read(`${KT}${f}`), /KEEP_SCREEN_ON|keepScreenOn|setKeepScreenOn/, f);
});

test('a new profile turns screen lock at unlock on by default, where the device supports it', () => {
  const defaults = PIN.match(/private fun applyLoginDefaults\(\) \{([\s\S]*?)\n {4}\}/);
  assert.ok(defaults, 'applyLoginDefaults found');
  assert.match(defaults[1], /\n\s+applyScreenLockDefault\(\)\n?$/);
  const screenLock = PIN.match(/private fun applyScreenLockDefault\(\) \{([\s\S]*?)\n {4}\}/);
  assert.ok(screenLock, 'applyScreenLockDefault found');
  const body = screenLock[1];
  assert.match(body, /^\s+if \(Build\.VERSION\.SDK_INT < 30 \|\| screenLockShown\(\)\) return\n/);
  assert.match(body, /if \(roomScreenLock == null\) \{\s+try \{\s+HardwareKeys\.renewAuthKey\(\)/);
  assert.match(PIN, /private fun screenLockShown\(\): Boolean = roomScreenLock \?: Settings\.screenLockAtUnlock\(this\)/);
  assert.match(body, /JSONObject\(\)\.put\("profiles", 0\)\.put\("screenLock", true\)/);
  assert.match(body, /NodeRuntime\.request\("profile:rekey", arg, ByteArray\(0\)\)/);
  assert.match(body, /if \(!reply\.optBoolean\("ok"\) \|\| !reply\.optBoolean\("value"\)\) return@request\n\s+screenLockSaved\(true\)/);
  assert.match(PIN, /private fun screenLockSaved\(on: Boolean\) \{\n\s+if \(roomScreenLock == null\) Settings\.setScreenLockAtUnlock\(this, on\) else roomScreenLock = on\n\s+showScreenLockChecked\(on\)/);
  assert.match(SESSION, /fun screenLockAtUnlock\(context: Context\) =\s+android\.os\.Build\.VERSION\.SDK_INT >= 30 && prefs\(context\)\.getBoolean\("screen_lock_at_unlock", false\)/);
  assert.match(PIN, /if \(!hadProfiles\) applyLoginDefaults\(\)/);
});

test('wrong PINs get five free tries, then a 30 s wait that doubles up to 60 min', () => {
  const constant = (name) => {
    const m = SESSION.match(new RegExp(`private const val ${name} = ([\\d_]+)L?(?: \\* ([\\d_]+)L)?\\n`));
    assert.ok(m, name);
    return Number(m[1].replace(/_/g, '')) * (m[2] ? Number(m[2].replace(/_/g, '')) : 1);
  };
  assert.equal(constant('BACKOFF_FREE_ATTEMPTS'), 5);
  assert.equal(constant('BACKOFF_FIRST_WAIT_MS'), 30_000);
  assert.equal(constant('BACKOFF_MAX_WAIT_MS'), 60 * 60_000);
  const wait = SESSION.match(/fun backoffWaitMs\(failures: Int\): Long =\n\s+if \(failures <= BACKOFF_FREE_ATTEMPTS\) 0\n\s+else \(BACKOFF_FIRST_WAIT_MS shl minOf\(failures - BACKOFF_FREE_ATTEMPTS - 1, (\d+)\)\)\.coerceAtMost\(BACKOFF_MAX_WAIT_MS\)\n/);
  assert.ok(wait, 'backoffWaitMs found');
  const shiftCap = Number(wait[1]);
  assert.ok(30_000 * 2 ** (shiftCap - 1) < 60 * 60_000 && 30_000 * 2 ** shiftCap >= 60 * 60_000);
  assert.match(SESSION, /val failures = stored\.failures \+ 1\n\s+return Backoff\(failures, nowElapsedMs \+ backoffWaitMs\(failures\), boot\)/);
});

test('screen off always locks, background mode or not', () => {
  assert.match(SESSION, /IntentFilter\(Intent\.ACTION_SCREEN_OFF\)/);
  const receiver = SESSION.match(/val screenOff = object : BroadcastReceiver\(\) \{([\s\S]*?)\n {8}\}/);
  assert.ok(receiver, 'screen-off receiver found');
  assert.match(receiver[1], /askLock\(\)/);
  assert.doesNotMatch(receiver[1], /background|Settings/);
});

test('JNI names agree between bridge.cpp, NodeRuntime.kt and the ProGuard rules', () => {
  for (const name of ['startNode', 'call']) {
    assert.match(BRIDGE_CPP, new RegExp(`Java_chat_phoenician_engine_NodeRuntime_${name}\\b`));
    assert.match(RUNTIME, new RegExp(`external fun ${name}\\(`));
  }
  assert.match(BRIDGE_CPP, /FindClass\("chat\/phoenician\/engine\/NodeRuntime"\)/);
  const proguard = read('android/app/proguard-rules.pro');
  assert.match(proguard, /-keep class chat\.phoenician\.engine\.NodeRuntime \{/);
  for (const [name, sig] of [['onReply', '(ILjava/lang/String;)V'], ['onEvent', '(Ljava/lang/String;)V'], ['onReady', '()V'], ['hwCommit', '([B)V']]) {
    assert.ok(BRIDGE_CPP.includes(`"${name}", "${sig}"`), name);
    assert.match(RUNTIME, new RegExp(`@JvmStatic fun ${name}\\([^)]*\\) \\{`), `${name} returns Unit (void)`);
    assert.match(proguard, new RegExp(`void ${name}\\(`));
  }
  for (const name of ['hwWrap', 'hwUnwrap']) {
    assert.ok(BRIDGE_CPP.includes(`"${name}", "([B)[B"`), name);
    assert.match(RUNTIME, new RegExp(`@JvmStatic fun ${name}\\([a-zA-Z]+: ByteArray\\): ByteArray\\? =`), name);
    assert.match(proguard, new RegExp(`byte\\[\\] ${name}\\(byte\\[\\]\\)`), name);
  }
  assert.ok(BRIDGE_CPP.includes('"hwKey", "(Ljava/lang/String;[B)[B"'), 'hwKey');
  assert.match(RUNTIME, /@JvmStatic fun hwKey\(op: String, input: ByteArray\): ByteArray =/, 'hwKey');
  assert.match(proguard, /byte\[\] hwKey\(java\.lang\.String, byte\[\]\)/, 'hwKey');
  assert.doesNotMatch(BRIDGE_CPP, /socket|bind\(|listen\(\s*\d/, 'in-process only');
});

test('build-bridge.sh starts clean, maps its build paths and refuses a bridge that still holds one', () => {
  const script = read('android/scripts/build-bridge.sh');
  assert.ok(script.includes('rm -rf "$WORK"\nmkdir -p "$WORK"'));
  assert.match(script, /^PREFIX_MAP="-ffile-prefix-map=\$CACHE=\/cache -ffile-prefix-map=\$REPO_ROOT=\/phoenician-chat-engine -ffile-prefix-map=\$NDK=\/ndk"$/m);
  assert.match(script, /^ {2}-DCMAKE_CXX_FLAGS="\$PREFIX_MAP"$/m, 'the NDK toolchain file ignores CXXFLAGS from the environment');
  assert.match(script, /grep -qaF "\$REPO_ROOT\/" "\$JNI\/libphoenicianbridge\.so"/);
});

test('native names agree: the bridge library, its linked binding, and what NodeRuntime loads and passes', () => {
  assert.match(read('android/native/CMakeLists.txt'), /add_library\(phoenicianbridge SHARED bridge\.cpp\)/);
  assert.match(RUNTIME, /System\.loadLibrary\("phoenicianbridge"\)/);
  assert.equal((BRIDGE_CPP.match(/"phoenician_bridge"/g) ?? []).length, 2);
  assert.match(RUN_JS, /BRIDGE_BINDING = 'phoenician_bridge'/);
  assert.match(GRADLE, /"libphoenicianbridge\.so"/);
  assert.match(read('android/scripts/build-bridge.sh'), /libphoenicianbridge\.so/);
  assert.match(RUNTIME, /add\("--native-lib-dir=\$\{app\.applicationInfo\.nativeLibraryDir\}"\)/);
  assert.doesNotMatch(RUNTIME, /--addon|addon\.so/);
  assert.match(RUNTIME, /val entry = manifest\.getString\("entry"\)/);
  assert.match(RUNTIME, /require\(files\.has\(entry\)\)/);
});

test('Node gets only what the brand\'s entry imports: the engine\'s Android host, no Electron, terminal client or tests', () => {
  const files = nodeFiles(fixture.nodeEntry);
  for (const required of [
    'android/node/run.js', 'android/node/dispatch.js', 'desktop/host.js', 'desktop/brand.js', 'src/engine/engine.js',
    'src/session/session.js', 'lib/phoenician-core/node/slots.js',
  ]) assert.ok(files.includes(required), required);
  for (const f of files) {
    assert.doesNotMatch(f, /^(desktop\/(launch|preload|assets)|desktop\/renderer\/|terminal\/|android\/assets)/, f);
    if (f.startsWith('test/')) assert.match(f, /^test\/fixtures\/android\//, f);
    assert.ok(fs.existsSync(path.join(ROOT, f)), f);
  }
  const engineSide = moduleGraph('android/node/run.js');
  assert.ok(!engineSide.some((f) => f.startsWith('src/driver/') || f.startsWith('test/')), 'the engine never imports a driver');
  for (const f of engineSide) assert.doesNotMatch(read(f), /from 'electron'/, f);
});

test('the module graph refuses what the APK could not run', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel, src) => fs.writeFileSync(path.join(root, rel), src);
  write('bare.js', "import x from 'electron';\n");
  write('outside.js', "import x from '../elsewhere.js';\n");
  write('dynamic.js', "const m = await import('./bare.js');\n");
  write('require.js', "const m = require('./bare.js');\n");
  write('ok.js', "import { a } from './dep.js';\nimport 'node:fs';\n");
  write('dep.js', 'export const a = 1;\n');
  assert.throws(() => moduleGraph('bare.js', { root }), /bare import/);
  assert.deepEqual(moduleGraph('bare.js', { root, external: ['electron'] }), ['bare.js']);
  assert.throws(() => moduleGraph('outside.js', { root }), /outside the repo/);
  assert.throws(() => moduleGraph('dynamic.js', { root }), /dynamic import/);
  assert.throws(() => moduleGraph('require.js', { root }), /relative require/);
  assert.deepEqual(moduleGraph('ok.js', { root }), ['dep.js', 'ok.js']);
});

test('Node code runs without ICU: no Unicode property escapes, Intl or locale APIs', () => {
  for (const f of nodeFiles(fixture.nodeEntry)) {
    const src = read(f).replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(src, /\\[pP]\{|\bIntl\b|\.normalize\(|\.toLocale[A-Z]\w*\(/, f);
  }
});

test('the WebView gets exactly its asset list plus the generated brand module, and staging writes a matching manifest', () => {
  for (const [urlPath, rel] of Object.entries(WEB_ASSETS)) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${urlPath} -> ${rel}`);
    assert.doesNotMatch(urlPath, /^\/|\.\./);
  }
  assert.equal(WEB_ASSETS['index.html'], 'android/web/index.html');
  assert.ok(!Object.values(WEB_ASSETS).some((rel) => /host\.js|crypto\.js|main\.js$|run\.js$/.test(rel)));

  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-stage-'));
  try {
    const manifest = stage(out, { nodeEntry: fixture.nodeEntry, rendererBrand: fixture.rendererBrand });
    assert.deepEqual(fs.readdirSync(path.join(out, 'web'), { recursive: true }).filter((f) => fs.statSync(path.join(out, 'web', f)).isFile()).map((f) => f.split(path.sep).join('/')).sort(), [...Object.keys(WEB_ASSETS), BRAND_ASSET].sort());
    for (const [rel, sum] of Object.entries(manifest.files)) {
      const staged = fs.readFileSync(path.join(out, 'node', rel));
      assert.equal(crypto.createHash('sha256').update(staged).digest('hex'), sum, rel);
    }
    assert.equal(manifest.entry, fixture.nodeEntry);
    for (const rel of LEGAL_FILES) {
      assert.ok(fs.readFileSync(path.join(out, 'legal', rel)).equals(fs.readFileSync(path.join(ROOT, rel))), rel);
      assert.ok(!(rel in manifest.files) && !Object.values(WEB_ASSETS).includes(rel), rel);
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('build pins agree: minSdk and the NDK API level, one 16 KB page size', () => {
  const minSdk = /minSdk = (\d+)/.exec(GRADLE)[1];
  assert.equal(/^ANDROID_API=(\d+)$/m.exec(read('android/scripts/toolchain.sh'))[1], minSdk);
  assert.match(read('android/native/CMakeLists.txt'), /max-page-size=16384/);
  for (const name of ['NODE_SHA256', 'NDK_SHA256', 'SODIUM_SHA256']) {
    assert.match(read('android/scripts/toolchain.sh'), new RegExp(`^${name}=[0-9a-f]{64}$`, 'm'));
  }
  assert.match(read('android/gradle/wrapper/gradle-wrapper.properties'), /^distributionSha256Sum=[0-9a-f]{64}$/m);
});

test('reproducible builds: build-tools and the JDK are pinned and a release carries no VCS info', () => {
  assert.match(GRADLE, /^    buildToolsVersion = "36\.0\.0"$/m);
  assert.match(GRADLE, /^val pinnedJdkMajor = "21"$/m);
  assert.match(GRADLE, /^check\(JavaVersion\.current\(\)\.majorVersion == pinnedJdkMajor\) \{/m);
  const release = /\n        release \{\n([\s\S]*?)\n        \}\n/.exec(GRADLE)?.[1] ?? '';
  assert.match(release, /^            vcsInfo\.include = false$/m);
});

test('reproducible builds: every Gradle artifact is checked against a SHA-256 in verification-metadata.xml', () => {
  const metadata = read('android/gradle/verification-metadata.xml');
  assert.match(metadata, /<verify-metadata>true<\/verify-metadata>/);
  assert.doesNotMatch(metadata, /<trusted-artifacts>|<trust\b|<ignored-keys>/);
  assert.doesNotMatch(metadata, /<(md5|sha1|sha512)\b/);
  const components = [...metadata.matchAll(/<component group="([^"]+)" name="([^"]+)" version="([^"]+)">([\s\S]*?)<\/component>/g)];
  assert.ok(components.length > 0);
  const ids = components.map(([, group, name, version]) => `${group}:${name}:${version}`);
  assert.equal(new Set(ids).size, ids.length);
  const plugin = /id\("com\.android\.application"\) version "([^"]+)"/.exec(read('android/build.gradle.kts'))[1];
  assert.ok(ids.includes(`com.android.tools.build:gradle:${plugin}`), 'the Android Gradle plugin');
  const cameraX = /val cameraX = "([^"]+)"/.exec(GRADLE)[1];
  const declared = [...GRADLE.matchAll(/implementation\("([^"]+)"\)/g)].map(([, dep]) => dep.replace('$cameraX', cameraX));
  assert.ok(declared.length >= 6);
  for (const dep of declared) assert.ok(ids.includes(dep), dep);
  let artifacts = 0;
  for (const [, , , , body] of components) {
    for (const [, artifact] of body.matchAll(/<artifact name="[^"]+">([\s\S]*?)<\/artifact>/g)) {
      assert.match(artifact, /^\s*<sha256 value="[0-9a-f]{64}" origin="Generated by Gradle"\/>\s*$/);
      artifacts += 1;
    }
  }
  assert.equal(artifacts, (metadata.match(/<artifact\b/g) ?? []).length);
});

test('android/libnode.sha256 pins a prebuilt libnode for the current toolchain, per ABI', () => {
  const scripts = ['toolchain.sh', 'build-node.sh'].map((f) => read(`android/scripts/${f}`)).join('').replace(/\r$/gm, '');
  const key = crypto.createHash('sha256').update(scripts).digest('hex').slice(0, 16);
  const sums = read('android/libnode.sha256');
  for (const abi of ['arm64-v8a', 'x86_64']) {
    assert.match(sums, new RegExp(`^[0-9a-f]{64}  libnode-${abi}-${key}\\.tar\\.gz$`, 'm'),
      `no libnode for ${abi} at toolchain key ${key}: rebuild it (android/scripts/libnode.sh)`);
  }
});

test('build-node.sh builds from a fresh tree, maps every build path and refuses a libnode.so that still holds one', () => {
  const script = read('android/scripts/build-node.sh');
  assert.doesNotMatch(script, /patched-openssl-asm|RECONFIGURE|out\/Makefile/);
  assert.match(script, /^rm -rf "\$SRC"$/m);
  const map = /^PREFIX_MAP="([^"]+)"$/m.exec(script)[1].split(' ');
  for (const root of ['$CACHE', '$NDK', '$REPO_ROOT']) {
    assert.ok(map.some((flag) => flag.startsWith(`-ffile-prefix-map=${root}=/`)), root);
  }
  assert.match(script, /^export CFLAGS="\$PREFIX_MAP" CXXFLAGS="\$PREFIX_MAP" ASFLAGS="\$PREFIX_MAP"$/m);
  assert.match(script, /^BUILD_PATHS=\("\$CACHE" "\$NDK" "\$REPO_ROOT"\)$/m);
  assert.match(script, /grep -c -F -- "\$path" "\$OUT\/lib\/libnode\.so"/);
  assert.match(script, /^cp LICENSE "\$OUT\/LICENSE"$/m);
});

const shellToolsMissing = process.platform === 'win32' ? 'bash here may be the WSL launcher; the candidate build runs this test in WSL'
  : ['bash', 'tar', 'gzip', 'sha256sum'].find((tool) => spawnSync(tool, ['--version']).status !== 0);

test('libnode.sh pack refuses a tree without Node\'s LICENSE and packs it with one', { skip: shellToolsMissing }, () => {
  const root = tempDirSync('libnode-pack-');
  fs.mkdirSync(path.join(root, 'android/scripts'), { recursive: true });
  for (const name of ['toolchain.sh', 'build-node.sh', 'libnode.sh']) {
    fs.copyFileSync(path.join(ROOT, 'android/scripts', name), path.join(root, 'android/scripts', name));
  }
  const tree = path.join(root, 'android/build/node/arm64-v8a');
  fs.mkdirSync(path.join(tree, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'lib/libnode.so'), 'elf');
  fs.writeFileSync(path.join(tree, 'VERSION'), '1.2.3\n');
  const pack = () => spawnSync('bash', [path.join(root, 'android/scripts/libnode.sh'), 'pack', 'arm64-v8a'], { encoding: 'utf8' });
  const packed = () => (fs.existsSync(path.join(root, 'dist')) ? fs.readdirSync(path.join(root, 'dist')) : []);

  assert.notEqual(pack().status, 0);
  assert.deepEqual(packed(), []);

  fs.writeFileSync(path.join(tree, 'LICENSE'), 'Node.js is licensed for use as follows:\n');
  const r = pack();
  assert.equal(r.status, 0, r.stderr);
  const [file] = packed();
  assert.match(file, /^libnode-arm64-v8a-[0-9a-f]{16}\.tar\.gz$/);
  const listing = spawnSync('tar', ['-tzf', path.join(root, 'dist', file)], { encoding: 'utf8' }).stdout.split('\n');
  assert.ok(listing.includes('arm64-v8a/LICENSE'), listing.join(' '));
  assert.ok(listing.includes('arm64-v8a/lib/libnode.so'));
});

test('the libnode scripts and their sums are pinned: a change needs a libnode rebuild and its release', () => {
  const PINNED = {
    'android/scripts/libnode.sh': 'c4d6ac0bf150acdecfbe7cd8c6f6256e9baf3314',
    'android/scripts/build-node.sh': 'ba9b11ea8d25de38f2a5f056526987b07a35b5ca',
    'android/scripts/toolchain.sh': '554d0f63bbeacd0198b992fe9e4ea90a70dedcbd',
    'android/libnode.sha256': 'fd8ffc56f0c674f43aa5da0e1c81ccaadfafcf45',
  };
  for (const [rel, blob] of Object.entries(PINNED)) {
    const bytes = fs.readFileSync(path.join(ROOT, rel));
    assert.ok(!bytes.includes(13), `${rel} has CR bytes`);
    const hash = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    assert.equal(hash, blob, rel);
  }
  const attributes = read('.gitattributes');
  assert.match(attributes, /^\*\.sh text eol=lf$/m);
  assert.match(attributes, /^android\/libnode\.sha256 text eol=lf$/m);
  assert.match(attributes, /^android\/gradlew text eol=lf$/m);
});

test('the APK version comes from the brand\'s package.json and fits the versionCode formula', () => {
  assert.match(GRADLE, /versionCode = appVersionCode\b/);
  assert.match(GRADLE, /versionName = appVersion\b/);
  assert.doesNotMatch(GRADLE, /versionCode = \d|versionName = "/, 'no hardcoded version');
  assert.match(GRADLE, /major \* 10000 \+ minor \* 100 \+ patch/);
  assert.match(GRADLE, /findProperty\("brandPackageJson"\)/);
});

test('the versionCode carries the candidate number, 0 to 99 from brandCandidate', () => {
  assert.match(GRADLE, /findProperty\("brandCandidate"\)/);
  assert.match(GRADLE, /0\.\.99/);
  assert.match(GRADLE, /"brandCandidate must be 0 to 99"/);
  assert.match(GRADLE, /\(major \* 10000 \+ minor \* 100 \+ patch\) \* 100 \+ brandCandidate/);
});

test('brandUpdates alone adds the updates manifest and sets BuildConfig.UPDATES', () => {
  assert.match(GRADLE, /findProperty\("brandUpdates"\)/);
  assert.match(GRADLE, /buildConfig = true/);
  assert.match(GRADLE, /buildConfigField\("boolean", "UPDATES", brandUpdates\.toString\(\)\)/);
  const updatesBlock = /\n    if \(brandUpdates\) \{\n([\s\S]*?)\n    \}\n/.exec(GRADLE)?.[1] ?? '';
  const inBlock = updatesBlock.match(/src\/updates\/AndroidManifest\.xml/g) ?? [];
  assert.deepEqual(updatesBlock.match(/sourceSets\["(\w+)"\]\.manifest/g), ['sourceSets["debug"].manifest', 'sourceSets["release"].manifest']);
  assert.equal((GRADLE.match(/src\/updates\/AndroidManifest\.xml/g) ?? []).length, inBlock.length);
  assert.equal(inBlock.length, 2);
});

test('the updates manifest asks only to request installs, never to update without the user', () => {
  const updates = stripComments(read('android/app/src/updates/AndroidManifest.xml'));
  const permissions = [...updates.matchAll(/<uses-permission android:name="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(permissions, ['android.permission.REQUEST_INSTALL_PACKAGES']);
  assert.doesNotMatch(updates, /UPDATE_PACKAGES_WITHOUT_USER_ACTION/);
  assert.doesNotMatch(MANIFEST, /REQUEST_INSTALL_PACKAGES|UPDATE_PACKAGES_WITHOUT_USER_ACTION/);
});

const UPDATE = stripComments(read(`${KT}UpdateActivity.kt`));
const between = (src, from, to) => {
  const start = src.indexOf(from);
  assert.ok(start >= 0, from);
  const end = src.indexOf(to, start + from.length);
  assert.ok(end > start, to);
  return src.slice(start, end);
};

test('Advanced Tor options put the bridge choice first, above Use my own Tor, then Forget', () => {
  const fill = between(PIN, 'private fun fillTorOptions(', 'private fun addBridgeChoice(');
  const order = ['if (builtIn) addBridgeChoice(panel)', 'panel.addView(own.view)', 'panel.addView(forget.view)'].map((s) => fill.indexOf(s));
  assert.ok(order.every((i) => i >= 0), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test('the updates manifest adds one component, UpdateActivity, not exported, and the main manifest never names it', () => {
  const updates = stripComments(read('android/app/src/updates/AndroidManifest.xml'));
  const components = [...updates.matchAll(/<(activity|activity-alias|service|receiver|provider)\b([^>]*)>/g)];
  assert.equal(components.length, 1);
  const [, kind, attrs] = components[0];
  assert.equal(kind, 'activity');
  assert.match(attrs, /android:name="chat\.phoenician\.engine\.UpdateActivity"/);
  assert.match(attrs, /android:exported="false"/);
  assert.doesNotMatch(updates, /<intent-filter/);
  assert.doesNotMatch(MANIFEST, /UpdateActivity/);
});

test('no Kotlin file reaches the network or lets an install skip the user', () => {
  for (const f of KOTLIN_FILES) {
    assert.doesNotMatch(read(`${KT}${f}`), /USER_ACTION_NOT_REQUIRED|UPDATE_PACKAGES_WITHOUT_USER_ACTION|http:\/\/|Http(s)?URLConnection|\b9050\b|java\.net\.|okhttp/i, f);
  }
});

test('Node starts with the installed versionCode and BuildConfig.UPDATES, and the host gets updates only through androidUpdates', () => {
  assert.match(RUNTIME, /add\("--version-code=\$\{BuildConfig\.VERSION_CODE\}"\)/);
  assert.match(RUNTIME, /add\("--updates=\$\{BuildConfig\.UPDATES\}"\)/);
  assert.match(RUN_JS, /updates: androidUpdates\(brand, flags\),/);
  assert.equal((RUN_JS.match(/\bupdates: (?!\{ type)/g) ?? []).length, 1);
});

test('UpdateActivity installs only a staged APK it verified: our package and signers, a newer versionCode equal to the offer, the hash checked while copying', () => {
  const create = between(UPDATE, 'override fun onCreate(', 'override fun onNewIntent(');
  assert.match(create, /window\.addFlags\(WindowManager\.LayoutParams\.FLAG_SECURE\)/);
  assert.match(create, /if \(!BuildConfig\.UPDATES \|\| Session\.unlocked\) return finish\(\)/);
  assert.match(create, /if \(!packageManager\.canRequestPackageInstalls\(\)\) \{[\s\S]*?ACTION_MANAGE_UNKNOWN_APP_SOURCES[\s\S]*?return\s*\}/);
  assert.ok(create.indexOf('canRequestPackageInstalls') < create.indexOf('install(staged)'));

  const staged = between(UPDATE, 'private fun of(', 'object UpdateFile');
  assert.match(staged, /if \(!BuildConfig\.UPDATES \|\|/);
  assert.match(staged, /File\(NodeRuntime\.dataDir\(context\), UpdateFile\.UPDATE_DIR\)\.canonicalFile/);
  assert.match(staged, /file\.parentFile == dir/);

  const verify = between(UPDATE, 'fun verify(', 'private fun signers(');
  assert.match(verify, /getPackageInfo\(context\.packageName, PackageManager\.GET_SIGNING_CERTIFICATES\)/);
  assert.match(verify, /getPackageArchiveInfo\(staged\.file\.path, PackageManager\.GET_SIGNING_CERTIFICATES\)/);
  assert.match(verify, /staged\.file\.length\(\) == staged\.size/);
  assert.match(verify, /archive == null \|\| ownSigners == null -> null/);
  assert.match(verify, /archive\.packageName != context\.packageName -> null/);
  assert.match(verify, /archive\.longVersionCode != staged\.versionCode -> null/);
  assert.match(verify, /staged\.versionCode <= own\.longVersionCode -> null/);
  assert.match(verify, /signers\(archive\) != ownSigners -> null/);
  assert.match(verify, /else -> archive/);
  assert.match(between(UPDATE, 'private fun signers(', 'fun hex('), /signingInfo\?\.apkContentsSigners \?: return null\s*if \(certificates\.isEmpty\(\)\) return null/);

  const install = between(UPDATE, 'private fun install(', 'private fun commit(');
  assert.match(install, /UpdateFile\.verify\(this, staged\) \?: return/);
  assert.ok(install.indexOf('UpdateFile.verify(') < install.indexOf('commit(staged)'));
  const commit = between(UPDATE, 'private fun commit(', 'private fun copyVerified(');
  assert.match(commit, /SessionParams\(PackageInstaller\.SessionParams\.MODE_FULL_INSTALL\)/);
  assert.match(commit, /setRequireUserAction\(PackageInstaller\.SessionParams\.USER_ACTION_REQUIRED\)/);
  assert.match(commit, /if \(!copyVerified\(staged, session\)\) \{\s*session\.abandon\(\)\s*return false\s*\}/);
  assert.ok(commit.indexOf('copyVerified(') < commit.indexOf('session.commit('));
  const copy = between(UPDATE, 'private fun copyVerified(', 'private fun onStatus(');
  assert.match(copy, /if \(copied > staged\.size\) return false/);
  assert.match(copy, /session\.fsync\(out\)/);
  assert.match(copy, /return copied == staged\.size && UpdateFile\.hex\(digest\.digest\(\)\) == staged\.sha256/);
  const status = between(UPDATE, 'private fun onStatus(', 'private fun confirmIntent(');
  assert.match(status, /STATUS_PENDING_USER_ACTION -> confirmIntent\(result\)\?\.let \{ startActivity\(it\) \}/);
  assert.match(status, /else -> showFailed\(result\.getStringExtra\(PackageInstaller\.EXTRA_STATUS_MESSAGE\)\)/);
  assert.doesNotMatch(UPDATE, /NodeRuntime\.request|HardwareKeys|Html\.|fromHtml/);
});

test('the PIN screen offers updates only with BuildConfig.UPDATES, writes the settings only on a tap, and no unlock touches them', () => {
  const resume = between(PIN, 'override fun onResume()', 'override fun onPause()');
  assert.match(resume, /if \(BuildConfig\.UPDATES\) readUpdates\(\)/);
  assert.equal((PIN.match(/readUpdates\(\)/g) ?? []).length, 3, 'onResume, after a write, and the definition');
  const updates = between(PIN, 'private fun readUpdates(', 'private fun showScreenLockChoice(');
  assert.match(updates, /NodeRuntime\.request\("updates:read", ""\) \{/);
  assert.match(updates, /NodeRuntime\.request\("updates:write", JSONObject\(\)\.put\("settings", settings\)\.toString\(\)\) \{/);
  assert.deepEqual([...new Set([...updates.matchAll(/\.put\("(\w+)"/g)].map((m) => m[1]))].sort(), ['asked', 'on', 'settings', 'testBuilds']);
  assert.doesNotMatch(updates, /takeUtf8|\bsecret\b|\bSettings\.|Attempts\./);
  const calls = [...PIN.matchAll(/saveUpdateSettings\(/g)].length;
  assert.equal(calls, 2, 'the definition and the one switch');
  const show = between(PIN, 'private fun showUpdates(', 'private fun showScreenLockChoice(');
  assert.equal([...show.matchAll(/saveUpdateSettings\(/g)].length, 1);
  assert.equal([...show.matchAll(/setOn(Click|CheckedChange)Listener \{[^\n]*\n?[^\n]*saveUpdateSettings\(/g)].length, 1);
  assert.match(updates, /put\("testBuilds", false\)/, 'the Android build reads the release pointer only');
  for (const name of ['private fun request(', 'private fun send(', 'private fun submit()']) {
    const body = between(PIN, name, 'private fun ');
    assert.doesNotMatch(body, /updates:|UpdateFile|StagedUpdate|saveUpdateSettings|readUpdates/, name);
  }
  assert.match(show, /updateReady\?\.let \{ \(staged, versionName\) ->/);
  assert.match(show, /startActivity\(staged\.into\(Intent\(this@PinActivity, UpdateActivity::class\.java\)\)\)/);
  assert.match(updates, /val verified = UpdateFile\.verify\(app, staged\)/);
  assert.match(updates, /updateReady = staged to \(verified\.versionName \?: ""\)/);
  assert.equal((PIN.match(/updateReady = staged/g) ?? []).length, 1, 'only a verified APK gets an Install button');
  const PERMISSION_CHANNELS = ['updates:install-allowed', 'updates:allow-installs'];
  for (const f of KOTLIN_FILES.filter((name) => name !== 'PinActivity.kt' && name !== 'UpdateActivity.kt')) {
    const src = read(`${KT}${f}`);
    assert.doesNotMatch(src, /UpdateActivity|UpdateFile|StagedUpdate/, f);
    const channels = [...src.matchAll(/"(updates:[\w-]+)"/g)].map((m) => m[1]);
    assert.deepEqual(channels.filter((c) => !(f === 'MainActivity.kt' && PERMISSION_CHANNELS.includes(c))), [], f);
  }
  const main = read(`${KT}MainActivity.kt`);
  assert.match(main, /val allowed = BuildConfig\.UPDATES && packageManager\.canRequestPackageInstalls\(\)/, 'the permission check answers false without updates');
  assert.match(main, /if \(BuildConfig\.UPDATES && Session\.unlocked\) \{\s+startActivity\(Intent\(android\.provider\.Settings\.ACTION_MANAGE_UNKNOWN_APP_SOURCES/, 'the setting opens only in an update build while unlocked');
  for (const f of KOTLIN_FILES) assert.doesNotMatch(read(`${KT}${f}`), /updates:download/, f);
});

test('the update strings exist in the engine defaults', () => {
  for (const name of [
    'update_checks', 'update_ready', 'update_install', 'update_allow_installs', 'update_failed',
  ]) assert.match(STRINGS, new RegExp(`<string name="${name}">[^<]+</string>`), name);
  assert.match(STRINGS, /<string name="update_ready">[^<]*%1\$s[^<]*<\/string>/);
  assert.match(STRINGS, /<string name="update_failed">[^<]*%1\$s[^<]*<\/string>/);
});

test('DESIGN lists the brandCandidate and brandUpdates Gradle properties', () => {
  const design = read('docs/DESIGN.md');
  assert.match(design, /^\| `brandCandidate` \|/m);
  assert.match(design, /^\| `brandUpdates` \|/m);
});

test('new-identity:open is handled natively, opens NewIdentityActivity and is never forwarded to Node', () => {
  const branch = /if \(channel == "new-identity:open"\) \{([\s\S]*?)\n {8}\}/.exec(MAIN)?.[1];
  assert.ok(branch, 'MainActivity handles new-identity:open');
  assert.match(branch, /if \(Session\.unlocked\) startActivity\(Intent\(this, NewIdentityActivity::class\.java\)\)/);
  assert.doesNotMatch(branch, /NodeRuntime/);
  assert.ok(MAIN.indexOf('"new-identity:open"') < MAIN.indexOf('NodeRuntime.request(channel'));
  assert.match(BRIDGE_JS, /openNewIdentity: native\('new-identity:open'\)/);
  assert.equal(anyHost().channels.includes('new-identity:open'), false);
});

test('NewIdentityActivity binds the PIN before Node sees it, sends it only as the secret, and opens the create screen on success', () => {
  const src = stripComments(read('android/app/src/main/kotlin/chat/phoenician/engine/NewIdentityActivity.kt'));
  assert.match(src, /FLAG_SECURE/);
  assert.match(src, /if \(!Session\.unlocked\) return finish\(\)/);
  assert.match(src, /BindingIds\.read \{ ids ->\s*ScreenLockAuth\.bindUnder\(this, listOf\(raw\), ids, Settings\.screenLockAtUnlock\(this\),/);
  assert.match(src, /raw\.fill\(0\)/);
  assert.match(src, /NodeRuntime\.request\("profile:new-identity", if \(arg\.length\(\) == 0\) "" else arg\.toString\(\), bound\.secret\(\)\)/);
  assert.ok(countsBeforeSending(src.slice(src.indexOf('private fun delete('))));
  assert.doesNotMatch(src, /putExtra/);
});

test('a New Identity that deleted the profile lets the create screen apply the first-run defaults again', () => {
  const src = stripComments(read('android/app/src/main/kotlin/chat/phoenician/engine/NewIdentityActivity.kt'));
  const deleted = /reply\.opt\("value"\) is JSONObject -> \{([\s\S]*?)\n {16}\}/.exec(src)?.[1];
  assert.ok(deleted, 'the deleted branch found');
  assert.match(deleted, /Settings\.clearLoginDefaultsApplied\(this\)/);
  assert.equal([...src.matchAll(/clearLoginDefaultsApplied/g)].length, 1);
  assert.match(SESSION, /fun clearLoginDefaultsApplied\(context: Context\) = prefs\(context\)\.edit\(\)\.remove\("login_defaults_applied"\)\.commit\(\)/);
  assert.match(PIN, /if \(!hadProfiles\) applyLoginDefaults\(\)/);
});

test('credentials:open is handled natively, opens CredentialsActivity and is never forwarded to Node', () => {
  const branch = /if \(channel == "credentials:open"\) \{([\s\S]*?)\n {8}\}/.exec(MAIN)?.[1];
  assert.ok(branch, 'MainActivity handles credentials:open');
  assert.match(branch, /startActivity\(Intent\(this, CredentialsActivity::class\.java\)\)/);
  assert.match(branch, /return/);
  assert.doesNotMatch(branch, /NodeRuntime/);
  assert.ok(MAIN.indexOf('"credentials:open"') < MAIN.indexOf('NodeRuntime.request(channel'));
  assert.match(BRIDGE_JS, /openCredentials: native\('credentials:open'\)/);
  assert.equal(anyHost().channels.includes('credentials:open'), false);
  assert.match(RUN_JS, /nativeCredentials: true,/);
});

test('scan:open is handled natively, opens ScanActivity for a result and is never forwarded to Node', () => {
  const branch = /if \(channel == "scan:open"\) \{([\s\S]*?)\n {8}\}/.exec(MAIN)?.[1];
  assert.ok(branch, 'MainActivity handles scan:open');
  assert.match(branch, /reply\.postMessage\("\{\\"id\\":\$id,\\"result\\":\{\\"ok\\":true,\\"value\\":true\}\}"\)/);
  assert.match(branch, /if \(Session\.unlocked\) startActivityForResult\(scanIntent\(request\.optJSONObject\("arg"\)\), SCAN_REQUEST\)/);
  const intent = /private fun scanIntent\(arg: JSONObject\?\): Intent \{([\s\S]*?)\n {4}\}/.exec(MAIN)?.[1];
  assert.ok(intent, 'MainActivity.scanIntent');
  assert.match(intent, /val intent = Intent\(this, ScanActivity::class\.java\)/);
  assert.match(intent, /if \(SCAN_PURPOSE\.matches\(purpose\)\) intent\.putExtra\(ScanActivity\.EXTRA_PURPOSE, purpose\)/);
  assert.match(intent, /if \(SCAN_NETWORK\.matches\(network\)\) intent\.putExtra\(ScanActivity\.EXTRA_NETWORK, network\)/);
  assert.match(MAIN, /private fun JSONObject\?\.textOf\(name: String\): String = if \(this == null \|\| isNull\(name\)\) "" else optString\(name, ""\)/, 'a JSON null network is not the text "null"');
  assert.match(MAIN, /val SCAN_PURPOSE = Regex\("add\|connect\|device"\)\n/);
  assert.match(MAIN, /val SCAN_NETWORK = Regex\("\[a-z\]\{1,16\}"\)\n/);
  assert.match(branch, /return/);
  assert.doesNotMatch(branch, /NodeRuntime/);
  assert.ok(MAIN.indexOf('"scan:open"') < MAIN.indexOf('NodeRuntime.request(channel'));
  assert.match(BRIDGE_JS, /openScanner: native\('scan:open'\)/);
  assert.equal(anyHost().channels.includes('scan:open'), false);
  assert.match(RUN_JS, /nativeScanner: true,/);
  assert.match(MAIN, /const val SCAN_REQUEST = 1\n/);
  assert.match(MAIN, /const val PICK_REQUEST = 2\n/);
});

test('image:save is handled natively, refused while locked or for anything but a named JPEG or PNG, and never forwarded to Node', () => {
  const branch = /if \(channel == "image:save"\) \{([\s\S]*?)\n {8}\}/.exec(MAIN)?.[1];
  assert.ok(branch, 'MainActivity handles image:save');
  assert.match(branch, /saveImage\(id, request\.optJSONObject\("arg"\), reply\)\s*return/);
  assert.ok(MAIN.indexOf('"image:save"') < MAIN.indexOf('NodeRuntime.request(channel'));
  const save = /private fun saveImage\(id: Int, arg: JSONObject\?, reply: JavaScriptReplyProxy\) \{([\s\S]*?)\n {4}\}/.exec(MAIN)?.[1];
  assert.ok(save, 'MainActivity.saveImage');
  assert.doesNotMatch(save, /NodeRuntime/);
  assert.match(save, /if \(!Session\.unlocked \|\| bytes == null \|\| bytes\.isEmpty\(\) \|\| !savable\(mime, name, bytes\)\) \{\s*bytes\?\.fill\(0\)\s*reply\.postMessage\("\{\\"id\\":\$id,\\"result\\":\$NOT_SAVED\}"\)\s*return/);
  assert.ok(save.indexOf('savable(') < save.indexOf('startActivityForResult'), 'the checks run before the picker');
  const savable = /private fun savable\(mime: String, name: String, bytes: ByteArray\): Boolean \{([\s\S]*?)\n {4}\}/.exec(MAIN)?.[1];
  assert.ok(savable, 'MainActivity.savable');
  assert.match(savable, /if \(mime in IMAGE_TYPES\) return SAVE_NAME\.matches\(name\)/);
  assert.match(savable, /return mime == SEALED_TYPE && SEALED_NAME\.matches\(name\) && bytes\.size <= SEALED_FILE_MAX_BYTES &&\s*bytes\.size >= SEALED_MAGIC\.size && SEALED_MAGIC\.indices\.all \{ bytes\[it\] == SEALED_MAGIC\[it\] \}/);
  assert.match(MAIN, /val SEALED_MAGIC = byteArrayOf\(0x50, 0x48, 0x56, 0x31\)/);
  assert.match(MAIN, /const val SEALED_TYPE = "application\/octet-stream"/);
  assert.match(MAIN, /val SEALED_NAME = Regex\("phoenician-\\\\d\{8\}-\\\\d\{6\}\\\\\.phv"\)/);
  assert.match(save, /Intent\(Intent\.ACTION_CREATE_DOCUMENT\)/);
  assert.match(save, /startActivityForResult\(intent, SAVE_REQUEST\)/);
  assert.match(MAIN, /val SAVE_NAME = Regex\("phoenician-\\\\d\{8\}-\\\\d\{6\}\\\\\.\(jpg\|png\)"\)/);
  assert.match(MAIN, /const val SAVE_REQUEST = 3\n/);
  assert.match(BRIDGE_JS, /saveImage: native\('image:save'\)/);
  assert.equal(anyHost().channels.includes('image:save'), false);
  assert.match(RUN_JS, /nativeImageSave: true,/);
  assert.doesNotMatch(MANIFEST, /WRITE_EXTERNAL_STORAGE|READ_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE|READ_MEDIA_IMAGES/);
});

test('vault:pick is handled natively like scan:open: refused while locked, any file type, capped at a sealed file, never forwarded to Node', () => {
  const branch = /if \(channel == "vault:pick"\) \{([\s\S]*?)\n {8}\}/.exec(MAIN)?.[1];
  assert.ok(branch, 'MainActivity handles vault:pick');
  assert.match(branch, /pickSealedFile\(id, reply\)\s*return/);
  assert.ok(MAIN.indexOf('"vault:pick"') < MAIN.indexOf('NodeRuntime.request(channel'));
  const pick = /private fun pickSealedFile\(id: Int, reply: JavaScriptReplyProxy\) \{([\s\S]*?)\n {4}\}/.exec(MAIN)?.[1];
  assert.ok(pick, 'MainActivity.pickSealedFile');
  assert.match(pick, /if \(!Session\.unlocked\) \{\s*reply\.postMessage\("\{\\"id\\":\$id,\\"result\\":\$NOT_PICKED\}"\)\s*return/);
  assert.match(pick, /Intent\(Intent\.ACTION_OPEN_DOCUMENT\)/);
  assert.match(pick, /startActivityForResult\(intent, VAULT_PICK_REQUEST\)/);
  const result = /private fun onVaultPickResult\(resultCode: Int, data: Intent\?\) \{([\s\S]*?)\n {4}\}/.exec(MAIN)?.[1];
  assert.ok(result, 'MainActivity.onVaultPickResult');
  assert.match(result, /\|\| !Session\.unlocked\)/);
  assert.match(result, /readCapped\(uri, SEALED_FILE_MAX_BYTES\)/);
  assert.match(result, /bytes\.fill\(0\)/);
  assert.match(MAIN, /const val VAULT_PICK_REQUEST = 4\n/);
  assert.match(BRIDGE_JS, /pickSealedFile: bytesValue\(native\('vault:pick'\)\)/);
  assert.equal(anyHost().channels.includes('vault:pick'), false);
});

test('a save result writes only while unlocked, deletes the document on a failed write and zeroes the bytes', () => {
  const result = /private fun onSaveResult\(resultCode: Int, data: Intent\?\) \{([\s\S]*?)\n {4}\}/.exec(MAIN)?.[1];
  assert.ok(result, 'MainActivity.onSaveResult');
  assert.match(result, /if \(resultCode != RESULT_OK \|\| uri == null\) \{\s*finishSave\(SAVE_CANCELLED\)/);
  assert.match(result, /if \(!Session\.unlocked \|\| !writeDocument\(uri, save\.bytes\)\) \{\s*deleteDocument\(uri\)\s*finishSave\(null\)/);
  assert.match(MAIN, /if \(requestCode == SAVE_REQUEST\) \{\s*onSaveResult\(resultCode, data\)\s*return/);
  const finish = /private fun finishSave\(value: String\?\) \{([\s\S]*?)\n {4}\}/.exec(MAIN)?.[1];
  assert.match(finish, /pendingSave = null\s*save\.bytes\.fill\(0\)/);
  assert.match(MAIN, /DocumentsContract\.deleteDocument\(contentResolver, uri\)/);
  const destroy = /override fun onDestroy\(\) \{([\s\S]*?)\n {4}\}/.exec(MAIN)?.[1];
  assert.match(destroy, /pendingSave\?\.bytes\?\.fill\(0\)\s*pendingSave = null/);
});

test('a scan result reaches the page only as a scan event of at most 2600 characters (a device card)', () => {
  assert.match(SCAN, /const val MAX_TEXT_LENGTH = 2600\n/);
  const result = /override fun onActivityResult\(requestCode: Int, resultCode: Int, data: Intent\?\) \{([\s\S]*?)\n {4}\}/.exec(MAIN)?.[1];
  assert.ok(result, 'MainActivity.onActivityResult');
  assert.match(result, /if \(requestCode != SCAN_REQUEST \|\| resultCode != RESULT_OK\) return/);
  assert.match(result, /if \(text\.length > ScanActivity\.MAX_TEXT_LENGTH\) return/);
  assert.match(result, /if \(!Session\.unlocked\) return/);
  assert.match(result, /val event = JSONObject\(\)\.put\("type", "scan"\)\.put\("text", text\)/);
  assert.match(result, /data\.getStringExtra\(ScanActivity\.EXTRA_PURPOSE\)\?\.takeIf\(SCAN_PURPOSE::matches\)\?\.let \{ event\.put\("purpose", it\) \}/);
  assert.match(result, /data\.getStringExtra\(ScanActivity\.EXTRA_NETWORK\)\?\.takeIf\(SCAN_NETWORK::matches\)\?\.let \{ event\.put\("network", it\) \}/);
  assert.match(result, /onEvent\(event\.toString\(\)\)/);
  assert.ok(result.indexOf('MAX_TEXT_LENGTH') < result.indexOf('onEvent('));
  assert.match(SCAN, /text\.length <= MAX_TEXT_LENGTH/);
  assert.match(SCAN, /\.putExtra\(EXTRA_PURPOSE, intent\.getStringExtra\(EXTRA_PURPOSE\)\)\s*\.putExtra\(EXTRA_NETWORK, intent\.getStringExtra\(EXTRA_NETWORK\)\)/, 'the purpose comes back with the code, so a recreated screen knows which form to reopen');
});

test('ScanActivity: secure window, closes on lock, QR codes only, asks for the camera itself, not exported', () => {
  assert.match(SCAN, /FLAG_SECURE/);
  assert.match(SCAN, /Session\.onLock\(onLock\)/);
  assert.match(SCAN, /private val onLock: \(\) -> Unit = \{ finish\(\) \}/);
  assert.match(SCAN, /if \(!allowedNow\(\)\) return finish\(\)/);
  assert.match(SCAN, /DecodeHintType\.POSSIBLE_FORMATS to listOf\(BarcodeFormat\.QR_CODE\)/);
  assert.equal((SCAN.match(/BarcodeFormat\.\w+/g) ?? []).join(), 'BarcodeFormat.QR_CODE');
  assert.match(SCAN, /requestPermissions\(arrayOf\(Manifest\.permission\.CAMERA\), PERMISSION_REQUEST\)/);
  assert.match(SCAN, /R\.string\.cancel/);
  assert.doesNotMatch(SCAN, /NodeRuntime|WebView|ImageCapture|VideoCapture|openFileOutput|getSharedPreferences/);
  assert.match(MANIFEST, /<activity\s+android:name="\.ScanActivity"\s+android:exported="false"/);
  assert.match(MANIFEST, /<uses-feature android:name="android\.hardware\.camera\.any" android:required="false" \/>/);
  for (const name of ['scan_hint', 'scan_permission', 'scan_denied', 'scan_unavailable']) {
    assert.match(SCAN, new RegExp(`R\\.string\\.${name}\\b`));
    assert.match(STRINGS, new RegExp(`<string name="${name}">`));
  }
});

test('ScanActivity runs unlocked for a contact and locked for a bridge, never across a lock change', () => {
  assert.match(SCAN, /private val gate by lazy \{ intent\.getBooleanExtra\(EXTRA_GATE, false\) \}/);
  assert.match(SCAN, /private fun allowedNow\(\) = if \(gate\) !Session\.unlocked else Session\.unlocked\n/);
  assert.equal((SCAN.match(/Session\.unlocked/g) ?? []).length, 2, 'Session.unlocked is read only by allowedNow');
  const onCreate = /override fun onCreate\(savedInstanceState: Bundle\?\) \{([\s\S]*?)\n {4}\}/.exec(SCAN)?.[1];
  assert.ok(onCreate.indexOf('if (!allowedNow()) return finish()') < onCreate.indexOf('buildUi()'));
  assert.ok(onCreate.indexOf('if (!allowedNow()) return finish()') < onCreate.indexOf('requestPermissions('));
  const onResume = /override fun onResume\(\) \{([\s\S]*?)\n {4}\}/.exec(SCAN)?.[1];
  assert.match(onResume, /if \(!allowedNow\(\)\) finish\(\)/);
  const deliver = /private fun deliver\(text: String\) \{([\s\S]*?)\n {4}\}/.exec(SCAN)?.[1];
  assert.match(deliver, /if \(isFinishing \|\| !allowedNow\(\)\) return/);
  assert.doesNotMatch(MAIN, /EXTRA_GATE/, 'the unlocked app never opens the gate scanner');
  assert.equal((PIN.match(/ScanActivity\.EXTRA_GATE, true/g) ?? []).length, 1);
  const scan = /private fun scanBridge\(\) \{([\s\S]*?)\n {4}\}/.exec(PIN)?.[1];
  assert.ok(scan.indexOf('if (Session.unlocked) return') < scan.indexOf('startActivityForResult('));
  for (const name of ['tor_bridge_scan_hint', 'tor_bridge_scan_permission', 'tor_bridge_scan_denied', 'tor_bridge_scan_unavailable']) {
    assert.match(SCAN, new RegExp(`R\\.string\\.${name}\\b`));
  }
});

test('a scanned bridge line only fills the PIN screen\'s field once: gone after Use, never saved as a setting, never logged', () => {
  const result = /override fun onActivityResult\(requestCode: Int, resultCode: Int, data: Intent\?\) \{([\s\S]*?)\n {4}\}/.exec(PIN)?.[1];
  assert.ok(result, 'PinActivity.onActivityResult');
  assert.match(result, /if \(requestCode != BRIDGE_SCAN_REQUEST \|\| resultCode != RESULT_OK\) return/);
  assert.match(result, /if \(Session\.unlocked \|\| torOptionsPanel == null/);
  assert.match(result, /text\.length > ScanActivity\.MAX_TEXT_LENGTH \|\| !SCANNED_BRIDGE_TEXT\.matches\(text\)\) return/);
  assert.match(result, /scannedBridge = text$/);
  assert.doesNotMatch(result, /NodeRuntime|BridgeStore|Settings\./);

  const uses = [...PIN.matchAll(/scannedBridge\b.*$/gm)].map((m) => m[0].trim());
  assert.deepEqual(uses, [
    'scannedBridge: String? = null',
    'scannedBridge = null',
    'scannedBridge?.let { field.setText(it) }',
    'scannedBridge = null',
    'scannedBridge = text',
  ]);
  const controls = /private fun addGivenBridgeControls\(panel: LinearLayout\) \{([\s\S]*?)\n {4}\}/.exec(PIN)?.[1];
  assert.ok(controls.indexOf('scannedBridge = null') < controls.indexOf('panel.addView(field)'), 'consumed before the field is shown');
  assert.match(controls, /useBridges\(BridgeStore\.takeText\(field\.text\)\)/, 'Use empties the field');
  const dismiss = /\.setOnDismissListener \{([\s\S]*?)\n {12}\}/.exec(PIN)?.[1];
  assert.match(dismiss, /scannedBridge = null/);

  for (const f of KOTLIN_FILES) {
    const src = stripComments(read(`${KT}${f}`));
    assert.doesNotMatch(src, /\bLog\.|android\.util\.Log|println\(|printStackTrace|System\.(out|err)/, f);
    assert.doesNotMatch(src, /putString|putStringSet/, `${f}: SharedPreferences hold no text`);
  }
  for (const src of [PIN, SCAN, stripComments(read(`${KT}BridgeStore.kt`))]) assert.doesNotMatch(src, /getSharedPreferences/);
});

test('the scanner\'s dependencies are pinned: CameraX and ZXing core 3.5.3', () => {
  for (const dep of [
    /implementation\("androidx\.camera:camera-camera2:\$cameraX"\)/,
    /implementation\("androidx\.camera:camera-lifecycle:\$cameraX"\)/,
    /implementation\("androidx\.camera:camera-view:\$cameraX"\)/,
    /implementation\("com\.google\.zxing:core:3\.5\.3"\)/,
  ]) assert.match(GRADLE, dep);
  assert.match(GRADLE, /val cameraX = "\d+\.\d+\.\d+"/);
});

for (const [name, src] of [['NormalPinActivity', NORMAL_PIN], ['DuressActivity', DURESS]]) {
  test(`${name}: secure window, PINs bound before Node, closes on lock, sends the dispatch framing`, () => {
    assert.match(src, /FLAG_SECURE/);
    assert.match(src, /if \(!Session\.unlocked\) return finish\(\)/);
    assert.match(src, /BindingIds\.read \{ ids ->\s*ScreenLockAuth\.bindUnder\(this, typed, ids, Settings\.screenLockAtUnlock\(this\),/);
    assert.match(src, /NodeRuntime\.request\("profile:change-credentials", arg, bound\.secret\(\)\)/);
    assert.match(src, /Session\.onLock\(onLock\)/);
    assert.match(src, /Session\.offLock\(onLock\)/);
    assert.match(src, /private val onLock: \(\) -> Unit = \{ finish\(\) \}/);
    assert.match(src, /NodeRuntime\.request\("profile:change-credentials"/);
    assert.ok(countsBeforeSending(src.slice(src.indexOf('private fun send('))));
    assert.doesNotMatch(src, /\.toString\(\)\s*\.toByteArray|String\(cur|String\(dur|String\(nor/);
    assert.match(src.slice(src.indexOf('override fun onPause()'), src.indexOf('override fun onUserInteraction()')), /clearFields\(\)/);
  });
}

test('the Normal PIN screen sends only a new normal PIN; the Wipe PIN screen sends no normal PIN', () => {
  assert.match(NORMAL_PIN, /JSONObject\(\)\.put\("duressMode", MODE_KEEP\)/);
  assert.match(NORMAL_PIN, /const val MODE_KEEP = "keep"/);
  assert.match(NORMAL_PIN, /val typed = listOf\(cur, nor, ByteArray\(0\)\)/);
  assert.doesNotMatch(NORMAL_PIN, /RadioGroup|MODE_SET|MODE_REMOVE/);
  assert.match(DURESS, /val typed = listOf\(cur, ByteArray\(0\), if \(mode == MODE_SET\) dur else ByteArray\(0\)\)/);
  assert.deepEqual([...DURESS.matchAll(/const val MODE_\w+ = "(\w+)"/g)].map((m) => m[1]).sort(), ['remove', 'set']);
  assert.match(DURESS, /JSONObject\(\)\.put\("duressMode", mode\)/);
});

test('after a create the question opens above the app, so every answer and Back leave the app beneath it', () => {
  const request = PIN.slice(PIN.indexOf('private fun request('), PIN.indexOf('private fun openMain('));
  assert.match(request, /if \(answer\.create\) openAfterCreate\(\) else openAfterUnlock\(\)/);
  assert.equal((PIN.match(/AfterCreateActivity\./g) ?? []).length, 1);
  assert.match(AFTER_CREATE, /startActivities\(arrayOf\(\s*Intent\(from, MainActivity::class\.java\),\s*Intent\(from, AfterCreateActivity::class\.java\),\s*\)\)/);
  assert.match(AFTER_CREATE, /FLAG_SECURE/);
  assert.match(AFTER_CREATE, /if \(!Session\.unlocked\) return finish\(\)/);
  assert.match(AFTER_CREATE, /Session\.onLock\(onLock\)/);
  assert.match(AFTER_CREATE, /Session\.offLock\(onLock\)/);
  assert.match(AFTER_CREATE, /Session\.touch\(\)/);
  assert.doesNotMatch(AFTER_CREATE, /NodeRuntime/);
  for (const name of ['DuressActivity', 'NormalPinActivity', 'AfterCreateActivity']) {
    assert.match(MANIFEST, new RegExp(`<activity\\s+android:name="\\.${name}"\\s+android:exported="false"\\s+android:windowSoftInputMode="adjustResize" />`), name);
  }
});

test('the Wipe PIN notice is on the question after create, not on the Wipe PIN screen', () => {
  assert.match(AFTER_CREATE, /getString\(R\.string\.duress_notice\)/);
  assert.doesNotMatch(DURESS, /R\.string\.duress_notice/);
});

for (const [name, src, field] of [['Wipe PIN', DURESS, 'duress'], ['Normal PIN', NORMAL_PIN, 'normal']]) {
  test(`the ${name} screen takes the new PIN first and the current PIN on a step of its own`, () => {
    const steps = /newStep = listOf\(([^\n]*)\)\s*currentStep = listOf\(([^\n]*)\)/.exec(src);
    assert.ok(steps);
    assert.match(steps[1], new RegExp(`R\\.string\\.${field}_heading[\\s\\S]*${field}Row, ${field}Confirm, save, cancel`));
    assert.doesNotMatch(steps[1], /current/);
    assert.match(steps[2], /R\.string\.confirm_current_pin_title[\s\S]*currentKeyboard\.row\(current\), confirmCurrent, back/);
    const save = src.slice(src.indexOf('private fun onSave()'), src.indexOf('private fun onConfirmCurrent()'));
    assert.match(save, /NewCredential\.problem/);
    assert.match(save, /showCurrentStep\(\)/);
    assert.doesNotMatch(save, /submit\(\)|NodeRuntime/);
    assert.match(save, /newPin = typedPin/);
    const submit = src.slice(src.indexOf('private fun submit()'), src.indexOf('private fun send('));
    assert.doesNotMatch(submit, new RegExp(`takeUtf8\\((${field}|${field}Confirm)\\.text\\)|map \\{ PinActivity\\.takeUtf8`), 'takeUtf8 empties a field, so step two never reads step one\'s fields');
    assert.match(submit, /newPin\.copyOf\(\)/);
    assert.match(src.slice(src.indexOf('private fun showNewStep()')), /^private fun showNewStep\(\) \{\s*if \(changing\) return\s*forgetNewPin\(\)/);
    const send = src.slice(src.indexOf('private fun send('), src.indexOf('private fun setChanging('));
    assert.match(send, /setChanging\(true\)\s*error\.text = getString\(R\.string\.changing_pins\)[\s\S]*NodeRuntime\.request\("profile:change-credentials"[\s\S]*\{ json ->\s*setChanging\(false\)/);
    assert.match(src.slice(src.indexOf('private fun setChanging(')), /changing = on\s*spinner\.visibility = if \(on\) View\.VISIBLE else View\.GONE\s*back\.isEnabled = !on/);
    assert.match(src.slice(src.indexOf('override fun onDestroy()'), src.indexOf('override fun onPause()')), /forgetNewPin\(\)/);
    assert.match(src, /OnBackInvokedCallback \{ showNewStep\(\) \}/);
    assert.match(src, /override fun onBackPressed\(\) \{\s*if \(onCurrentStep\) showNewStep\(\) else super\.onBackPressed\(\)/);
    const showNew = src.slice(src.indexOf('private fun showNewStep()'), src.indexOf('private fun showCurrentStep()'));
    assert.match(showNew, /setOnCurrentStep\(false\)/);
    assert.match(src.slice(src.indexOf('private fun showCurrentStep()')), /setOnCurrentStep\(true\)/);
  });
}

test('the create-profile screen shows the screen-lock choice as a switch row, and only a tap starts the rekey', () => {
  assert.doesNotMatch(PIN, /CheckBox/);
  assert.match(PIN, /screenLock = switchRow\(getString\(R\.string\.screen_lock_mode\)\)\.apply \{/);
  assert.match(PIN, /toggle\.setOnCheckedChangeListener \{ _, on ->\n\s+paintSwitchState\(state, on\)\n\s+if \(!screenLockQuiet\) onScreenLockTapped\(\)/);
  assert.match(PIN, /private fun showScreenLockChecked\(on: Boolean\) \{\n\s+screenLockQuiet = true\n\s+screenLock\.toggle\.isChecked = on\n\s+screenLockQuiet = false/);
  assert.doesNotMatch(PIN, /screenLock\.toggle\.isChecked = (?!on\n)/, 'every other change goes through showScreenLockChecked');
  assert.match(PIN, /screenLockHint\.visibility = screenLock\.view\.visibility/);
});

test('Change PINs is a hub: Login PIN and Wipe PIN sections open their screens, and the screen lock is a switch', () => {
  assert.match(STRINGS, /<string name="confirm_current_pin_title">Confirm your current PIN<\/string>/);
  assert.match(STRINGS, /<string name="normal_heading">Login PIN<\/string>/);
  assert.match(STRINGS, /<string name="normal_button">Change Login PIN<\/string>/);
  assert.doesNotMatch(STRINGS, /normal PIN|Normal PIN/, 'the PIN that opens the profile is the Login PIN in every string');
  const section = (name) => new RegExp(`val ${name}Section = listOf<View>\\(([\\s\\S]*?)\\n {8}\\)`).exec(CREDENTIALS)?.[1];
  assert.match(section('normal'), /heading\(R\.string\.normal_heading\)[\s\S]*opens\(R\.string\.normal_button, NormalPinActivity::class\.java\)/);
  assert.match(section('duress'), /heading\(R\.string\.duress_heading\)[\s\S]*R\.string\.duress_notice[\s\S]*opens\(R\.string\.duress_button, DuressActivity::class\.java\)/);
  assert.match(CREDENTIALS, /normalSection \+ duressSection \+ screenLock/);
  assert.match(CREDENTIALS, /appSwitchRow\(this, getString\(R\.string\.screen_lock_mode\), labelFillsRow = true\)[\s\S]*toggle\.isChecked = screenLockOn[\s\S]*paintAppSwitchState\(state, screenLockOn\)[\s\S]*EXTRA_TURN_ON, on\)/, 'the screen lock uses the same switch row as the PIN screen');
  assert.doesNotMatch(CREDENTIALS, /Switch\(this\)/);
  assert.match(PIN, /private fun switchRow\(label: String\) = appSwitchRow\(this, label\)/);
  const row = stripComments(read(`${KT}SwitchRow.kt`));
  assert.match(row, /thumbTintList = tint\s*trackTintList = tint/);
  assert.match(row, /R\.string\.half_on else R\.string\.half_off/);
  assert.doesNotMatch(CREDENTIALS, /EditText|takeUtf8|ScreenLockAuth/);
  assert.deepEqual([...CREDENTIALS.matchAll(/NodeRuntime\.(\w+)\("?([^",)]*)/g)].map((m) => `${m[1]} ${m[2]}`), ['request app:state'], 'the hub only reads the state');
  for (const guard of [/FLAG_SECURE/, /if \(!Session\.unlocked\) return finish\(\)/, /Session\.onLock\(onLock\)/, /Session\.offLock\(onLock\)/, /Session\.touch\(\)/]) assert.match(CREDENTIALS, guard);
  assert.doesNotMatch(STRINGS, /screen_lock_turn_on|screen_lock_state_off|nothing_to_change/);
});

test('the PIN screen\'s heading is a resource a brand can override, the glyphs by default', () => {
  assert.match(PIN, /text = getString\(R\.string\.pin_heading\)/);
  assert.doesNotMatch(PIN, /text = "[^"]*[\u{10900}-\u{1091F}]/u);
  assert.match(STRINGS, /<string name="pin_heading" translatable="false">𐤀𐤁𐤂<\/string>/);
});

test('the Android duress notice is the native credential words\' notice, so both shells show one text', () => {
  const raw = /<string name="duress_notice">([\s\S]*?)<\/string>/.exec(STRINGS)?.[1];
  assert.ok(raw);
  assert.doesNotMatch(raw, /(^|[^\\])'/, 'apostrophes must be escaped for aapt2');
  assert.equal(raw.replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/&amp;/g, '&'), CREDENTIAL_WORDS.native.duressNotice);
});

test('the WebView serves every file type the desktop serves, with the same MIME type', () => {
  const block = /private val MIME = mapOf\(([\s\S]*?)\n {4}\)/.exec(MAIN)[1];
  const android = Object.fromEntries([...block.matchAll(/"(\w+)" to "([^"]+)"/g)].map((m) => [`.${m[1]}`, m[2]]));
  const desktop = Object.fromEntries(Object.entries(DESKTOP_MIME).map(([ext, type]) => [ext, type.split(';')[0]]));
  assert.deepEqual(android, desktop);
  assert.equal(android['.svg'], 'image/svg+xml');
});

test('the WebView CSP allows images only from the app and blob: URLs', () => {
  const directives = CSP.split('; ');
  assert.ok(directives.includes("img-src 'self' blob:"));
  assert.ok(directives.includes("connect-src 'none'"));
  for (const directive of directives) assert.doesNotMatch(directive, /\bdata:|\*|https?:|filesystem:|mediastream:/, directive);
  assert.ok(Object.hasOwn(WEB_ASSETS, 'image.js'));
});

test('the file chooser opens only for JPEG and PNG while unlocked, and image requests have the brand\'s cap', () => {
  assert.match(MAIN, /val IMAGE_TYPES = listOf\("image\/jpeg", "image\/png"\)/);
  assert.match(MAIN, /if \(!Session\.unlocked \|\| params\.mode != WebChromeClient\.FileChooserParams\.MODE_OPEN \|\| types\.isEmpty\(\) \|\| !IMAGE_TYPES\.containsAll\(types\)\) \{\s*callback\.onReceiveValue\(null\)/);
  assert.match(MAIN, /callback\?\.onReceiveValue\(if \(Session\.unlocked\) WebChromeClient\.FileChooserParams\.parseResult\(resultCode, data\) else null\)/);
  assert.match(MAIN, /const val MAX_REQUEST_CHARS = 64 \* 1024/);
  assert.match(MAIN, /if \(data\.length > requestCap\(channel\)\) \{\s*if \(channel == "image:save"\) reply\.postMessage\("\{\\"id\\":\$id,\\"result\\":\$NOT_SAVED\}"\)\s*return\s*\}/);
  assert.match(MAIN, /"image:send" -> images\s*in SEALED_FILE_CHANNELS -> maxOf\(images, SEALED_FILE_REQUEST_CHARS\)\s*else -> MAX_REQUEST_CHARS/);
  assert.ok(MAIN.indexOf('data.length >') < MAIN.indexOf('if (channel == "session:lock")'), 'the cap comes before every channel');
  assert.match(MAIN, /val SEALED_FILE_CHANNELS = setOf\("image:save", "vault:open"\)\n/);
  assert.equal(Number(/const val SEALED_FILE_MAX_BYTES = (\d+)/.exec(MAIN)?.[1]), VAULT_FILE_MAX_BYTES, 'the Kotlin cap is core\'s');
  assert.equal(Number(/const val SEALED_FILE_REQUEST_CHARS = (\d+)/.exec(MAIN)?.[1]), SEALED_FILE_JSON_CHARS);
  const cap = Number(/<integer name="max_image_request_chars">(\d+)<\/integer>/.exec(INTEGERS)?.[1]);
  assert.equal(cap, imageJsonChars(MEDIA_MAX_BYTES.tox), 'the default is the largest file-transfer image');
  assert.equal(imageJsonChars(MEDIA_TEXT_MAX_BYTES.simplex), 128 * 1024, 'a pieces-only brand overrides it with 131072');
  assert.match(BRIDGE_JS, /JSON\.stringify\(\{ id, channel, arg: arg \?\? null \}, bytesAsBase64\)/);
  assert.match(BRIDGE_JS, /if \(event\?\.type !== 'image:data' \|\| typeof event\.bytes !== 'string'\) return event;/);
});

test('the renderer\'s network note reads no setOn and points at no PIN screen or flag', () => {
  const renderer = stripComments(read('desktop/renderer/app.js'));
  assert.doesNotMatch(renderer, /setOn/);
  assert.doesNotMatch(renderer, /PIN screen|without --tor|without --proxy/);
});

test('the PIN screen chooses the half with a switch and restarts nothing; Node starts with no --tor', () => {
  const section = (from, to) => PIN.slice(PIN.indexOf(from), PIN.indexOf(to));
  assert.doesNotMatch(PIN, /restartProcess|killProcess|CheckBox\([^)]*\)\.apply \{\s*text = getString\(R\.string\.tor_mode\)/);
  assert.doesNotMatch(RUNTIME, /--tor|\btor\b/);
  assert.match(RUNTIME, /fun start\(context: Context\) \{/);
  assert.match(PIN, /NodeRuntime\.start\(this\)\n/);
  assert.doesNotMatch(RUN_JS, /\btor: \{ type|setOn/);
  assert.match(PIN, /appSwitchRow\(this, label\)/);
  assert.match(stripComments(read(`${KT}SwitchRow.kt`)), /Switch\(context\)/);
  for (const name of ['half_tor', 'half_tor_hint', 'half_direct', 'half_direct_hint', 'halves_hint']) {
    assert.match(PIN, new RegExp(`R\\.string\\.${name}\\b`), name);
  }
  assert.doesNotMatch(PIN, /R\.string\.tor_mode/);
  const resume = section('override fun onResume()', 'override fun onPause()');
  assert.match(resume, /showHalfChoice\(state\.optJSONArray\("halves"\), if \(create\) state\.optString\("half"\) else null\)/);
  const choice = section('private fun showHalfChoice(', 'private fun chosenHalf(');
  assert.match(choice, /if \(list == null \|\| list\.length\(\) < 2\) return/);
  assert.match(choice, /val tor = createHalf\?\.let \{ it == "tor" \} \?: Settings\.tor\(this\)/);
  assert.match(PIN, /torSwitch\.setOnCheckedChangeListener \{ _, on -> Settings\.setTor\(this@PinActivity, on\)/);
  assert.match(section('private fun chosenHalf(', 'private fun requestArg('), /if \(torSwitch\.isChecked\) "tor" else "direct"/);
  assert.match(choice, /torSwitch\.setOnCheckedChangeListener\(null\)[\s\S]*torSwitch\.isChecked = /);
  const request = section('private fun request(', 'private fun openMain(');
  assert.match(request, /if \(create && halfShown\) Settings\.setTor\(this, torSwitch\.isChecked\)/);
  assert.equal(request.match(/Settings\./g).length, 1, 'an unlock saves no setting');
  assert.match(section('private fun showForm(', 'private fun showError('),
    /halves\.visibility = if \(halfShown\) View\.VISIBLE else View\.GONE/);
  for (const name of ['private fun showStarting(', 'private fun showWorking(']) {
    assert.match(section(name, name === 'private fun showStarting(' ? 'private fun showForm(' : 'private fun retry('),
      /listOf\(pin, confirm, networks, termsPanel, halves, submit\)\.forEach \{ it\.visibility = View\.GONE \}/, name);
  }
});

test('the PIN screen says Stopping from the lock until Node answers it, and Starting otherwise', () => {
  assert.match(SESSION, /unlocked = false\n\s+locking = true\n/);
  assert.match(SESSION, /unlocked = true\n\s+locking = false\n/);
  assert.match(PIN, /if \(Session\.locking\) R\.string\.stopping else R\.string\.starting/);
  assert.match(read('android/app/src/main/res/values/strings.xml'), /<string name="stopping">[^<]+<\/string>/);
});

test('the create screen lists the networks from app:state only when creating, and sends only switches, the half and the notice choice beside the secret', () => {
  const section = (from, to) => PIN.slice(PIN.indexOf(from), PIN.indexOf(to));
  assert.match(section('override fun onResume()', 'override fun onPause()'),
    /val create = state\.optBoolean\("create"\) \|\| !hadProfiles\s*showNetworkChoice\(if \(create\) state\.optJSONArray\("networks"\) else null\)\s*showTerms\(if \(create\) state\.optJSONArray\("networkTerms"\) else null\)\s*showHalfChoice\([^\n]*\)\s*showForm\(create\)/);
  assert.match(section('private fun showForm(', 'private fun showError('),
    /networks\.visibility = if \(create && networkBoxes\.isNotEmpty\(\)\) View\.VISIBLE else View\.GONE/);
  for (const name of ['private fun showStarting(', 'private fun showWorking(']) {
    assert.match(section(name, name === 'private fun showStarting(' ? 'private fun showForm(' : 'private fun retry('),
      /listOf\(pin, confirm, networks, termsPanel, halves, submit\)\.forEach \{ it\.visibility = View\.GONE \}/, name);
  }
  const choice = section('private fun showNetworkChoice(', 'private fun showHalfChoice(');
  assert.match(choice, /networkBoxes\.clear\(\)/);
  assert.match(choice, /if \(list == null \|\| list\.length\(\) < 2\) return/);
  assert.match(choice, /getString\(R\.string\.networks_heading\)/);
  assert.match(choice, /R\.string\.networks_change_later/);
  assert.match(choice, /isChecked = networkChoice\[id\] \?: entry\.optBoolean\("on"\)/);
  assert.match(section('private fun deliveryText(', 'private fun showStarting('),
    /"direct" -> R\.string\.network_delivery_direct\s*"relays" -> R\.string\.network_delivery_relays\s*else -> null/);
  const json = section('private fun requestArg(', 'private fun deliveryText(');
  assert.match(json, /if \(creating && networkBoxes\.isNotEmpty\(\)\) \{[\s\S]*?arg\.put\("switches", switches\)/);
  assert.match(json, /if \(halfShown\) arg\.put\("half", chosenHalf\(\)\)/);
  assert.match(json, /return arg\n/);
  assert.doesNotMatch(json, /pin|confirm|secret|takeUtf8/i);
  assert.match(json, /if \(Settings\.notices\(this\)\) arg\.put\("notice", true\)/);
  assert.deepEqual([...new Set([...json.matchAll(/\.put\("(\w+)"/g)].map((m) => m[1]))].sort(), ['half', 'notice', 'switches']);
  assert.deepEqual([...new Set([...PIN.matchAll(/\.put\("(\w+)"/g)].map((m) => m[1]))].sort(), [
    'asked', 'bridge', 'half', 'keepState', 'notice', 'on', 'profiles', 'provider', 'screenLock', 'settings', 'switches', 'testBuilds', 'text',
  ]);
  const torCode = section('private fun readTorSettings(', 'private fun applyLoginDefaults(');
  const withoutTor = PIN.replace(torCode, '').replace(section('private fun readUpdates(', 'private fun showScreenLockChoice('), '');
  assert.deepEqual([...new Set([...withoutTor.matchAll(/\.put\("(\w+)"/g)].map((m) => m[1]))].sort(), ['half', 'notice', 'profiles', 'screenLock', 'switches']);
  assert.match(torCode, /NodeRuntime\.request\("tor:write", arg\) \{/, 'the tor settings travel without a secret');
  assert.doesNotMatch(torCode, /takeUtf8|\bsecret\b|\bSettings\./);
  assert.doesNotMatch(PIN, /Html\.|fromHtml|loadData/);
  const submit = section('private fun request(', 'private fun openMain(');
  assert.match(submit, /val json = bound\.withBindings\(requestArg\(\)\)/);
  assert.match(submit, /Session\.unlock\([^\n]*, arg, secret\)/);
  assert.match(SESSION, /NodeRuntime\.request\(if \(run\.create\) "profile:create" else "profile:unlock", arg, secret\)/);
  assert.match(RUN_JS, /networkLabels: Object\.fromEntries\(networkViews\(brand\)\.map\(\(\{ id, label \}\) => \[id, label\]\)\)/);
});

test('the create screen shows a network\'s conditions of use while its switch is on, as selectable text the app opens nothing for', () => {
  const section = (from, to) => PIN.slice(PIN.indexOf(from), PIN.indexOf(to));
  const terms = section('private fun showTerms(', 'private fun showHalfChoice(');
  assert.match(terms, /termsPanel\.removeAllViews\(\)\s*termsNotes\.clear\(\)/);
  assert.match(terms, /entry\.optString\("address"\)/);
  assert.match(terms, /setTextIsSelectable\(true\)/);
  assert.match(terms, /if \(networkBoxes\.isEmpty\(\) \|\| box\?\.isChecked == true\) View\.VISIBLE else View\.GONE/);
  assert.doesNotMatch(terms, /Intent|WebView|loadUrl|Linkify|autoLink|setMovementMethod|fromHtml/);
  assert.match(section('private fun showForm(', 'private fun showError('),
    /termsPanel\.visibility = if \(create && termsNotes\.isNotEmpty\(\)\) View\.VISIBLE else View\.GONE/);
  assert.match(RUN_JS, /networkTerms: networkViews\(brand\)\.filter\(\(n\) => n\.terms\)/);
});

test('the create screen keeps the network boxes the user set when onResume rebuilds the list', () => {
  const section = (from, to) => PIN.slice(PIN.indexOf(from), PIN.indexOf(to));
  assert.match(PIN, /private val networkChoice = mutableMapOf<String, Boolean>\(\)/);
  const choice = section('private fun showNetworkChoice(', 'private fun switchesJson(');
  const box = choice.slice(choice.indexOf('val row = switchRow('), choice.indexOf('networkBoxes.add('));
  assert.ok(box.indexOf('isChecked = networkChoice[id]') < box.indexOf('setOnCheckedChangeListener'), box);
  assert.match(box, /setOnCheckedChangeListener \{ _, on -> networkChoice\[id\] = on; paintSwitchState\(row\.state, on\); paintTerms\(\) \}/);
  assert.equal([...PIN.matchAll(/networkChoice\b/g)].length, 3);
  assert.doesNotMatch(PIN, /networkChoice\.(clear|remove)/);
});

test('the PIN screen draws a brand wordmark drawable only when the brand turns pin_wordmark on; off by default', () => {
  assert.match(PIN, /if \(resources\.getBoolean\(R\.bool\.pin_wordmark\)\)/);
  assert.match(PIN, /setImageResource\(R\.drawable\.pin_wordmark\)/);
  assert.match(PIN, /contentDescription = getString\(R\.string\.app_name\)/);
  assert.match(BOOLS, /<bool name="pin_wordmark">false<\/bool>/);
  assert.match(read('android/app/src/main/res/drawable/pin_wordmark.xml'), /<vector /);
});

test('every engine string escapes its apostrophes and quotes, as aapt2 requires', () => {
  const strings = [...STRINGS.matchAll(/<string name="([^"]+)"[^>]*>([\s\S]*?)<\/string>/g)];
  assert.ok(strings.length > 20);
  for (const [, name, raw] of strings) assert.doesNotMatch(raw, /(^|[^\\])['"]/, `${name}: escape ' and " for aapt2`);
});

test('the PIN screen shows the Tor switch before the network choice', () => {
  const column = PIN.match(/listOf\(\n\s+updatePanel, ([^\n]*)\n/);
  assert.ok(column, 'the PIN screen column found');
  const order = column[1].split(',').map((s) => s.trim());
  assert.ok(order.indexOf('halves') !== -1 && order.indexOf('networks') !== -1);
  assert.ok(order.indexOf('halves') < order.indexOf('networks'));
});

test('the PIN screen shows the start-failed line from app:state in the host\'s words, and the save-failed line replaces it', () => {
  assert.match(
    between(PIN, 'private fun readState(', 'override fun onPause()'),
    /if \(state\.optBoolean\("startFailed"\)\) error\.text = getString\(R\.string\.start_failed\)\n\s+if \(state\.optBoolean\("saveFailed"\)\) error\.text = getString\(R\.string\.save_failed\)\n/,
  );
  assert.equal(/<string name="start_failed">([^<]*)<\/string>/.exec(STRINGS)?.[1], START_FAILED_WORDS);
});
