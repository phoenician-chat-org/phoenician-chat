import crypto from 'node:crypto';
import fs from 'node:fs';
import { pointerCommentOf } from '../../src/updates/pointer.js';
import {
  RELEASE_SIGNATURE_CONTEXT, RELEASE_SIGNATURE_SUFFIX, formatReleaseSignature, parseReleaseKeys, releaseSignatureMessage,
} from '../../lib/phoenician-core/js/lib/releaseSignature.js';
import { slh_dsa_sha2_128s } from '../../lib/phoenician-core/js/lib/vendor/noblesig.js';

export const APP = 'phoenician-chat-app';
export const POINTERS = Object.freeze({
  release: `https://phoenician.chat/downloads/${APP}/latest.json`,
  rc: `https://phoenician.chat/downloads/rc/${APP}/latest.json`,
});

const CORE_RELEASE_FIXTURES = new URL('../../lib/phoenician-core/test/fixtures/release-signature/', import.meta.url);
const RELEASE_SIGNATURE_CACHE = new URL('../fixtures/updates/slhsig/', import.meta.url);
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SLH_DSA_SECRET_KEY_BYTES = 64;
const WRITE_FIXTURES_ENV = 'WRITE_RELEASE_SIGNATURE_FIXTURES';

export const RELEASE_KEYS = fs.readFileSync(new URL('test-only-slh-dsa.pub', CORE_RELEASE_FIXTURES), 'utf8');
const [testReleaseKey] = parseReleaseKeys(RELEASE_KEYS);

function testReleaseSecretKey() {
  const pem = fs.readFileSync(new URL('test-only-slh-dsa.key', CORE_RELEASE_FIXTURES), 'utf8');
  const secretKey = Buffer.from(pem.replace(/-----[A-Z ]+-----|\s/g, ''), 'base64').subarray(-SLH_DSA_SECRET_KEY_BYTES);
  if (!secretKey.subarray(SLH_DSA_SECRET_KEY_BYTES / 2).equals(Buffer.from(testReleaseKey.publicKey))) {
    throw new Error('the test-only SLH-DSA key does not match test-only-slh-dsa.pub');
  }
  return new Uint8Array(secretKey);
}

export function releaseSign(file, minisig) {
  const message = releaseSignatureMessage(file, minisig);
  const cached = new URL(`${crypto.createHash('sha256').update(message).digest('hex')}${RELEASE_SIGNATURE_SUFFIX}`, RELEASE_SIGNATURE_CACHE);
  if (fs.existsSync(cached)) return fs.readFileSync(cached);
  if (process.env[WRITE_FIXTURES_ENV] !== '1') {
    throw new Error(`releaseSign: no SLH-DSA fixture ${cached.pathname.split('/').pop()} for these release file bytes; `
      + `rerun the test with ${WRITE_FIXTURES_ENV}=1 (releaseSign in test/updates/release-server.mjs signs and writes it, about 11 s each) `
      + 'and commit test/fixtures/updates/slhsig/');
  }
  const signature = slh_dsa_sha2_128s.sign(message, testReleaseSecretKey(), { context: Buffer.from(RELEASE_SIGNATURE_CONTEXT) });
  const text = Buffer.from(formatReleaseSignature(testReleaseKey.keyId, signature));
  fs.mkdirSync(RELEASE_SIGNATURE_CACHE, { recursive: true });
  fs.writeFileSync(cached, text);
  return text;
}

export function throwawayMinisignKey(seed = 'release') {
  const secret = crypto.createHash('sha512').update(`test minisign key ${seed}`).digest();
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, secret.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  const publicKey = crypto.createPublicKey(privateKey);
  const keyId = secret.subarray(32, 40);
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const publicText = `untrusted comment: throwaway test key\n${Buffer.concat([Buffer.from('Ed'), keyId, raw]).toString('base64')}\n`;
  const sign = (message, trusted) => {
    const signature = crypto.sign(null, crypto.createHash('blake2b512').update(message).digest(), privateKey);
    const global = crypto.sign(null, Buffer.concat([signature, Buffer.from(trusted, 'utf8')]), privateKey);
    return Buffer.from([
      'untrusted comment: throwaway test signature',
      Buffer.concat([Buffer.from('ED'), keyId, signature]).toString('base64'),
      `trusted comment: ${trusted}`,
      global.toString('base64'),
      '',
    ].join('\n'));
  };
  return { publicText, sign };
}

