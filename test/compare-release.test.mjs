import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import { apkComparison, main, releaseDifferences, tarGzDifferences } from '../scripts/compare-release.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/compare-release.mjs', import.meta.url));
const TIME = 0x6000;
const DATE = 0x5a21;

const ENTRIES = [
  { name: 'AndroidManifest.xml', data: Buffer.from('manifest '.repeat(40)) },
  { name: 'classes.dex', data: Buffer.from('dex bytes '.repeat(60)), stored: true, padding: 3 },
  { name: 'resources.arsc', data: Buffer.from('resources '.repeat(50)), stored: true },
  { name: 'META-INF/services/x', data: Buffer.from('kept in the comparison') },
];

const V1_FILES = [
  { name: 'META-INF/MANIFEST.MF', data: Buffer.from('Manifest-Version: 1.0\n') },
  { name: 'META-INF/CERT.SF', data: Buffer.from('signature file') },
  { name: 'META-INF/CERT.RSA', data: Buffer.from('signature block') },
];

function signingBlock() {
  const pairs = Buffer.alloc(20, 7);
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(pairs.length + 8 + 16));
  return Buffer.concat([size, pairs, size, Buffer.from('APK Sig Block 42', 'latin1')]);
}

function zip(entries, { signed = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const method = entry.method ?? (entry.stored ? 0 : 8);
    const compressed = method === 0 ? entry.data : deflateRawSync(entry.data, { level: entry.level ?? 9 });
    const extra = Buffer.alloc(entry.padding ?? 0);
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(entry.time ?? TIME, 10);
    local.writeUInt16LE(entry.date ?? DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.madeBy ?? 0, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(entry.time ?? TIME, 12);
    central.writeUInt16LE(entry.date ?? DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(entry.external ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    const bytes = Buffer.concat([local, name, extra, compressed]);
    locals.push(bytes);
    centrals.push(Buffer.concat([central, name]));
    offset += bytes.length;
  }
  const block = signed ? signingBlock() : Buffer.alloc(0);
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset + block.length, 16);
  return Buffer.concat([...locals, block, directory, end]);
}

const published = () => zip([...V1_FILES, ...ENTRIES], { signed: true });
const rebuilt = (change = (entries) => entries) => zip(change(ENTRIES.map((entry) => ({ ...entry }))));
const differences = (a, b) => apkComparison(a, b).differences;

test('an APK that differs only in signing data matches, and names what it set aside', () => {
  const { differences: found, setAside } = apkComparison(published(), rebuilt());
  assert.deepEqual(found, []);
  assert.deepEqual(setAside.sort(), [
    'APK Signing Block: 52 bytes in the published APK',
    'META-INF/CERT.RSA: v1 signature file in the published APK',
    'META-INF/CERT.SF: v1 signature file in the published APK',
    'META-INF/MANIFEST.MF: v1 signature file in the published APK',
  ]);
});

test('one byte in the manifest is reported', () => {
  const found = differences(published(), rebuilt((entries) => {
    const data = Buffer.from(entries[0].data);
    data[5] ^= 1;
    entries[0].data = data;
    return entries;
  }));
  assert.ok(found.includes('AndroidManifest.xml: content differs'), found.join('\n'));
});

test('a missing, extra and repeated entry are each reported', () => {
  assert.deepEqual(differences(published(), rebuilt((entries) => entries.slice(0, 3))), ['META-INF/services/x: only in the published APK']);
  const extra = { name: 'lib/arm64-v8a/extra.so', data: Buffer.from('x') };
  assert.deepEqual(differences(published(), rebuilt((entries) => [...entries, extra])), ['lib/arm64-v8a/extra.so: only in the rebuilt APK']);
  assert.deepEqual(differences(published(), rebuilt((entries) => [...entries, { ...entries[2] }])), ['resources.arsc: appears 2 times in the rebuilt APK']);
});

test('a reordered entry is reported', () => {
  const found = differences(published(), rebuilt(([a, b, ...rest]) => [b, a, ...rest]));
  assert.deepEqual(found.filter((line) => /entry \d/.test(line)), [
    'AndroidManifest.xml: entry 1 in the published APK, 2 in the rebuilt one',
    'classes.dex: entry 2 in the published APK, 1 in the rebuilt one',
  ]);
  assert.ok(found.some((line) => line.startsWith('AndroidManifest.xml: file position 1')));
});

test('a changed date is reported', () => {
  const found = differences(published(), rebuilt((entries) => {
    entries[2].date = DATE + 1;
    return entries;
  }));
  assert.ok(found.includes('resources.arsc: time 2025-01-01 12:00:00 in the published APK, 2025-01-02 12:00:00 in the rebuilt one'), found.join('\n'));
  assert.ok(found.some((line) => line.startsWith('resources.arsc: local time')));
});

test('a change of compression, level, attributes or padding is reported', () => {
  const method = differences(published(), rebuilt((entries) => { entries[0].stored = true; return entries; }));
  assert.ok(method.includes('AndroidManifest.xml: compressed bytes differ'));
  assert.ok(method.includes('AndroidManifest.xml: compression method 8 in the published APK, 0 in the rebuilt one'));
  const text = Buffer.from(Array.from({ length: 4000 }, (_, i) => `line ${i % 97} ${i % 13}\n`).join(''));
  const levelled = (level) => zip([{ name: 'a.txt', data: text, level }]);
  assert.ok(differences(levelled(9), levelled(1)).includes('a.txt: compressed bytes differ'));
  const attributes = differences(published(), rebuilt((entries) => { entries[3].external = (0o100644 << 16) >>> 0; return entries; }));
  assert.ok(attributes.includes('META-INF/services/x: external attributes 0x0 in the published APK, 0x81a40000 in the rebuilt one'));
  const padding = differences(published(), rebuilt((entries) => { entries[1].padding = 1; return entries; }));
  assert.deepEqual(padding, ['classes.dex: alignment padding 3 bytes in the published APK, 1 in the rebuilt one']);
});

test('bytes outside every entry that are not a signing block are a difference', () => {
  const apk = rebuilt();
  const end = apk.length - 22;
  const start = apk.readUInt32LE(end + 16);
  const stuffed = Buffer.concat([apk.subarray(0, start), Buffer.from('hidden'), apk.subarray(start)]);
  stuffed.writeUInt32LE(start + 6, stuffed.length - 22 + 16);
  assert.deepEqual(differences(published(), stuffed), ['rebuilt APK: 6 bytes before the central directory that are not an APK Signing Block']);
});

function tarHeader(name, size, { mtime = 0, mode = 0o644 } = {}) {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  header.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  header.write('        ', 148);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return header;
}

function tarGz(members) {
  const blocks = members.flatMap(({ name, data, ...options }) => {
    const body = Buffer.from(data);
    return [tarHeader(name, body.length, options), body, Buffer.alloc((512 - (body.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const SOURCE = [
  { name: 'src/a.js', data: 'export const a = 1;\n' },
  { name: 'src/b.js', data: 'export const b = 2;\n' },
  { name: 'README.md', data: 'readme\n' },
];

test('a .tar.gz mismatch lists the differing members', () => {
  const changed = SOURCE.map((member) => ({ ...member }));
  changed[1].data = 'export const b = 3;\n';
  changed[2].mtime = 1700000000;
  assert.deepEqual(tarGzDifferences(tarGz(SOURCE), tarGz([...changed, { name: 'extra.txt', data: 'x' }])), [
    'extra.txt: only in the rebuilt archive',
    'src/b.js: content differs',
    'README.md: mtime 0 in the published archive, 1700000000 in the rebuilt one',
  ]);
  assert.deepEqual(tarGzDifferences(tarGz(SOURCE), tarGz([SOURCE[1], SOURCE[0], SOURCE[2]])), [
    'src/a.js: member 1 in the published archive, 2 in the rebuilt one',
    'src/b.js: member 2 in the published archive, 1 in the rebuilt one',
  ]);
  const level = gzipSync(Buffer.from('same'), { level: 1 });
  const header = Buffer.from(level);
  header[4] = 1;
  assert.deepEqual(tarGzDifferences(level, header), ['gzip header differs']);
});

function releaseDirs(changeRebuilt = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-release-'));
  const write = (dir, files) => {
    fs.mkdirSync(path.join(root, dir));
    for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(root, dir, name), bytes);
  };
  const common = { 'source.tar.gz': tarGz(SOURCE), 'app.AppImage': Buffer.from('appimage') };
  write('published', { ...common, 'app.apk': published(), SHA256SUMS: 'sums', 'SHA256SUMS.minisig': 'sig', 'SHA256SUMS.slhsig': 'sig' });
  const rebuiltFiles = { ...common, 'app.apk': rebuilt() };
  changeRebuilt(rebuiltFiles);
  write('rebuilt', rebuiltFiles);
  return { root, published: path.join(root, 'published'), rebuilt: path.join(root, 'rebuilt') };
}

test('directories of release files: a match, then each kind of difference', (t) => {
  const same = releaseDirs();
  t.after(() => fs.rmSync(same.root, { recursive: true, force: true }));
  assert.deepEqual(releaseDifferences(same.published, same.rebuilt), []);
  const changed = releaseDirs((files) => {
    files['app.AppImage'] = Buffer.from('appimagf');
    files['source.tar.gz'] = tarGz([SOURCE[0], { ...SOURCE[1], data: 'changed\n' }, SOURCE[2]]);
    files['app.apk'] = rebuilt((entries) => entries.slice(1));
    files['new.deb'] = Buffer.from('deb');
  });
  t.after(() => fs.rmSync(changed.root, { recursive: true, force: true }));
  assert.deepEqual(releaseDifferences(changed.published, changed.rebuilt), [
    'app.AppImage: SHA-256 differs',
    'app.apk!/AndroidManifest.xml: only in the published APK',
    'new.deb: only in the rebuilt files',
    'source.tar.gz: SHA-256 differs',
    'source.tar.gz!/src/b.js: size 20 in the published archive, 8 in the rebuilt one',
    'source.tar.gz!/src/b.js: content differs',
  ]);
});

test('the command exits 0 on a match, 1 on a difference and 2 on a usage error', (t) => {
  const same = releaseDirs();
  const changed = releaseDirs((files) => { files['app.AppImage'] = Buffer.from('other'); });
  t.after(() => [same, changed].forEach(({ root }) => fs.rmSync(root, { recursive: true, force: true })));
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  const match = run(same.published, same.rebuilt);
  assert.equal(match.status, 0, match.stderr);
  assert.match(match.stdout, /^set aside: SHA256SUMS: release signing file in the published files$/m);
  assert.match(match.stdout, /^set aside: app\.apk!\/APK Signing Block: 52 bytes in the published APK$/m);
  assert.match(match.stdout, /^match$/m);
  const mismatch = run(changed.published, changed.rebuilt);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stdout, /^app\.AppImage: SHA-256 differs\n1 differences\n$/m);
  assert.equal(run(same.published).status, 2);
  assert.equal(run(same.published, path.join(same.root, 'missing')).status, 2);
  assert.equal(run(same.published, path.join(same.published, 'app.apk')).status, 2);
  assert.equal(main([], () => {}, () => {}), 2);
});
