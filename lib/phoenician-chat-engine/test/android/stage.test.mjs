import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ROOT, WEB_ASSETS, LEGAL_FILES, BRAND_ASSET, stage, androidWebAssets,
} from '../../android/assets.mjs';
import { RENDERER_ASSETS } from '../../desktop/assets.js';
import * as fixture from '../fixtures/android/brand-assets.mjs';
import {
  DELIVERY_WORDS, CHANGE_LATER_WORDS, HALF_WORDS, SWITCH_STATE_WORDS, TOR_WORDS, NEXT_START_WORDS, NEXT_UNLOCK_WORDS, halvesWords,
} from '../../desktop/renderer/words.js';

const STRINGS = fs.readFileSync(path.join(ROOT, 'android/app/src/main/res/values/strings.xml'), 'utf8');
const GRADLE = fs.readFileSync(path.join(ROOT, 'android/app/build.gradle.kts'), 'utf8').replace(/\r\n/g, '\n');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const fixtureOptions = { nodeEntry: fixture.nodeEntry, rendererBrand: fixture.rendererBrand };

test('stage with the engine\'s defaults copies the engine renderer, the bridge, the brand module and the legal files', async (t) => {
  const out = tempDir(t, 'stage-default-');
  const manifest = stage(out, fixtureOptions);
  assert.equal(manifest.entry, fixture.nodeEntry);
  for (const [urlPath, rel] of Object.entries(WEB_ASSETS)) {
    assert.deepEqual(fs.readFileSync(path.join(out, 'web', urlPath)), fs.readFileSync(path.join(ROOT, rel)), urlPath);
  }
  assert.deepEqual(fs.readdirSync(path.join(out, 'legal')).sort(), [...LEGAL_FILES].sort());
  const staged = await import(`data:text/javascript,${encodeURIComponent(fs.readFileSync(path.join(out, 'web', BRAND_ASSET), 'utf8'))}`);
  assert.deepEqual(staged.default, JSON.parse(JSON.stringify(fixture.rendererBrand)));
  assert.equal(staged.default.bridgeName, 'fixturePhoenician');
});

