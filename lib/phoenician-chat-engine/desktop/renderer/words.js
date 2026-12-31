const KEY_CHANGED = Object.freeze({ bar: 'new key', sheet: 'new key', warn: true });
const KEYS_CHANGING = Object.freeze({ bar: 'keys changing', sheet: 'keys changing', warn: true });
const LINK_UNUSED = Object.freeze({ bar: 'link not used yet', sheet: 'link not used yet', warn: false });
const WAITING = Object.freeze({ bar: 'waiting for them to accept', sheet: 'waiting for them to accept', warn: false });
const NEW_KEY_SENT = Object.freeze({ bar: 'new key sent', sheet: 'new key sent', warn: false });
const CHECKED = Object.freeze({ bar: 'safety number checked', sheet: 'safety number checked', warn: false });
const NO_WORDS = Object.freeze({ bar: null, sheet: null, warn: false });

export function keysChangedAgainWords(name) {
  return `${name}'s key changed again before the last change finished.`;
}

export function keysKeepChangingWords(name) {
  return `${keysChangedAgainWords(name)} Make a new key, and ask ${name} by voice or in person to accept it.`;
}

export const SAFETY_GROUPS_PER_ROW = 4;

export function safetyNumberRows(digits) {
  const groups = String(digits).split(' ').filter(Boolean);
  const rows = [];
  for (let at = 0; at < groups.length; at += SAFETY_GROUPS_PER_ROW) rows.push(groups.slice(at, at + SAFETY_GROUPS_PER_ROW));
  return rows;
}

export const DELIVERY_WORDS = Object.freeze({
  direct: 'Direct connection: messages go between the two devices over the network\'s peer-to-peer routing, so both need to be online.',
  relays: 'Relays: messages are held on relay servers until the other device collects them, so the other person does not need to be online.',
});

export const DIRECT_ADDRESS_WORDS = 'A contact\'s device can see the IP address this app connects from.';

function routeDeliveryWords(delivery, half) {
  const said = deliveryWords(delivery);
  return delivery === 'direct' && half !== 'tor' ? `${said} ${DIRECT_ADDRESS_WORDS}` : said;
}

export const HALF_WORDS = Object.freeze({
  tor: Object.freeze({ label: 'Tor', hint: 'Connects only through Tor\'s SOCKS proxy, by default on 127.0.0.1:9050.' }),
  direct: Object.freeze({ label: 'Direct', hint: 'Connects directly. A contact on a direct connection can see this device\'s address.' }),
});

export const TOR_WORDS = Object.freeze({
  advanced: 'Advanced Tor Options',
  builtInHint: 'Connects only through Tor. Your network provider can see that this device connects to Tor, unless a bridge is used in Advanced Tor Options.',
  bridge: Object.freeze({
    label: 'Bridge',
    choices: Object.freeze({ none: 'None', obfs4: 'obfs4', snowflake: 'Snowflake' }),
    hint: 'A bridge changes how the connection to Tor looks to the network and can get past some blocks.',
  }),
  given: Object.freeze({
    label: 'A bridge I was given',
    hint: 'Paste up to four bridge lines (obfs4, WebTunnel or Snowflake). A bridge you were given is used for every profile on this device, whichever PIN unlocks it. It is kept until you close the app and is not saved. While Tor runs, Tor\'s working files hold the bridge\'s address. They are deleted when you lock and when the app starts. The bridge\'s operator, and whoever gave you the bridge, can tell that this device connects to it.',
    use: 'Use',
    scan: 'Scan',
    remove: 'Remove',
    held: (count, kinds) => `Bridges you were given: ${count} (${kinds.join(', ')}). The lines are not shown again.`,
    refused: 'These are not bridge lines this app can use. Paste up to four obfs4, WebTunnel or Snowflake lines, one per line.',
  }),
  forget: Object.freeze({
    label: 'Forget Tor\'s files at every start',
    hint: 'Tor keeps its own working files on this device, outside your profiles. They show that Tor was used and roughly when, and unlocking does not change them. On: they are emptied before Tor starts. Tor then picks new entry relays every time, which Tor\'s documentation advises against.',
  }),
  own: Object.freeze({
    label: 'Use my own Tor',
    hint: 'Off: the Tor built into this app, which is updated with the app. On: a Tor you run yourself at 127.0.0.1:9050.',
  }),
  starting: (percent) => `Tor is starting (${percent}%)`,
  stalled: Object.freeze({
    text: (kind) => {
      const over = { obfs4: ' over the obfs4 bridge', snowflake: ' over the Snowflake bridge', given: ' over the bridge you were given' }[kind];
      return over ? `Tor has not finished starting${over}. It may be blocked or slow. These choices last until you lock.` : 'Tor has not finished starting. These choices last until you lock.';
    },
    again: 'Try again',
    without: 'Try without a bridge',
    use: (label) => `Try ${label}`,
  }),
  notStarted: 'The built-in Tor did not start, so this can\'t connect. Lock and unlock to try again.',
  upgrade: 'Tor reports that this version of it is no longer recommended. Update the app, or use your own Tor.',
});

