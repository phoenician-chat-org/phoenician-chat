import { openProfiles, HALVES } from '../src/session/session.js';
import { switchedOn, writeDriverSwitches, TOR_HALF_NETWORKS } from '../src/session/switches.js';
import { checkTorSettings, readTorSettings, writeTorSettings } from '../src/session/torSettings.js';
import { readRememberedHalf, writeRememberedHalf } from '../src/session/halfSetting.js';
import { checkUpdateSettings, readUpdateSettings, writeUpdateSettings } from '../src/session/updateSettings.js';
import { checkUpdatesConfig, createUpdateChecker } from '../src/updates/checker.js';
import { deliveryOf } from './networkMarks.js';
import { torFlagsAt } from './tor.js';
import { TOR_RETRY_BRIDGES } from '../src/tor/bundled.js';
import { buildEngine, startBuiltEngine, RETENTION_MS, ROUTE_POLICIES } from '../src/engine/engine.js';
import {
  readPolicyOverrides, resolvePolicy, settingChoices, settingRows, writePolicyOverrides,
} from '../src/policy/policy.js';
import { imageMaxBytes, largestImageMaxBytes } from '../src/engine/media.js';
import { VAULT_FILE_MAX_BYTES, VAULT_CHUNKED_MEMORY_MAX_BYTES, VAULT_MIME_TYPES } from '../lib/phoenician-core/js/lib/vault.js';
import { concatBytes } from '../lib/phoenician-core/js/lib/bytes.js';
import { CONTAINER_SIZES } from '../lib/phoenician-core/js/lib/container.js';
import { safeText, safeLine } from '../lib/phoenician-core/js/lib/text.js';
import {
  messageWarningText, engineWarningText, groupWarningText, roomUnlockText,
} from '../src/text/warnings.js';
import { RoomUnlockError } from '../src/session/roomProfiles.js';
import { validatePassphraseCredential } from '../lib/phoenician-core/js/lib/strength.js';
import { scoreTypedPassphrase } from '../src/session/strength.js';
import { credentialWords, PROFILE_FILE_UNREADABLE, SCREEN_LOCK_PENDING } from '../src/text/credentials.js';
import { GESTURES } from '../lib/phoenician-core/js/core/reaction.js';

const MAX_PIN_CHARS = 256;
const MAX_TEXT_CHARS = 8192;
const MAX_LINK_CHARS = 4096;
const ID_RE = /^[0-9A-Za-z-]{1,64}$/;
const UNLOCK_FAILURE_DELAY_MS = 1000;
const PROBE_EVERY_MS = 5000;
const START_AFTER_ANSWER_CHANNELS = new Set(['profile:unlock', 'profile:create']);

export const HOST_CAPABILITY_NAMES = Object.freeze(['presence', 'history', 'retention', 'addById', 'invite', 'address', 'images', 'reactions']);

export function hostCapabilities(driver) {
  return Object.freeze(Object.fromEntries(HOST_CAPABILITY_NAMES.map((name) => [name, driver.capabilities[name] === true])));
}

const NO_CAPABILITIES = Object.freeze(Object.fromEntries(HOST_CAPABILITY_NAMES.map((name) => [name, false])));

export function buildCapabilities(running) {
  if (running.length === 0) return NO_CAPABILITIES;
  if (running.length === 1) return hostCapabilities(running[0]);
  return Object.freeze(Object.fromEntries(HOST_CAPABILITY_NAMES.map((name) => [name, running.some((d) => d.capabilities[name] === true)])));
}
export const NO_NETWORK = 'No network is switched on.';
export const TOR_STALL_CHECK_MS = 5_000;
export const DRIVER_START_WAIT_MS = 10_000;
export const TOR_NOT_STARTED = 'The built-in Tor did not start, so nothing connects. Lock and unlock to try again.';
export const STARTING = 'Still connecting. Try again in a moment.';
export const TOR_RESTARTING = 'The built-in Tor is restarting. Try again in a moment.';
export const TOR_EXIT_RESTARTS = 3;
export const TOR_HEALTHY_MS = 10 * 60_000;
export const UNLOCK_STAGES = Object.freeze(['profile', 'tor']);
export const UNLOCK_TOR_SLOW_MS = 15_000;
export const ONE_NETWORK = 'This app has one network.';
export const NETWORKS_SCREEN = 'Networks are chosen in the Networks screen.';

export const CHANNEL_CAPABILITY = Object.freeze({
  'chat:add': 'addById',
  'chat:invite': 'invite',
  'chat:connect': 'invite',
  'chat:address': 'address',
  'chat:react': 'reactions',
  'image:send': 'images',
  'image:fetch': 'images',
  'image:allow-export': 'images',
  'image:export': 'images',
  'image:ask-export': 'images',
  'vault:export': 'images',
  'vault:seal': 'images',
  'vault:open': 'images',
  'vault:list': 'images',
  'vault:keep': 'images',
  'vault:image': 'images',
  'vault:remove': 'images',
  'vault:devices': 'images',
  'vault:device-check': 'images',
  'vault:device-add': 'images',
  'vault:device-remove': 'images',
  'vault:seal-for': 'images',
  'vault:own-devices': 'images',
  'vault:mark-own': 'images',
  'vault:unmark-own': 'images',
  'vault:send-own': 'images',
  'vault:send-choices': 'images',
  'vault:from-devices': 'images',
  'vault:from-devices-accept': 'images',
  'vault:from-devices-discard': 'images',
  'store:list': 'store',
  'store:add': 'store',
  'store:read': 'store',
  'store:remove': 'store',
  'store:seal': 'store',
  'store:card': 'store',
  'store:upgrade-identity': 'store',
  'store:take': 'store',
  'store:quarantine': 'store',
  'store:accept': 'store',
  'store:discard': 'store',
});

export const STORE_READ_MAX_BYTES = 4 * 1024 * 1024;
export const STORE_FILE_MAX_BYTES = VAULT_CHUNKED_MEMORY_MAX_BYTES;
const STORE_TITLE_INPUT_MAX = 1024;
export const CONTAINER_SIZE_CHOICES = Object.freeze(CONTAINER_SIZES.map((bytes) => Object.freeze({ bytes, on: bytes === CONTAINER_SIZES[0] })));
const containerSizeChoices = () => CONTAINER_SIZE_CHOICES.map((choice) => ({ ...choice }));
const STORE_ID_RE = /^[0-9a-f]{32}$/;

function storeId(value) {
  if (typeof value !== 'string' || !STORE_ID_RE.test(value)) throw new InputError('invalid file id');
  return value;
}

function storeBytes(value) {
  if (!(value instanceof Uint8Array) || value.length < 1 || value.length > STORE_FILE_MAX_BYTES) throw new InputError('invalid file');
  return Uint8Array.from(value);
}

function storeRange({ from, to }) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || to - from > STORE_READ_MAX_BYTES) {
    throw new InputError('invalid range');
  }
  return { from, to };
}

const storeEntryView = ({
  id: fileId, mime, bytes, at,
}) => ({
  id: fileId, mime, bytes, at,
});

const SAFETY_DIGITS_MAX = 80;

const deviceName = (value) => {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(value)) throw new InputError('invalid device name');
  return value;
};

export const SEALED_FILE_REFUSALS = Object.freeze({
  EXPIRED: 'expired', WRONG_VAULT: 'other-profile', CORRUPT: 'not-sealed', NEWER_VERSION: 'not-sealed', TOO_LARGE: 'not-sealed',
});

const SEAL_SHAPES = Object.freeze([['contactId', 'historyId'], ['contactId', 'imageId'], ['vaultId']]);
const SEAL_FIELDS = Object.freeze(['contactId', 'historyId', 'imageId', 'vaultId']);

export function sealShape(arg) {
  if (arg === null || typeof arg !== 'object' || Object.keys(arg).some((field) => !SEAL_FIELDS.includes(field))) return null;
  const present = SEAL_FIELDS.filter((field) => arg[field] !== undefined);
  return SEAL_SHAPES.find((shape) => shape.length === present.length && shape.every((field) => present.includes(field))) ?? null;
}

const IMAGE_TOO_LARGE = 'The image is too large for this contact.';

const REFUSED = Object.freeze({
  addById: 'This network cannot add a contact by address.',
  invite: 'This network has no invitation links.',
  address: 'This network has no long-term address.',
  reactions: 'This network has no reactions.',
  images: 'This network carries no images.',
  store: 'This app has no file store.',
});

const GROUP_ID_RE = /^[A-Za-z0-9+/]{22}==$/;
const GROUP_POLICIES = ['owner-contacts', 'member-proposals'];

export const EVENTS = Object.freeze([
  'online', 'request', 'presence', 'connected', 'ready', 'handshake', 'keyChanged', 'message', 'sent', 'receipt', 'warning',
  'group', 'groupMessage', 'groupEnded', 'groupReceipt', 'groupProposal', 'reaction',
  'imageAnnounced', 'imageProgress', 'imageFailed', 'imageData', 'imageExportable', 'imageExportAsked', 'routeOffered', 'routeAdded', 'routePresence',
  'deviceFiles',
]);

export const NOTICE_EVENT = 'activity';
export const SAVE_FAILED_EVENT = 'saveFailed';
export const LOCKED_EVENT = 'locked';
export const ENGINE_EVENT = 'engine';

const MEDIA_ID_RE = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png'];
const IMAGE_FAILURE_REASONS = ['dropped', 'not-available', 'mismatch', 'invalid', 'interrupted', 'timeout'];
const isMediaId = (value) => typeof value === 'string' && MEDIA_ID_RE.test(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const HISTORY_IMAGE_STATES = ['kept', 'announced', 'gone'];
export const historyImageView = (image) => (image && isMediaId(image.id) && IMAGE_MIME_TYPES.includes(image.mime)
  && [image.bytes, image.w, image.h].every(isCount) && HISTORY_IMAGE_STATES.includes(image.state)
  ? {
    id: image.id,
    mime: image.mime,
    bytes: image.bytes,
    w: image.w,
    h: image.h,
    state: image.state,
    expiring: image.expiring !== false,
    exportable: image.exportable === true,
    own: image.own === true,
  }
  : null);

class InputError extends Error {}

function str(value, what, { min = 1, max = 256 } = {}) {
  if (typeof value !== 'string' || value.length < min || value.length > max) throw new InputError(`invalid ${what}`);
  return value;
}

function id(value) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new InputError('invalid contact id');
  return value;
}

function groupId(value) {
  if (typeof value !== 'string' || !GROUP_ID_RE.test(value)) throw new InputError('invalid group id');
  return value;
}

const REACTION_TARGET_RE = /^[A-Za-z0-9_-]{22}$/;

function reactionTarget(value) {
  if (typeof value !== 'string' || !REACTION_TARGET_RE.test(value)) throw new InputError('invalid reaction target');
  return value;
}

function gesture(value) {
  if (value !== null && !GESTURES.includes(value)) throw new InputError('invalid gesture');
  return value;
}

const MARK_OWN_CODES = ['WRONG_DIGITS', 'OWN_DEVICES_FULL', 'KEY_CHANGE_PENDING', 'INTRODUCED'];
const SEND_OWN_CODES = [
  'NO_ANSWER', 'SEND_CUT', 'SEND_OPEN', 'DEVICE_UNREACHABLE', 'NOT_OWN_DEVICE', 'KEY_CHANGE_PENDING',
  'NOT_EXPORTABLE', 'NO_CARRIER', 'TOO_LARGE', 'WRONG_TYPE', 'CANNOT_RECEIVE',
];

