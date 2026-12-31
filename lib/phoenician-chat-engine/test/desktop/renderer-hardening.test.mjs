import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { RENDERER_ASSETS, createAssetResolver, rendererAssets } from '../../desktop/assets.js';
import { BRAND_MODULE_PATH } from '../../desktop/rendererBrand.js';

const read = (rel) => fs.readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(?<!:)\/\/.*$/gm, '');
}

const PRELOAD = stripComments(read('desktop/preload.cjs'));
const RENDERER = stripComments(read('desktop/renderer/app.js'));
const HTML = read('desktop/renderer/index.html');
const LAUNCH = stripComments(read('desktop/launch.js'));
const RENDERER_DIR = fileURLToPath(new URL('../../desktop/renderer/', import.meta.url));
const RENDERER_FILES = fs.readdirSync(RENDERER_DIR, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
const NATIVE_SHELL_METHODS = ['openCredentials', 'openNewIdentity', 'openScanner', 'saveImage', 'pickSealedFile', 'canInstallUpdates', 'allowUpdateInstalls'];

const HOST_FIELD_NAMES = /\boverview\.myToxId\b|\{ toxId: |\bofferTox\b/g;

test('no renderer file names a network beyond the host field names, and the bridge comes from the brand', () => {
  for (const name of RENDERER_FILES) {
    assert.doesNotMatch(stripComments(read(`desktop/renderer/${name}`)).replace(HOST_FIELD_NAMES, ''), /tox|simplex/i, name);
  }
  assert.match(RENDERER, /call\('addFriend', \{ toxId: address\.value, name: name\.value \}, chosenNetwork\('addById', network\)\)/);
  assert.match(RENDERER, /const api = window\[BRAND\.bridgeName\];/);
  assert.match(RENDERER, /^import BRAND from '\.\/brand\.js';$/m);
});

test('only the listed files are served, and they exist', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const resolve = createAssetResolver({ origin: 'app://phoenician', assets: RENDERER_ASSETS, root });
  for (const [urlPath, rel] of Object.entries(RENDERER_ASSETS)) {
    assert.ok(fs.existsSync(path.join(root, rel)), `${urlPath} -> ${rel} missing`);
    assert.ok(resolve(`app://phoenician${urlPath}`));
  }
  assert.ok(resolve('app://phoenician/').endsWith('index.html'));
  for (const url of [
    'app://phoenician/../package.json',
    'app://phoenician/%2e%2e/package.json',
    'app://phoenician/desktop/host.js',
    'app://phoenician/phoenician/js/lib/crypto.js',
    'app://phoenician/app.js/../launch.js',
    'app://phoenician/constructor',
    'app://phoenician/__proto__',
    'app://elsewhere/index.html',
    'file:///etc/passwd',
    'not a url',
  ]) assert.equal(resolve(url), null, url);
  assert.equal(Object.hasOwn(RENDERER_ASSETS, BRAND_MODULE_PATH), false, 'the brand module is generated, not read from disk');
});

test('an app serves the renderer from its engine checkout under the same URL paths', () => {
  const assets = rendererAssets('lib/phoenician-chat-engine/');
  assert.deepEqual(Object.keys(assets), Object.keys(RENDERER_ASSETS));
  for (const [urlPath, rel] of Object.entries(assets)) assert.equal(rel, `lib/phoenician-chat-engine/${RENDERER_ASSETS[urlPath]}`);
  const root = path.join(os.tmpdir(), 'app-root');
  assert.equal(createAssetResolver({ origin: 'app://x', assets, root })('app://x/app.js'), path.join(root, 'lib/phoenician-chat-engine/desktop/renderer/app.js'));
});

test('the launcher serves the brand module at exactly its own origin', () => {
  assert.match(LAUNCH, /if \(request\.url === `\$\{ORIGIN\}\$\{BRAND_MODULE_PATH\}`\) return new Response\(brandModule, \{ headers: \{ 'Content-Type': MIME\['\.js'\] \} \}\);/);
  assert.match(LAUNCH, /brandModule = brandModuleOf\(brand, drivers\);/);
});

const RENDERER_IMPORT_RE = /^\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]/gm;