export const ROUTE_WORDS = Object.freeze({ tor: 'via Tor', direct: 'without Tor', bridge: 'via a Tor bridge' });

export const TOR_LINE_WORDS = Object.freeze({
  starting: 'Connecting to Tor…',
  up: 'Connected to Tor',
  bridge: 'Connected to a Tor bridge',
  down: 'Not connected to Tor',
});

export const NETWORK_STATUS_WORDS = Object.freeze({
  connected: (labels) => `${labels} connected`,
  connecting: (labels) => `${labels} connecting…`,
});

export const lookingForWords = (name, minutes) => (minutes < 1 ? `Looking for ${name}…` : `Looking for ${name}… (${minutes} min)`);

export const NETWORK_STATE_WORDS = Object.freeze({
  connected: 'Connected',
  connecting: 'Connecting…',
  ready: 'Ready',
  failed: 'Failed to Connect',
  disabled: 'Disabled',
});

export const contactingRelayWords = (label) => (label ? `Contacting the ${label} relay…` : 'Contacting the relay…');

export const SWITCH_STATE_WORDS = Object.freeze({ on: 'On', off: 'Off' });

export function halvesWords(labels = []) {
  const ids = labels.length === 2 ? `a separate pair of ${labels[0]} and ${labels[1]} IDs`
    : labels.length === 1 ? `a separate ${labels[0]} ID`
      : 'separate IDs';
  return `While connected to Tor, you will have ${ids}. You will not share contacts, addresses, and conversations with your non-Tor connected profile.`;
}

export const SAVE_FAILED_WORDS = 'Couldn\'t save. Unlock again.';

export const START_FAILED_WORDS = 'A network could not start. Unlock to try again.';

export const NEXT_UNLOCK_WORDS = 'A change takes effect the next time you unlock.';

export const NEXT_START_WORDS = 'A change takes effect the next time the app starts.';

export const NOT_VERIFIED_WORDS = 'not verified';

export const SETTING_WORDS = Object.freeze({
  verificationProminent: Object.freeze({
    name: 'safety-number',
    label: 'Safety number on the contact screen',
    values: Object.freeze([[true, 'on', 'Shown'], [false, 'off', 'Behind the Safety number button']]),
  }),
  retentionDefault: Object.freeze({
    name: 'retention',
    label: 'Kept messages for a new contact',
    values: Object.freeze([['off', 'off', 'Disappearing'], ['1h', '1h', 'Keep 1 hour'], ['1d', '1d', 'Keep 1 day'], ['1w', '1w', 'Keep 1 week'], ['forever', 'forever', 'Keep until cleared']]),
  }),
  offerTox: Object.freeze({
    name: 'offer-direct',
    label: 'Offer direct route on the contact screen',
    values: Object.freeze([['off', 'off', 'Not shown'], ['offer', 'on', 'Shown']]),
  }),
});

export function settingWords(key) {
  return Object.hasOwn(SETTING_WORDS, key ?? '') ? SETTING_WORDS[key] : null;
}

export function shownSettings(keys) {
  return (Array.isArray(keys) ? keys : []).filter((key) => settingWords(key) !== null);
}

export function verificationProminent(policy) {
  return policy?.verificationProminent !== false;
}

export const CHANGE_LATER_WORDS ='You can change this later in Networks.';