const DEVICE_FILE_CODES = ['NOT_AVAILABLE', 'VAULT_FULL'];
const SEND_BLOCKS = ['TOO_LARGE', 'NO_CARRIER'];
const OWN_KINDS = ['vault', 'messenger'];

const ownDeviceList = (devices) => devices.map(({ contactId, name, keyChangePending }) => ({ contactId, name: safeLine(name), keyChangePending }));
const sendChoiceList = (choices) => choices.map(({
  contactId, name, keyChangePending, kind, blocked,
}) => ({
  contactId,
  name: safeLine(name),
  keyChangePending: !!keyChangePending,
  kind: OWN_KINDS.includes(kind) ? kind : null,
  blocked: SEND_BLOCKS.includes(blocked) ? blocked : null,
}));
const deviceFileList = (files) => files.filter(({ mime, bytes }) => IMAGE_MIME_TYPES.includes(mime) && isCount(bytes)).map(({
  id: fileId, contactId, name, mime, bytes,
}) => ({
  id: fileId, contactId, name: safeLine(name), mime, bytes,
}));

function mediaId(value) {
  if (!isMediaId(value)) throw new InputError('invalid image id');
  return value;
}

function imageRef(arg, refusal) {
  const shape = sealShape(arg);
  if (!shape || shape.includes('vaultId')) throw new InputError(refusal);
  return shape.includes('historyId') ? { historyId: historyId(arg.historyId) } : { imageId: mediaId(arg.imageId) };
}

function historyId(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new InputError('invalid history id');
  return value;
}

function requestId(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new InputError('invalid request');
  return value;
}

function requestRef({ publicKey, requestId: rid }) {
  if (publicKey !== undefined) return str(publicKey, 'public key', { max: 64 });
  return requestId(rid);
}

function policy(value) {
  if (!GROUP_POLICIES.includes(value)) throw new InputError('invalid invite policy');
  return value;
}

function routePolicy(value) {
  if (!ROUTE_POLICIES.includes(value)) throw new InputError('invalid route policy');
  return value;
}

function fallbackConsent(value) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new InputError('invalid fall-back consent');
  return value;
}

function contactView(contact) {
  return { ...contact, name: safeLine(contact.name) };
}

function requestView(request) {
  return Object.fromEntries(Object.entries(request ?? {}).flatMap(([name, value]) => {
    if (typeof value === 'string') return [[name, safeLine(value)]];
    if (Number.isSafeInteger(value)) return [[name, value]];
    return [];
  }));
}

function groupView(group) {
  return {
    ...group,
    name: safeLine(group.name),
    members: group.members.map((member) => ({ ...member, name: safeLine(member.name) })),
  };
}

const DIRECT_NETWORK = Object.freeze({ mode: 'direct', proxy: null });

function checkTorDrivers(drivers, torDrivers) {
  const ids = (set) => set.map((d) => d?.id).join('\n');
  if (!Array.isArray(torDrivers) || torDrivers.length !== drivers.length || ids(torDrivers) !== ids(drivers)) {
    throw new TypeError('torDrivers must match drivers by id and order');
  }
}