test('the WebView assets are the desktop renderer\'s, plus the Android index.html and bridge, under an engine prefix', () => {
  const prefixed = androidWebAssets('lib/phoenician-chat-engine/');
  assert.deepEqual(Object.keys(prefixed).sort(), [...Object.keys(RENDERER_ASSETS).map((p) => p.slice(1)), 'bridge.js'].sort());
  assert.equal(prefixed['index.html'], 'lib/phoenician-chat-engine/android/web/index.html');
  assert.equal(prefixed['app.js'], 'lib/phoenician-chat-engine/desktop/renderer/app.js');
  for (const rel of Object.values(prefixed)) assert.match(rel, /^lib\/phoenician-chat-engine\//);
});

test('stage takes another brand\'s root, web assets and legal files, and its Node entry from its node root', (t) => {
  const brandRoot = tempDir(t, 'stage-brand-root-');
  fs.mkdirSync(path.join(brandRoot, 'renderer'));
  fs.writeFileSync(path.join(brandRoot, 'renderer', 'index.html'), '<!doctype html><title>Other</title>');
  fs.writeFileSync(path.join(brandRoot, 'LICENSE'), 'brand license');
  const out = tempDir(t, 'stage-brand-out-');
  const manifest = stage(out, {
    root: brandRoot, webAssets: { 'index.html': 'renderer/index.html' }, legalFiles: ['LICENSE'], nodeRoot: ROOT, ...fixtureOptions,
  });
  assert.deepEqual(fs.readdirSync(path.join(out, 'web')).sort(), [BRAND_ASSET, 'index.html']);
  assert.match(fs.readFileSync(path.join(out, 'web', 'index.html'), 'utf8'), /Other/);
  assert.deepEqual(fs.readdirSync(path.join(out, 'legal')), ['LICENSE']);
  assert.equal(fs.readFileSync(path.join(out, 'legal', 'LICENSE'), 'utf8'), 'brand license');
  assert.ok(manifest.files[fixture.nodeEntry]);
  assert.ok(manifest.files['android/node/run.js']);
  assert.ok(fs.existsSync(path.join(out, 'node', fixture.nodeEntry)));
});

test('stage refuses a brand module without a Node entry or renderer brand, or one that lists brand.js itself', (t) => {
  const out = tempDir(t, 'stage-refuse-');
  assert.throws(() => stage(out, { rendererBrand: fixture.rendererBrand }), /nodeEntry/);
  assert.throws(() => stage(out, { nodeEntry: fixture.nodeEntry }), /rendererBrand/);
  assert.throws(() => stage(out, { ...fixtureOptions, rendererBrand: { ...fixture.rendererBrand, bridgeName: 'window.top' } }), /bridgeName/);
  assert.throws(() => stage(out, { ...fixtureOptions, webAssets: { ...WEB_ASSETS, [BRAND_ASSET]: 'android/web/bridge.js' } }), /generated/);
  assert.deepEqual(fs.readdirSync(out), []);
});

test('Gradle reads exactly the four brand properties plus brandNativeLibs, brandSigningPrefix, brandCandidate and brandUpdates, each defaulting as documented', () => {
  const properties = [...new Set([...GRADLE.matchAll(/findProperty\("([^"]+)"\)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(properties, ['brandApplicationId', 'brandAssetsModule', 'brandCandidate', 'brandNativeLibs', 'brandPackageJson', 'brandResDir', 'brandSigningPrefix', 'brandUpdates']);
  assert.match(GRADLE, /\(findProperty\("brandPackageJson"\) as String\?\) \?: "\.\.\/package\.json"/);
  assert.match(GRADLE, /val brandApplicationId: String = \(findProperty\("brandApplicationId"\) as String\?\) \?: "chat\.phoenician\.engine"/);
  assert.match(GRADLE, /applicationId = brandApplicationId\n/);
  assert.match(GRADLE, /namespace = "chat\.phoenician\.engine"/);
  assert.match(GRADLE, /if \(brandResDir != null\) \{\n\s+sourceSets\["debug"\]\.res\.srcDir\(brandResDir\)\n\s+sourceSets\["release"\]\.res\.srcDir\(brandResDir\)\n\s+\}/);
  assert.match(GRADLE, /if \(brandNativeLibs != null\) \{\n\s+sourceSets\["main"\]\.jniLibs\.srcDir\(brandNativeLibs\)\n\s+\}/);
  assert.match(GRADLE, /ndk \{ abiFilters \+= brandAbis \}/);
  assert.match(GRADLE, /\.ifEmpty \{ listOf\("arm64-v8a", "x86_64"\) \}/);
  assert.match(GRADLE, /commandLine\(listOfNotNull\("node", "android\/scripts\/stage-assets\.mjs", brandAssetsModule\)\)/);
  assert.match(GRADLE, /val required = listOf\("libnode\.so", "libphoenicianbridge\.so"\)/);
  assert.match(GRADLE, /checkNotNull\(brandNativeLibs\)/);
});

test('signing reads the four variables named by brandSigningPrefix (default TP, 2 to 4 capitals), only from the environment', () => {
  assert.match(GRADLE, /val brandSigningPrefix: String = \(\(findProperty\("brandSigningPrefix"\) as String\?\) \?: "TP"\)\n\s+\.also \{ require\(Regex\("\[A-Z\]\{2,4\}"\)\.matches\(it\)\)/);
  const signing = /signingConfigs \{([\s\S]*?)\n {4}\}/.exec(GRADLE)?.[1];
  assert.ok(signing);
  const getenv = [...signing.matchAll(/System\.getenv\("([^"]*)"\)/g)].map((m) => m[1]);
  assert.deepEqual(getenv, ['KEYSTORE', 'KEYSTORE_PASSWORD', 'KEY_ALIAS', 'KEY_PASSWORD'].map((n) => `\${brandSigningPrefix}_${n}`));
  assert.match(signing, /System\.getenv\("\$\{brandSigningPrefix\}_KEYSTORE"\)\?\.let \{ storeFile = file\(it\) \}/);
  assert.match(GRADLE, /if \(System\.getenv\("\$\{brandSigningPrefix\}_KEYSTORE"\) != null\) signingConfig = signingConfigs\.getByName\("release"\)/);
  const allGetenv = [...GRADLE.matchAll(/System\.getenv\("([^"]*)"\)/g)].map((m) => m[1]);
  assert.ok(allGetenv.every((name) => name.startsWith('${brandSigningPrefix}_')), 'every environment read is a signing variable built from the prefix');
  assert.doesNotMatch(GRADLE, /\bTP_/);
  assert.doesNotMatch(GRADLE, /storePassword = "|keyPassword = "|findProperty\("[^"]*(KEY|PASS)/i);
  assert.doesNotMatch(GRADLE, /println|logger\.|\blog\(|System\.(out|err)|\bprint\(/, 'nothing in the build prints');
  assert.doesNotMatch(GRADLE, /\$\{?(storePassword|keyPassword|keyAlias|storeFile)\b/, 'no signing value in a string template');
});

test('the create screen\'s network words are the renderer\'s, word for word, in the default strings', () => {
  const string = (name) => {
    const raw = new RegExp(`<string name="${name}">([^<]*)</string>`).exec(STRINGS)?.[1];
    assert.ok(raw, name);
    assert.doesNotMatch(raw, /(^|[^\\])['"]/, `${name}: quotes must be escaped for aapt2`);
    return raw.replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/&amp;/g, '&');
  };
  assert.equal(string('networks_heading'), 'Networks');
  assert.equal(string('network_delivery_direct'), DELIVERY_WORDS.direct);
  assert.equal(string('network_delivery_relays'), DELIVERY_WORDS.relays);
  assert.equal(string('networks_change_later'), CHANGE_LATER_WORDS);
  assert.equal(string('half_tor'), HALF_WORDS.tor.label);
  assert.equal(string('half_tor_hint'), HALF_WORDS.tor.hint.replace(/\.$/, ' (Orbot on Android).'));
  assert.equal(string('half_on'), SWITCH_STATE_WORDS.on);
  assert.equal(string('half_off'), SWITCH_STATE_WORDS.off);
  assert.equal(string('half_direct'), HALF_WORDS.direct.label);
  assert.equal(string('half_direct_hint'), HALF_WORDS.direct.hint);
  assert.equal(string('halves_hint'), halvesWords([]));
  assert.equal(string('tor_builtin_hint'), TOR_WORDS.builtInHint);
  assert.equal(string('tor_advanced'), TOR_WORDS.advanced);
  assert.equal(string('tor_own'), TOR_WORDS.own.label);
  assert.equal(string('tor_own_hint'), TOR_WORDS.own.hint.replace(/[.]$/, ' (Orbot on Android).'));
  assert.equal(string('tor_next_start'), NEXT_START_WORDS);
  assert.equal(string('tor_bridge'), TOR_WORDS.bridge.label);
  for (const kind of Object.keys(TOR_WORDS.bridge.choices)) assert.equal(string('tor_bridge_' + kind), TOR_WORDS.bridge.choices[kind]);
  assert.equal(string('tor_bridge_hint'), TOR_WORDS.bridge.hint);
  assert.equal(string('tor_bridge_next_unlock'), NEXT_UNLOCK_WORDS);
  assert.equal(string('tor_forget'), TOR_WORDS.forget.label);
  assert.equal(string('tor_forget_hint'), TOR_WORDS.forget.hint);
  assert.equal(string('tor_bridge_given'), TOR_WORDS.given.label);
  assert.equal(string('tor_bridge_use'), TOR_WORDS.given.use);
  assert.equal(string('tor_bridge_remove'), TOR_WORDS.given.remove);
  assert.equal(string('tor_bridge_scan'), TOR_WORDS.given.scan);
  for (const name of ['tor_bridge_scan_hint', 'tor_bridge_scan_permission', 'tor_bridge_scan_denied', 'tor_bridge_scan_unavailable']) assert.ok(string(name).length > 0, name);
  assert.equal(string('tor_bridge_refused'), TOR_WORDS.given.refused);
  assert.equal(string('tor_bridge_held').replace('%1$d', '2').replace('%2$s', 'obfs4, webtunnel'), TOR_WORDS.given.held(2, ['obfs4', 'webtunnel']));
  for (const name of ['tor_bridge_given_hint', 'tor_bridge_not_saved']) assert.ok(string(name).length > 0, name);
  assert.doesNotMatch(STRINGS, /name="tor_mode/);
});