export function releaseFiles(key, {
  channel = 'release', version = '0.5.0', candidate = 2, seq = 1000, published = '2026-11-27T00:00:00.000Z',
  appImage = Buffer.from('new appimage bytes'), apk = Buffer.from('new apk bytes'), versionCode = 50002,
  sumsComment, badSumsSignature = false,
} = {}) {
  const tag = channel === 'rc' ? `v${version}-rc.${candidate}` : `v${version}`;
  const linuxName = `Phoenician-${version}-x86_64.AppImage`;
  const androidName = `phoenician-chat-app-${version}.apk`;
  const doc = {
    v: 1, app: APP, channel, tag, version, candidate, seq, published,
    linux: { name: linuxName, size: appImage.length },
    android: { name: androidName, size: apk.length, versionCode },
  };
  const pointer = Buffer.from(JSON.stringify(doc));
  const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  const sums = Buffer.from(`${hash(appImage)}  ${linuxName}\n${hash(apk)}  ${androidName}\n`);
  const base = channel === 'rc'
    ? `https://phoenician.chat/downloads/rc/${APP}/${tag}/`
    : `https://phoenician.chat/downloads/${APP}/v${version}/`;
  const sumsSignature = key.sign(badSumsSignature ? Buffer.from('other sums') : sums, sumsComment ?? `${APP} ${tag}`);
  const pointerSignature = key.sign(pointer, pointerCommentOf(doc));
  return new Map([
    [POINTERS[channel], pointer],
    [`${POINTERS[channel]}.minisig`, pointerSignature],
    [`${POINTERS[channel]}${RELEASE_SIGNATURE_SUFFIX}`, releaseSign(pointer, pointerSignature)],
    [`${base}SHA256SUMS`, sums],
    [`${base}SHA256SUMS.minisig`, sumsSignature],
    [`${base}SHA256SUMS${RELEASE_SIGNATURE_SUFFIX}`, releaseSign(sums, sumsSignature)],
    [`${base}${linuxName}`, appImage],
    [`${base}${androidName}`, apk],
  ]);
}

export function fakeReleaseServer() {
  let files = new Map();
  let held = null;
  const log = [];
  const fetch = async (url, { route, maxBytes, signal }) => {
    log.push({ url, route, maxBytes });
    if (held) await held.promise;
    if (signal?.aborted) return null;
    const body = files.get(url);
    return body && body.length <= maxBytes ? Buffer.from(body) : null;
  };
  return {
    fetch,
    log,
    serve(...maps) { files = new Map(maps.flatMap((m) => [...m])); },
    replace(url, body) { files.set(url, body); },
    hold() {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      held = { promise, release };
    },
    release() {
      held?.release();
      held = null;
    },
  };
}

export function manualTimers() {
  const pending = [];
  const delays = [];
  const later = (fn, ms) => {
    const entry = { fn, ms, cancelled: false };
    delays.push(ms);
    pending.push(entry);
    return () => { entry.cancelled = true; };
  };
  return {
    later,
    delays,
    live: () => pending.filter((e) => !e.cancelled).length,
    async fire() {
      const entry = pending.find((e) => !e.cancelled && !e.fired);
      if (!entry) return false;
      entry.fired = true;
      entry.cancelled = true;
      await entry.fn();
      return true;
    },
  };
}

export function updatesFor(platform, key = throwawayMinisignKey(), extra = {}) {
  return {
    release: POINTERS.release,
    rc: POINTERS.rc,
    publicKey: key.publicText,
    releaseKeys: RELEASE_KEYS,
    platform,
    ...(platform === 'linux' ? { appVersion: '0.4.1', candidate: 3 } : { versionCode: 40103 }),
    ...extra,
  };
}
