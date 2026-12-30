import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchCapped } from './fetch.js';
import { parsePublicKey, verifyMinisign } from './minisign.js';
import {
  MAX_SMALL_BYTES, POINTER_FILE, artifactSha256, newerThan, parsePointer, releaseBase,
} from './pointer.js';
import { raiseSeqFloor, readSeqFloor, readUpdateSettings } from '../session/updateSettings.js';
import {
  RELEASE_SIGNATURE_SUFFIX, parseReleaseKeys, verifyReleaseSignature,
} from '../../lib/phoenician-core/js/lib/releaseSignature.js';

export const UPDATE_DIR = 'update';
export const UPDATE_PLATFORMS = Object.freeze(['linux', 'android']);
export const FIRST_CHECK_MS = 60_000;
export const FIRST_CHECK_SPREAD_MS = 14 * 60_000;
export const CHECK_EVERY_MS = 12 * 60 * 60_000;
export const CHECK_SPREAD_MS = 2 * 60 * 60_000;
export const SMALL_FETCH_TIMEOUT_MS = 60_000;
export const ARTIFACT_FETCH_TIMEOUT_MS = 30 * 60_000;
export const ARTIFACT_IDLE_MS = 60_000;
export const UPDATE_PROGRESS_EVENT = 'updateProgress';
export const SUMS_FILE = 'SHA256SUMS';
export const SIGNATURE_SUFFIX = '.minisig';

const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

function pointerApp(url, prefix, what) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError(`updates.${what} is not a URL`);
  }
  const match = new RegExp(`^${prefix}([a-z0-9][a-z0-9-]*)/${POINTER_FILE.replace('.', '\\.')}$`).exec(parsed.pathname);
  if (parsed.protocol !== 'https:' || parsed.search || parsed.hash || parsed.username || parsed.password || !match) {
    throw new TypeError(`updates.${what} is an https URL ending in ${prefix}<app>/${POINTER_FILE}`);
  }
  return match[1];
}

const laterByTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  handle.unref?.();
  return () => clearTimeout(handle);
};

export function checkUpdatesConfig(updates) {
  if (updates === null || typeof updates !== 'object') throw new TypeError('updates is null or an object');
  const app = pointerApp(updates.release, '/downloads/', 'release');
  if (pointerApp(updates.rc, '/downloads/rc/', 'rc') !== app) throw new TypeError('updates.release and updates.rc name one app');
  let publicKey;
  try {
    publicKey = parsePublicKey(updates.publicKey);
  } catch {
    throw new TypeError('updates.publicKey is a minisign public key');
  }
  let releaseKeys;
  try {
    releaseKeys = Object.freeze(parseReleaseKeys(updates.releaseKeys).map((key) => Object.freeze(key)));
  } catch {
    throw new TypeError('updates.releaseKeys is the text of release-slh-dsa.pub');
  }
  if (!UPDATE_PLATFORMS.includes(updates.platform)) throw new TypeError(`updates.platform is one of ${UPDATE_PLATFORMS.join(', ')}`);
  let installed;
  if (updates.platform === 'linux') {
    const candidate = updates.candidate ?? 0;
    if (typeof updates.appVersion !== 'string' || !VERSION.test(updates.appVersion)) throw new TypeError('updates.appVersion is x.y.z');
    if (!Number.isSafeInteger(candidate) || candidate < 0 || candidate > 99) throw new TypeError('updates.candidate is 0 to 99');
    installed = Object.freeze({ version: updates.appVersion, candidate });
  } else {
    if (!Number.isSafeInteger(updates.versionCode) || updates.versionCode < 1) throw new TypeError('updates.versionCode is a positive integer');
    installed = Object.freeze({ versionCode: updates.versionCode });
  }
  for (const name of ['random', 'fetch', 'later']) {
    if (updates[name] !== undefined && typeof updates[name] !== 'function') throw new TypeError(`updates.${name} is a function`);
  }
  return Object.freeze({
    app,
    pointers: Object.freeze({ release: updates.release, rc: updates.rc }),
    publicKey,
    releaseKeys,
    platform: updates.platform,
    installed,
    appImage: typeof updates.appImage === 'string' ? updates.appImage : null,
    random: updates.random ?? Math.random,
    fetch: updates.fetch ?? fetchCapped,
    later: updates.later ?? laterByTimer,
  });
}