function servedRendererGraph(entryPath) {
  const seen = new Set();
  const stack = [entryPath];
  while (stack.length) {
    const urlPath = stack.pop();
    if (seen.has(urlPath)) continue;
    seen.add(urlPath);
    if (urlPath === BRAND_MODULE_PATH) continue;
    assert.ok(Object.hasOwn(RENDERER_ASSETS, urlPath), `${urlPath} is imported by the renderer but not served`);
    for (const m of read(RENDERER_ASSETS[urlPath]).matchAll(RENDERER_IMPORT_RE)) {
      stack.push(new URL(m[1] ?? m[2], `app://phoenician${urlPath}`).pathname);
    }
  }
  return seen;
}

test('every module the renderer imports is served', () => {
  const graph = servedRendererGraph('/app.js');
  for (const module of ['/share.js', '/words.js', '/scan.js', '/qr.js', '/qrExport.js', '/qrRead.js', '/image.js', '/busy.js', '/stick.js', '/marks.js', '/phoenician/js/lib/dom.js', BRAND_MODULE_PATH]) assert.ok(graph.has(module), module);
});

test('the QR worker is served, and its graph is only the decoder, the image header reader, the code filter and jsQR', () => {
  const graph = servedRendererGraph('/qrWorker.js');
  assert.deepEqual([...graph].sort(), ['/image.js', '/phoenician/js/lib/vendor/jsQR.js', '/qrDecode.js', '/qrWorker.js', '/scan.js']);
  assert.deepEqual([...servedRendererGraph('/qrDecode.js')].sort(), ['/image.js', '/qrDecode.js', '/scan.js']);
  for (const leaf of ['/image.js', '/scan.js']) assert.deepEqual([...servedRendererGraph(leaf)], [leaf]);
  assert.ok(!servedRendererGraph('/app.js').has('/phoenician/js/lib/vendor/jsQR.js'), 'the page never loads jsQR itself');
});

test('no renderer file tells the user to copy with Ctrl+C', () => {
  for (const name of RENDERER_FILES) assert.doesNotMatch(read(`desktop/renderer/${name}`), /Ctrl\+C/i, name);
});

