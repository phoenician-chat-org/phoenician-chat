import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const E = '../lib/phoenician-chat-engine/';
const P = `${E}lib/phoenician-core/`;
const TOX = '../lib/tox-phoenician/';
const SIMPLEX = '../lib/simplex-phoenician/';

const ENGINE_USED = {
  'desktop/assets.js': ['rendererAssets', 'createAssetResolver', 'RENDERER_ASSETS', 'contentTypeOf'],
  'desktop/brand.js': ['checkBrand', 'brandDrivers', 'brandNetwork'],
  'desktop/rendererBrand.js': ['rendererBrand', 'readBrandLicense', 'brandModuleOf', 'BRAND_MODULE_PATH'],
  'desktop/windowSession.js': ['CONTENT_SECURITY_POLICY'],
  'src/driver/fake.js': ['createFakeDriverNetwork'],
  'desktop/networkMarks.js': ['networkViews'],
  'desktop/host.js': ['createDesktopHost'],
  'src/session/switches.js': ['readDriverSwitches', 'DRIVER_SWITCHES_FILE'],
  'src/policy/policy.js': [
    'POLICY_FILE', 'POLICY_KEYS', 'POLICY_VALUES', 'checkBrandPolicy', 'readPolicyOverrides', 'resolvePolicy', 'writePolicyOverrides',
  ],
  'src/session/session.js': ['defaultDataDir', 'openProfiles', 'HALVES', 'RING_FILE'],
  'src/session/deadlineKeys.js': ['RING_FILE', 'RING_MARK_FILE'],
  'src/engine/media.js': ['largestImageMaxBytes'],
  'terminal/run.js': ['runTerminal', 'exitWith', 'usage'],
  'android/assets.mjs': ['moduleGraph'],
  'android/node/run.js': ['androidUpdates'],
  'desktop/updates.js': ['desktopUpdatesOf', 'packagedCandidate', 'packagedInstall'],
  'src/updates/checker.js': ['checkUpdatesConfig'],
  'src/updates/minisign.js': ['parsePublicKey'],
};

const ELECTRON_ONLY = {
  'desktop/launch.js': ['launchDesktop'],
};

const TOX_USED = {
  'src/tox/driver.js': ['createToxDriver', 'TOX_DRIVER_ID', 'TOX_CAPABILITIES'],
  'src/tox/binding.js': ['createTox', 'nativeAvailable', 'setAddonPath'],
  'src/tox/nodes.js': ['pickBootstrapNodes'],
  'src/tox/proxy.js': ['proxyOptions', 'networkMode'],
  'src/tox/fake.js': ['createFakeNetwork'],
};

const SIMPLEX_USED = {
  'src/simplex/driver.js': ['createSimplexDriver', 'SIMPLEX_DRIVER_ID', 'SIMPLEX_CAPABILITIES'],
  'src/simplex/binding.js': ['createNativeSimplex', 'nativeAvailable', 'setAddonPath'],
  'src/simplex/proxy.js': ['proxyOptions', 'probeProxy'],
  'src/simplex/fake.js': ['createFakeNetwork'],
};

const CORE_PATHS = [
  'lib/phoenician-chat-engine/lib/phoenician-core',
  'lib/tox-phoenician/lib/phoenician-chat-engine/lib/phoenician-core',
  'lib/simplex-phoenician/lib/phoenician-chat-engine/lib/phoenician-core',
];

const DRIVER_REPOS = ['lib/tox-phoenician/', 'lib/simplex-phoenician/'];
const NESTED_CORE = 'lib/phoenician-chat-engine/lib/phoenician-core/';

const SHARED_CORE_FOLDERS = ['js', 'node', 'css', 'fonts'];
const SHARED_CORE_FILES = ['LICENSE', 'COPYRIGHT', 'package.json'];

function hashesOf(core) {
  const root = path.join(ROOT, core);
  const inFolders = SHARED_CORE_FOLDERS.flatMap((folder) => fs.readdirSync(path.join(root, folder), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  return Object.fromEntries([...inFolders, ...SHARED_CORE_FILES.map((name) => path.join(root, name))]
    .map((file) => {
      return [path.relative(root, file).replaceAll('\\', '/'), createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
    })
    .sort(([a], [b]) => (a < b ? -1 : 1)));
}

async function assertExports(prefix, used) {
  for (const [file, names] of Object.entries(used)) {
    const mod = await import(prefix + file);
    for (const name of names) assert.notEqual(mod[name], undefined, `${prefix}${file}: ${name}`);
  }
}

test('every engine export this app imports exists', async () => {
  await assertExports(E, ENGINE_USED);
  for (const [file, names] of Object.entries(ELECTRON_ONLY)) {
    const src = fs.readFileSync(new URL(E + file, import.meta.url), 'utf8');
    for (const name of names) assert.match(src, new RegExp(`^export (async )?function ${name}\\(`, 'm'), `${file}: ${name}`);
  }
});

test('every driver export this app imports exists', async () => {
  await assertExports(TOX, TOX_USED);
  await assertExports(SIMPLEX, SIMPLEX_USED);
});

test('the engine and both drivers run on one core: every file the archive repeats is byte for byte the same', () => {
  const [engineCore, ...driverCores] = CORE_PATHS;
  const expected = hashesOf(engineCore);
  for (const folder of SHARED_CORE_FOLDERS) assert.ok(Object.keys(expected).some((rel) => rel.startsWith(`${folder}/`)), folder);
  for (const core of driverCores) assert.deepEqual(hashesOf(core), expected, core);
});

test('the app runs its own engine pin; from the driver repos it loads only their drivers and core', async () => {
  const { moduleGraph } = await import(`${E}android/assets.mjs`);
  const files = new Set([
    ...moduleGraph('terminal/main.js', { root: ROOT }),
    ...moduleGraph('desktop/main.js', { root: ROOT, external: ['electron'] }),
  ]);
  assert.ok(files.has('lib/phoenician-chat-engine/terminal/run.js'));
  assert.ok(files.has('lib/phoenician-chat-engine/desktop/launch.js'));
  for (const file of files) {
    const repo = DRIVER_REPOS.find((prefix) => file.startsWith(prefix));
    if (!repo) continue;
    const inside = file.slice(repo.length);
    assert.ok(inside.startsWith('src/') || inside.startsWith(NESTED_CORE), `${file} is neither a driver file nor core`);
  }
  for (const repo of DRIVER_REPOS) assert.ok([...files].some((file) => file.startsWith(`${repo}src/`)), `${repo} driver is loaded`);
});

test('a sealed message round trips between two contacts on the pinned core as base64 wire text', async () => {
  const { pairContacts } = await import(`${P}test/helpers/handshake.mjs`);
  const { encodeMessageWire, decodeMessageWire } = await import(`${P}js/core/message.js`);
  const { COMPACT64 } = await import(`${P}js/lib/wire-text.js`);
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  const { wire } = await encodeMessageWire({ contact: alice, message: 'hi' });
  const text = COMPACT64.encode(wire);
  assert.match(text, /^[A-Za-z0-9+/]+$/);
  const { plaintext } = await decodeMessageWire({ contact: bob, wire: COMPACT64.decode(text) });
  assert.equal(plaintext, 'hi');
});
