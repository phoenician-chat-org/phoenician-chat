import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { ROOT, moduleGraph } from '../android/assets.mjs';
import {
  HANNO, PICNIC_TEXTS, buildFixture, insideTmp, oliveTreePicture,
} from '../scripts/screenshots/fixture.mjs';
import {
  BRAND_STRINGS_PATH, CREATE_COLORS, CREATE_STRINGS, CREDENTIAL_INPUT_PATH, ENGINE_STRINGS_PATH,
  loadCreateScreenHtml, readCredentialLengths, readResources, readThemeColours, THEME_PATH,
} from '../scripts/screenshots/createscreen.mjs';
import {
  bridgeInitScript, decodeBytes, encodeBytes, EVENT_HOOK, INVOKE_BINDING,
} from '../scripts/screenshots/bridge.mjs';
import { PRELOAD_PATH } from '../scripts/screenshots/page.mjs';
import { decodePixels, dropAlpha, readPng } from '../scripts/screenshots/png.mjs';
import { STEPS, renderedFrom } from '../scripts/screenshots/shoot.mjs';

const SCRIPT_DIR = 'scripts/screenshots/';

function rgbaPng(width, height, rgba) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = y === 0 ? 1 : 2;
    for (let x = 0; x < width * 4; x += 1) {
      const value = rgba[y * width * 4 + x];
      const left = x >= 4 ? rgba[y * width * 4 + x - 4] : 0;
      const up = y > 0 ? rgba[(y - 1) * width * 4 + x] : 0;
      raw[y * (width * 4 + 1) + 1 + x] = (value - (y === 0 ? left : up)) & 0xff;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('dropAlpha turns an RGBA PNG into an RGB PNG with the same colours', () => {
  const rgba = Buffer.from([10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90, 0, 200, 210, 220, 255]);
  const rgb = dropAlpha(rgbaPng(2, 2, rgba));
  const image = readPng(rgb);
  assert.deepEqual([image.width, image.height, image.colourType], [2, 2, 2]);
  assert.deepEqual([...decodePixels(image).pixels], [10, 20, 30, 40, 50, 60, 70, 80, 90, 200, 210, 220]);
  assert.equal(dropAlpha(rgb), rgb);
});

test('bytes survive the page bridge encoding, nested in objects and arrays', () => {
  const value = { ok: true, value: { bytes: new Uint8Array([0, 1, 254, 255]), list: [new Uint8Array([7])], name: 'x' } };
  const back = decodeBytes(JSON.parse(JSON.stringify(encodeBytes(value))));
  assert.deepEqual(back, value);
  assert.ok(back.value.bytes instanceof Uint8Array);
});

test('the bridge script runs the real preload and routes calls and events through the page hooks', async () => {
  const invoked = [];
  const window = {
    [INVOKE_BINDING]: async (channel, arg) => {
      invoked.push([channel, decodeBytes(arg)]);
      return encodeBytes({ ok: true, value: new Uint8Array([9]) });
    },
  };
  const context = vm.createContext({ window, btoa, atob });
  vm.runInContext(bridgeInitScript('phoenician', fs.readFileSync(PRELOAD_PATH, 'utf8')), context);
  const api = window.phoenician;
  const pageBytes = vm.runInContext('new Uint8Array([1, 2])', context);
  const reply = await api.sendImage({ contactId: 'c', bytes: pageBytes });
  assert.deepEqual(invoked, [['image:send', { contactId: 'c', bytes: new Uint8Array([1, 2]) }]]);
  assert.deepEqual([...reply.value], [9]);
  const events = [];
  api.onEvent((event) => events.push(event));
  window[EVENT_HOOK](encodeBytes({ type: 'image:data', bytes: new Uint8Array([3]) }));
  assert.deepEqual(events.map((e) => [e.type, [...e.bytes]]), [['image:data', [3]]]);
});

test('the fixture refuses a data directory outside the system temp directory', async () => {
  assert.equal(insideTmp(os.homedir()), false);
  assert.equal(insideTmp(os.tmpdir()), false);
  assert.equal(insideTmp(path.join(os.tmpdir(), 'x')), true);
  await assert.rejects(buildFixture({ dataDir: os.homedir() }));
  await assert.rejects(buildFixture({ dataDir: path.join(os.tmpdir(), '..', 'outside') }));
});

test('the fixture walks the onboarding: no contacts, Hanno by invitation, keys held then exchanged, the scripted conversation and one Vault image', async (t) => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'phoenician-shot-test-'));
  const fixture = await buildFixture({ dataDir });
  t.after(async () => {
    await fixture.close();
    await fsp.rm(dataDir, { recursive: true, force: true });
  });
  const value = async (channel, arg) => {
    const result = await fixture.host.handlers[channel](arg);
    assert.equal(result.ok, true, `${channel}: ${result.error}`);
    return result.value;
  };
  const hanno = async () => (await value('chat:overview')).contacts.find((c) => c.name === HANNO.name);
  assert.deepEqual((await value('chat:overview')).contacts, []);
  const { link } = await value('chat:invite', { name: HANNO.name, transport: HANNO.network });
  await fixture.settle();
  await fixture.hannoUsesLink(link);
  assert.deepEqual([(await hanno()).connected, (await hanno()).handshake], [true, 'pending']);
  await fixture.finishKeyExchange();
  assert.equal((await hanno()).handshake, 'complete');
  await fixture.exchangeMessages();
  const history = await value('chat:history', { contactId: (await hanno()).id });
  assert.deepEqual(history.filter((line) => typeof line.text === 'string' && !line.image).map((line) => line.text), PICNIC_TEXTS.map(([, text]) => text));
  assert.equal(history.filter((line) => line.image).length, 1);
  assert.equal((await value('vault:list')).length, 1);
  assert.deepEqual(await value('app:state'), {
    hasProfiles: true, unlocked: true, halves: ['direct', 'tor'], half: 'tor',
  });
});