export function addByIdOffWords({ label, ownId }) {
  return `To add a contact by their ${ownId}, switch ${label} on in Networks. ${NEXT_UNLOCK_WORDS}`;
}

export const MY_ADDRESS_WORDS = 'My address';

const KEPT_FOR_AS_LONG = 'Sealed messages remain on this device for as long as you choose';

const KEEP_MESSAGES_DEFAULTS = Object.freeze({
  '1h': `${KEPT_FOR_AS_LONG}, an hour by default.`,
  '1d': `${KEPT_FOR_AS_LONG}, a day by default.`,
  '1w': `${KEPT_FOR_AS_LONG}, a week by default.`,
  forever: `${KEPT_FOR_AS_LONG}; by default until you clear them.`,
  off: `${KEPT_FOR_AS_LONG}; by default they are not kept.`,
});

export function keepMessagesWords(retention) {
  return KEEP_MESSAGES_DEFAULTS[Object.hasOwn(KEEP_MESSAGES_DEFAULTS, retention ?? '') ? retention : '1d'];
}

export const ONE_TIME_CODE_WORDS = 'One-Time Code';

export function myNetworkIdWords(label) {
  return `My ${label} ID`;
}

export const USE_CODE_WORDS = 'Use Contact Code';
export const SCAN_QR_WORDS = 'Scan QR';
export const ENTER_MANUALLY_WORDS = 'Enter Manually';
export const SAVE_QR_IMAGE_WORDS = 'Save QR image';
export const COPY_QR_IMAGE_WORDS = 'Copy QR image';
export const COPIED_WORDS = 'Copied';
export const NOT_COPIED_WORDS = 'Couldn\'t copy';
export const NOT_SAVED_WORDS = 'Not saved';
export const OPEN_QR_IMAGE_WORDS = 'Open QR image';

const QR_READ_ERROR_WORDS = Object.freeze({
  TOO_LARGE: 'This image is too large to read.',
  TIMEOUT: 'Reading took too long; try a cropped image.',
  NOT_FOUND: 'No QR code found in this image.',
});

export function qrReadErrorWords(code) {
  return QR_READ_ERROR_WORDS[code] ?? QR_READ_ERROR_WORDS.NOT_FOUND;
}

export function addNetworkContactTitle(label) {
  return `Add ${label} Contact`;
}

export function addNetworkContactWords(label) {
  return `+ ${addNetworkContactTitle(label)}`;
}

export function newNetworkGroupTitle(label) {
  return `New ${label} Group`;
}

export function newNetworkGroupWords(label) {
  return `+ ${newNetworkGroupTitle(label)}`;
}

export function groupNetworkWords(label) {
  return `Group messages go over ${label}.`;
}

export function oneTimeLinkHintWords(label) {
  return `For one person, an invitation link is better: it works only once. Make one with "${addNetworkContactWords(label)}", then "${ONE_TIME_CODE_WORDS}".`;
}

export function deliveryWords(delivery) {
  return Object.hasOwn(DELIVERY_WORDS, delivery ?? '') ? DELIVERY_WORDS[delivery] : '';
}

export const OFFER_RELAY_WORDS = 'Offer relay route';

export function offerRelayWords({ name, label }) {
  return `${name} gets a ${label} connection to you that no other contact has, and can accept or decline it. ${DELIVERY_WORDS.relays}`;
}

export const OFFER_DIRECT_WORDS = 'Offer direct route';

export function offerDirectWords({ name, label, half }) {
  return `${name} gets your ${label} address, the same one your other ${label} contacts have, and can accept or decline it. ${routeDeliveryWords('direct', half)}`;
}

export function outgoingOfferWords({ name, label }) {
  return `Offered ${name} a ${label} route. Waiting for their answer.`;
}

export const WITHDRAW_OFFER_WORDS = 'Withdraw';

export function withdrawOfferWords({ name, label, byAddress = true }) {
  if (!byAddress) return `The ${label} link you sent ${name} stops working, and you can offer a new one.`;
  return `${name} already has your ${label} address. If they accept after this, their answer is shown to you as an offer to accept or decline.`;
}

export function directOfferShown(policy) {
  return policy?.offerTox === 'offer';
}

