import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  ROOT, APP_ID, CANDIDATE_APP_ID, CANDIDATE_LABEL, SIGNING_PREFIX, ABIS, NATIVE_LIBS, LEGAL_FILES, TOR_LICENSES_FILE, legalFilesFor, nodeEntry, nodeRoot, root, webAssets, rendererBrand, moduleGraph,
} from '../../android/assets.mjs';
import { imageJsonChars } from '../../lib/phoenician-chat-engine/android/node/dispatch.js';
import { networkViews } from '../../lib/phoenician-chat-engine/desktop/networkMarks.js';
import { halvesWords } from '../../lib/phoenician-chat-engine/desktop/renderer/words.js';
import { imageMaxBytes, largestImageMaxBytes } from '../../lib/phoenician-chat-engine/src/engine/media.js';
import { SIMPLEX_CAPABILITIES, SIMPLEX_DRIVER_ID } from '../../lib/simplex-phoenician/src/simplex/driver.js';
import { TOX_CAPABILITIES, TOX_DRIVER_ID } from '../../lib/tox-phoenician/src/tox/driver.js';
import {
  BRAND_WORDMARK_FILE, PHOENICIAN_BRAND, TOX_ADDON_LIBRARY, SIMPLEX_ADDON_LIBRARY, TOR_LIBRARY, LYREBIRD_LIBRARY,
} from '../../src/brand.js';
import { PIN_WORDMARK_DRAWABLE, PIN_WORDMARK_SIDE_INSET, wordmarkDrawable } from '../../scripts/wordmark-drawable.mjs';

const ENGINE = 'lib/phoenician-chat-engine/';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const resourceNames = (xml, kind) => [...xml.matchAll(new RegExp(`<${kind} name="(\\w+)"`, 'g'))].map((m) => m[1]);
const stringValue = (xml, name) => new RegExp(`<string name="${name}">([^<]*)</string>`).exec(xml)?.[1];
const shellVar = (script, name) => new RegExp(`^${name}=(.*)$`, 'm').exec(script)?.[1];

test('the app keeps no Android shell of its own: the engine\'s Gradle, Kotlin, bridge and libnode scripts build it', () => {
  for (const rel of [
    'android/app/build.gradle.kts', 'android/settings.gradle.kts', 'android/app/src/main/AndroidManifest.xml',
    'android/native', 'android/node', 'android/web', 'android/scripts/toolchain.sh', 'android/scripts/stage-assets.mjs',
    'android/libnode.sha256', 'android/gradle',
  ]) assert.equal(exists(rel), false, rel);
  for (const rel of ['android/app/build.gradle.kts', 'android/native/bridge.cpp', 'android/node/run.js', 'android/scripts/build-bridge.sh', 'android/scripts/build-node.sh']) {
    assert.ok(exists(`${ENGINE}${rel}`), `${ENGINE}${rel}`);
  }
});

test('the brand assets module: this repo\'s root, the engine renderer for the WebView, its own legal files and Node entry', () => {
  assert.equal(root, ROOT);
  assert.equal(nodeRoot, ROOT);
  assert.equal(nodeEntry, 'android/main.js');
  assert.deepEqual([...LEGAL_FILES], ['LICENSE', 'COPYRIGHT', 'THIRD-PARTY-NOTICES.md', 'NotoSansPhoenician-OFL.txt']);
  for (const rel of LEGAL_FILES) assert.ok(exists(rel), rel);
  assert.equal(webAssets['index.html'], `${ENGINE}android/web/index.html`);
  assert.equal(webAssets['bridge.js'], `${ENGINE}android/web/bridge.js`);
  for (const [urlPath, rel] of Object.entries(webAssets)) {
    assert.ok(exists(rel), `${urlPath} -> ${rel}`);
    assert.doesNotMatch(urlPath, /^\/|\.\./);
  }
  assert.ok(!Object.hasOwn(webAssets, 'brand.js'), 'brand.js is generated from rendererBrand');
  assert.equal(rendererBrand.bridgeName, PHOENICIAN_BRAND.bridgeName);
});