export function installedVersion(config) {
  if (config.platform === 'linux') return config.installed.version;
  const release = Math.floor(config.installed.versionCode / 100);
  return `${Math.floor(release / 10000)}.${Math.floor(release / 100) % 100}.${release % 100}`;
}

export const UPDATE_INSTALL_MODES = Object.freeze(['swap', 'link', 'lock']);

export function installModeOf(config) {
  if (config.platform === 'android') return 'lock';
  return config.appImage === null ? 'link' : 'swap';
}

const sha256Hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

export function createUpdateChecker({ dataDir, config, routeOf, send }) {
  const updateDir = path.join(dataDir, UPDATE_DIR);
  const cleared = fs.rm(updateDir, { recursive: true, force: true }).catch(() => {});
  const highestSeq = { release: 0, rc: 0 };
  const persistedSeq = { release: 0, rc: 0 };
  const floorRead = readSeqFloor(dataDir).then((floor) => {
    for (const channel of Object.keys(highestSeq)) {
      highestSeq[channel] = Math.max(highestSeq[channel], floor[channel]);
      persistedSeq[channel] = floor[channel];
    }
  });
  const artifactOf = (doc) => (config.platform === 'linux' ? doc.linux : doc.android);
  let generation = 0;
  let cancelTimer = null;
  let controller = null;
  let offer = null;
  let newestSeen = null;
  let newestPublished = null;
  let verifiedPointers = 0;
  let ready = null;
  let downloading = null;

  function newer(doc, than) {
    const installed = config.platform === 'linux'
      ? { version: than.version, candidate: than.candidate }
      : { versionCode: than.android.versionCode };
    return newerThan(doc, installed, config.platform);
  }

  function signed(message, signature, releaseSignature) {
    if (!message || !signature || !releaseSignature) return null;
    let trustedComment;
    try {
      trustedComment = verifyMinisign(message, signature.toString('utf8'), config.publicKey).trustedComment;
    } catch {
      return null;
    }
    const bothSigned = verifyReleaseSignature({
      file: message, minisig: signature, signature: releaseSignature, keys: config.releaseKeys,
    });
    return bothSigned ? trustedComment : null;
  }

  async function checkChannel(channel, route, signal, ran) {
    const get = (url, maxBytes) => config.fetch(url, {
      route, maxBytes, timeoutMs: SMALL_FETCH_TIMEOUT_MS, signal,
    });
    await floorRead;
    const pointerUrl = config.pointers[channel];
    const pointer = await get(pointerUrl, MAX_SMALL_BYTES);
    const pointerSignature = pointer && await get(`${pointerUrl}${SIGNATURE_SUFFIX}`, MAX_SMALL_BYTES);
    const pointerReleaseSignature = pointerSignature && await get(`${pointerUrl}${RELEASE_SIGNATURE_SUFFIX}`, MAX_SMALL_BYTES);
    const pointerComment = signed(pointer, pointerSignature, pointerReleaseSignature);
    if (pointerComment === null || ran !== generation) return null;
    let doc;
    try {
      doc = parsePointer(pointer, pointerComment, { app: config.app, channel });
    } catch {
      return null;
    }
    verifiedPointers += 1;
    if (doc.seq < highestSeq[channel]) return null;
    highestSeq[channel] = doc.seq;
    if (doc.seq > persistedSeq[channel]) {
      const floor = await raiseSeqFloor(dataDir, channel, doc.seq).catch(() => null);
      if (floor !== null) persistedSeq[channel] = Math.max(persistedSeq[channel], floor[channel]);
      if (ran !== generation) return null;
    }
    const published = new Date(doc.published).toISOString();
    if (newestPublished === null || published > newestPublished) {
      newestPublished = published;
      newestSeen = doc.version;
    }
    if (!newerThan(doc, config.installed, config.platform)) return null;
    const base = releaseBase(pointerUrl, doc);
    const sums = await get(`${base}${SUMS_FILE}`, MAX_SMALL_BYTES);
    const sumsSignature = sums && await get(`${base}${SUMS_FILE}${SIGNATURE_SUFFIX}`, MAX_SMALL_BYTES);
    const sumsReleaseSignature = sumsSignature && await get(`${base}${SUMS_FILE}${RELEASE_SIGNATURE_SUFFIX}`, MAX_SMALL_BYTES);
    const sumsComment = signed(sums, sumsSignature, sumsReleaseSignature);
    if (sumsComment === null || ran !== generation) return null;
    const artifact = artifactOf(doc);
    try {
      const sha256 = artifactSha256(sums.toString('utf8'), sumsComment, doc, artifact.name);
      return Object.freeze({
        doc, sha256, name: artifact.name, size: artifact.size, url: `${base}${artifact.name}`,
      });
    } catch {
      return null;
    }
  }

  async function check(channels, ran) {
    if (ran !== generation) return false;
    const route = routeOf();
    if (route === null) return false;
    let best = null;
    const verifiedBefore = verifiedPointers;
    for (const channel of channels) {
      const found = await checkChannel(channel, route, controller.signal, ran).catch(() => null);
      if (ran !== generation) return false;
      if (found && (best === null || newer(found.doc, best.doc))) best = found;
    }
    const reached = verifiedPointers > verifiedBefore;
    if (best === null || (offer !== null && !newer(best.doc, offer.doc))) return reached;
    offer = best;
    send({ type: 'update', version: best.doc.version, published: new Date(best.doc.published).toISOString() });
    return reached;
  }

  function schedule(channels, ms, ran) {
    cancelTimer = config.later(async () => {
      cancelTimer = null;
      await check(channels, ran).catch(() => {});
      if (ran === generation) schedule(channels, CHECK_EVERY_MS + config.random() * CHECK_SPREAD_MS, ran);
    }, ms);
  }

  function stop() {
    generation += 1;
    cancelTimer?.();
    cancelTimer = null;
    controller?.abort();
    controller = null;
  }

  async function start() {
    stop();
    const ran = generation;
    controller = new AbortController();
    const settings = await readUpdateSettings(dataDir);
    if (ran !== generation || !settings.on) return;
    const channels = settings.testBuilds ? ['release', 'rc'] : ['release'];
    schedule(channels, FIRST_CHECK_MS + config.random() * FIRST_CHECK_SPREAD_MS, ran);
  }

  async function stage(target, bytes) {
    await fs.rm(updateDir, { recursive: true, force: true });
    await fs.mkdir(updateDir, { recursive: true, mode: 0o700 });
    const file = path.join(updateDir, target.name);
    const tmpPath = path.join(updateDir, `.tmp-${crypto.randomBytes(8).toString('hex')}`);
    try {
      const fh = await fs.open(tmpPath, 'wx', 0o600);
      try {
        await fh.writeFile(bytes);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fs.rename(tmpPath, file);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
    return file;
  }

  async function checkNow() {
    if (controller === null) throw new Error('locked');
    if (routeOf() === null) throw new Error('Not connected: the check needs the network.');
    if (!await check(['release'], generation)) throw new Error('Could not reach the update server.');
    return view();
  }

  function view() {
    return {
      install: installModeOf(config),
      page: new URL(config.pointers.release).origin,
      current: installedVersion(config),
      offer: offer === null ? null : { version: offer.doc.version, published: new Date(offer.doc.published).toISOString() },
      newestSeen,
      ready: ready === null ? null : { ...ready },
    };
  }

  function download() {
    if (offer === null || controller === null) throw new Error('No update to download.');
    if (downloading) return downloading;
    const target = offer;
    const ran = generation;
    const route = routeOf();
    if (route === null) throw new Error('No route for the download.');
    const { signal } = controller;
    let shown = -1;
    const onProgress = (received) => {
      const percent = Math.floor((received * 100) / target.size);
      if (percent === shown || ran !== generation) return;
      shown = percent;
      send({ type: UPDATE_PROGRESS_EVENT, percent });
    };
    downloading = (async () => {
      await cleared;
      const bytes = await config.fetch(target.url, {
        route, maxBytes: target.size, timeoutMs: ARTIFACT_FETCH_TIMEOUT_MS, idleMs: ARTIFACT_IDLE_MS, signal, onProgress,
      });
      if (!bytes || ran !== generation) throw new Error('The download failed.');
      const sha256 = sha256Hex(bytes);
      if (bytes.length !== target.size || sha256 !== target.sha256) throw new Error('The download does not match its signed hash.');
      ready = null;
      const file = await stage(target, bytes);
      ready = Object.freeze({
        path: file, sha256, size: bytes.length, versionCode: config.platform === 'android' ? target.doc.android.versionCode : null,
      });
      return { ...ready };
    })().finally(() => { downloading = null; });
    return downloading;
  }

  return {
    start,
    stop,
    download,
    checkNow,
    cleared,
    view,
  };
}