test('the renderer calls only preload methods, every kept-history method among them', () => {
  const exposed = new Set([...PRELOAD.matchAll(/^\s*(\w+): call\('[^']+'\)/gm)].map((m) => m[1]));
  const called = new Set([...RENDERER.matchAll(/\bcall\('(\w+)'/g)].map((m) => m[1]));
  for (const method of called) assert.ok(exposed.has(method) || NATIVE_SHELL_METHODS.includes(method), `${method} is not exposed`);
  for (const method of ['history', 'clearHistory', 'clearAllHistory', 'setRetention', 'deleteMessage', 'deleteGroupMessage', 'addFriend', 'invite', 'connect', 'myAddress', 'acceptRequest', 'declineRequest', 'sendImage', 'fetchImage']) {
    assert.ok(called.has(method), `the renderer never calls ${method}`);
  }
  assert.doesNotMatch(RENDERER, /\bapi\.(?!onEvent\b|\[)\w+/, 'every channel goes through call()');
  assert.match(RENDERER, /state\.nativeCredentials \? el\('button', \{ class: offChat, 'data-action': 'change-pins', onclick: \(\) => attempt\(\(\) => call\('openCredentials'\)\) \}, 'Change PINs'\) : null/);
});

test('the renderer reads capabilities, and gates each control on its own', () => {
  assert.match(RENDERER, /state\.capabilities = overview\.capabilities \?\? \{\};/);
  assert.match(RENDERER, /if \(!capsOf\(contact\(id\)\)\.history \|\| /);
  assert.match(RENDERER, /caps\?\.retention \? headMenuRow\('Keep messages', retentionPicker\(c\)\) : null/);
  assert.ok(RENDERER.includes("['1w', 'Keep 1 week']"));
  assert.ok(RENDERER.includes('expirySuffix(line)'));
  assert.match(RENDERER, /caps\?\.history \? headMenuItem\('clear', 'Clear', \(\) => clearConversation\(c\)\) : null/);
  assert.match(RENDERER, /function shownOwnId\(\) \{\s*return state\.transports \? '' : state\.ownId;\s*\}/);
  assert.doesNotMatch(RENDERER, /state\.adding\b|function (addForm|inviteForm|connectForm|sideForm)\b/);
  assert.match(RENDERER, /if \(state\.transports\) parts\.push\(\.\.\.addContactOpeners\(\)\);/);
  assert.match(RENDERER, /state\.ownId = typeof overview\.myToxId === 'string' \? overview\.myToxId : '';/);
  assert.match(RENDERER, /function memberAwake\(caps, m\) \{\s*return caps\.presence \? !!m\.online : m\.heard === true;\s*\}/);
  assert.match(RENDERER, /function awake\(c\) \{\s*return c\.online === true \|\| c\.onlineOnSecondRoute === true \|\| c\.heard === true;\s*\}/);
});

test('a contact is gated by its own network, and one whose network is off or missing gets no capability', () => {
  assert.match(RENDERER, /state\.transports = Array\.isArray\(overview\.transports\) \? overview\.transports : null;/);
  assert.match(RENDERER, /function transportCapabilities\(transport\) \{\s*if \(!state\.transports\) return state\.capabilities;\s*return state\.transports\.find\(\(t\) => t\.id === transport\)\?\.capabilities \?\? NO_CAPABILITIES;\s*\}/);
  assert.match(RENDERER, /function onRunningNetwork\(c\) \{\s*return !state\.transports \|\| state\.transports\.some\(\(t\) => t\.id === c\?\.transport\);\s*\}/);
  assert.match(RENDERER, /if \(!c\) return emptyConversation\(\);\s*const caps = capsOf\(c\);/);
  assert.match(RENDERER, /const words = stateWords\(c, \{ presence: !!capsOf\(c\)\.presence, newKeyMade: state\.newKeyMade\.has\(c\.id\) \}\);/);
  assert.match(RENDERER, /const kept = capsOf\(c\)\.history;/);
});

test('the renderer calls every group method, kept group history among them', () => {
  const called = new Set([...RENDERER.matchAll(/\bcall\('(\w+)'/g)].map((m) => m[1]));
  for (const method of ['createGroup', 'inviteToGroup', 'acceptGroupInvite', 'declineGroupInvite', 'sendGroup', 'leaveGroup', 'removeFromGroup', 'setGroupPolicy', 'proposeToGroup', 'groupHistory']) {
    assert.ok(called.has(method), `the renderer never calls ${method}`);
  }
});

test('the renderer handles every group event and reads overview groups', () => {
  for (const type of ['group', 'groupMessage', 'groupEnded', 'groupReceipt', 'groupProposal']) {
    assert.match(RENDERER, new RegExp(`case '${type}':`), `no case for ${type}`);
  }
  assert.match(RENDERER, /state\.groups = overview\.groups/);
});

test('group introductions follow the group network\'s capabilities: an address with addById, a link with invite', () => {
  assert.match(RENDERER, /function introducedByLink\(g\) \{\s*const caps = groupCapabilities\(g\);\s*return !caps\.addById && !!caps\.invite;\s*\}/);
  assert.match(RENDERER, /function groupCapabilities\(g\) \{\s*const transport = groupTransport\(g\);\s*return transport === undefined \? state\.capabilities : transportCapabilities\(transport\);\s*\}/);
  assert.match(RENDERER, /function proposalAction\(p, g\) \{\s*const caps = groupCapabilities\(g\);\s*const transport = groupTransport\(g\);/);
  assert.match(RENDERER, /if \(caps\.addById\) return \{ label: 'Add contact', how: 'Add them as a contact', act: \(\) => call\('addFriend', \{ toxId: p\.address, name: p\.name \}, transport\) \};/);
  assert.match(RENDERER, /if \(caps\.invite\) return \{ label: 'Connect', how: 'Connect with their link', act: \(\) => call\('connect', \{ link: p\.address, name: p\.name \}, transport\) \};/);
  assert.match(RENDERER, /const proposed = introducedByLink\(g\) \? await proposeByLink\(g\) : await proposeContact\(g\);/);
  assert.match(RENDERER, /call\('proposeToGroup', \{ groupId: g\.id, name: name\.value, link: link\.value \}\)/);
  assert.match(RENDERER, /call\('proposeToGroup', \{ groupId: g\.id, contactId: pick\.value \}\)/);
  assert.match(RENDERER, /name and \$\{WORDS\.ownId\} with the owner/);
});

test('a group that ends, is left or declined forgets its transcript, unread count and proposals', () => {
  assert.match(RENDERER, /function forgetGroup\(id\) \{\s*state\.groupTranscripts\.delete\(id\);\s*state\.groupLoaded\.delete\(id\);\s*state\.groupUnread\.delete\(id\);\s*state\.proposals\.delete\(id\);/);
  assert.match(RENDERER, /case 'groupEnded':\s*forgetGroup\(event\.groupId\);/);
  assert.match(RENDERER, /await call\('leaveGroup', \{ groupId: g\.id \}\);\s*forgetGroup\(g\.id\);/);
  assert.match(RENDERER, /await call\('declineGroupInvite', \{ groupId: g\.id \}\);\s*forgetGroup\(g\.id\);/);
  assert.match(RENDERER, /if \(m\.status === 'pending'\) return statusTag\(m, 'sheet'\);/);
});

test('requests are named by the ref the host gave, never by a guessed argument', () => {
  assert.match(RENDERER, /if \(typeof request\?\.publicKey === 'string' && request\.publicKey\) return \{ publicKey: request\.publicKey \};/);
  assert.match(RENDERER, /if \(Number\.isSafeInteger\(request\?\.requestId\)\) return \{ requestId: request\.requestId \};/);
  assert.match(RENDERER, /call\('acceptRequest', \{ \.\.\.ref, name: name\.value \}\)/);
  assert.match(RENDERER, /call\('declineRequest', \{ \.\.\.ref \}\)/);
});

test('share.js imports nothing', () => {
  const share = stripComments(read('desktop/renderer/share.js'));
  assert.doesNotMatch(share, /^\s*import\b|\bimport\s*\(|\brequire\s*\(/m);
  assert.match(share, /export async function copyText\(api, nav, text\)/);
});

test('busy.js imports nothing and touches only the button it is given; forms, requests and Image use it', () => {
  const busy = stripComments(read('desktop/renderer/busy.js'));
  assert.doesNotMatch(busy, /^\s*import\b|\bimport\s*\(|\brequire\s*\(|\bdocument\b|\bwindow\b|innerHTML/m);
  assert.match(busy, /export async function whileBusy\(button, fn, \{ label, key \} = \{\}\)/);
  assert.match(RENDERER, /await whileBusy\(submit, async \(\) => \{ result = await onSubmit\(\); \}, \{ label, key \}\);/);
  assert.match(RENDERER, /attempt\(\(\) => whileBusy\(accept, async \(\) => \{/);
  assert.match(RENDERER, /attempt\(\(\) => whileBusy\(decline, async \(\) => \{/);
  assert.match(RENDERER, /attempt\(\(\) => whileBusy\(button, \(\) => chooseAndSendImage\(c, file\), \{ key \}\)\)/);
});

test('stick.js imports nothing, reads no document and writes no HTML; render() hands it the transcript and the composer', () => {
  const stick = stripComments(read('desktop/renderer/stick.js'));
  assert.doesNotMatch(stick, /^\s*import\b|\bimport\s*\(|\brequire\s*\(|\bdocument\b|innerHTML|outerHTML|insertAdjacentHTML/m);
  assert.match(stick, /export function createTranscriptStick\(\{ win, ResizeObserver = win\?\.ResizeObserver \} = \{\}\)/);
  assert.match(RENDERER, /transcriptStick\.attach\(root\.querySelector\('\.messages'\), shownConversationKey\(\), composer\);/);
  assert.doesNotMatch(RENDERER, /scrollTop = messages\.scrollHeight/);
});

test('viewer.js is served, imports nothing and reads no document', () => {
  assert.equal(RENDERER_ASSETS['/viewer.js'], 'desktop/renderer/viewer.js');
  assert.deepEqual([...servedRendererGraph('/viewer.js')], ['/viewer.js']);
  const viewer = stripComments(read('desktop/renderer/viewer.js'));
  assert.doesNotMatch(viewer, /^\s*import\b|\bimport\s*\(|\brequire\s*\(|\bdocument\b|\bwindow\b|innerHTML|outerHTML|insertAdjacentHTML/m);
});

test('words.js imports nothing and builds no DOM', () => {
  const words = stripComments(read('desktop/renderer/words.js'));
  assert.doesNotMatch(words, /^\s*import\b|\bimport\s*\(|\brequire\s*\(|\bdocument\b/m);
  assert.match(words, /export function stateWords\(contact, \{ presence = true, newKeyMade = false \} = \{\}\)/);
});

test('qr.js imports nothing, writes no HTML and builds only SVG elements', () => {
  const qr = stripComments(read('desktop/renderer/qr.js'));
  assert.doesNotMatch(qr, /^\s*import\b|\bimport\s*\(|\brequire\s*\(|innerHTML|outerHTML|insertAdjacentHTML|\.createElement\(|textContent|style/m);
  assert.match(qr, /export function qrModules\(text, \{ mask \} = \{\}\)/);
  assert.match(qr, /export function qrSvg\(doc, modules\)/);
  assert.match(RENDERER, /^import \{ qrModules, qrSvg \} from '\.\/qr\.js';$/m);
  assert.match(RENDERER, /return modules \? qrSvg\(document, modules\) : el\('p', \{ class: 'muted' \}, 'Too long for a QR code'\);/);
});

test('scan.js imports nothing and builds no DOM; app.js hands the scan event only to applyScan', () => {
  const scan = stripComments(read('desktop/renderer/scan.js'));
  assert.doesNotMatch(scan, /^\s*import|import\s*\(|require\s*\(|document|textContent|innerText|append|createTextNode/m);
  assert.match(scan, /export function applyScan\(event, input\)/);
  const branch = /case 'scan':([\s\S]*?)return;/.exec(RENDERER)?.[1];
  assert.ok(branch, 'onEvent handles scan');
  assert.equal(branch.trim(), 'if (!applyScan(event, scanTarget()) && !startedUp) keepScanWhileStarting(event);');
  assert.match(RENDERER, /return \['device-card', 'add-address', 'connect-link'\]\s*\.map\(\(keep\) => document\.body\.querySelector\(`\[data-keep="\$\{keep\}"\]`\)\)\s*\.find\(Boolean\) \?\? null;/);
  assert.match(RENDERER, /return state\.nativeScanner \? el\('button', \{ class: 'ghost btn small', type: 'button', 'data-action': 'scan', onclick: \(\) => attempt\(\(\) => call\('openScanner', scanPurpose\(purpose, null\)\)\) \}, 'Scan a code'\) : null;/);
  assert.match(RENDERER, /const how = state\.nativeScanner \? await modal\(USE_CODE_WORDS, /);
  assert.equal([...RENDERER.matchAll(/call\('openScanner', scanPurpose\(/g)].length, 2);
  assert.match(RENDERER, /const SCAN_PURPOSES = new Set\(\['add', 'connect', 'device'\]\);/);
  const keep = RENDERER.slice(...functionBody(RENDERER, 'keepScanWhileStarting'));
  assert.match(keep, /const text = codeText\(event\?\.text\);\s*if \(text === null \|\| !SCAN_PURPOSES\.has\(event\.purpose\)\) return;/);
  const reopen = RENDERER.slice(...functionBody(RENDERER, 'reopenScanned'));
  assert.match(reopen, /if \(network !== null && !state\.transports\?\.some\(\(t\) => t\.id === network\)\) return;/);
  assert.match(reopen, /purpose === 'device' \? addDevice\(\) : openContactForm\(purpose, network\)/);
  assert.match(reopen, /applyScan\(\{ text \}, scanTarget\(\)\);/, 'a kept scan only fills a field, as a live one does');
  assert.match(RENDERER, /scanButton\(null, 'device'\)/);
  assert.match(RENDERER, /state\.nativeScanner = scanner === 'native';/);
});

const UNVERIFIED_ALLOWED_IN = ['showSafety', 'acceptKey', 'inviteToGroup'];

function functionBody(src, name) {
  const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, `${name} not found in app.js`);
  const end = src.slice(start).search(/\n\}\r?\n/);
  assert.ok(end > 0, `${name} has no end in app.js`);
  return [start, start + end];
}

test('"unverified" appears in the renderer only in the Safety number dialogs and the group invite note', () => {
  assert.doesNotMatch(RENDERER, /(['"`])unverified\1/i);
  const allowed = UNVERIFIED_ALLOWED_IN.map((name) => functionBody(RENDERER, name));
  for (const m of RENDERER.matchAll(/unverified/gi)) {
    assert.ok(allowed.some(([from, to]) => m.index > from && m.index < to), `"unverified" at offset ${m.index} is outside ${UNVERIFIED_ALLOWED_IN.join(', ')}`);
  }
  for (const name of RENDERER_FILES.filter((n) => n !== 'app.js')) {
    assert.doesNotMatch(stripComments(read(`desktop/renderer/${name}`)), /unverified/i, name);
  }
});

test('the renderer never writes HTML or evaluates strings', () => {
  for (const name of RENDERER_FILES.filter((n) => n.endsWith('.js'))) {
    const src = stripComments(read(`desktop/renderer/${name}`));
    for (const pattern of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\(/, /new Function/, /\bhtml:/, /setAttribute\('style'/, /\bsetTimeout\(['"`]/]) {
      assert.doesNotMatch(src, pattern, `${name}: ${pattern}`);
    }
  }
  assert.doesNotMatch(HTML, /<script(?![^>]*\bsrc=)/, 'no inline scripts');
  assert.doesNotMatch(HTML, /\sstyle=|\son[a-z]+=/i, 'no inline styles or handlers');
});

test('typed form values survive a re-render and a form takes focus only when it opens', () => {
  const source = RENDERER.split('\r\n').join('\n');
  const render = source.slice(source.indexOf('function render()'));
  const body = render.slice(0, render.indexOf('\n}\n'));
  assert.ok(body.indexOf('snapshotKeptInputs()') !== -1, 'render snapshots the kept inputs');
  assert.ok(body.indexOf('snapshotKeptInputs()') < body.indexOf('clear(root)'), 'the snapshot is taken before the tree is cleared');
  assert.ok(body.indexOf('restoreKeptInputs(') > body.indexOf('root.append('), 'the values are put back after the rebuild');
  const nameInputs = source.match(/placeholder: 'Their name'[^}]*\}/g) ?? [];
  assert.ok(nameInputs.length >= 4, 'the name fields are still there');
  for (const input of nameInputs) assert.match(input, /'data-keep':/, input);
  assert.match(source, /placeholder: WORDS\.idPlaceholder[^}]*'data-keep': 'add-address'/);
  assert.match(source, /placeholder: 'Their invitation link or address'[^}]*'data-keep': 'connect-link'/);
  const formModalBody = source.slice(source.indexOf('function formModal('), source.indexOf('function scanButton('));
  assert.equal(formModalBody.split('fields[0]?.focus()').length - 1, 1, 'a form modal focuses its first field once, when it opens');
  assert.doesNotMatch(source, /focusForm/);
});

test('the renderer takes the connection state from every overview, not only from events', () => {
  assert.match(RENDERER, /state\.online = overview\.online;/);
});

test('sending is refused until keys are exchanged and no key change waits', () => {
  assert.match(RENDERER, /function canSendTo\(c\) \{\s*return onRunningNetwork\(c\) && c\.handshake === 'complete' && !c\.keyChangePending;\s*\}/);
  assert.match(RENDERER, /if \(!text\.trim\(\) \|\| !canSendTo\(c\)\) return;/);
  assert.match(RENDERER, /el\('button', \{ class: 'primary', 'data-action': 'send', disabled: !canSendTo\(c\), onclick: \(\) => sendFrom\(input, c\) \}, 'Send'\)/);
  assert.match(RENDERER, /async function sendImage\(c, file, expiringChoice\) \{\s*if \(!canSendTo\(c\)\) return;/);
});

test('image.js imports nothing, writes no HTML and creates no img; app.js shows one only when shouldShowImage', () => {
  const image = stripComments(read('desktop/renderer/image.js'));
  assert.doesNotMatch(image, /^\s*import\b|\bimport\s*\(|\brequire\s*\(|innerHTML|outerHTML|insertAdjacentHTML|document\.write|createElement\('img'\)|\bfetch\(|XMLHttpRequest|new Image\b/m);
  assert.match(image, /export async function prepareImage\(file, limits/);
  assert.match(image, /export function imageState\(entry, action\)/);
  assert.match(image, /export function canShowPicker\(capabilities\)/);
  assert.equal(RENDERER.split("el('img'").length - 1, 1, 'one place makes an img');
  assert.match(RENDERER, /if \(shouldShowImage\(entry\)\) \{\s*const picture = el\('img', \{ class: 'picture', src: entry\.url,/);
  assert.doesNotMatch(RENDERER, /new Image\b|createElement\('img'\)|URL\.createObjectURL\(new Blob\(\[event/);
  assert.match(RENDERER, /if \(!canShowPicker\(capsOf\(c\)\)\) return \[\];/);
  assert.match(RENDERER, /accept: PICKER_ACCEPT,/);
  assert.match(RENDERER, /case 'image:data':\s*showImageData\(event\)/);
  assert.match(RENDERER, /const IMAGE_LIMITS = imageLimits\(BRAND\.imageMaxBytes\);/);
  assert.match(RENDERER, /blob = await displayImage\(event, IMAGE_LIMITS\);/);
  assert.match(RENDERER, /await prepareImage\(file, imageLimitsOf\(c\)\)/);
  assert.match(RENDERER, /if \(!state\.transports\) return IMAGE_LIMITS;\s*return imageLimits\(state\.transports\.find\(\(t\) => t\.id === c\?\.transport\)\?\.imageMaxBytes\);/);
});

test('sending images show at once; early sent counts are bounded and dropped on lock', () => {
  assert.match(RENDERER, /type: sending \? 'sending' : 'sent'/);
  assert.match(RENDERER, /state\.sentEarly\.size < MAX_SENT_EARLY/);
  assert.match(RENDERER, /updateImage\(key, \{ type: 'progress', received: event\.received, total: event\.total, at: Date\.now\(\) \}\);/);
  assert.match(RENDERER, /setInterval\(patchImagesInFlight, IN_FLIGHT_PATCH_MS\);/);
});

test('image updates patch only that image; the message boxes are kept inputs', () => {
  assert.match(RENDERER, /function updateImage\(key, action\) \{\s*const entry = state\.images\.get\(key\);\s*if \(!entry\) return;\s*state\.images\.set\(key, imageState\(entry, action\)\);\s*patchImage\(key\);\s*\}/);
  assert.match(RENDERER, /if \(node\.getAttribute\('data-image-key'\) === key\) node\.replaceWith\(imageView\(key\)\);/);
  assert.match(RENDERER, /const view = imageContent\(key\);\s*view\.setAttribute\('data-image-key', key\);/);
  assert.match(RENDERER, /placeholder: `Message \$\{c\.name\}`,\s*'data-keep': `composer-\$\{c\.id\}`,/);
  assert.match(RENDERER, /placeholder: `Message \$\{g\.name\}`,\s*'data-keep': `composer-group-\$\{g\.id\}`,/);
});

test('locking forgets every image: the cache is cleared and its blob: URLs revoked before the lock call', () => {
  assert.match(RENDERER, /function forgetImages\(\) \{\s*state\.imageCache\.clear\(\);\s*state\.images\.clear\(\);\s*state\.askedExports\.clear\(\);\s*state\.arrived\.clear\(\);\s*state\.waiting\.clear\(\);\s*state\.sentEarly\.clear\(\);\s*\}/);
  assert.match(RENDERER, /async function lockNow\(\) \{\s*forgetImages\(\);\s*await call\('lock'\);\s*\}/);
  assert.match(RENDERER, /onclick: \(\) => attempt\(lockNow\) \}, 'Lock'\)/);
  assert.equal(RENDERER.split("call('lock')").length - 1, 1, 'no other lock path skips forgetImages');
  assert.match(RENDERER, /window\.addEventListener\('pagehide', forgetImages\)/);
  assert.match(RENDERER, /revokeUrl: \(url\) => URL\.revokeObjectURL\(url\)/);
});