test('Node gets only what android/main.js imports: the engine\'s Android runner, this brand and both drivers', () => {
  assert.match(read(nodeEntry), /^import \{ runAndroidNode \} from '\.\.\/lib\/phoenician-chat-engine\/android\/node\/run\.js';$/m);
  assert.match(read(nodeEntry), /^await runAndroidNode\(PHOENICIAN_BRAND\);$/m);
  const files = moduleGraph(nodeEntry);
  for (const required of [
    nodeEntry, `${ENGINE}android/node/run.js`, `${ENGINE}android/node/dispatch.js`, `${ENGINE}desktop/host.js`,
    `${ENGINE}src/engine/engine.js`, `${ENGINE}src/session/session.js`, 'src/brand.js', 'src/text/marks.js',
    'lib/tox-phoenician/src/tox/driver.js', 'lib/tox-phoenician/src/tox/binding.js',
    'lib/simplex-phoenician/src/simplex/driver.js', 'lib/simplex-phoenician/src/simplex/binding.js',
    `${ENGINE}lib/phoenician-core/node/slots.js`,
  ]) assert.ok(files.includes(required), required);
  for (const f of files) {
    assert.doesNotMatch(f, /^(lib\/phoenician-chat-engine\/)?(desktop\/(main|preload|launch|renderer\/)|terminal\/|test\/)/, f);
    assert.ok(exists(f), f);
    assert.doesNotMatch(read(f), /from ['"]electron['"]/, f);
  }
});

test('the brand reads no file at load, since Android stages only the module graph', () => {
  assert.doesNotMatch(read('src/brand.js'), /readFileSync|from 'node:fs'/);
  assert.doesNotMatch(read('src/tor/files.js'), /readFileSync|readdirSync|openSync/);
  assert.equal(moduleGraph(nodeEntry).includes('src/tor/files.js'), true);
});

test('Node code runs without ICU: no Unicode property escapes, Intl or locale APIs', () => {
  for (const f of moduleGraph(nodeEntry)) {
    const src = read(f).replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(src, /\\[pP]\{|\bIntl\b|\.normalize\(|\.toLocale[A-Z]\w*\(/, f);
  }
});

test('the engine\'s libnode.sha256 pins a prebuilt arm64 libnode for its toolchain', () => {
  const scripts = ['toolchain.sh', 'build-node.sh'].map((f) => read(`${ENGINE}android/scripts/${f}`)).join('').replace(/\r$/gm, '');
  const key = crypto.createHash('sha256').update(scripts).digest('hex').slice(0, 16);
  const sums = read(`${ENGINE}android/libnode.sha256`);
  for (const abi of ABIS) {
    assert.match(sums, new RegExp(`^[0-9a-f]{64}  libnode-${abi}-${key}\\.tar\\.gz$`, 'm'), `no libnode for ${abi} at toolchain key ${key}`);
  }
});

test('libnode.sh runs the engine\'s, which checks the sum, and is the SimpleX driver\'s wrapper with this repo\'s paths', () => {
  const script = read('android/scripts/libnode.sh');
  assert.match(script, /ENGINE_LIBNODE=\("bash" "\$ENGINE_ANDROID\/scripts\/libnode\.sh"\)/);
  assert.match(script, /APP_NODE="\$APP_ROOT\/android\/build\/node"/);
  for (const command of ['key', 'fetch', 'pack']) assert.match(script, new RegExp(`^ {2}${command}\\)$`, 'm'), command);
  assert.match(read(`${ENGINE}android/scripts/libnode.sh`), /deps_fetch libnode/);
  const commandsOf = (text) => text.slice(text.indexOf('copy_node() {'));
  assert.equal(commandsOf(script), commandsOf(read('lib/simplex-phoenician/android/scripts/libnode.sh')));
  assert.equal(commandsOf(script), commandsOf(read('lib/tox-phoenician/android/scripts/libnode.sh')));
  assert.match(read('android/scripts/build-node.sh'), /bash "\$ENGINE_ANDROID\/scripts\/build-node\.sh" "\$ABI"/);
});

test('build-native.sh builds both drivers\' addons into brandNativeLibs with libsimplex, and the bridge with the engine\'s build-bridge.sh', () => {
  const script = read('android/scripts/build-native.sh');
  assert.match(script, /^source "\$ENGINE_ANDROID\/scripts\/toolchain\.sh"$/m);
  assert.match(script, /\[ "\$ABI" = arm64-v8a \]/);
  assert.match(script, /NODE_ROOT="\$APP_ROOT\/android\/build\/node\/\$ABI"/);
  assert.match(script, /cmake -S "\$APP_ROOT\/lib\/tox-phoenician\/native"/);
  assert.match(script, /cmake -S "\$APP_ROOT\/lib\/simplex-phoenician\/native"/);
  assert.match(script, /^bash "\$ENGINE_ANDROID\/scripts\/build-bridge\.sh" "\$ABI"$/m);
  assert.match(script, /ADDONS="\$APP_ROOT\/android\/build\/native-libs\/\$ABI"/);
  assert.ok(script.includes(`-o "$ADDONS/${TOX_ADDON_LIBRARY}" "$WORK/out/tox.node"`));
  assert.ok(script.includes(`-o "$ADDONS/${SIMPLEX_ADDON_LIBRARY}" "$WORK/out/simplex.node"`));
  assert.ok(script.includes('cp "$LIBSIMPLEX_DIR/libsimplex.so" "$ADDONS/"'));
  assert.deepEqual([...NATIVE_LIBS], [TOX_ADDON_LIBRARY, SIMPLEX_ADDON_LIBRARY, 'libsimplex.so', TOR_LIBRARY, LYREBIRD_LIBRARY]);
  assert.ok(script.includes(`cp "$TOR_DIR/${TOR_LIBRARY}" "$TOR_DIR/${LYREBIRD_LIBRARY}" "$ADDONS/"`), 'tor and lyrebird are copied, never stripped');
  assert.equal((script.match(/llvm-strip/g) ?? []).length, 2, 'only the two addons are stripped');
  assert.match(script, /TOR_DIR="\$APP_ROOT\/android\/build\/tor\/\$ABI"/);
  assert.match(read('android/scripts/fetch-tor.sh'), /out="\$APP_ROOT\/android\/build\/tor"/);
  assert.equal((script.match(/-DANDROID_STL=c\+\+_shared/g) ?? []).length, 1);
  assert.match(read('lib/tox-phoenician/native/CMakeLists.txt'), /max-page-size=16384/);
  assert.match(read('lib/simplex-phoenician/native/CMakeLists.txt'), /max-page-size=16384/);
});

test('fetch-libsimplex.sh takes the SimpleX driver\'s pin file, the one its Linux and Android scripts read', () => {
  const ours = read('android/scripts/fetch-libsimplex.sh');
  const theirs = read('lib/simplex-phoenician/android/scripts/fetch-libsimplex.sh');
  assert.match(ours, /^source "\$APP_ROOT\/lib\/simplex-phoenician\/scripts\/libsimplex-pin\.sh"$/m);
  assert.match(theirs, /^source "\$APP_ROOT\/scripts\/libsimplex-pin\.sh"$/m);
  assert.match(read('lib/simplex-phoenician/scripts/fetch-libsimplex.sh'), /^source "\$root\/scripts\/libsimplex-pin\.sh"$/m);
  assert.match(ours, /^fetch simplex-chat "\$SIMPLEX_TAG" "\$LIBSIMPLEX_APK" "\$LIBSIMPLEX_APK_SHA256"$/m);
  assert.equal(shellVar(ours, 'LIB_IN_APK'), shellVar(theirs, 'LIB_IN_APK'));
  for (const name of ['SIMPLEX_TAG', 'ASSET', 'ASSET_SHA256']) assert.equal(shellVar(ours, name), undefined, name);
  assert.match(ours, /^source "\$APP_ROOT\/lib\/phoenician-chat-engine\/android\/scripts\/toolchain\.sh"$/m);
  assert.match(ours, /dest="\$APP_ROOT\/android\/build\/libsimplex\/arm64-v8a"/);
});

test('gradlew runs the engine\'s Gradle project with this brand, signs from PA_*, and leaves the APK where the recipe expects it', () => {
  const script = read('android/gradlew');
  assert.equal(shellVar(script, 'APP_ID'), APP_ID);
  assert.equal(APP_ID, 'chat.phoenician.app');
  assert.equal(shellVar(script, 'CANDIDATE_APP_ID'), CANDIDATE_APP_ID);
  assert.equal(CANDIDATE_APP_ID, 'chat.phoenician.candidate');
  assert.equal(shellVar(script, 'CANDIDATE_LABEL'), `"${CANDIDATE_LABEL}"`);
  assert.equal(shellVar(script, 'SIGNING_PREFIX'), SIGNING_PREFIX);
  assert.equal(SIGNING_PREFIX, 'PA');
  for (const [property, value] of [
    ['brandApplicationId', '$APP_ID'],
    ['brandPackageJson', '$APP_ROOT/package.json'],
    ['brandResDir', '$RES_DIR'],
    ['brandAssetsModule', '$APP_ANDROID/assets.mjs'],
    ['brandNativeLibs', '$APP_ANDROID/build/native-libs'],
    ['brandSigningPrefix', '$SIGNING_PREFIX'],
    ['brandUpdates', '${PHOENICIAN_UPDATES:-true}'],
  ]) assert.ok(script.includes(`-P${property}="${value}"`), property);
  assert.match(script, /cd "\$ENGINE_ANDROID" && sh \.\/gradlew/);
  assert.match(script, /APK_OUT="\$APP_ANDROID\/app\/build\/outputs\/apk"/);
  assert.match(script, /cp -a "\$ENGINE_ANDROID\/app\/build\/outputs\/apk" "\$APK_OUT"/);
  assert.doesNotMatch(script, /KEYSTORE|KEY_ALIAS|KEY_PASSWORD|\bTP_|\bSP_|export /, 'no signing variable is read, mapped or printed here');
  const gradle = read(`${ENGINE}android/app/build.gradle.kts`);
  assert.match(gradle, /findProperty\("brandSigningPrefix"\)/);
  for (const suffix of ['KEYSTORE', 'KEYSTORE_PASSWORD', 'KEY_ALIAS', 'KEY_PASSWORD']) {
    assert.ok(gradle.includes(`System.getenv("\${brandSigningPrefix}_${suffix}")`), suffix);
  }
  assert.match(gradle, /major \* 10000 \+ minor \* 100 \+ patch/);
  assert.match(gradle, /"libnode\.so", "libphoenicianbridge\.so"/);
});

test('the brand\'s resources override only the engine\'s own names, in this app\'s words, naming none of our other apps', () => {
  const engineStrings = read(`${ENGINE}android/app/src/main/res/values/strings.xml`);
  const strings = read('android/res/values/strings.xml');
  const names = resourceNames(strings, 'string');
  assert.deepEqual(names.sort(), [
    'app_name', 'halves_hint', 'notification_title', 'scan_denied', 'scan_unavailable', 'transport_service_reason',
  ]);
  for (const name of names) assert.ok(resourceNames(engineStrings, 'string').includes(name), name);
  assert.equal(stringValue(strings, 'app_name'), PHOENICIAN_BRAND.productName);
  assert.equal(stringValue(strings, 'notification_title'), PHOENICIAN_BRAND.productName);
  assert.equal(stringValue(strings, 'halves_hint'), halvesWords(networkViews(PHOENICIAN_BRAND).map((n) => n.label)));
  for (const name of names) {
    assert.doesNotMatch(stringValue(strings, name), /(^|[^\\])'/, `${name}: apostrophes must be escaped for aapt2`);
    assert.doesNotMatch(stringValue(strings, name), /Tox Phoenician|SimpleX Phoenician/i, name);
  }
});

test('the launcher icon is the chat-bubble mark: adaptive background, foreground and monochrome from art/icon-phoenician-b2.svg', () => {
  const svg = read('art/icon-phoenician-b2.svg');
  assert.match(svg, /<title>Phoenician<\/title><rect width="108" height="108" fill="#14130F"\/><path fill="#D4A94A" fill-rule="evenodd"/);
  assert.ok(exists('art/icon-phoenician-b2-1000.png'));
  for (const layer of ['foreground', 'monochrome']) {
    assert.match(read(`android/res/drawable/ic_launcher_${layer}.xml`), /android:fillType="evenOdd"/, layer);
  }
  const adaptive = read('android/res/drawable/ic_launcher.xml');
  for (const layer of ['background', 'foreground', 'monochrome']) {
    assert.match(adaptive, new RegExp(`<${layer} android:drawable="@drawable/ic_launcher_${layer}" />`), layer);
  }
  assert.match(read('android/res/drawable/ic_launcher_background.xml'), /android:fillColor="#FF14130F" android:pathData="M0,0h108v108h-108z"/);
  const foreground = /android:fillColor="#FFD4A94A" android:pathData="([^"]+)"/.exec(read('android/res/drawable/ic_launcher_foreground.xml'))?.[1];
  const monochrome = /android:fillColor="#FFFFFFFF" android:pathData="([^"]+)"/.exec(read('android/res/drawable/ic_launcher_monochrome.xml'))?.[1];
  assert.ok(foreground);
  assert.equal(monochrome, foreground);
  const numbers = foreground.match(/-?\d*\.?\d+/g).map(Number);
  const xs = numbers.filter((_, i) => i % 2 === 0);
  const ys = numbers.filter((_, i) => i % 2 === 1);
  for (const v of [...xs, ...ys]) assert.ok(v >= 27 - 0.01 && v <= 81 + 0.01, `${v} outside the 54 dp launcher box`);
  assert.ok(exists('android/res/drawable/ic_notification.xml'));
  assert.equal(fs.readFileSync(path.join(ROOT, 'desktop/icon.png')).subarray(1, 4).toString('latin1'), 'PNG');
});

test('the image request cap is what Node computes: the engine sizes it by the largest driver, Tox', () => {
  const cap = /<integer name="max_image_request_chars">(\d+)<\/integer>/.exec(read('android/res/values/integers.xml'))?.[1];
  const simplex = { id: SIMPLEX_DRIVER_ID, capabilities: SIMPLEX_CAPABILITIES };
  const tox = { id: TOX_DRIVER_ID, capabilities: TOX_CAPABILITIES };
  assert.deepEqual(PHOENICIAN_BRAND.drivers.map((d) => d.id), [SIMPLEX_DRIVER_ID, TOX_DRIVER_ID]);
  assert.match(read(`${ENGINE}android/node/run.js`), /imageJsonChars\(largestImageMaxBytes\(drivers\)\)/);
  assert.equal(largestImageMaxBytes([simplex, tox]), imageMaxBytes(tox));
  assert.ok(imageMaxBytes(simplex) < imageMaxBytes(tox));
  assert.equal(Number(cap), imageJsonChars(largestImageMaxBytes([simplex, tox])));
  assert.equal(Number(cap), 524288);
  assert.equal(rendererBrand.imageMaxBytes, largestImageMaxBytes([simplex, tox]));
});

test('the engine\'s NodeRuntime passes the native lib dir both brand drivers open their addons from', () => {
  assert.match(read(`${ENGINE}android/app/src/main/kotlin/chat/phoenician/engine/NodeRuntime.kt`), /add\("--native-lib-dir=\$\{app\.applicationInfo\.nativeLibraryDir\}"\)/);
});

test('the scanner\'s dependencies in the engine\'s Gradle are in this app\'s notices, with toxcore and libsimplex', () => {
  const gradle = read(`${ENGINE}android/app/build.gradle.kts`);
  assert.match(gradle, /implementation\("com\.google\.zxing:core:3\.5\.3"\)/);
  assert.match(gradle, /val cameraX = "1\.4\.2"/);
  const notices = read('THIRD-PARTY-NOTICES.md');
  assert.match(notices, /\| ZXing core 3\.5\.3 \(`com\.google\.zxing:core`\) \| Android app \(QR scanner\) \| Apache-2\.0 \|/);
  assert.match(notices, /\| AndroidX CameraX 1\.4\.2/);
  assert.match(notices, /\| c-toxcore 0\.2\.25 \|/);
  assert.match(notices, /\| SimpleX Chat core \(`libsimplex\.so`\) v7\.1\.10/);
  assert.match(read('lib/tox-phoenician/THIRD-PARTY-NOTICES.md'), /\| c-toxcore 0\.2\.25 \|/);
  assert.match(read('lib/simplex-phoenician/scripts/libsimplex-pin.sh'), /^SIMPLEX_TAG=v7\.1\.10$/m);
});

test('the APK version comes from package.json and the candidate number: 0.1.0 outside a candidate is versionCode 10000', () => {
  const { version } = JSON.parse(read('package.json'));
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  assert.ok(m, `package.json version ${version} must be MAJOR.MINOR.PATCH`);
  assert.ok(Number(m[2]) < 100 && Number(m[3]) < 100, 'minor and patch must be < 100 (versionCode)');
  const code = (Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3])) * 100;
  if (version === '0.1.0') assert.equal(code, 10000);
});

