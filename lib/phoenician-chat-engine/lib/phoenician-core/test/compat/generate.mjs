import nodeCrypto, { createECDH, createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const USAGE = 'Usage: node test/compat/generate.mjs <core dir> <release> <commit> <out dir>';
const SEED = 'TEST ONLY';
const WRITTEN_AT = Date.UTC(2026, 11, 22, 18, 0, 0);
const LIFETIMES = [0, 3_600, 86_400, 604_800];
const REPLAY_WINDOW_SECONDS = 7 * 86_400;
const PART_MAX_CHARS = 1_000;
const PASSPHRASES = { normal: 'test only normal', duress: 'test only duress', backup: 'test only backup' };
const TEST_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const P384_SCALAR_BYTES = 48;

const base64 = (bytes) => Buffer.from(bytes).toString('base64');
const base64Url = (bytes) => Buffer.from(bytes).toString('base64url');
const copyOf = (value) => JSON.parse(JSON.stringify(value));

function seededBytes(seed) {
  let block = 0;
  return (length) => {
    const blocks = [];
    for (let made = 0; made < length; made += 64) {
      blocks.push(createHash('sha512').update(`${seed}/${block}`).digest());
      block += 1;
    }
    return Buffer.concat(blocks).subarray(0, length);
  };
}

function uuidFrom(random) {
  const bytes = random(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

async function p384KeyPairFrom(random, extractable, usages) {
  const scalar = random(P384_SCALAR_BYTES);
  scalar[0] &= 0x7f;
  const ecdh = createECDH('secp384r1');
  ecdh.setPrivateKey(scalar);
  const point = ecdh.getPublicKey();
  const algorithm = { name: 'ECDH', namedCurve: 'P-384' };
  const publicJwk = {
    kty: 'EC', crv: 'P-384', x: base64Url(point.subarray(1, 1 + P384_SCALAR_BYTES)), y: base64Url(point.subarray(1 + P384_SCALAR_BYTES)),
  };
  return {
    publicKey: await crypto.subtle.importKey('jwk', publicJwk, algorithm, true, []),
    privateKey: await crypto.subtle.importKey('jwk', { ...publicJwk, d: base64Url(scalar) }, algorithm, extractable, usages),
  };
}

function replaceRandomnessAndClock(random) {
  crypto.getRandomValues = (array) => {
    new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(random(array.byteLength));
    return array;
  };
  crypto.randomUUID = () => uuidFrom(random);
  crypto.subtle.generateKey = async (algorithm, extractable, usages) => {
    if (algorithm.name !== 'ECDH' || algorithm.namedCurve !== 'P-384') {
      throw new Error(`no fixed key generation for ${JSON.stringify(algorithm)}`);
    }
    return p384KeyPairFrom(random, extractable, usages);
  };
  nodeCrypto.randomBytes = (length) => random(length);
  nodeCrypto.randomUUID = () => uuidFrom(random);
  syncBuiltinESMExports();
  Math.random = () => random(4).readUInt32BE() / 2 ** 32;
  Date.now = () => WRITTEN_AT;
}

async function loadCore(coreDir) {
  const load = (file) => import(pathToFileURL(path.resolve(coreDir, file)).href);
  const [contact, message, envelope, exchange, parts, seal, vault, profiles] = await Promise.all([
    'js/core/contact.js', 'js/core/message.js', 'js/lib/envelope.js', 'js/lib/keyExchange.js', 'js/lib/parts.js',
    'js/lib/seal.js', 'js/lib/vault.js', 'node/profiles.js',
  ].map(load));
  return { contact, message, envelope, exchange, parts, seal, vault, profiles };
}

async function takeHandshake(core, contact, text, options = {}) {
  const { patch } = await core.contact.applyHandshakePayload(contact, text, { now: WRITTEN_AT, ...options });
  return { ...contact, ...patch };
}

async function nextHandshakeFrom(core, peer) {
  const { offer, ciphertext } = await core.contact.shareHandshakeRecords(peer);
  const records = [offer, ciphertext].filter(Boolean);
  const parts = [];
  for (const record of records) parts.push(...await core.parts.splitHandshakeRecord(record, PART_MAX_CHARS));
  return { text: await core.contact.shareHandshakePayload(peer), qr: records.map(core.exchange.encodeQrText), parts };
}

async function finishedAndHalfFinishedPair(core, name, peerName) {
  const isNew = await core.contact.createContactRecord(name, WRITTEN_AT);
  const peerIsNew = await core.contact.createContactRecord(peerName, WRITTEN_AT);
  const offered = await takeHandshake(core, peerIsNew, await core.contact.shareHandshakePayload(isNew));
  const nextForNew = await nextHandshakeFrom(core, offered);
  const complete = await takeHandshake(core, isNew, nextForNew.text);
  const nextForOffered = await nextHandshakeFrom(core, complete);
  const peerComplete = await takeHandshake(core, offered, nextForOffered.text);
  return { isNew, nextForNew, offered, nextForOffered, complete, peerComplete };
}

async function awaitingOfferContact(core) {
  const contact = await core.contact.createContactRecord('Awaiting offer', WRITTEN_AT);
  const peer = await takeHandshake(
    core,
    await core.contact.createContactRecord('Peer', WRITTEN_AT),
    await core.contact.shareHandshakePayload(contact),
  );
  const { ciphertext } = await core.contact.shareHandshakeTexts(peer);
  return { record: await takeHandshake(core, contact, ciphertext), next: await nextHandshakeFrom(core, peer) };
}

async function keyChangePair(core) {
  const { complete, peerComplete } = await finishedAndHalfFinishedPair(core, 'Started over', 'Key changed');
  const startedOver = { ...complete, ...await core.contact.regenerateContactIdentity(complete) };
  const keyChanged = await takeHandshake(
    core, { ...peerComplete, verified: true }, await core.contact.shareHandshakePayload(startedOver), { acceptKeyChange: true },
  );
  const nextForStartedOver = await nextHandshakeFrom(core, keyChanged);
  const peerOfKeyChanged = await takeHandshake(core, startedOver, nextForStartedOver.text);
  return {
    startedOver: { record: startedOver, next: nextForStartedOver },
    keyChanged: { record: keyChanged, next: await nextHandshakeFrom(core, peerOfKeyChanged) },
  };
}

async function messagesFrom(core, contact) {
  const messages = [];
  for (const lifetime of LIFETIMES) {
    const text = `${contact.name}, lifetime ${lifetime}`;
    const { wire } = await core.message.encodeMessageWire({ contact, message: text, now: WRITTEN_AT, lifetime });
    const { glyphs } = await core.message.encodeMessage({ contact, message: text, now: WRITTEN_AT, lifetime });
    messages.push({ lifetime, text, wire: base64(wire), glyphs });
  }
  return messages;
}

async function sealedItems(core) {
  const { seal, vault } = core;
  const identity = await seal.createSealIdentity();
  const offer = seal.parseSealRecipient(await seal.sealIdentityOffer(identity));
  const secret = 'TEST ONLY secret';
  const command = ['node', 'x.js'];
  const record = await seal.sealSecret({ offer, secret: Buffer.from(secret), label: 'TEST', purpose: command });
  const viewer = ['viewer', '{IMAGE}'];
  const card = seal.encodeDeviceCard({ offer, label: 'IMAGE', purpose: viewer });
  const file = await vault.sealVaultFileFor({ card, mime: 'image/png', bytes: new Uint8Array(TEST_PNG) });
  return {
    identity,
    seal: { text: seal.encodeSealText(record), label: 'TEST', command, secret },
    deviceFile: { card, label: 'IMAGE', command: viewer, mime: 'image/png', plain: base64(TEST_PNG), file: base64(file) },
  };
}

function filesUnder(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => [path.relative(dir, file).replaceAll('\\', '/'), fs.readFileSync(file, 'utf8')])
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

async function storedItems(core, contacts, seenWire) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-compat-'));
  try {
    const { store } = await core.profiles.createProfile(dir, {
      normalPin: Buffer.from(PASSPHRASES.normal), duressPin: Buffer.from(PASSPHRASES.duress), name: 'Test profile',
    });
    for (const { record } of Object.values(contacts)) await store.addContact(copyOf(record));
    const { seen } = contacts;
    const nowSeconds = WRITTEN_AT / 1000;
    await store.checkAndRecordReplay(seen.record.id, await core.envelope.messageCacheKey(seenWire), REPLAY_WINDOW_SECONDS, nowSeconds);
    seen.record = await store.getContact(seen.record.id);
    const file = await core.vault.sealVaultFile({
      historyKey: await store.getHistoryKey(), mime: 'image/png', bytes: new Uint8Array(TEST_PNG),
    });
    return {
      vaultFile: { mime: 'image/png', plain: base64(TEST_PNG), file: base64(file) },
      backup: await store.exportEncryptedBackup(PASSPHRASES.backup, { now: WRITTEN_AT }),
      profileFiles: Object.fromEntries(filesUnder(dir)),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function buildFixture(core, source) {
  const pair = await finishedAndHalfFinishedPair(core, 'New', 'Offered');
  const asContact = (record, name, fields = {}) => ({ ...copyOf(record), id: core.contact.newContactId(), name, ...fields });
  const complete = asContact(pair.complete, 'Complete');
  const verified = asContact(pair.peerComplete, 'Verified', { verified: true });
  const seen = asContact(pair.peerComplete, 'Seen');
  const { startedOver, keyChanged } = await keyChangePair(core);
  const contacts = {
    new: { record: pair.isNew, next: pair.nextForNew },
    offered: { record: pair.offered, next: pair.nextForOffered },
    awaitingOffer: await awaitingOfferContact(core),
    complete: { record: complete },
    verified: { record: verified },
    startedOver,
    keyChanged,
    seen: { record: seen },
  };
  const messages = { fromComplete: await messagesFrom(core, complete), fromVerified: await messagesFrom(core, verified) };
  const { profileFiles, ...stored } = await storedItems(core, contacts, Buffer.from(messages.fromComplete[0].wire, 'base64'));
  const contactsWithClock = Object.fromEntries(
    Object.entries(contacts).map(([kind, entry]) => [kind, { now: WRITTEN_AT, state: core.contact.handshakeState(entry.record), ...entry }]),
  );
  const fixture = {
    seed: SEED,
    source,
    now: WRITTEN_AT,
    passphrases: PASSPHRASES,
    safetyNumber: (await core.contact.contactSafetyNumber(complete)).digits,
    contacts: contactsWithClock,
    messages,
    ...await sealedItems(core),
    ...stored,
  };
  return { fixture, profileFiles };
}

function writeAndHash(file, bytes) {
  fs.writeFileSync(file, bytes);
  console.log(createHash('sha256').update(bytes).digest('hex'), bytes.length, path.basename(file));
}

async function generate(coreDir, release, commit, outDir) {
  const { version } = JSON.parse(fs.readFileSync(path.join(coreDir, 'package.json'), 'utf8'));
  if (version !== release) throw new Error(`${coreDir} is version ${version}, not ${release}`);
  replaceRandomnessAndClock(seededBytes(SEED));
  const { fixture, profileFiles } = await buildFixture(await loadCore(coreDir), { release, commit });
  writeAndHash(path.join(outDir, `compat-${release}.json`), Buffer.from(`${JSON.stringify(fixture, null, 1)}\n`));
  writeAndHash(path.join(outDir, `compat-${release}.profile.gz`), gzipSync(JSON.stringify(profileFiles), { level: 9 }));
}

const args = process.argv.slice(2);
if (args.length === 4) await generate(...args);
else console.log(USAGE);
