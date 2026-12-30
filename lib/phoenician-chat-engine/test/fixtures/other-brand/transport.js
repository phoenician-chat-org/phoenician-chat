import { ownLookInput } from './look.js';
import { SIMPLEX_IMAGE_LIMITS, TOX_IMAGE_LIMITS } from './image.js';

export const HOST_CAPABILITY_NAMES = Object.freeze(['presence', 'history', 'retention', 'addById', 'invite', 'address', 'images']);
export const CAPABILITY_NAMES = Object.freeze([...HOST_CAPABILITY_NAMES, 'scan']);

const HOSTS = Object.freeze([
  Object.freeze({
    global: 'toxPhoenician', carrier: 'Tox', appName: 'Other App Tox', imageLimits: TOX_IMAGE_LIMITS,
  }),
  Object.freeze({
    global: 'simplexPhoenician', carrier: 'SimpleX relays, which hold it until the other app collects it', appName: 'Other App SimpleX', imageLimits: SIMPLEX_IMAGE_LIMITS,
  }),
]);

export function capabilitiesOf(overview, appState = null) {
  const given = overview?.capabilities;
  return Object.freeze({
    ...Object.fromEntries(HOST_CAPABILITY_NAMES.map((name) => [name, given?.[name] === true])),
    scan: appState?.scanner === 'native',
  });
}

export function findHost(win) {
  for (const {
    global, carrier, appName, imageLimits,
  } of HOSTS) {
    if (win?.[global] && typeof win[global] === 'object') {
      return {
        api: win[global], carrier, appName, imageLimits,
      };
    }
  }
  return {
    api: null, carrier: '', appName: 'Other App', imageLimits: SIMPLEX_IMAGE_LIMITS,
  };
}

export function awakeOf(contact, capabilities) {
  return capabilities.presence ? !!contact?.online : !!contact?.ready;
}

export function requestView(request) {
  if (typeof request?.publicKey === 'string' && request.publicKey) {
    return Object.freeze({ kind: 'key', publicKey: request.publicKey, ref: Object.freeze({ publicKey: request.publicKey }) });
  }
  if (Number.isSafeInteger(request?.requestId)) {
    return Object.freeze({ kind: 'address', receivedAt: request.receivedAt, ref: Object.freeze({ requestId: request.requestId }) });
  }
  return null;
}

export const MISSING_CHANNEL = 'This version of the app cannot do that.';

export function createTransport({ api, carrier = '', imageLimits = SIMPLEX_IMAGE_LIMITS }) {
  let appState = null;
  let capabilities = capabilitiesOf(null);

  async function call(method, arg) {
    if (typeof api?.[method] !== 'function') throw new Error(MISSING_CHANNEL);
    const result = await api[method](arg);
    if (!result?.ok) throw new Error(result?.error ?? MISSING_CHANNEL);
    return result.value;
  }

  return {
    call,
    carrier,
    imageLimits,
    get capabilities() {
      return capabilities;
    },
    async state() {
      appState = await call('state');
      capabilities = capabilitiesOf(null, appState);
      return appState;
    },
    async overview() {
      const o = await call('overview');
      capabilities = capabilitiesOf(o, appState);
      const ownId = capabilities.addById && typeof o.myToxId === 'string' ? o.myToxId : '';
      return {
        ownId,
        ownLookInput: capabilities.addById ? ownLookInput(ownId) : '',
        contacts: (o.contacts ?? []).map((c) => ({ ...c, online: awakeOf(c, capabilities) })),
        requests: (o.requests ?? []).map(requestView).filter(Boolean),
        network: o.network,
        groups: o.groups ?? [],
      };
    },
    addById: ({ id, name }) => call('addFriend', { toxId: id, name }),
    invite: ({ name }) => call('invite', { name }),
    connect: ({ link, name }) => call('connect', { link, name }),
    myAddress: () => call('myAddress'),
    openScanner: () => call('openScanner'),
    acceptRequest: (request, name) => call('acceptRequest', { ...request.ref, name }),
    declineRequest: (request) => call('declineRequest', { ...request.ref }),
    async sendImage({ contactId, bytes }) {
      if (!capabilities.images) throw new Error(MISSING_CHANNEL);
      return call('sendImage', { contactId, bytes });
    },
    async fetchImage({ contactId, id }) {
      if (!capabilities.images) throw new Error(MISSING_CHANNEL);
      return call('fetchImage', { contactId, id });
    },
    onEvent: (callback) => api?.onEvent?.(callback),
    async history(contactId) {
      return capabilities.history ? call('history', { contactId }) : [];
    },
    async groupHistory(groupId) {
      return typeof api?.groupHistory === 'function' ? call('groupHistory', { groupId }) : [];
    },
  };
}