export function routeOfferWords({
  name, label, delivery, byAddress, half,
}) {
  const holds = byAddress
    ? `If you accept, ${name} gets your ${label} address, the same one your other ${label} contacts have.`
    : `If you accept, ${name} gets a ${label} connection to you that no other contact has.`;
  return [`${name} offered ${label} as a second route to each other.`, holds, routeDeliveryWords(delivery, half)];
}

export const ROUTE_POLICY_WORDS = 'Send over';

export const CHAT_MENU_WORDS = 'More';

const ROUTE_WAY_WORDS = Object.freeze({ direct: 'direct to the contact', relays: 'through a relay' });

export const FALLBACK_PENDING_WORDS = `Messages go ${ROUTE_WAY_WORDS.relays} until you confirm.`;

export const CONFIRM_FALLBACK_WORDS = 'Confirm';

export function fallbackAsked(policy) {
  return policy?.firstFallback === 'ask';
}

const wayOf = (delivery) => (Object.hasOwn(ROUTE_WAY_WORDS, delivery ?? '') ? ROUTE_WAY_WORDS[delivery] : null);

export function routePolicyChoices(routes) {
  const only = routes.map(({ id, label, delivery }) => {
    const way = wayOf(delivery);
    return [id, way ? `${label} only: ${way}` : `${label} only`];
  });
  const deliveries = new Set(routes.map((r) => r.delivery));
  const either = deliveries.has('direct') && deliveries.has('relays')
    ? `Either: ${ROUTE_WAY_WORDS.direct} when it can be reached, otherwise ${ROUTE_WAY_WORDS.relays}`
    : 'Either route';
  return [...only, ['auto', either]];
}

export function switchWords({ on, startedOn, running }) {
  if (on && running) return 'On.';
  if (on && !startedOn) return 'Starts the next time you unlock.';
  if (on) return 'On, but it is not running. Lock and unlock to try it again.';
  return running ? 'Stops the next time you unlock.' : 'Off.';
}

export function stateWords(contact, { presence = true, newKeyMade = false } = {}) {
  if (contact.keyChangePending) return KEY_CHANGED;
  if (contact.keysKeepChanging) return KEYS_CHANGING;
  if (contact.status === 'pending' || (!presence && contact.connected === false)) return LINK_UNUSED;
  if (contact.handshake !== 'complete') return newKeyMade ? NEW_KEY_SENT : WAITING;
  if (contact.verified) return CHECKED;
  return NO_WORDS;
}

const EXPIRING_IMAGE_TIME = Object.freeze({
  off: '1 hour', '1h': '1 hour', '1d': '1 day', '1w': '1 week', forever: '1 day',
});

export function imageExpiryWords(retention) {
  const time = EXPIRING_IMAGE_TIME[retention] ?? EXPIRING_IMAGE_TIME['1d'];
  return {
    title: 'Send image',
    expiring: `Expiring (${time})`,
    nonExpiring: 'Non-expiring',
    expiringText: `Expiring: deleted from both devices after ${time}, and it can't be saved as a file.`,
    nonExpiringText: 'Non-expiring: no deadline. It still leaves the chat with the chat\'s other kept messages.',
    defaultExpiring: retention !== 'forever',
  };
}

export function exportWords({ name, product }) {
  return {
    allow: 'Allow export',
    allowAgain: 'Export allowed · send again',
    allowTitle: 'Allow export of this file?',
    allowText: `${name} will be able to save this file out of ${product} as an ordinary file. This can't be taken back. Without it, the app on their device offers only the File Vault; it does not stop a screenshot or a photo of the screen. On an older version of the app, ${name} sees a notice about a malformed image message and the file stays Vault-only.`,
    allowed: 'Export allowed',
    notAllowed: `${name} has not allowed export of this file. It can be saved to the File Vault on this device.`,
    ask: 'Ask to export',
    askTitle: `Ask ${name} to allow export?`,
    askText: `${name} is told that you would like to save this file out of ${product}. They can allow it or leave it. They may not see the request, for example if they no longer keep the file or use an older version of the app.`,
    askConfirm: 'Ask',
    asked: 'Asked',
    askedNotice: `${name} asked to export an image you sent. To allow it, open that image and choose Allow export.`,
    save: 'Save as…',
    saveTitle: `Save outside ${product}?`,
    saveText: `The saved copy is an ordinary file. ${product} can't delete it later, and other apps, backups and sync on this device may copy it.`,
    saveConfirm: 'Save',
    saved: 'Saved',
    notSaved: 'Not saved',
  };
}