test('the PIN screen shows the chat-bubble mark: pin_wordmark on, and the drawable is the one generated from the art', () => {
  assert.match(read('android/res/values/bools.xml'), /<bool name="pin_wordmark">true<\/bool>/);
  assert.match(read(`${ENGINE}android/app/src/main/res/values/bools.xml`), /<bool name="pin_wordmark">false<\/bool>/);
  const drawable = read(PIN_WORDMARK_DRAWABLE);
  assert.equal(drawable, wordmarkDrawable(read(BRAND_WORDMARK_FILE)));
  assert.match(drawable, /android:height="48dp"/);
  assert.equal([...drawable.matchAll(/<path /g)].length, 1);
  assert.match(drawable, /android:fillType="evenOdd"/);
  const viewport = Number(/android:viewportWidth="([\d.]+)"/.exec(drawable)[1]);
  const inset = Number(/<vector [^>]*>\s*<group android:translateX="([\d.]+)">/.exec(drawable)[1]);
  assert.equal(PIN_WORDMARK_SIDE_INSET, 0.175);
  assert.ok(Math.abs(inset / viewport - PIN_WORDMARK_SIDE_INSET) < 0.001, `left margin ${inset} of ${viewport}`);
  const art = Number(/viewBox="0 0 ([\d.]+) /.exec(read(BRAND_WORDMARK_FILE))[1]);
  assert.ok(Math.abs((viewport - art - inset) / viewport - PIN_WORDMARK_SIDE_INSET) < 0.001, 'right margin');
  assert.match(drawable, /android:fillColor="@color\/accent"/);
});

test('the APK carries the tor bundle\'s licence texts when the bundle was fetched, and only then', () => {
  assert.deepEqual([...legalFilesFor(ROOT, () => false)], [...LEGAL_FILES]);
  assert.deepEqual([...legalFilesFor(ROOT, () => true)], [...LEGAL_FILES, TOR_LICENSES_FILE]);
  assert.ok(read('android/scripts/fetch-tor.sh').includes(TOR_LICENSES_FILE.split('/').pop()));
});
