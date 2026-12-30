// Usage: node scripts/compare-release.mjs <published> <rebuilt>
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

export const V1_SIGNATURE_FILE = /^META-INF\/[^/]+\.(SF|RSA|DSA|EC)$|^META-INF\/MANIFEST\.MF$/;
export const RELEASE_SIGNING_FILE = /(^|\/)(SHA256SUMS|latest\.json)$|\.(minisig|slhsig)$/;

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const DATA_DESCRIPTOR = 0x08074b50;
const SIGNING_BLOCK_MAGIC = 'APK Sig Block 42';
const ALIGNMENT_EXTRA = 0xd935;
const STORED = 0;
const DEFLATED = 8;

export class UsageError extends Error {}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hex = (n) => `0x${n.toString(16)}`;

function dosTime(date, time) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${1980 + (date >> 9)}-${pad((date >> 5) & 15)}-${pad(date & 31)} `
    + `${pad(time >> 11)}:${pad((time >> 5) & 63)}:${pad((time & 31) * 2)}`;
}

function endOfDirectory(zip) {
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at -= 1) {
    if (zip.readUInt32LE(at) === END_OF_DIRECTORY) return at;
  }
  throw new Error('no end of central directory');
}

function splitLocalExtra(extra) {
  const kept = [];
  let padding = 0;
  let at = 0;
  while (at + 4 <= extra.length) {
    const id = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    if (at + 4 + length > extra.length) break;
    if (id === ALIGNMENT_EXTRA || id === 0) padding += 4 + length;
    else kept.push(extra.subarray(at, at + 4 + length));
    at += 4 + length;
  }
  padding += extra.length - at;
  return { padding, rest: Buffer.concat(kept) };
}

function entryData(raw, method, name) {
  if (method === STORED) return raw;
  if (method === DEFLATED) return inflateRawSync(raw);
  throw new Error(`${name}: compression method ${method} is not supported`);
}

export function readApk(zip) {
  const end = endOfDirectory(zip);
  const count = zip.readUInt16LE(end + 10);
  const directoryStart = zip.readUInt32LE(end + 16);
  if (count === 0xffff || directoryStart === 0xffffffff) throw new Error('zip64 is not supported');
  const entries = [];
  let at = directoryStart;
  for (let i = 0; i < count; i += 1) {
    if (zip.readUInt32LE(at) !== DIRECTORY_ENTRY) throw new Error(`bad central directory entry ${i}`);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const central = {
      'version made by': zip.readUInt16LE(at + 4),
      'version needed': zip.readUInt16LE(at + 6),
      flags: zip.readUInt16LE(at + 8),
      'compression method': zip.readUInt16LE(at + 10),
      time: dosTime(zip.readUInt16LE(at + 14), zip.readUInt16LE(at + 12)),
      crc: zip.readUInt32LE(at + 16),
      'compressed size': zip.readUInt32LE(at + 20),
      size: zip.readUInt32LE(at + 24),
      'internal attributes': zip.readUInt16LE(at + 36),
      'external attributes': zip.readUInt32LE(at + 38),
      'central extra field': zip.toString('hex', at + 46 + nameLength, at + 46 + nameLength + extraLength),
      comment: zip.toString('hex', at + 46 + nameLength + extraLength, at + 46 + nameLength + extraLength + commentLength),
    };
    const offset = zip.readUInt32LE(at + 42);
    if (zip.readUInt32LE(offset) !== LOCAL_HEADER) throw new Error(`${name}: bad local header`);
    const localNameLength = zip.readUInt16LE(offset + 26);
    const localExtra = zip.subarray(offset + 30 + localNameLength, offset + 30 + localNameLength + zip.readUInt16LE(offset + 28));
    const { padding, rest } = splitLocalExtra(localExtra);
    const local = {
      'local version needed': zip.readUInt16LE(offset + 4),
      'local flags': zip.readUInt16LE(offset + 6),
      'local compression method': zip.readUInt16LE(offset + 8),
      'local time': dosTime(zip.readUInt16LE(offset + 12), zip.readUInt16LE(offset + 10)),
      'local crc': zip.readUInt32LE(offset + 14),
      'local compressed size': zip.readUInt32LE(offset + 18),
      'local size': zip.readUInt32LE(offset + 22),
      'local name': zip.toString('utf8', offset + 30, offset + 30 + localNameLength),
      'local extra field': rest.toString('hex'),
    };
    const dataStart = offset + 30 + localNameLength + localExtra.length;
    const compressed = zip.subarray(dataStart, dataStart + central['compressed size']);
    let dataEnd = dataStart + compressed.length;
    let descriptor = '';
    if (central.flags & 8) {
      const length = zip.readUInt32LE(dataEnd) === DATA_DESCRIPTOR ? 16 : 12;
      descriptor = zip.toString('hex', dataEnd, dataEnd + length);
      dataEnd += length;
    }
    entries.push({
      name,
      fields: { ...central, ...local, 'data descriptor': descriptor },
      padding,
      compressed,
      data: entryData(compressed, central['compression method'], name),
      offset,
      end: dataEnd,
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  const physical = [...entries].sort((a, b) => a.offset - b.offset);
  const gaps = [];
  let position = 0;
  for (const entry of physical) {
    if (entry.offset > position) gaps.push(`${entry.offset - position} bytes before ${entry.name} that belong to no entry`);
    if (entry.offset < position) gaps.push(`${entry.name} overlaps the entry before it`);
    position = Math.max(position, entry.end);
  }
  let signingBlock = 0;
  if (directoryStart > position) {
    const tail = zip.subarray(position, directoryStart);
    const isSigningBlock = tail.length >= 32
      && tail.toString('latin1', tail.length - 16) === SIGNING_BLOCK_MAGIC
      && Number(tail.readBigUInt64LE(0)) === tail.length - 8;
    if (isSigningBlock) signingBlock = tail.length;
    else gaps.push(`${tail.length} bytes before the central directory that are not an APK Signing Block`);
  }
  const directoryEnd = at;
  if (directoryEnd !== end) gaps.push(`${end - directoryEnd} bytes between the central directory and its end record`);
  return {
    entries,
    physicalOrder: physical.map((entry) => entry.name),
    gaps,
    signingBlock,
    comment: zip.toString('hex', end + 22),
  };
}

function nameCounts(names) {
  const counts = new Map();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

function orderDifferences(label, published, rebuilt, shared) {
  const a = published.filter((name) => shared.has(name));
  const b = rebuilt.filter((name) => shared.has(name));
  const differences = [];
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) differences.push(`${a[i]}: ${label} ${i + 1} in the published APK, ${b.indexOf(a[i]) + 1} in the rebuilt one`);
  }
  return differences;
}

export function apkComparison(publishedZip, rebuiltZip) {
  const published = readApk(publishedZip);
  const rebuilt = readApk(rebuiltZip);
  const setAside = [];
  if (published.signingBlock) setAside.push(`APK Signing Block: ${published.signingBlock} bytes in the published APK`);
  if (rebuilt.signingBlock) setAside.push(`APK Signing Block: ${rebuilt.signingBlock} bytes in the rebuilt APK`);
  const compared = (apk, side) => apk.entries.filter((entry) => {
    if (!V1_SIGNATURE_FILE.test(entry.name)) return true;
    setAside.push(`${entry.name}: v1 signature file in the ${side} APK`);
    return false;
  });
  const a = compared(published, 'published');
  const b = compared(rebuilt, 'rebuilt');
  const differences = [
    ...published.gaps.map((gap) => `published APK: ${gap}`),
    ...rebuilt.gaps.map((gap) => `rebuilt APK: ${gap}`),
  ];
  if (published.comment !== rebuilt.comment) differences.push('zip comment: differs');
  const countsA = nameCounts(a.map((entry) => entry.name));
  const countsB = nameCounts(b.map((entry) => entry.name));
  const shared = new Set();
  for (const name of new Set([...countsA.keys(), ...countsB.keys()])) {
    const inA = countsA.get(name) ?? 0;
    const inB = countsB.get(name) ?? 0;
    if (inA > 1) differences.push(`${name}: appears ${inA} times in the published APK`);
    if (inB > 1) differences.push(`${name}: appears ${inB} times in the rebuilt APK`);
    if (!inB) differences.push(`${name}: only in the published APK`);
    else if (!inA) differences.push(`${name}: only in the rebuilt APK`);
    else if (inA === 1 && inB === 1) shared.add(name);
  }
  differences.push(...orderDifferences('entry', a.map((e) => e.name), b.map((e) => e.name), shared));
  const physicalA = published.physicalOrder.filter((name) => !V1_SIGNATURE_FILE.test(name));
  const physicalB = rebuilt.physicalOrder.filter((name) => !V1_SIGNATURE_FILE.test(name));
  differences.push(...orderDifferences('file position', physicalA, physicalB, shared));
  const byName = new Map(b.map((entry) => [entry.name, entry]));
  for (const entry of a) {
    if (!shared.has(entry.name)) continue;
    const other = byName.get(entry.name);
    if (!entry.data.equals(other.data)) differences.push(`${entry.name}: content differs`);
    else if (!entry.compressed.equals(other.compressed)) differences.push(`${entry.name}: compressed bytes differ`);
    for (const [field, value] of Object.entries(entry.fields)) {
      const otherValue = other.fields[field];
      if (value === otherValue) continue;
      const show = (v) => (typeof v !== 'number' ? v || 'none' : /crc|flags|attributes|version/.test(field) ? hex(v) : String(v));
      differences.push(`${entry.name}: ${field} ${show(value)} in the published APK, ${show(otherValue)} in the rebuilt one`);
    }
    if (entry.padding !== other.padding) {
      differences.push(`${entry.name}: alignment padding ${entry.padding} bytes in the published APK, ${other.padding} in the rebuilt one`);
    }
  }
  return { differences, setAside };
}

function tarNumber(field) {
  if (field[0] & 0x80) {
    let value = BigInt(field[0] & 0x7f);
    for (const byte of field.subarray(1)) value = (value << 8n) | BigInt(byte);
    return Number(value);
  }
  const text = field.toString('latin1').replace(/\0.*$/s, '').trim();
  return text ? parseInt(text, 8) : 0;
}

const tarText = (field) => field.toString('utf8').replace(/\0.*$/s, '');

function paxRecords(data) {
  const records = {};
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space < 0) break;
    const length = parseInt(data.toString('latin1', at, space), 10);
    if (!(length > 0)) break;
    const record = data.toString('utf8', space + 1, at + length - 1);
    const equals = record.indexOf('=');
    records[record.slice(0, equals)] = record.slice(equals + 1);
    at += length;
  }
  return records;
}

export function tarMembers(tar) {
  const members = [];
  let longName = null;
  let longLink = null;
  let pax = {};
  let globalPax = {};
  let at = 0;
  while (at + 512 <= tar.length) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = tarNumber(header.subarray(124, 136));
    const type = String.fromCharCode(header[156] || 0x30);
    const data = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = tarText(data); continue; }
    if (type === 'K') { longLink = tarText(data); continue; }
    if (type === 'x') { pax = paxRecords(data); continue; }
    if (type === 'g') { globalPax = { ...globalPax, ...paxRecords(data) }; continue; }
    const prefix = tarText(header.subarray(345, 500));
    const plainName = tarText(header.subarray(0, 100));
    const records = { ...globalPax, ...pax };
    members.push({
      name: records.path ?? longName ?? (prefix ? `${prefix}/${plainName}` : plainName),
      fields: {
        type,
        mode: hex(tarNumber(header.subarray(100, 108))),
        uid: records.uid ?? String(tarNumber(header.subarray(108, 116))),
        gid: records.gid ?? String(tarNumber(header.subarray(116, 124))),
        mtime: records.mtime ?? String(tarNumber(header.subarray(136, 148))),
        uname: records.uname ?? tarText(header.subarray(265, 297)),
        gname: records.gname ?? tarText(header.subarray(297, 329)),
        link: records.linkpath ?? longLink ?? tarText(header.subarray(157, 257)),
        format: tarText(header.subarray(257, 265)),
        'pax records': JSON.stringify(pax),
        size: String(size),
        sha256: sha256(data),
      },
    });
    longName = null;
    longLink = null;
    pax = {};
  }
  return members;
}

function gzipHeader(gz) {
  const flags = gz[3];
  let at = 10;
  if (flags & 4) at += 2 + gz.readUInt16LE(at);
  if (flags & 8) at = gz.indexOf(0, at) + 1;
  if (flags & 16) at = gz.indexOf(0, at) + 1;
  if (flags & 2) at += 2;
  return gz.subarray(0, at);
}

export function tarGzDifferences(publishedGz, rebuiltGz) {
  const a = tarMembers(gunzipSync(publishedGz));
  const b = tarMembers(gunzipSync(rebuiltGz));
  const differences = [];
  const countsA = nameCounts(a.map((m) => m.name));
  const countsB = nameCounts(b.map((m) => m.name));
  const shared = new Set();
  for (const name of new Set([...countsA.keys(), ...countsB.keys()])) {
    const inA = countsA.get(name) ?? 0;
    const inB = countsB.get(name) ?? 0;
    if (inA > 1) differences.push(`${name}: appears ${inA} times in the published archive`);
    if (inB > 1) differences.push(`${name}: appears ${inB} times in the rebuilt archive`);
    if (!inB) differences.push(`${name}: only in the published archive`);
    else if (!inA) differences.push(`${name}: only in the rebuilt archive`);
    else if (inA === 1 && inB === 1) shared.add(name);
  }
  const orderA = a.map((m) => m.name).filter((name) => shared.has(name));
  const orderB = b.map((m) => m.name).filter((name) => shared.has(name));
  orderA.forEach((name, i) => {
    if (orderB[i] !== name) differences.push(`${name}: member ${i + 1} in the published archive, ${orderB.indexOf(name) + 1} in the rebuilt one`);
  });
  const byName = new Map(b.map((m) => [m.name, m]));
  for (const member of a) {
    if (!shared.has(member.name)) continue;
    const other = byName.get(member.name);
    for (const [field, value] of Object.entries(member.fields)) {
      if (value === other.fields[field]) continue;
      if (field === 'sha256') differences.push(`${member.name}: content differs`);
      else differences.push(`${member.name}: ${field} ${value || 'none'} in the published archive, ${other.fields[field] || 'none'} in the rebuilt one`);
    }
  }
  if (!differences.length) {
    if (!gzipHeader(publishedGz).equals(gzipHeader(rebuiltGz))) differences.push('gzip header differs');
    else differences.push('same members; the tar or gzip bytes around them differ');
  }
  return differences;
}

const isApk = (name) => name.toLowerCase().endsWith('.apk');
const isTarGz = (name) => /\.(tar\.gz|tgz)$/i.test(name);

function fileComparison(label, publishedBytes, rebuiltBytes) {
  const prefix = (lines) => lines.map((line) => `${label}!/${line}`);
  if (isApk(label)) {
    try {
      const { differences, setAside } = apkComparison(publishedBytes, rebuiltBytes);
      return { differences: prefix(differences), setAside: prefix(setAside) };
    } catch (error) {
      return { differences: [`${label}: not a readable APK (${error.message})`], setAside: [] };
    }
  }
  if (sha256(publishedBytes) === sha256(rebuiltBytes)) return { differences: [], setAside: [] };
  const differences = [`${label}: SHA-256 differs`];
  if (isTarGz(label)) {
    try {
      differences.push(...prefix(tarGzDifferences(publishedBytes, rebuiltBytes)));
    } catch (error) {
      differences.push(`${label}: not a readable .tar.gz (${error.message})`);
    }
  }
  return { differences, setAside: [] };
}

function listFiles(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(full, base);
    return entry.isFile() ? [path.relative(base, full).split(path.sep).join('/')] : [];
  }).sort();
}

function kind(target) {
  if (!fs.existsSync(target)) throw new UsageError(`${target}: no such file or directory`);
  return fs.statSync(target).isDirectory() ? 'directory' : 'file';
}

export function releaseComparison(published, rebuilt) {
  const kinds = [kind(published), kind(rebuilt)];
  if (kinds[0] !== kinds[1]) throw new UsageError(`${published} is a ${kinds[0]} and ${rebuilt} a ${kinds[1]}`);
  if (kinds[0] === 'file') {
    return fileComparison(path.basename(published), fs.readFileSync(published), fs.readFileSync(rebuilt));
  }
  const differences = [];
  const setAside = [];
  const filesA = new Set(listFiles(published));
  const filesB = new Set(listFiles(rebuilt));
  for (const file of [...new Set([...filesA, ...filesB])].sort()) {
    const where = !filesB.has(file) ? 'published' : !filesA.has(file) ? 'rebuilt' : 'published and rebuilt';
    if (RELEASE_SIGNING_FILE.test(file)) {
      setAside.push(`${file}: release signing file in the ${where} files`);
      continue;
    }
    if (where !== 'published and rebuilt') {
      differences.push(`${file}: only in the ${where} files`);
      continue;
    }
    const result = fileComparison(file, fs.readFileSync(path.join(published, file)), fs.readFileSync(path.join(rebuilt, file)));
    differences.push(...result.differences);
    setAside.push(...result.setAside);
  }
  return { differences, setAside };
}

export function releaseDifferences(published, rebuilt) {
  return releaseComparison(published, rebuilt).differences;
}

export function main(args, out = console.log, err = console.error) {
  if (args.length !== 2) {
    err('usage: compare-release.mjs <published> <rebuilt>');
    return 2;
  }
  let result;
  try {
    result = releaseComparison(args[0], args[1]);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err(error.message);
    return 2;
  }
  for (const line of result.setAside) out(`set aside: ${line}`);
  for (const line of result.differences) out(line);
  out(result.differences.length ? `${result.differences.length} differences` : 'match');
  return result.differences.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main(process.argv.slice(2)));
}
