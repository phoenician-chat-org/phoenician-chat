import BRAND from './brand.js';

// Takes the injected port off window, so nothing else on the page can post to it.
const port = window.phoenicianPort;
delete window.phoenicianPort;

let nextId = 1;
const pending = new Map();
let onEvent = null;
const early = []; // events pushed before app.js subscribed

const BASE64_CHUNK = 0x8000;

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
  return btoa(binary);
}

function fromBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const bytesAsBase64 = (_key, value) => (value instanceof Uint8Array ? toBase64(value) : value);

function withBytes(event) {
  if (event?.type !== 'image:data' || typeof event.bytes !== 'string') return event;
  try {
    return { ...event, bytes: fromBase64(event.bytes) };
  } catch {
    return null;
  }
}

port.onmessage = (message) => {
  let data;
  try {
    data = JSON.parse(message.data);
  } catch {
    return;
  }
  if (data && typeof data.id === 'number' && pending.has(data.id)) {
    pending.get(data.id)(data.result);
    pending.delete(data.id);
  } else if (data && data.event) {
    const event = withBytes(data.event);
    if (!event) return;
    if (onEvent) onEvent(event);
    else if (early.length < 256) early.push(event);
  }
};

const call = (channel) => (arg) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  port.postMessage(JSON.stringify({ id, channel, arg: arg ?? null }, bytesAsBase64));
});

const native = call;

const withResultBytes = (pick, put) => (method) => async (arg) => {
  const result = await method(arg);
  if (!result?.ok || typeof pick(result.value) !== 'string') return result;
  try {
    return { ...result, value: put(result.value, fromBase64(pick(result.value))) };
  } catch {
    return { ok: false, error: 'invalid reply' };
  }
};
const bytesValue = withResultBytes((value) => value, (_value, bytes) => bytes);
const bytesField = withResultBytes((value) => value?.bytes, (value, bytes) => ({ ...value, bytes }));

window[BRAND.bridgeName] = Object.freeze({
  state: call('app:state'),
  createProfile: call('profile:create'),
  unlock: call('profile:unlock'),
  unlockProgress: call('unlock:progress'),
  lock: call('session:lock'),
  newIdentity: call('profile:new-identity'),
  changeCredentials: call('profile:change-credentials'),
  keepWipePin: call('profile:keep-wipe-pin'),
  notMovedSeen: call('profile:not-moved-seen'),
  overview: call('chat:overview'),
  addFriend: call('chat:add'),
  myAddress: call('chat:address'),
  invite: call('chat:invite'),
  connect: call('chat:connect'),
  acceptRequest: call('chat:accept'),
  declineRequest: call('chat:decline'),
  send: call('chat:send'),
  react: call('chat:react'),
  sendImage: call('image:send'),
  fetchImage: call('image:fetch'),
  safetyNumber: call('chat:safety'),
  verify: call('chat:verify'),
  acceptKey: call('chat:accept-key'),
  rejectKey: call('chat:reject-key'),
  undoRefusal: call('chat:undo-refusal'),
  rotateKey: call('chat:rotate'),
  offerRoute: call('chat:offer-route'),
  acceptRoute: call('chat:accept-route'),
  declineRoute: call('chat:decline-route'),
  withdrawRoute: call('chat:withdraw-route'),
  setRoutePolicy: call('chat:route-policy'),
  removeContact: call('chat:remove'),
  history: call('chat:history'),
  deleteMessage: call('chat:delete'),
  sealImage: bytesValue(call('vault:seal')),
  openSealedFile: bytesField(call('vault:open')),
  vaultFiles: call('vault:list'),
  resetExpiringKeys: call('ring:reset'),
  vaultDevices: call('vault:devices'),
  checkDeviceCard: call('vault:device-check'),
  addVaultDevice: call('vault:device-add'),
  removeVaultDevice: call('vault:device-remove'),
  sealVaultImageFor: bytesValue(call('vault:seal-for')),
  ownDevices: call('vault:own-devices'),
  markOwnDevice: call('vault:mark-own'),
  unmarkOwnDevice: call('vault:unmark-own'),
  sendVaultFileToDevice: call('vault:send-own'),
  sendChoices: call('vault:send-choices'),
  deviceFiles: call('vault:from-devices'),
  acceptDeviceFile: call('vault:from-devices-accept'),
  discardDeviceFile: call('vault:from-devices-discard'),
  keepInVault: call('vault:keep'),
  allowExport: call('image:allow-export'),
  exportImage: bytesField(call('image:export')),
  askExport: call('image:ask-export'),
  exportVaultImage: bytesField(call('vault:export')),
  vaultImage: bytesField(call('vault:image')),
  removeFromVault: call('vault:remove'),
  storeFiles: call('store:list'),
  addToStore: call('store:add'),
  readStoreFile: bytesField(call('store:read')),
  removeFromStore: call('store:remove'),
  sealStoreFile: bytesValue(call('store:seal')),
  storeCard: call('store:card'),
  upgradeStoreIdentity: call('store:upgrade-identity'),
  takeSealedFile: call('store:take'),
  quarantined: call('store:quarantine'),
  acceptQuarantined: call('store:accept'),
  discardQuarantined: call('store:discard'),
  clearHistory: call('chat:clear'),
  clearAllHistory: call('chat:clear-all'),
  setRetention: call('chat:retention'),
  createGroup: call('group:create'),
  inviteToGroup: call('group:invite'),
  acceptGroupInvite: call('group:accept'),
  declineGroupInvite: call('group:decline'),
  sendGroup: call('group:send'),
  leaveGroup: call('group:leave'),
  removeFromGroup: call('group:remove'),
  setGroupPolicy: call('group:policy'),
  proposeToGroup: call('group:propose'),
  groupHistory: call('group:history'),
  deleteGroupMessage: call('group:delete'),
  driverSwitches: call('drivers:read'),
  setDriverSwitches: call('drivers:write'),
  settings: call('settings:read'),
  setSettings: call('settings:write'),
  torSettings: call('tor:read'),
  setTorSettings: call('tor:write'),
  setHalf: call('half:write'),
  setTorBridges: call('tor:bridge-set'),
  clearTorBridges: call('tor:bridge-clear'),
  retryTor: call('tor:retry'),
  updateSettings: call('updates:read'),
  setUpdateSettings: call('updates:write'),
  downloadUpdate: call('updates:download'),
  checkUpdates: call('updates:check'),
  openCredentials: native('credentials:open'),
  openNewIdentity: native('new-identity:open'),
  openScanner: native('scan:open'),
  canInstallUpdates: native('updates:install-allowed'),
  allowUpdateInstalls: native('updates:allow-installs'),
  saveImage: native('image:save'),
  copyMessage: native('text:copy'),
  pickSealedFile: bytesValue(native('vault:pick')),
  onEvent: (callback) => {
    onEvent = callback;
    for (const event of early.splice(0)) callback(event);
  },
});