function args(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function pastedView(holder) {
  const { count, kinds } = holder.view();
  return { count, kinds: [...kinds] };
}

const MAX_PIN_BYTES = MAX_PIN_CHARS * 4;
export const MIN_NEW_PIN_LENGTH = 6;
export const MAX_REKEY_PROFILES = 32;

export const MAX_BINDING_IDS = 4;

function boundBytes(bound) {
  if (bound === undefined || bound === null) return null;
  const valid = bound instanceof Map && bound.size > 0 && bound.size <= MAX_BINDING_IDS
    && [...bound].every(([id, value]) => Number.isInteger(id) && id >= 0 && id <= 255 && value instanceof Uint8Array);
  if (!valid) throw new InputError('invalid PIN');
  const out = new Map();
  try {
    for (const [id, value] of bound) out.set(id, pinBytes(value));
  } catch (err) {
    wipeBound(out);
    throw err;
  }
  return out;
}

function wipeBound(bound) {
  if (!(bound instanceof Map)) return;
  for (const value of bound.values()) if (value instanceof Uint8Array) value.fill(0);
}

function pinBytes(pin) {
  if (pin instanceof Uint8Array) {
    if (pin.length < 1 || pin.length > MAX_PIN_BYTES) {
      pin.fill(0);
      throw new InputError('invalid PIN');
    }
    const copy = Uint8Array.from(pin);
    pin.fill(0);
    return copy;
  }
  return new TextEncoder().encode(str(pin, 'PIN', { max: MAX_PIN_CHARS }));
}

function codePoints(bytes) {
  let n = 0;
  for (const b of bytes) if ((b & 0xc0) !== 0x80) n += 1;
  return n;
}

// constant time over the longer length (PIN confirmation)
function sameBytes(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

function typedText(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  return '';
}

async function checkTypedPassphrase(pin, confirm, scoreFn) {
  const tooLarge = typeof pin === 'string' ? pin.length > MAX_PIN_CHARS : pin instanceof Uint8Array && pin.length > MAX_PIN_BYTES;
  if (tooLarge) throw new InputError('invalid PIN');
  const sameForm = (pin instanceof Uint8Array) === (confirm instanceof Uint8Array);
  const result = await validatePassphraseCredential({
    pass: typedText(pin), confirm: sameForm ? typedText(confirm) : null, scoreFn,
  });
  if (!result.ok) throw new InputError(result.message);
}

export function createDesktopHost({
  dataDir, drivers, switches = null, send, now = () => Date.now(),
  unlockFailureDelayMs = UNLOCK_FAILURE_DELAY_MS,
  network = { mode: 'direct', proxy: null }, probe = async () => true,
  hardware = null, keystore = null, nativeCredentials = false, nativeScanner = false, nativeImageSave = false, groupInvitePolicy = 'owner-contacts',
  policy: brandPolicy = undefined, userSettings = [],
  torDrivers = undefined, torNetwork = { mode: 'tor', proxy: null }, torProbe = async () => false, defaultHalf = 'direct',
  tor = null, torAvailable = tor !== null, pastedBridges = null, torHalfAt = null, noticeWhileLocked = false, torStallCheckMs = TOR_STALL_CHECK_MS,
  driverStartWaitMs = DRIVER_START_WAIT_MS,
  endProcess = () => process.exit(1),
  scorePassphrase = scoreTypedPassphrase, kdf, vaultMode = false, containerBlocks = null, updates = null, appVersion = null, rooms,
}) {
  if (typeof vaultMode !== 'boolean') throw new TypeError('vaultMode is a boolean');
  if (appVersion !== null && typeof appVersion !== 'string') throw new TypeError('appVersion is a string');
  const heldBridges = tor === null ? null : pastedBridges;
  if (!Array.isArray(drivers) || drivers.length === 0) throw new Error('the desktop host takes at least one driver');
  if (torDrivers !== undefined) checkTorDrivers(drivers, torDrivers);
  const credentials = credentialWords(nativeCredentials ? 'native' : undefined);
  const halves = torDrivers === undefined ? Object.freeze(['direct']) : HALVES;
  const twoHalves = halves.length > 1;
  if (!halves.includes(defaultHalf)) throw new TypeError(`defaultHalf must be one of ${halves.join(', ')}`);
  const resolvedPolicy = resolvePolicy({ drivers, policy: brandPolicy, userSettings });
  const userSettingKeys = Object.freeze([...userSettings]);
  const policyView = () => ({ policy: { ...resolvedPolicy }, userSettings: [...userSettingKeys] });
  const policyBrand = Object.freeze({ drivers: drivers.map((d) => ({ id: d.id })), policy: brandPolicy, userSettings: userSettingKeys });
  const twoDrivers = drivers.length > 1;
  function laneState(chosen, half) {
    const set = half === 'tor' ? torDrivers : drivers;
    const running = half === 'tor' ? [...torDrivers] : switchedOn(drivers, chosen);
    const driver = running[0] ?? set[0];
    return Object.freeze({
      half,
      set,
      running,
      driver,
      switchedOff: set.filter((d) => !running.includes(d)),
      allSwitches: Object.freeze(Object.fromEntries(set.map((d) => [d.id, running.includes(d)]))),
      capabilities: Object.freeze({ ...buildCapabilities(running), store: vaultMode }),
      capsByTransport: new Map(running.map((d) => [d.id, hostCapabilities(d)])),
      imageCapByTransport: new Map(running.map((d) => [d.id, imageMaxBytes(d)])),
      maxImageBytes: largestImageMaxBytes(running.length > 1 ? running : [driver]),
      introductions: new Set(running.map((d) => d.capabilities.groupIntroduction)),
    });
  }
  let lanes = laneState(switches, 'direct');
  const ownToxId = async (e) => {
    if (!twoDrivers) return lanes.capabilities.addById ? { myToxId: await e.myToxId() } : {};
    const lane = e.transports().find((t) => t.running && t.capabilities.addById);
    return lane ? { myToxId: await e.myToxId(lane.id) } : {};
  };
  const switchedOffView = () => lanes.switchedOff.map((d) => ({ id: d.id, capabilities: hostCapabilities(d) }));
  const transportView = (driver, online, failed = false, idle = false) => ({
    id: driver.id,
    capabilities: lanes.capsByTransport.get(driver.id),
    online,
    failed,
    ...(idle ? { idle: true } : {}),
    delivery: deliveryOf(driver),
    imageMaxBytes: lanes.imageCapByTransport.get(driver.id) ?? null,
  });
  const savedSwitches = { ...lanes.allSwitches };
  const phaseA = (view) => {
    if (twoDrivers) return view;
    const { transport: omitted, ...rest } = view;
    return rest;
  };
  const halfView = () => (twoHalves ? { half: lanes.half } : {});
  const routeOf = (route) => (twoDrivers ? { route: typeof route === 'string' ? safeLine(route) : null } : {});
  let profiles = null;
  let session = null;
  let createPermit = false;
  let saveFailedShown = false;
  let startFailedShown = false;
  let watchedSession = null;
  let startingSession = null;
  let failedWhileStarting = false;
  let engine = null;
  let busy = Promise.resolve();
  let probed = { at: -Infinity, reachable: null };
  let halfUsed = null;
  let torFailed = false;
  let torRestarting = false;
  let torExitRestarts = 0;
  let torExits = 0;
  let torUpSince = 0;
  let engineClosing = null;
  let stoppingEngine = null;
  let startingCut = null;
  let closeWaiting = null;
  let startup = null;
  let settling = Promise.resolve();
  let lateStarts = Promise.resolve();
  const abandoned = new WeakSet();
  const leftStarting = new WeakMap();
  let restartLeftFor = null;
  let locksAsked = 0;
  let noticeAsked = false;
  let unlockStage = null;
  let torStageAt = 0;

  function enterStage(stage) {
    unlockStage = stage;
    if (stage === 'tor') torStageAt = now();
  }

  function staged(fn) {
    const locksBefore = locksAsked;
    return async () => {
      enterStage('profile');
      try {
        return await fn(() => locksAsked !== locksBefore);
      } finally {
        unlockStage = null;
      }
    };
  }

  function unlockProgress() {
    if (unlockStage !== 'tor') return { stage: unlockStage };
    const status = tor.status();
    return {
      stage: 'tor',
      bootstrap: status.bootstrap,
      slow: status.stalled === true || now() - torStageAt >= UNLOCK_TOR_SLOW_MS,
    };
  }

  function halfNetwork() {
    if (lanes.half === 'tor') return { status: { mode: 'tor', proxy: torNetwork.proxy }, probe: torProbe };
    return twoHalves ? { status: DIRECT_NETWORK, probe } : { status: network, probe };
  }

  async function networkStatus() {
    const { status, probe: probeHalf } = halfNetwork();
    if (status.mode === 'direct') return { ...status, reachable: null };
    const torDown = lanes.half === 'tor' && tor !== null && !tor.status().running;
    if (!torRestarting && !torDown && now() - probed.at > PROBE_EVERY_MS) probed = { at: now(), reachable: await probeHalf().catch(() => false) };
    const bundled = tor ? tor.status() : null;
    return {
      ...status,
      reachable: torRestarting ? null : (torDown ? false : probed.reachable),
      ...(bundled ? { torRunning: bundled.running, bootstrap: bundled.bootstrap, versionWarning: bundled.versionWarning } : {}),
      ...(typeof bundled?.bridge === 'string' ? { torBridge: bundled.bridge } : {}),
      ...(bundled?.stalled && bundled.restarts >= 1 ? { torStalled: true } : {}),
    };
  }

  function updateRoute() {
    const { status } = halfNetwork();
    if (lanes.half === 'tor' && (torRestarting || !(tor !== null && tor.status().running))) return null;
    if (status.mode === 'direct') return { mode: 'direct' };
    return typeof status.proxy === 'string' && status.proxy !== '' ? { mode: 'tor', proxy: status.proxy } : null;
  }

  const updater = updates === null ? null : createUpdateChecker({
    dataDir, config: checkUpdatesConfig(updates), routeOf: updateRoute, send: (event) => { pushing = pushing.then(() => send(event)).catch(() => {}); },
  });

  function halfArg(value) {
    if (value === undefined) return defaultHalf;
    if (!halves.includes(value)) throw new InputError('invalid half');
    return value;
  }

  function containerArg(value) {
    if (!vaultMode) {
      if (value !== undefined) throw new InputError(REFUSED.store);
      return;
    }
    if (!CONTAINER_SIZE_CHOICES.some((choice) => choice.on && choice.bytes === value)) throw new InputError('invalid container size');
  }

  async function preselectedHalf({ creating }) {
    if (!creating) {
      if (halfUsed) return halfUsed;
      if (defaultHalf === 'tor') return 'tor';
      const remembered = await readRememberedHalf(dataDir);
      if (remembered && halves.includes(remembered)) return remembered;
    }
    if (defaultHalf === 'tor' || tor) return 'tor';
    return (await torProbe().catch(() => false)) === true ? 'tor' : defaultHalf;
  }

  const serial = (fn) => {
    const result = busy.then(fn);
    busy = result.catch(() => {});
    return result;
  };

  async function getProfiles() {
    profiles ??= await openProfiles(dataDir, {
      drivers, hardware, keystore, halves, kdf, ...(containerBlocks === null ? {} : { containerBlocks }), ...(rooms === undefined ? {} : { rooms }),
    });
    return profiles;
  }

  function requireSwitchScreen() {
    if (!session) throw new InputError('locked');
    if (!twoDrivers) throw new InputError(ONE_NETWORK);
  }

  function settingsArg(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new InputError('invalid settings');
    const given = Object.keys(value);
    if (given.length === 0 || !given.every((key) => userSettingKeys.includes(key) && settingChoices(policyBrand, key).includes(value[key]))) {
      throw new InputError('invalid settings');
    }
    return Object.fromEntries(given.map((key) => [key, value[key]]));
  }

  function switchesArg(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new InputError('invalid network switches');
    const given = Object.keys(value);
    if (given.length !== drivers.length || !drivers.every((d) => Object.hasOwn(value, d.id) && typeof value[d.id] === 'boolean')) {
      throw new InputError('invalid network switches');
    }
    return Object.fromEntries(drivers.map((d) => [d.id, value[d.id]]));
  }

  async function firstRunSwitches(value) {
    if (value === undefined) return null;
    const chosen = switchesArg(value);
    if (!createPermit && (await (await getProfiles()).listProfileIds()).length > 0) throw new InputError(NETWORKS_SCREEN);
    return chosen;
  }

  function requireEngine() {
    if (engine) return engine;
    if (!session) throw new InputError('locked');
    if (torFailed) throw new InputError(TOR_NOT_STARTED);
    if (startup) throw new InputError(STARTING);
    throw new InputError(torRestarting ? TOR_RESTARTING : NO_NETWORK);
  }

  function transportArg(value) {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !lanes.capsByTransport.has(value)) throw new InputError('invalid network');
    return value;
  }

  async function driverOfContact(contactId) {
    const transport = (await engine?.contacts())?.find((c) => c.id === contactId)?.transport;
    return lanes.running.find((d) => d.id === transport) ?? lanes.driver;
  }

  const heardBySession = new WeakMap();
  const memberKey = (gid, memberId) => `${gid}/${memberId}`;

  function noteHeard(name, event) {
    if (!session) return;
    const direct = (name === 'message' || name === 'imageAnnounced') && !lanes.capsByTransport.get(event.route)?.presence;
    const from = name === 'groupMessage' ? memberKey(event.groupId, event.memberId) : direct ? event.contactId : null;
    if (from === null) return;
    if (!heardBySession.has(session)) heardBySession.set(session, new Set());
    heardBySession.get(session).add(from);
  }

  const wasHeard = (from) => (session !== null && heardBySession.get(session)?.has(from) ? { heard: true } : {});

  function viewOf(contact) {
    return { ...contactView(phaseA(contact)), ...wasHeard(contact.id) };
  }

  function groupOf(group) {
    const view = groupView(phaseA(group));
    return { ...view, members: view.members.map((m) => ({ ...m, ...wasHeard(memberKey(view.id, m.id)) })) };
  }

  function imageBytes(value) {
    if (!(value instanceof Uint8Array)) throw new InputError('invalid image');
    if (value.length < 1 || value.length > lanes.maxImageBytes) throw new InputError(IMAGE_TOO_LARGE);
    return Uint8Array.from(value);
  }

  async function nameOf(contactId) {
    const contact = (await engine?.contacts())?.find((c) => c.id === contactId);
    return contact ? safeLine(contact.name) : 'A removed contact';
  }

  const named = (type) => async ({ contactId }) => ({ type, contactId, name: await nameOf(contactId) });
  const routed = (type) => async ({ contactId, transport }) => ({
    type, contactId, name: await nameOf(contactId), transport: safeLine(String(transport ?? '')),
  });

  const forward = {
    online: ({ online }) => ({
      type: 'online',
      online: !!online,
      ...(engine?.nothingToConnect ? { idle: true } : {}),
      ...(twoDrivers && engine ? {
        transports: engine.transports().map((t) => ({ id: t.id, online: t.online, failed: t.running === false, ...(t.idle ? { idle: true } : {}) })),
      } : {}),
    }),
    request: (view) => ({ ...requestView(phaseA(view)), type: 'request' }),
    presence: async ({ contactId, online }) => ({
      type: 'presence', contactId, name: await nameOf(contactId), online: !!online,
    }),
    connected: named('connected'),
    ready: named('ready'),
    handshake: named('handshake'),
    keyChanged: async ({ contactId }) => ({
      type: 'keyChanged', contactId, name: await nameOf(contactId), keysKeepChanging: (await engine?.contacts())?.find((c) => c.id === contactId)?.keysKeepChanging === true,
    }),
    routeOffered: routed('routeOffered'),
    routeAdded: routed('routeAdded'),
    routePresence: ({ contactId }) => ({ type: 'routePresence', contactId }),
    message: async ({
      contactId, text, warnings, receivedAt, historyId: kept, target, route,
    }) => ({
      type: 'message',
      contactId,
      name: await nameOf(contactId),
      text: safeText(text),
      warnings: warnings.map(messageWarningText),
      at: receivedAt,
      historyId: kept ?? null,
      ...routeOf(route),
      ...(target === undefined ? {} : { target }),
    }),
    reaction: async ({
      contactId, target, gesture: g, self,
    }) => ({
      type: 'reaction', contactId, name: await nameOf(contactId), target, gesture: g, self: !!self,
    }),
    sent: ({ contactId, localId, route }) => ({
      type: 'sent', contactId, localId, ...routeOf(route),
    }),
    receipt: ({ contactId, localId }) => ({ type: 'receipt', contactId, localId }),
    warning: async (w) => {
      const name = w.contactId ? await nameOf(w.contactId) : w.memberName;
      return {
        type: 'warning',
        contactId: w.contactId ?? null,
        code: safeLine(String(w.code ?? '')),
        text: w.group ? groupWarningText(w, name) : engineWarningText(w, name, {
          imageMaxBytes: twoDrivers && w.contactId ? imageMaxBytes(await driverOfContact(w.contactId)) : lanes.maxImageBytes,
        }),
      };
    },
    group: ({ group, invitation }) => ({ type: 'group', group: groupOf(group), invitation }),
    groupMessage: ({
      groupId: gid, memberId, name, introduced, text, receivedAt, historyId: kept,
    }) => ({
      type: 'groupMessage',
      groupId: gid,
      memberId,
      name: safeLine(name),
      introduced: !!introduced,
      text: safeText(text),
      at: receivedAt,
      historyId: kept ?? null,
    }),
    groupEnded: ({ groupId: gid, reason }) => ({ type: 'groupEnded', groupId: gid, reason: safeLine(reason ?? '') }),
    groupReceipt: ({ groupId: gid, n, memberId }) => ({
      type: 'groupReceipt', groupId: gid, n, memberId,
    }),
    groupProposal: ({
      groupId: gid, fromMemberId, fromName, name, address,
    }) => ({
      type: 'groupProposal', groupId: gid, fromMemberId, fromName: safeLine(fromName ?? ''), name: safeLine(name), address: safeLine(address ?? ''),
    }),
    imageAnnounced: async ({
      contactId, id: imageId, mime, bytes, w, h, expiring, route,
    }) => (isMediaId(imageId) && IMAGE_MIME_TYPES.includes(mime) && [bytes, w, h].every(isCount)
      ? {
        type: 'image:announced', contactId, name: await nameOf(contactId), id: imageId, mime, bytes, w, h, expiring: expiring !== false, ...routeOf(route),
      }
      : null),
    imageProgress: ({
      contactId, id: imageId, received, sent, total,
    }) => (isMediaId(imageId) && isCount(total)
      ? {
        type: 'image:progress', contactId, id: imageId, ...(isCount(sent) ? { sent } : { received: isCount(received) ? received : 0 }), total,
      }
      : null),
    imageFailed: ({ contactId, id: imageId, reason }) => (isMediaId(imageId)
      ? {
        type: 'image:failed', contactId, id: imageId, reason: IMAGE_FAILURE_REASONS.includes(reason) ? reason : 'invalid',
      }
      : null),
    imageData: ({
      contactId, id: imageId, mime, bytes,
    }) => (isMediaId(imageId) && IMAGE_MIME_TYPES.includes(mime) && bytes instanceof Uint8Array
      ? {
        type: 'image:data', contactId, id: imageId, mime, bytes,
      }
      : null),
    imageExportable: ({ contactId, id: imageId }) => (isMediaId(imageId) ? { type: 'image:exportable', contactId, id: imageId } : null),
    imageExportAsked: async ({ contactId, id: imageId }) => (isMediaId(imageId)
      ? {
        type: 'image:export-asked', contactId, name: await nameOf(contactId), id: imageId,
      }
      : null),
    deviceFiles: async ({ contactId, taken }) => ({
      type: 'device-files', contactId, name: await nameOf(contactId), ...(typeof taken === 'boolean' ? { taken } : {}),
    }),
  };

  let pushing = Promise.resolve();
  function attach(e) {
    for (const name of EVENTS) {
      e.on(name, (event) => {
        noteHeard(name, event);
        pushing = pushing.then(async () => {
          const payload = await forward[name](event);
          if (payload) send(payload);
        }).catch(() => {});
      });
    }
  }

  let waitingForTor = false;
  let watchers = [];
  let torHeldForWatch = false;

  let stallWatch = null;

  function stopStallWatch() {
    if (stallWatch === null) return;
    clearInterval(stallWatch);
    stallWatch = null;
  }

  function startStallWatch(engineBeforeBootstrap = tor.status().bootstrap < 100) {
    stopStallWatch();
    stallWatch = setInterval(() => {
      const status = tor.status();
      if (!status.running) {
        stopStallWatch();
        return;
      }
      if (status.bootstrap >= 100) {
        stopStallWatch();
        if (engineBeforeBootstrap) reopenTorHalf(undefined, { keepTor: true }).catch(() => {});
        return;
      }
      if (!status.stalled || status.restarts > 0) return;
      stopStallWatch();
      reopenTorHalf().catch(() => {});
    }, torStallCheckMs);
    stallWatch.unref?.();
  }

  function rebuildTorHalf() {
    if (torHalfAt === null) return true;
    try {
      const next = torHalfAt(torFlagsAt(tor.status().port));
      checkTorDrivers(drivers, next.torDrivers);
      ({ torDrivers, torNetwork, torProbe } = next);
      return true;
    } catch {
      return false;
    }
  }

  async function endWatch() {
    const stopping = watchers;
    watchers = [];
    for (const watcher of stopping) watcher.stop();
    if (torHeldForWatch) {
      torHeldForWatch = false;
      await tor.stop();
    }
  }

  function onNoticeActivity() {
    if (watchers.length === 0) return;
    const reported = watchers;
    serial(async () => {
      if (watchers !== reported) return;
      await endWatch();
      send({ type: NOTICE_EVENT });
    }).catch(() => {});
  }

  let stopWasFatal = false;

  function warnCloseFailed() {
    pushing = pushing.then(() => send({ type: 'warning', contactId: null, text: engineWarningText({ code: 'DRIVER_CLOSE_FAILED' }) })).catch(() => {});
  }

  function noteStopFailure(err, e = null) {
    if (err?.fatal === true) stopWasFatal = true;
    else if (err?.code === 'closeFailed' && !abandoned.has(e)) warnCloseFailed();
  }

  const stopEngineChecked = (e) => {
    stoppingEngine = e;
    return e.stop().catch((err) => noteStopFailure(err, e)).finally(() => { if (stoppingEngine === e) stoppingEngine = null; });
  };

  function endProcessAfterFatalStop() {
    if (!stopWasFatal) return;
    stopWasFatal = false;
    endProcess();
  }

  function startWait(asked = AbortSignal.abort()) {
    let timer = null;
    let begin;
    const passed = new Promise((resolve) => {
      begin = () => { timer = setTimeout(resolve, driverStartWaitMs); };
    });
    if (asked.aborted) begin();
    else asked.addEventListener('abort', begin, { once: true });
    return {
      passed,
      end() {
        clearTimeout(timer);
        asked.removeEventListener('abort', begin);
      },
    };
  }

  const settledBefore = (work, passed) => Promise.race([Promise.resolve(work).then(() => true, () => true), passed.then(() => false)]);

  function serialAskingClose(work) {
    closeWaiting?.abort();
    return serial(work);
  }

  async function lateStartsSettled() {
    let seen;
    do {
      seen = lateStarts;
      await seen;
    } while (seen !== lateStarts);
  }

  function noteLeftStarting(e) {
    if (session === null) return;
    const ids = leftStarting.get(session) ?? new Set();
    for (const id of e.startingNetworks()) ids.add(id);
    leftStarting.set(session, ids);
  }

  function deleteAfterLateStarts(destroyed) {
    const ids = leftStarting.get(destroyed);
    if (!ids || ids.size === 0) return;
    const left = drivers.filter((d) => ids.has(d.id));
    const context = { dataDir: destroyed.dataDir, slotId: destroyed.slotId };
    lateStarts = lateStarts.then(async () => {
      for (const driver of left) await Promise.resolve().then(() => driver.deleteData?.(context)).catch(() => {});
    });
  }

  async function leaveLateStart(e, closing) {
    lateStarts = Promise.allSettled([lateStarts, closing]).then(() => {});
    if (!e) return;
    abandoned.add(e);
    noteLeftStarting(e);
    await e.cutConnections();
  }

  const buildSessionEngine = ({ mintLater = false, cut = null } = {}) => buildEngine({
    session: session.forHalf(halfUsed),
    drivers: lanes.running,
    switchedOff: lanes.switchedOff,
    now,
    groupInvitePolicy,
    retentionDefault: resolvedPolicy.retentionDefault,
    routePolicyDefault: resolvedPolicy.routePolicyDefault,
    acceptSimplexOffer: resolvedPolicy.acceptSimplexOffer,
    firstFallback: resolvedPolicy.firstFallback,
    notices: noticeWhileLocked && noticeAsked,
    mintLater,
    cut,
  });

  async function openSessionEngine() {
    const starting = new AbortController();
    const asked = new AbortController();
    startingCut = starting;
    closeWaiting = asked;
    const wait = startWait(AbortSignal.any([starting.signal, asked.signal]));
    restartLeftFor = null;
    try {
      if (!(await settledBefore(lateStartsSettled(), wait.passed))) {
        restartLeftFor = starting.signal.aborted ? null : session;
        return starting.signal;
      }
      const built = buildSessionEngine({ cut: starting.signal });
      const opening = startBuiltEngine(built);
      if (await settledBefore(opening, wait.passed)) {
        engine = await opening;
        return starting.signal;
      }
      restartLeftFor = starting.signal.aborted ? null : session;
      abandoned.add(built);
      starting.abort();
      await leaveLateStart(built, Promise.allSettled([opening.catch((err) => noteStopFailure(err, built)), stopEngineChecked(built)]));
    } finally {
      wait.end();
      startingCut = null;
      closeWaiting = null;
    }
    return starting.signal;
  }

  const sendQueued = (event) => { pushing = pushing.then(() => send(event)).catch(() => {}); };

  function startAfterTheAnswer() {
    const due = startup;
    if (due === null || due.started !== null) return;
    due.started = new Promise((resolve) => { setImmediate(resolve); }).then(() => startDueEngine(due));
    settling = due.started.then(() => (due.failure === null ? announceStarted(due) : serial(() => lockFailedStart(due)))).catch(() => {});
  }

  async function startDueEngine(due) {
    await lateStartsSettled();
    if (startup !== due) return;
    try {
      due.engine = buildSessionEngine({ mintLater: true, cut: due.cut.signal });
      await startBuiltEngine(due.engine);
    } catch (err) {
      due.failure = err;
      return;
    }
    if (startup !== due) return;
    startup = null;
    engine = due.engine;
    announceEngine();
  }

  async function announceStarted(due) {
    if (engine === null || engine !== due.engine) return;
    await engine.mintUpgraded();
    if (engine !== due.engine) return;
    sendQueued({ type: ENGINE_EVENT, ok: true });
    await updater?.start();
  }

  async function settled(work) {
    try {
      await work();
    } catch {}
  }

  async function lockFailedStart(due) {
    if (startup !== due) return;
    const failed = session;
    startup = null;
    session = null;
    startFailedShown = true;
    stopStallWatch();
    await settled(() => tor?.stop());
    await settled(() => failed.lock());
    sendQueued({ type: ENGINE_EVENT, ok: false });
    sendLocked();
    noteStopFailure(due.failure);
    endProcessAfterFatalStop();
  }

  async function cancelStartup(passed = null) {
    const due = startup;
    if (due === null) return;
    startup = null;
    const closing = Promise.all([due.engine ? stopEngineChecked(due.engine) : null, due.started]);
    const wait = passed === null ? startWait() : null;
    try {
      if (await settledBefore(closing, passed ?? wait.passed)) {
        if (due.failure) noteStopFailure(due.failure);
        return;
      }
    } finally {
      wait?.end();
    }
    await leaveLateStart(due.engine, closing.finally(() => { if (due.failure) noteStopFailure(due.failure, due.engine); }));
  }

  function announceEngine() {
    attach(engine);
    if (engine.transports().some((t) => !t.running)) {
      pushing = pushing.then(() => send({ type: 'warning', contactId: null, text: engineWarningText({ code: 'DRIVER_FAILED' }) })).catch(() => {});
    }
    if (engine.closeFailedLanes().length > 0) warnCloseFailed();
  }

  const sendOffline = (lanesOffline = {}) => {
    pushing = pushing.then(() => send({ type: 'online', online: false, ...lanesOffline })).catch(() => {});
  };

  async function failTorHalf() {
    torRestarting = false;
    torFailed = true;
    sendOffline();
    await tor.stop();
    await updater?.start();
  }

  // reads only the half and tor's state, never which PIN opened the session (duress)
  function takeEngineForTor() {
    if (!session || halfUsed !== 'tor' || torFailed) return null;
    stopStallWatch();
    updater?.stop();
    const e = engine;
    engine = null;
    torRestarting = true;
    if (e || startup) {
      const offline = (e ? e.transports() : lanes.running).map((t) => ({ id: t.id, online: false }));
      if (e) e.cutConnections();
      else startup.cut.abort();
      const closing = (e ? stopEngineChecked(e) : cancelStartup()).finally(() => { if (engineClosing === closing) engineClosing = null; });
      engineClosing = closing;
      sendOffline(twoDrivers ? { transports: offline } : {});
    }
    return session;
  }

  function closeTorHalf() {
    return serialAskingClose(async () => {
      const taken = takeEngineForTor();
      await engineClosing;
      endProcessAfterFatalStop();
      return taken;
    });
  }

  // not queued: the engine must stop dialling a dead tor's port at once
  function closeTorHalfAfterExit() {
    if (tor.status().running) return null;
    torExits += 1;
    const starting = halfUsed === 'tor' ? startingCut : null;
    starting?.abort();
    if (halfUsed === 'tor') stoppingEngine?.cutConnections();
    if (torHeldForWatch) for (const watcher of watchers) watcher.stop();
    let taken = engine || startup ? takeEngineForTor() : null;
    return serial(async () => {
      if (torHeldForWatch && !tor.status().running) {
        await endWatch();
        return null;
      }
      if (starting && torRestarting && engine === null) taken = session;
      if (taken === null && startup !== null && !tor.status().running) taken = takeEngineForTor();
      await engineClosing;
      if (taken === null || session !== taken) return null;
      endProcessAfterFatalStop();
      if (now() - torUpSince >= TOR_HEALTHY_MS) torExitRestarts = 0;
      if (torExitRestarts >= TOR_EXIT_RESTARTS) {
        await failTorHalf();
        return null;
      }
      torExitRestarts += 1;
      return taken;
    });
  }

  async function reopenTorHalf(options, { afterExit = false, keepTor = false } = {}) {
    const closed = await (afterExit ? closeTorHalfAfterExit() : closeTorHalf());
    if (closed === null) return;
    const restarted = keepTor || await tor.restart(options).then(() => true, () => false);
    await serial(async () => {
      if (session !== closed || engine !== null || torFailed) return;
      if (!restarted || !tor.status().running || !rebuildTorHalf()) {
        await failTorHalf();
        return;
      }
      lanes = laneState(savedSwitches, halfUsed);
      probed = { at: -Infinity, reachable: null };
      const engineBeforeBootstrap = tor.status().bootstrap < 100;
      let cut;
      try {
        cut = await openSessionEngine();
      } catch (err) {
        await failTorHalf();
        if (err?.fatal === true) endProcess();
        else if (err?.code === 'closeFailed') warnCloseFailed();
        return;
      }
      if (engine === null) return;
      torRestarting = false;
      torUpSince = now();
      announceEngine();
      sendQueued({ type: ENGINE_EVENT, ok: true });
      if (cut.aborted) takeEngineForTor();
      else {
        startStallWatch(engineBeforeBootstrap);
        await updater?.start();
      }
    });
  }

  tor?.onExit(() => { reopenTorHalf(undefined, { afterExit: true }).catch(() => {}); });

  function reopenLeftRestart() {
    if (session === null || restartLeftFor !== session || engine !== null || torFailed) return;
    restartLeftFor = null;
    reopenTorHalf(undefined, { keepTor: true }).catch(() => {});
  }

  async function reopeningLeftRestart(work) {
    try {
      return await work();
    } finally {
      reopenLeftRestart();
    }
  }

  const sendSaveFailed = () => send({ type: SAVE_FAILED_EVENT });
  const sendLocked = () => sendQueued({ type: LOCKED_EVENT });
  const lockAfterFailedSave = () => lock().catch(() => true).then((locked) => {
    if (locked) sendLocked();
    return sendSaveFailed();
  });

  function onSaveFailed(failedSession) {
    if (watchedSession !== failedSession) return;
    watchedSession = null;
    saveFailedShown = true;
    if (session === failedSession) lockAfterFailedSave();
    else if (startingSession === failedSession) failedWhileStarting = true;
    else sendSaveFailed();
  }

  async function begin(newSession, half, notice, lockAsked) {
    startingSession = newSession;
    failedWhileStarting = false;
    try {
      await beginSession(newSession, half, notice, lockAsked);
    } finally {
      startingSession = null;
    }
    if (failedWhileStarting) {
      failedWhileStarting = false;
      lockAfterFailedSave();
    }
  }

  async function endUnlockWhenLocked(newSession, lockAsked) {
    if (!lockAsked()) return;
    await tor?.stop();
    await newSession.lock();
    throw new InputError('locked');
  }

  async function beginSession(newSession, half, notice, lockAsked) {
    // same call for normal and duress: a watcher from the last lock never outlives an unlock (duress)
    await endWatch();
    saveFailedShown = false;
    startFailedShown = false;
    watchedSession = newSession;
    newSession.onSaveFailed?.(() => onSaveFailed(newSession));
    halfUsed = half;
    noticeAsked = notice;
    lanes = laneState(savedSwitches, half);
    probed = { at: -Infinity, reachable: null };
    torFailed = false;
    torRestarting = false;
    torExitRestarts = 0;
    await endUnlockWhenLocked(newSession, lockAsked);
    if (lanes.running.length === 0) {
      session = newSession;
      await updater?.start();
      return;
    }
    if (half === 'tor' && tor) {
      enterStage('tor');
      waitingForTor = true;
      let started;
      try {
        // same call for normal and duress: only the half decides (duress)
        started = await tor.start().then(() => true, async () => {
          await tor.stop();
          return false;
        });
      } finally {
        waitingForTor = false;
      }
      await endUnlockWhenLocked(newSession, lockAsked);
      if (started && !rebuildTorHalf()) {
        await tor.stop();
        started = false;
      }
      if (!started) {
        torFailed = true;
        session = newSession;
        return;
      }
      lanes = laneState(savedSwitches, half);
      torUpSince = now();
      startStallWatch();
    }
    session = newSession;
    if (failedWhileStarting) return;
    startup = { started: null, engine: null, failure: null, cut: new AbortController() };
  }

  async function lockNow(notice) {
    const wait = startWait();
    try {
      return await lockWithin(notice, wait.passed);
    } finally {
      wait.end();
    }
  }

  async function lockWithin(notice, waitPassed) {
    if (notice && noticeWhileLocked && startup?.started) await settledBefore(startup.started, waitPassed);
    stopStallWatch();
    updater?.stop();
    const e = engine;
    const s = session;
    if (!e && !s) {
      if (!notice) await endWatch();
      if (watchers.length === 0) await tor?.stop();
      await pushing;
      return false;
    }
    engine = null;
    session = null;
    torFailed = false;
    torRestarting = false;
    const exitsBefore = torExits;
    await cancelStartup(waitPassed);
    const taken = e && notice && noticeWhileLocked ? e.takeNoticeWatchers(onNoticeActivity) : [];
    if (e) await stopEngineChecked(e);
    await engineClosing;
    const holdTor = taken.length > 0 && halfUsed === 'tor' && tor !== null;
    if (!holdTor) await tor?.stop();
    const drained = s?.lock();
    endProcessAfterFatalStop();
    await drained;
    await pushing;
    if (holdTor && torExits !== exitsBefore) {
      for (const watcher of taken) watcher.stop();
      await tor.stop();
      return Boolean(s);
    }
    watchers = taken;
    torHeldForWatch = holdTor;
    for (const watcher of taken) watcher.start();
    return Boolean(s);
  }

  const lock = (notice = false) => {
    stopStallWatch();
    locksAsked += 1;
    if (waitingForTor) tor.stop();
    return serialAskingClose(() => lockNow(notice));
  };

  function requireBridgeHolder() {
    if (session) throw new InputError('Lock first.');
    if (heldBridges === null) throw new InputError('invalid request');
  }

  function rekey({ entries, screenLock }) {
    const list = Array.isArray(entries) ? entries.filter((e) => e !== null && typeof e === 'object') : [];
    const given = list.flatMap((e) => [e.current, e.normal, e.duress]).filter((p) => p instanceof Uint8Array);
    return serial(async () => {
      const pins = [];
      try {
        const wellFormed = (e) => e.current instanceof Uint8Array && e.normal instanceof Uint8Array && (e.duress === undefined || e.duress instanceof Uint8Array);
        if (!Array.isArray(entries) || list.length !== entries.length || entries.length > MAX_REKEY_PROFILES || typeof screenLock !== 'boolean' || !entries.every(wellFormed)) {
          throw new InputError('invalid request');
        }
        if (entries.length > 0 && !session) throw new InputError('Locked.');
        if (entries.length === 0 && session) throw new InputError('Lock first.');
        const all = await getProfiles();
        if (await all.screenLockAtUnlock() === screenLock) throw new InputError('Nothing to change.');
        const tooShort = (p) => p !== undefined && codePoints(p) < MIN_NEW_PIN_LENGTH;
        if (entries.some((e) => tooShort(e.normal) || tooShort(e.duress))) throw new InputError(credentials.tooShort(MIN_NEW_PIN_LENGTH));
        const take = (p) => {
          const copy = pinBytes(p);
          pins.push(copy);
          return copy;
        };
        const taken = entries.map((e) => ({
          currentPin: take(e.current), normalPin: take(e.normal), duressPin: e.duress === undefined ? null : take(e.duress),
        }));
        await engine?.idle();
        const changed = await all.rekey(taken, { screenLock, beforeWrite: lockNow });
        if (!changed) await new Promise((resolve) => { setTimeout(resolve, unlockFailureDelayMs); });
        return changed;
      } catch (err) {
        if (err?.code === 'DURESS_COLLISION' || err?.code === 'PROFILE_COLLISION') throw new InputError(credentials.different);
        if (err?.code === 'PROFILES_UNREADABLE') throw new InputError(PROFILE_FILE_UNREADABLE);
        if (err instanceof RoomUnlockError) throw new InputError(roomUnlockText(err.code));
        throw err;
      } finally {
        given.forEach((p) => p.fill(0));
        pins.forEach((p) => p.fill(0));
      }
    });
  }

  const roomBindings = async () => {
    const all = await getProfiles();
    return nativeCredentials && all.rooms && keystore !== null ? all : null;
  };

  function toggleRoomScreenLock(rooms, { entries, screenLock }) {
    return serial(async () => {
      if (!Array.isArray(entries) || entries.length !== 0 || typeof screenLock !== 'boolean') throw new InputError('invalid request');
      try {
        const state = await rooms.screenLockState();
        if (state.on === screenLock) throw new InputError('Nothing to change.');
        if (!state.toggles) throw new InputError(SCREEN_LOCK_PENDING);
        await rooms.toggleBinding({ perUseAuth: screenLock });
        return true;
      } catch (err) {
        if (err?.code === 'TOGGLE_PENDING') throw new InputError(SCREEN_LOCK_PENDING);
        if (err instanceof RoomUnlockError) throw new InputError(roomUnlockText(err.code));
        throw err;
      }
    });
  }

  async function bindingIdsNow(all) {
    const [ids, state] = await serial(async () => [await all.bindingIds(), await all.rooms.screenLockState().catch(() => null)]).catch(() => [[0], null]);
    return { bindingIds: ids, ...(Number.isInteger(state?.newBindingId) && ids.includes(state.newBindingId) ? { newBindingId: state.newBindingId } : {}) };
  }

  function withKeepBindingId(view) {
    const id = session?.keepDuressAsked ? session.keepBindingId : null;
    if (!Number.isInteger(id) || view.bindingIds.includes(id)) return view;
    return { ...view, bindingIds: [...view.bindingIds, id].sort((a, b) => a - b) };
  }

  async function roomScreenLockView(all) {
    const state = await serial(() => all.rooms.screenLockState()).catch(() => null);
    return state ? { roomScreenLock: { on: state.on, pending: state.pending, toggles: state.toggles } } : {};
  }

  async function checkNewCredential(pin, confirm) {
    if (pin === undefined) return;
    if (!nativeCredentials) {
      await checkTypedPassphrase(pin, confirm, scorePassphrase);
      return;
    }
    if (codePoints(pin) < MIN_NEW_PIN_LENGTH) throw new InputError(credentials.tooShort(MIN_NEW_PIN_LENGTH));
  }

  let changingPins = false;

  function changePins({
    current, normal, duress, duressMode, normalConfirm, duressConfirm, bound: givenBound,
  }) {
    const given = [current, normal, duress, normalConfirm, duressConfirm].filter((p) => p instanceof Uint8Array);
    const wipeGiven = () => {
      given.forEach((p) => p.fill(0));
      for (const role of Object.values(givenBound ?? {})) wipeBound(role);
    };
    if (changingPins) {
      wipeGiven();
      return Promise.reject(new InputError(credentials.alreadyChanging));
    }
    changingPins = true;
    return serial(async () => {
      const pins = [];
      try {
        if (!session) throw new InputError('Locked.');
        const optional = (p) => p === undefined || p instanceof Uint8Array;
        const modeMatches = { keep: duress === undefined, remove: duress === undefined, set: duress instanceof Uint8Array };
        const framed = optional(normal) && optional(normalConfirm) && optional(duressConfirm);
        if (!(current instanceof Uint8Array) || !framed || !Object.hasOwn(modeMatches, duressMode) || !modeMatches[duressMode]) throw new InputError('invalid request');
        if (duressMode === 'keep' && normal === undefined) throw new InputError('Nothing to change.');
        const take = (p) => {
          const copy = pinBytes(p);
          pins.push(copy);
          return copy;
        };
        await checkNewCredential(normal, normalConfirm);
        await checkNewCredential(duress, duressConfirm);
        const currentPin = take(current);
        const normalPin = normal === undefined ? null : take(normal);
        const duressPins = { keep: undefined, remove: null, set: duress && take(duress) };
        const bound = givenBound ? {} : null;
        for (const [role, map] of Object.entries(givenBound ?? {})) {
          bound[role] = boundBytes(map);
          pins.push(...bound[role].values());
        }
        await engine?.idle();
        const changed = await session.changeCredentials({
          currentPin, normalPin, duressPin: duressPins[duressMode], ...(bound ? { bound } : {}),
        });
        if (!changed) await new Promise((resolve) => { setTimeout(resolve, unlockFailureDelayMs); });
        return changed;
      } catch (err) {
        if (err?.code === 'DURESS_COLLISION' || err?.code === 'PROFILE_COLLISION') throw new InputError(credentials.different);
        throw err;
      } finally {
        wipeGiven();
        pins.forEach((p) => p.fill(0));
      }
    }).finally(() => {
      changingPins = false;
    });
  }

  function keepWipePin({ pin, skip, bound: givenBound }) {
    const given = pin instanceof Uint8Array ? [pin] : [];
    return serial(async () => {
      const pins = [];
      let bound = null;
      try {
        if (!session) throw new InputError('Locked.');
        if (skip === true && pin === undefined) {
          session.skipDuress?.();
          return true;
        }
        if (skip !== undefined || !(pin instanceof Uint8Array) || typeof session.keepDuress !== 'function') throw new InputError('invalid request');
        const typed = pinBytes(pin);
        pins.push(typed);
        bound = boundBytes(givenBound);
        await engine?.idle();
        const kept = await session.keepDuress({ pin: typed, ...(bound ? { bound } : {}) });
        if (!kept) await new Promise((resolve) => { setTimeout(resolve, unlockFailureDelayMs); });
        return kept;
      } finally {
        given.forEach((p) => p.fill(0));
        pins.forEach((p) => p.fill(0));
        wipeBound(givenBound);
        wipeBound(bound);
      }
    });
  }

  const notMovedView = (left) => ({
    contacts: left.contacts.map((name) => safeLine(name)),
    identities: left.identities,
    images: left.images,
    vaultFiles: left.vaultFiles,
    groups: left.groups,
    devices: left.devices,
    name: left.name,
    cellFiles: [...left.cellFiles],
  });

  const wipePinView = () => ({
    ...(session?.keepDuressAsked ? { keepWipePin: true } : {}),
    ...(session?.restoreDuress ? { wipePinLost: true } : {}),
    ...(session?.notMoved ? { notMoved: notMovedView(session.notMoved) } : {}),
  });

  const networkChoices = () => drivers.map((d) => ({ id: d.id, on: savedSwitches[d.id], delivery: deliveryOf(d) }));

  const handlers = {
    'app:state': async () => {
      const all = await getProfiles();
      const profileCount = (await all.listProfileIds()).length;
      const hasProfiles = profileCount > 0;
      return {
        hasProfiles,
        unlocked: session !== null,
        ...(appVersion === null ? {} : { appVersion }),
        ...(saveFailedShown && session === null ? { saveFailed: true } : {}),
        ...(startFailedShown && session === null ? { startFailed: true } : {}),
        ...(createPermit ? { create: true } : {}),
        ...(nativeCredentials ? {
          credentials: 'native', profileCount, screenLockAtUnlock: await all.screenLockAtUnlock(), ...(all.rooms && keystore !== null && session === null ? await bindingIdsNow(all) : {}),
          ...(all.rooms && keystore !== null ? await roomScreenLockView(all) : {}),
          ...(session?.keepDuressAsked ? { keepWipePin: true } : {}),
          ...(session?.restoreDuress ? { wipePinLost: true } : {}),
        } : {}),
        ...(nativeScanner ? { scanner: 'native' } : {}),
        ...(nativeImageSave ? { imageSave: 'native' } : {}),
        ...((!hasProfiles || createPermit) && twoDrivers ? {
          networks: networkChoices(),
        } : {}),
        ...((!hasProfiles || createPermit) && vaultMode ? { containerSizes: containerSizeChoices() } : {}),
        ...(twoHalves ? { halves: [...halves], half: await preselectedHalf({ creating: !hasProfiles || createPermit }) } : {}),
      };
    },

    'profile:create': (a) => serial(staged(async (lockAsked) => {
      const {
        pin, confirm, switches: asked, half: askedHalf, containerBytes, notice, bound: givenBound,
      } = args(a);
      const wipeArgs = () => {
        [pin, confirm].forEach((p) => { if (p instanceof Uint8Array) p.fill(0); });
        wipeBound(givenBound);
      };
      if (session) {
        wipeArgs();
        throw new InputError('Lock first.');
      }
      const profilesExist = (await (await getProfiles()).listProfileIds()).length > 0;
      if (profilesExist && !createPermit) {
        wipeArgs();
        throw new InputError('Unlock instead.');
      }
      let chosen;
      let half;
      try {
        half = halfArg(askedHalf);
        chosen = await firstRunSwitches(asked);
        containerArg(containerBytes);
      } catch (err) {
        wipeArgs();
        throw err;
      }
      const tooShort = credentials.tooShort(MIN_NEW_PIN_LENGTH);
      let bytes;
      let bound = null;
      if (!nativeCredentials) {
        try {
          await checkTypedPassphrase(pin, confirm, scorePassphrase);
          bytes = pinBytes(pin);
        } finally {
          wipeArgs();
        }
      } else if (pin instanceof Uint8Array) {
        try {
          if (codePoints(pin) < MIN_NEW_PIN_LENGTH) throw new InputError(tooShort);
          if (!(confirm instanceof Uint8Array) || !sameBytes(pin, confirm)) throw new InputError(credentials.mismatch);
          bytes = pinBytes(pin);
          bound = boundBytes(givenBound);
        } catch (err) {
          bytes?.fill(0);
          throw err;
        } finally {
          wipeArgs();
        }
      } else {
        if (typeof pin !== 'string' || pin.length < MIN_NEW_PIN_LENGTH) throw new InputError(tooShort);
        if (pin !== confirm) throw new InputError(credentials.mismatch);
        bytes = pinBytes(pin);
      }
      try {
        let created;
        try {
          created = await (await getProfiles()).create({
            normalPin: bytes, duressPin: null, ...(vaultMode ? { containerBytes } : {}), ...(bound ? { bound } : {}),
          });
        } catch (err) {
          if (err instanceof RoomUnlockError) {
            await new Promise((resolve) => { setTimeout(resolve, unlockFailureDelayMs); });
            throw new Error(roomUnlockText(err.code));
          }
          if (!profilesExist || err?.code !== 'PROFILE_COLLISION') throw err;
          await new Promise((resolve) => { setTimeout(resolve, unlockFailureDelayMs); });
          return false;
        }
        createPermit = false;
        await writeDriverSwitches(dataDir, chosen ?? savedSwitches).catch(async (err) => {
          await created.lock();
          throw err;
        });
        if (chosen) Object.assign(savedSwitches, chosen);
        if (twoHalves) await writeRememberedHalf(dataDir, half).catch(() => {});
        await begin(created, half, notice === true, lockAsked);
      } finally {
        bytes.fill(0);
        wipeBound(bound);
      }
      return true;
    })),

    // identical answer for normal and duress PINs (duress)
    'profile:unlock': (a) => serial(staged(async (lockAsked) => {
      const {
        pin, half: askedHalf, notice, bound: givenBound,
      } = args(a);
      let half;
      let bytes;
      let bound;
      try {
        if (session) throw new InputError('Already unlocked.');
        half = halfArg(askedHalf);
        bytes = pinBytes(pin);
        bound = boundBytes(givenBound);
      } catch (err) {
        if (pin instanceof Uint8Array) pin.fill(0);
        bytes?.fill(0);
        throw err;
      } finally {
        wipeBound(givenBound);
      }
      let result;
      try {
        result = await (await getProfiles()).unlock(bytes, bound ? { bound } : undefined);
      } catch (err) {
        if (!(err instanceof RoomUnlockError)) throw err;
        await new Promise((resolve) => { setTimeout(resolve, unlockFailureDelayMs); });
        throw new Error(roomUnlockText(err.code));
      } finally {
        bytes.fill(0);
        wipeBound(bound);
      }
      if (result.outcome === 'reject') {
        await new Promise((resolve) => { setTimeout(resolve, unlockFailureDelayMs); });
        return false;
      }
      createPermit = false;
      await begin(result.session, half, notice === true, lockAsked);
      return true;
    })),

    // reads only the stage and tor's state, never which PIN is opening the session (duress)
    'unlock:progress': async () => unlockProgress(),

    'session:lock': (a) => lock(a?.notice === true),

    'profile:new-identity': (a) => serialAskingClose(() => reopeningLeftRestart(async () => {
      const { pin, bound: givenBound } = args(a);
      let bytes;
      let bound;
      try {
        if (!session) throw new InputError('locked');
        bytes = pinBytes(pin);
        bound = boundBytes(givenBound);
      } catch (err) {
        if (pin instanceof Uint8Array) pin.fill(0);
        bytes?.fill(0);
        throw err;
      } finally {
        wipeBound(givenBound);
      }
      const stopEngine = async () => {
        const e = engine;
        engine = null;
        if (e) await stopEngineChecked(e);
        await cancelStartup();
        await engineClosing;
      };
      let result;
      const destroying = session;
      try {
        result = await session.destroy(bytes, { stop: stopEngine, ...(bound ? { bound } : {}) });
      } catch (err) {
        await stopEngine();
        session.lock();
        session = null;
        sendLocked();
        endProcessAfterFatalStop();
        throw err;
      } finally {
        bytes.fill(0);
        wipeBound(bound);
      }
      endProcessAfterFatalStop();
      if (result.outcome !== 'deleted') {
        await new Promise((resolve) => { setTimeout(resolve, unlockFailureDelayMs); });
        return false;
      }
      deleteAfterLateStarts(destroying);
      session = null;
      torRestarting = false;
      updater?.stop();
      createPermit = true;
      halfUsed = null;
      await pushing;
      return {
        ...(twoDrivers ? { networks: networkChoices() } : {}),
        ...(twoHalves ? { halves: [...halves], half: await preselectedHalf({ creating: true }) } : {}),
        ...(vaultMode ? { containerSizes: containerSizeChoices() } : {}),
      };
    })),

    'chat:overview': async () => {
      if (!session) throw new InputError('locked');
      const network = await networkStatus();
      if (session && !engine) {
        return {
          online: false, contacts: [], requests: [], groups: [], network, capabilities: lanes.capabilities,
          ...(torFailed ? { torFailed: true, noNetwork: false } : { noNetwork: !torRestarting && !startup }),
          ...(startup ? { starting: true } : {}),
          ...halfView(),
          ...policyView(),
          ...wipePinView(),
          ...(twoDrivers ? { transports: startup ? lanes.running.map((d) => transportView(d, false)) : [], switchedOff: switchedOffView() } : {}),
        };
      }
      const e = requireEngine();
      return {
        ...(await ownToxId(e)),
        online: e.online,
        ...(e.nothingToConnect ? { idle: true } : {}),
        contacts: (await e.contacts()).map(viewOf),
        requests: e.pendingRequests().map((r) => requestView(phaseA(r))),
        groups: (await e.groups()).map(groupOf),
        network,
        capabilities: lanes.capabilities,
        ...halfView(),
        ...policyView(),
        ...wipePinView(),
        ...(twoDrivers ? {
          transports: e.transports().map((t) => transportView(lanes.running.find((d) => d.id === t.id), t.online, t.running === false, t.idle)),
          switchedOff: switchedOffView(),
        } : {}),
      };
    },

    'drivers:read': async () => {
      requireSwitchScreen();
      const runningNow = new Map((engine?.transports() ?? []).map((t) => [t.id, t.running]));
      const fixed = lanes.half === 'tor';
      return {
        drivers: lanes.set.map((d) => ({
          id: d.id, on: fixed || savedSwitches[d.id], startedOn: lanes.allSwitches[d.id], running: runningNow.get(d.id) === true, delivery: deliveryOf(d),
        })),
        ...(fixed ? { fixed } : {}),
      };
    },

    'drivers:write': (a) => serial(async () => {
      requireSwitchScreen();
      if (lanes.half === 'tor') throw new InputError(TOR_HALF_NETWORKS);
      const next = switchesArg(args(a).switches);
      await writeDriverSwitches(dataDir, next);
      Object.assign(savedSwitches, next);
      return true;
    }),

    'tor:read': async () => ({
      settings: { ...await readTorSettings(dataDir) },
      available: torAvailable,
      active: tor !== null,
      pasted: heldBridges === null ? null : pastedView(heldBridges),
    }),

    'tor:bridge-set': (a) => serial(async () => {
      requireBridgeHolder();
      try {
        heldBridges.set(args(a).text);
      } catch {
        throw new InputError('invalid request');
      }
      return true;
    }),

    'tor:bridge-clear': () => serial(async () => {
      requireBridgeHolder();
      heldBridges.clear();
      return true;
    }),

    'tor:retry': async (a) => {
      if (!session) throw new InputError('locked');
      const { bridge } = args(a);
      if (tor === null || halfUsed !== 'tor' || !TOR_RETRY_BRIDGES.includes(bridge)) throw new InputError('invalid request');
      stopStallWatch();
      reopenTorHalf({ bridge }).catch(() => {});
      return true;
    },

    'half:write': (a) => serial(async () => {
      if (session) throw new InputError('Lock first.');
      const { half } = args(a);
      if (!twoHalves || !halves.includes(half)) throw new InputError('invalid half');
      await writeRememberedHalf(dataDir, half);
      return true;
    }),

    'tor:write': (a) => serial(async () => {
      if (session) throw new InputError('Lock first.');
      let settings;
      try {
        settings = checkTorSettings(args(a).settings);
      } catch {
        throw new InputError('invalid request');
      }
      await writeTorSettings(dataDir, settings);
      return true;
    }),

    'settings:read': async () => {
      if (!session) throw new InputError('locked');
      return { settings: settingRows(policyBrand, resolvedPolicy, await readPolicyOverrides(dataDir, policyBrand)) };
    },

    'settings:write': (a) => serial(async () => {
      if (!session) throw new InputError('locked');
      const given = settingsArg(args(a).settings);
      await writePolicyOverrides(dataDir, { ...(await readPolicyOverrides(dataDir, policyBrand)), ...given }, policyBrand);
      return true;
    }),

    'chat:add': async (a) => {
      const { toxId, name, transport } = args(a);
      return viewOf(await requireEngine().addFriend(str(toxId, 'address', { max: 200 }), str(name, 'name', { max: 200 }), transportArg(transport)));
    },

    'chat:address': async (a) => safeLine(await requireEngine().myAddress(transportArg(args(a).transport))),

    'chat:invite': async (a) => {
      const e = requireEngine();
      const { name, transport } = args(a);
      const { contact, link } = await e.createInvitation(str(name, 'name', { max: 200 }), transportArg(transport));
      return { contact: viewOf(contact), link: safeLine(link) };
    },

    'chat:connect': async (a) => {
      const { link, name, transport } = args(a);
      return viewOf(await requireEngine().addContact(str(link, 'link', { max: MAX_LINK_CHARS }), str(name, 'name', { max: 200 }), transportArg(transport)));
    },

    'chat:accept': async (a) => {
      const e = requireEngine();
      const { name, transport } = args(a);
      return viewOf(await e.acceptRequest(requestRef(args(a)), str(name, 'name', { max: 200 }), transportArg(transport)));
    },

    'chat:decline': async (a) => {
      const e = requireEngine();
      await e.declineRequest(requestRef(args(a)), transportArg(args(a).transport));
      return true;
    },

    'chat:send': async (a) => {
      const { contactId, text } = args(a);
      return requireEngine().send(id(contactId), str(text, 'message', { max: MAX_TEXT_CHARS }));
    },

    'chat:react': async (a) => {
      const { contactId, target, gesture: g } = args(a);
      return requireEngine().sendReaction(id(contactId), reactionTarget(target), gesture(g));
    },

    'image:send': async (a) => {
      const { contactId, bytes, expiring } = args(a);
      const contact = id(contactId);
      const image = imageBytes(bytes);
      if (expiring !== undefined && typeof expiring !== 'boolean') throw new InputError('invalid expiring');
      if (twoDrivers && image.length > (imageMaxBytes(await driverOfContact(contact)) ?? Infinity)) throw new InputError(IMAGE_TOO_LARGE);
      return requireEngine().sendImage(contact, image, expiring === undefined ? {} : { expiring });
    },

    'vault:seal': async (a) => {
      const arg = args(a);
      const shape = sealShape(arg);
      if (!shape) throw new InputError('invalid seal request');
      const e = requireEngine();
      if (shape.includes('historyId')) return e.sealImage(id(arg.contactId), historyId(arg.historyId));
      if (shape.includes('imageId')) return e.sealShownImage(id(arg.contactId), mediaId(arg.imageId));
      return e.sealVaultImage(mediaId(arg.vaultId));
    },

    'vault:devices': async () => (await requireEngine().vaultDevices()).map(({
      name, fingerprint, label, purpose, at,
    }) => ({
      name, fingerprint, label: safeLine(label), purpose: purpose.map((token) => safeLine(token)), at,
    })),
    'vault:device-check': async (a) => {
      const { card } = args(a);
      if (typeof card !== 'string' || card.length > 4096) throw new InputError('invalid device card');
      const { fingerprint, label, purpose } = await requireEngine().describeDeviceCard(card);
      return { fingerprint, label: safeLine(label), purpose: purpose.map((token) => safeLine(token)) };
    },
    'vault:device-add': async (a) => {
      const { name, card, replace } = args(a);
      if (typeof card !== 'string' || card.length > 4096) throw new InputError('invalid device card');
      if (replace !== undefined && typeof replace !== 'boolean') throw new InputError('invalid replace');
      try {
        return await requireEngine().addVaultDevice(deviceName(name), card, { replace: replace === true });
      } catch (err) {
        if (err?.code !== 'DEVICE_EXISTS') throw err;
        return { exists: true, fingerprint: err.fingerprint, previous: err.previous };
      }
    },
    'vault:device-remove': async (a) => {
      await requireEngine().removeVaultDevice(deviceName(args(a).name));
      return true;
    },
    'vault:own-devices': async () => ownDeviceList(await requireEngine().ownDevices()),
    'vault:mark-own': async (a) => {
      const { contactId, digits } = args(a);
      if (typeof digits !== 'string' || digits.length > SAFETY_DIGITS_MAX) throw new InputError('invalid digits');
      try {
        return { devices: ownDeviceList(await requireEngine().markOwnDevice(id(contactId), digits)) };
      } catch (err) {
        if (!MARK_OWN_CODES.includes(err?.code)) throw err;
        return { code: err.code };
      }
    },
    'vault:unmark-own': async (a) => ({ devices: ownDeviceList(await requireEngine().unmarkOwnDevice(id(args(a).contactId))) }),
    'vault:send-own': async (a) => {
      const { vaultId, contactId } = args(a);
      try {
        return { outcome: await requireEngine().sendVaultFileToDevice(mediaId(vaultId), id(contactId)) };
      } catch (err) {
        if (!SEND_OWN_CODES.includes(err?.code)) throw err;
        return { outcome: err.code };
      }
    },
    'vault:send-choices': async (a) => sendChoiceList(await requireEngine().sendChoices(mediaId(args(a).vaultId))),
    'vault:from-devices': async () => deviceFileList(await requireEngine().deviceFiles()),
    'vault:from-devices-accept': async (a) => {
      try {
        return { vaultId: await requireEngine().acceptDeviceFile(storeId(args(a).id)) };
      } catch (err) {
        if (!DEVICE_FILE_CODES.includes(err?.code)) throw err;
        return { code: err.code };
      }
    },
    'vault:from-devices-discard': async (a) => {
      await requireEngine().discardDeviceFile(storeId(args(a).id));
      return true;
    },
    'vault:seal-for': async (a) => {
      const { vaultId, name } = args(a);
      return requireEngine().sealVaultImageFor(mediaId(vaultId), deviceName(name));
    },

    'ring:reset': async () => {
      await requireEngine().resetExpiringKeys();
      return true;
    },

    'vault:list': async () => (await requireEngine().vaultFiles()).map(({
      id: fileId, mime, bytes, w, h, at, exportable,
    }) => ({
      id: fileId, mime, bytes, w, h, at, exportable: exportable === true,
    })),
    'vault:keep': async (a) => {
      const arg = args(a);
      const ref = imageRef(arg, 'invalid keep request');
      return requireEngine().keepInVault(id(arg.contactId), ref);
    },
    'image:allow-export': async (a) => {
      const arg = args(a);
      const ref = imageRef(arg, 'invalid export request');
      const { id: imageId } = await requireEngine().allowExport(id(arg.contactId), ref);
      return { id: imageId };
    },
    'image:export': async (a) => {
      const arg = args(a);
      const ref = imageRef(arg, 'invalid export request');
      const { mime, bytes } = await requireEngine().exportImage(id(arg.contactId), ref);
      return { mime, bytes };
    },
    'image:ask-export': async (a) => {
      const arg = args(a);
      const ref = imageRef(arg, 'invalid export request');
      try {
        const { id: imageId } = await requireEngine().askExport(id(arg.contactId), ref);
        return { id: imageId };
      } catch (err) {
        if (err?.name !== 'VaultError' || err.code !== 'ALREADY_ASKED') throw err;
        return { already: true };
      }
    },
    'vault:export': async (a) => {
      const { mime, bytes } = await requireEngine().exportVaultImage(mediaId(args(a).vaultId));
      return { mime, bytes };
    },
    'vault:image': async (a) => {
      const { mime, bytes } = await requireEngine().vaultImage(mediaId(args(a).vaultId));
      return { mime, bytes };
    },
    'vault:remove': async (a) => {
      await requireEngine().removeFromVault(mediaId(args(a).vaultId));
      return true;
    },

    'vault:open': async (a) => {
      const { bytes } = args(a);
      if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > VAULT_FILE_MAX_BYTES) throw new InputError('invalid sealed file');
      const e = requireEngine();
      try {
        const { mime, bytes: image, expiresAt } = await e.openSealedFile(Uint8Array.from(bytes));
        return {
          status: 'opened', mime, bytes: image, expiresAt,
        };
      } catch (err) {
        if (err?.name !== 'VaultError' || !Object.hasOwn(SEALED_FILE_REFUSALS, err.code)) throw err;
        return { status: 'refused', reason: SEALED_FILE_REFUSALS[err.code] };
      }
    },

    'store:list': async () => (await requireEngine().storeFiles()).map((entry) => ({ ...storeEntryView(entry), title: safeLine(entry.title) })),
    'store:add': async (a) => {
      const e = requireEngine();
      const { mime, title, bytes } = args(a);
      if (!VAULT_MIME_TYPES.includes(mime)) throw new InputError('invalid type');
      if (title !== undefined) str(title, 'title', { min: 0, max: STORE_TITLE_INPUT_MAX });
      const file = storeBytes(bytes);
      try {
        return await e.addToStore({
          mime, title, size: file.length, read: async (position, length) => file.slice(position, position + length),
        });
      } finally {
        file.fill(0);
      }
    },
    'store:read': async (a) => {
      const e = requireEngine();
      const fileId = storeId(args(a).id);
      const { from, to } = storeRange(args(a));
      const size = await e.storeFileSize(fileId);
      if (to > size) throw new InputError('invalid range');
      return { size, bytes: await e.storeFile(fileId, { from, to }) };
    },
    'store:remove': async (a) => {
      await requireEngine().removeFromStore(storeId(args(a).id));
      return true;
    },
    'store:seal': async (a) => {
      const e = requireEngine();
      const fileId = storeId(args(a).id);
      const entry = (await e.storeFiles()).find((file) => file.id === fileId);
      if (!entry) throw new InputError('NOT_AVAILABLE');
      if (entry.bytes > STORE_FILE_MAX_BYTES) throw new InputError('TOO_LARGE');
      const pieces = [];
      let total = 0;
      for await (const piece of await e.sealStoreFile(fileId)) {
        total += piece.length;
        if (total > STORE_FILE_MAX_BYTES) throw new InputError('TOO_LARGE');
        pieces.push(piece);
      }
      return concatBytes(...pieces);
    },
    'store:card': async () => {
      const { text, fingerprint } = await requireEngine().storeCard();
      return { text: safeLine(text), fingerprint: safeLine(fingerprint) };
    },
    'store:upgrade-identity': async () => requireEngine().upgradeStoreIdentity(),
    'store:take': async (a) => {
      const e = requireEngine();
      const file = storeBytes(args(a).bytes);
      try {
        const { quarantineId } = await e.takeSealedFile({ size: file.length, read: async (position, length) => file.slice(position, position + length) });
        return { quarantineId };
      } finally {
        file.fill(0);
      }
    },
    'store:quarantine': async () => (await requireEngine().quarantined()).map(storeEntryView),
    'store:accept': async (a) => {
      await requireEngine().acceptQuarantined(storeId(args(a).id));
      return true;
    },
    'store:discard': async (a) => {
      await requireEngine().discardQuarantined(storeId(args(a).id));
      return true;
    },

    'image:fetch': async (a) => {
      const { contactId, id: imageId } = args(a);
      const e = requireEngine();
      const contact = id(contactId);
      const image = mediaId(imageId);
      if ((await driverOfContact(contact)).capabilities.media !== 'pieces') return e.fetchImage(contact, image);
      let result;
      try {
        result = await e.fetchImage(contact, image);
      } catch (err) {
        if (err?.code === 'NOT_READY') return { id: image, status: 'arriving' };
        throw err;
      }
      return { id: image, status: result?.status === 'kept' ? 'kept' : 'ready' };
    },

    'chat:safety': async (a) => requireEngine().safetyNumber(id(args(a).contactId)),
    'chat:verify': async (a) => viewOf(await requireEngine().verify(id(args(a).contactId))),
    'chat:accept-key': async (a) => {
      const { contactId, change } = args(a);
      return viewOf(await requireEngine().acceptKeyChange(id(contactId), str(change, 'key change', { max: 64 })));
    },
    'chat:reject-key': async (a) => viewOf(await requireEngine().rejectKeyChange(id(args(a).contactId))),
    'chat:undo-refusal': async (a) => viewOf(await requireEngine().undoRefusal(id(args(a).contactId))),
    'chat:rotate': async (a) => viewOf(await requireEngine().rotateKey(id(args(a).contactId))),
    'chat:offer-route': async (a) => {
      const { contactId, transport } = args(a);
      const e = requireEngine();
      const contact = id(contactId);
      if (transport === undefined) throw new InputError('invalid network');
      return viewOf(await e.offerRoute(contact, transportArg(transport)));
    },
    'chat:accept-route': async (a) => viewOf(await requireEngine().acceptRouteOffer(id(args(a).contactId))),
    'chat:decline-route': async (a) => viewOf(await requireEngine().declineRouteOffer(id(args(a).contactId))),
    'chat:withdraw-route': async (a) => viewOf(await requireEngine().withdrawRouteOffer(id(args(a).contactId))),
    'chat:route-policy': async (a) => {
      const { contactId, policy: chosen, consent } = args(a);
      const e = requireEngine();
      return viewOf(await e.setRoutePolicy(id(contactId), routePolicy(chosen), { consent: fallbackConsent(consent) }));
    },
    'chat:remove': async (a) => {
      await requireEngine().removeContact(id(args(a).contactId));
      return true;
    },

    'chat:history': async (a) => (await requireEngine().history(id(args(a).contactId))).flatMap((line) => {
      if (!line.image) return [line];
      const image = historyImageView(line.image);
      return image ? [{ ...line, image }] : [];
    }).map((line) => (line.image
      ? {
        id: line.id, kind: line.kind, image: line.image, at: line.at, ...routeOf(line.route), expiresAt: Number.isFinite(line.expiresAt) ? line.expiresAt : null,
      }
      : line.r
      ? {
        id: line.id, kind: line.kind, r: { target: line.r.target, gesture: line.r.gesture }, at: line.at,
      }
      : {
        id: line.id,
        kind: line.kind,
        text: safeText(line.text),
        at: line.at,
        warnings: line.warnings.map(messageWarningText),
        ...routeOf(line.route),
        expiresAt: Number.isFinite(line.expiresAt) ? line.expiresAt : null,
        ...(line.target === undefined ? {} : { target: line.target }),
        ...(line.kind === 'out' ? { status: line.status } : {}),
      })),
    'chat:delete': async (a) => {
      const { contactId, historyId: kept, imageId } = args(a);
      if (imageId !== undefined) await requireEngine().deleteImage(id(contactId), mediaId(imageId));
      else await requireEngine().deleteMessage(id(contactId), historyId(kept));
      return true;
    },
    'chat:clear': async (a) => {
      await requireEngine().clearHistory(id(args(a).contactId));
      return true;
    },
    'chat:clear-all': async () => {
      await requireEngine().clearAllHistory();
      return true;
    },
    'chat:retention': async (a) => {
      const { contactId, retention } = args(a);
      if (typeof retention !== 'string' || !Object.hasOwn(RETENTION_MS, retention)) throw new InputError('invalid retention');
      return viewOf(await requireEngine().setRetention(id(contactId), retention));
    },
  };

  Object.assign(handlers, {
    'group:create': async (a) => {
      const { name, invitePolicy, transport } = args(a);
      const e = requireEngine();
      const groupName = str(name, 'group name', { max: 200 });
      const chosenPolicy = invitePolicy === undefined ? undefined : policy(invitePolicy);
      return groupOf(await e.createGroup(groupName, chosenPolicy, transportArg(transport)));
    },
    'group:invite': async (a) => groupOf(await requireEngine().inviteToGroup(groupId(args(a).groupId), id(args(a).contactId))),
    'group:accept': async (a) => groupOf(await requireEngine().acceptGroupInvite(groupId(args(a).groupId))),
    'group:decline': async (a) => {
      await requireEngine().declineGroupInvite(groupId(args(a).groupId));
      return true;
    },
    'group:send': async (a) => {
      const { groupId: gid, text } = args(a);
      return requireEngine().sendGroup(groupId(gid), str(text, 'message', { max: MAX_TEXT_CHARS }));
    },
    'group:leave': async (a) => {
      await requireEngine().leaveGroup(groupId(args(a).groupId));
      return true;
    },
    'group:remove': async (a) => {
      const { groupId: gid, memberId } = args(a);
      return groupOf(await requireEngine().removeFromGroup(groupId(gid), groupId(memberId)));
    },
    'group:policy': async (a) => {
      const { groupId: gid, invitePolicy } = args(a);
      return groupOf(await requireEngine().setGroupInvitePolicy(groupId(gid), policy(invitePolicy)));
    },
    'group:propose': async (a) => {
      const {
        groupId: gid, contactId, name, address, link,
      } = args(a);
      const e = requireEngine();
      let target;
      if (contactId !== undefined) target = { contactId: id(contactId) };
      else if (lanes.introductions.size > 1 ? link !== undefined : lanes.driver.capabilities.groupIntroduction === 'link') target = { name: str(name, 'name', { max: 200 }), link: str(link, 'link', { max: MAX_LINK_CHARS }) };
      else target = { name: str(name, 'name', { max: 200 }), address: str(address, 'address', { max: 200 }) };
      await e.proposeToGroup(groupId(gid), target);
      return true;
    },
    'group:history': async (a) => (await requireEngine().groupHistory(groupId(args(a).groupId))).map((line) => ({
      id: line.id,
      kind: line.kind,
      text: safeText(line.text),
      at: line.at,
      ...(line.kind === 'in' ? { from: safeLine(line.from ?? '') } : { status: line.status }),
    })),
    'group:delete': async (a) => {
      const { groupId: gid, historyId: kept } = args(a);
      await requireEngine().deleteGroupMessage(groupId(gid), historyId(kept));
      return true;
    },
  });

  if (updater) {
    handlers['updates:read'] = async () => {
      await updater.cleared;
      return { settings: { ...await readUpdateSettings(dataDir) }, ...updater.view() };
    };
    handlers['updates:write'] = (a) => serial(async () => {
      if (session) throw new InputError('Lock first.');
      let settings;
      try {
        settings = checkUpdateSettings(args(a).settings);
      } catch {
        throw new InputError('invalid request');
      }
      await writeUpdateSettings(dataDir, settings);
      return true;
    });
    handlers['updates:download'] = async () => {
      if (!session) throw new InputError('locked');
      if (torRestarting) throw new InputError(TOR_RESTARTING);
      return updater.download();
    };
    handlers['updates:check'] = async () => {
      if (!session) throw new InputError('locked');
      if (torRestarting) throw new InputError(TOR_RESTARTING);
      return updater.checkNow();
    };
  }

  handlers['profile:change-credentials'] = (a) => changePins(args(a));
  handlers['profile:keep-wipe-pin'] = (a) => keepWipePin(args(a));
  handlers['profile:not-moved-seen'] = () => serial(async () => {
    if (!session) throw new InputError('Locked.');
    session.notMoved = null;
    return true;
  });
  if (nativeCredentials) {
    handlers['profile:rekey'] = async (a) => {
      const all = await roomBindings();
      return all ? toggleRoomScreenLock(all.rooms, args(a)) : rekey(args(a));
    };
    handlers['profile:binding-ids'] = async () => {
      const all = await roomBindings();
      return all ? withKeepBindingId(await bindingIdsNow(all)) : null;
    };
  }

  const wrapped = {};
  for (const [channel, fn] of Object.entries(handlers)) {
    const needed = CHANNEL_CAPABILITY[channel];
    wrapped[channel] = async (arg) => {
      try {
        const asked = args(arg).transport;
        const gate = (asked !== undefined && lanes.capsByTransport.get(asked)) || lanes.capabilities;
        if (needed && !gate[needed]) throw new InputError(REFUSED[needed]);
        return { ok: true, value: await fn(arg) };
      } catch (err) {
        return { ok: false, error: safeLine(err?.message ?? 'Something went wrong.') };
      } finally {
        if (START_AFTER_ANSWER_CHANNELS.has(channel)) startAfterTheAnswer();
      }
    };
  }

  return {
    handlers: wrapped,
    channels: Object.keys(wrapped),
    get capabilities() { return lanes.capabilities; },
    lock: () => lock(),
    get unlocked() { return session !== null; },
    async idle() {
      await settling;
      await engine?.idle();
      await pushing;
    },
    async close() {
      await lock();
      await profiles?.close();
      profiles = null;
    },
  };
}