test('the create screen state is the one Android shows: labelled networks, their terms, both halves with Tor on', async (t) => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'phoenician-shot-test-'));
  const fixture = await buildFixture({ dataDir });
  t.after(async () => {
    await fixture.close();
    await fsp.rm(dataDir, { recursive: true, force: true });
  });
  const { state, tor } = fixture.createScreen;
  assert.equal(state.hasProfiles, false);
  assert.deepEqual(state.networks.map((n) => [n.label, n.on, n.delivery]), [['SimpleX', true, 'relays'], ['Tox', true, 'direct']]);
  assert.deepEqual(state.networkTerms.map((n) => n.id), ['simplex']);
  assert.deepEqual([state.halves, state.half], [['direct', 'tor'], 'tor']);
  assert.deepEqual([tor.available, tor.active], [true, true]);
  const html = await loadCreateScreenHtml(fixture.createScreen);
  for (const text of ['Create your profile', 'at least 6 digits', 'Confirm PIN or passphrase', 'Advanced Tor Options', 'SimpleX:', 'Tox:', 'Conditions of use']) {
    assert.ok(html.includes(text), text);
  }
});

test('the create screen reads its strings and lengths from the Android sources and its colours from the renderer theme', async () => {
  const strings = {
    ...readResources(await fsp.readFile(ENGINE_STRINGS_PATH, 'utf8'), 'string'),
    ...readResources(await fsp.readFile(BRAND_STRINGS_PATH, 'utf8'), 'string'),
  };
  for (const name of CREATE_STRINGS) assert.equal(typeof strings[name], 'string', name);
  const colors = readThemeColours(await fsp.readFile(THEME_PATH, 'utf8'));
  for (const name of CREATE_COLORS) assert.match(colors[name], /^#[0-9a-f]{6}$/, name);
  assert.deepEqual(readCredentialLengths(await fsp.readFile(CREDENTIAL_INPUT_PATH, 'utf8')), { pin: 6, passphrase: 8 });
  assert.equal(readResources('<string name="a">It\\\'s \\"x\\"</string>', 'string').a, 'It\'s "x"');
});

test('the drawn picture is a PNG of the asked size, the same bytes on every call', () => {
  const picture = oliveTreePicture(480, 360);
  assert.equal(picture.toString('latin1', 12, 16), 'IHDR');
  assert.deepEqual([picture.readUInt32BE(16), picture.readUInt32BE(20)], [480, 360]);
  assert.ok(picture.equals(oliveTreePicture(480, 360)));
});

test('the steps are the onboarding in order, each with a unique numbered phone name', () => {
  assert.deepEqual(STEPS.map((s) => s.name), [
    'phone-1-create-profile', 'phone-2-contacts', 'phone-3-add-contact', 'phone-4-key-exchange',
    'phone-5-safety-number', 'phone-6-chat', 'phone-7-offer-direct',
  ]);
  for (const step of STEPS) assert.ok(step.drawn === true || typeof step.run === 'function', step.name);
});

test('the screenshot script ships in no package: no entry point reaches it and playwright is a dev dependency only', () => {
  const graphs = [
    moduleGraph('terminal/main.js'),
    moduleGraph('desktop/main.js', { external: ['electron'] }),
    moduleGraph('android/main.js'),
  ];
  for (const files of graphs) {
    assert.ok(files.length > 0);
    for (const file of files) assert.ok(!file.startsWith(SCRIPT_DIR), file);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.playwright, undefined);
  assert.ok(pkg.devDependencies?.playwright);
});

test('the preload the bridge runs is the engine\'s', () => {
  assert.ok(fs.existsSync(PRELOAD_PATH));
  assert.ok(PRELOAD_PATH.startsWith(path.join(ROOT, 'lib', 'phoenician-chat-engine')));
});

test('without git the screenshots name the app version only, not the commit of a repository above the folder', { skip: spawnSync('git', ['--version']).status !== 0 && 'needs git' }, (t) => {
  const above = fs.mkdtempSync(path.join(os.tmpdir(), 'phoenician-shot-git-'));
  t.after(() => fs.rmSync(above, { recursive: true, force: true }));
  const git = (dir, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const app = path.join(above, 'app');
  const engine = path.join(app, 'lib/phoenician-chat-engine');
  fs.mkdirSync(engine, { recursive: true });
  fs.writeFileSync(path.join(app, 'package.json'), '{"version":"1.2.3"}');
  git(above, 'init', '-q');
  git(above, 'commit', '-q', '--allow-empty', '-m', 'above');
  assert.deepEqual(renderedFrom(app), { version: '1.2.3' });
  git(engine, 'init', '-q');
  git(engine, 'commit', '-q', '--allow-empty', '-m', 'engine');
  assert.deepEqual(renderedFrom(app), { version: '1.2.3', engineCommit: git(engine, 'rev-parse', 'HEAD') });
});