export const UNLOCK_PROGRESS_WORDS = Object.freeze({
  title: Object.freeze({ unlock: 'Unlocking', create: 'Creating your profile' }),
  profile: Object.freeze({ unlock: 'Unlocking profile…', create: 'Creating profile…' }),
  tor: (percent) => `Starting Tor… ${percent}%`,
  slow: 'Tor is taking longer than usual. A relay may be down.',
});

export function torPercent(bootstrap) {
  return Number.isFinite(bootstrap) ? Math.min(100, Math.max(0, Math.floor(bootstrap))) : 0;
}

export function unlockStageWords(kind, progress) {
  if (progress?.stage === 'tor') return UNLOCK_PROGRESS_WORDS.tor(torPercent(progress.bootstrap));
  return UNLOCK_PROGRESS_WORDS.profile[kind] ?? UNLOCK_PROGRESS_WORDS.profile.unlock;
}

export const DESKTOP_ENTRY_WORDS = Object.freeze({
  ask: (product) => `Add ${product} to your apps?`,
  note: 'It then shows in the apps menu and the dock with its icon. The entry and icon are files in your home folder, outside the app\'s data. Settings can remove them.',
  add: 'Add',
  notNow: 'Not now',
  added: (product) => `${product} is in your apps.`,
  addToApps: 'Add to apps',
  remove: 'Remove from apps',
  removed: 'Removed from your apps.',
});

export const UPDATE_WORDS = Object.freeze({
  checks: 'Check for updates',
  available: (version) => `Version ${version} is available.`,
  availableLock: (version) => `Version ${version} is available. Download it, then lock the app to install it.`,
  published: (date) => `Published ${date}.`,
  download: 'Download',
  downloading: 'Downloading…',
  downloaded: (version) => `Version ${version} is downloaded.`,
  readyLock: (version) => `Version ${version} is ready to install. Lock the app to install it.`,
  restart: 'Restart',
  saved: (file) => `Saved to ${file}. Replace the app file with it.`,
  link: (page) => `Download it from ${page}.`,
  current: (version) => `Current version: ${version}`,
  newestSeen: (version) => `Newest version seen: ${version}`,
  notChecked: 'Newest version seen: not checked yet',
  checkNow: 'Check for updates',
  progress: (percent) => `${percent}%`,
  allowTitle: 'Allow updates first',
  allowFirst: 'Android has to let this app install its updates before the download. Allow it in the next screen. Android may restart the app; unlock, then tap Download again.',
  allow: 'Allow',
  dismiss: 'Close',
  checking: 'Checking…',
  upToDate: 'This is the newest version.',
});

export const ABOUT_WORDS = Object.freeze({
  license: 'License',
  webAddress: 'Web address',
  openInBrowser: 'Copy this address and open it in your browser.',
});

export const REPORT_WORDS = Object.freeze({
  title: 'Report a problem',
  sendTo: 'Send an email to this address and describe what happened:',
  include: 'Include these details:',
  contents: 'The details don\'t include your messages, contacts, or IDs. The app doesn\'t send the report: you choose whether to email it.',
  networkStatus: Object.freeze({ connected: 'connected', notConnected: 'not connected', off: 'off' }),
  unknown: 'unknown',
});

const PLATFORM_NAMES = Object.freeze([['Android', 'Android'], ['Linux', 'Linux'], ['Windows', 'Windows'], ['Mac OS X', 'macOS']]);

export function platformName(userAgent) {
  return PLATFORM_NAMES.find(([mark]) => String(userAgent ?? '').includes(mark))?.[1] ?? REPORT_WORDS.unknown;
}

export function problemReport({ product, version, platform, status, networks }) {
  return [
    `App: ${product}`,
    `Version: ${version ?? REPORT_WORDS.unknown}`,
    `Platform: ${platform}`,
    `Status: ${status}`,
    ...networks.map((n) => `${n.label}: ${REPORT_WORDS.networkStatus[n.status]}`),
  ].join('\n');
}

export function textParagraphs(text) {
  return text.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
}
