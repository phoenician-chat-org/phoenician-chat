import { el, clear } from './phoenician/js/lib/dom.js';
import BRAND from './brand.js';
import {
  canShare, copyMessageText, copyText, shareText,
} from './share.js';
import {
  CHANGE_LATER_WORDS, CHAT_MENU_WORDS, CONFIRM_FALLBACK_WORDS, HALF_WORDS, FALLBACK_PENDING_WORDS, SWITCH_STATE_WORDS, TOR_WORDS, NETWORK_STATUS_WORDS, NETWORK_STATE_WORDS, lookingForWords, ROUTE_WORDS, TOR_LINE_WORDS, NEXT_START_WORDS, NEXT_UNLOCK_WORDS, NOT_VERIFIED_WORDS, OFFER_DIRECT_WORDS, OFFER_RELAY_WORDS, WITHDRAW_OFFER_WORDS,
  COPIED_WORDS, COPY_QR_IMAGE_WORDS, NOT_COPIED_WORDS, NOT_SAVED_WORDS, OPEN_QR_IMAGE_WORDS, SAVE_QR_IMAGE_WORDS, qrReadErrorWords,
  ENTER_MANUALLY_WORDS, ONE_TIME_CODE_WORDS, myNetworkIdWords, MY_ADDRESS_WORDS, SCAN_QR_WORDS, keepMessagesWords, USE_CODE_WORDS, addByIdOffWords, addNetworkContactTitle, addNetworkContactWords, deliveryWords, groupNetworkWords, newNetworkGroupTitle, newNetworkGroupWords, oneTimeLinkHintWords, directOfferShown, fallbackAsked, offerDirectWords, offerRelayWords, outgoingOfferWords, ROUTE_POLICY_WORDS, routeOfferWords,
  exportWords, halvesWords, imageExpiryWords, routePolicyChoices, settingWords, shownSettings, stateWords, switchWords, verificationProminent, withdrawOfferWords,
  contactingRelayWords, ABOUT_WORDS, REPORT_WORDS, platformName, problemReport, textParagraphs, DESKTOP_ENTRY_WORDS, keysChangedAgainWords, keysKeepChangingWords, safetyNumberRows, SAVE_FAILED_WORDS, START_FAILED_WORDS, UNLOCK_PROGRESS_WORDS, UPDATE_WORDS, torPercent, unlockStageWords,
} from './words.js';
import { markNode } from './marks.js';
import { applyScan, codeText } from './scan.js';
import { qrModules, qrSvg } from './qr.js';
import { QR_FILE_NAME, qrPngBlob } from './qrExport.js';
import { readQrImage } from './qrRead.js';
import {
  IMAGE_INPUT_TYPES, PICKER_ACCEPT, SEALED_FILE_TYPE, canAllowExport, canAskExport, canExport, canKeepInVault, savedImageName, formatSize, canShowPicker, sealedFileName, canTap, createImageCache, displayImage, imageKey, imageLabel, imageLimits, imageState, prepareImage,
  shouldShowImage,
} from './image.js';
import { showBusy, whileBusy } from './busy.js';
import { expiryText } from './expiry.js';
import { CREDENTIAL_CHANGE_NOTE, MOVE_NOTICE_WORDS, credentialWords } from './credentials.js';
import { createTranscriptStick } from './stick.js';
import { focusUnlessTouch } from './touch.js';
import {
  SEALED_PICKER_ACCEPT, STORE_FILE_MAX_BYTES, STORE_IMAGE_LIMITS, STORE_PICKER_ACCEPT, STORE_READ_STEP_BYTES, STORE_TITLE_MAX, StoreRefusal,
  checkStoreFile, checkStoreFileSize, storeRefusalOf, storeTypeWords, STORE_UPGRADE_WORDS,
} from './store.js';

const api = window[BRAND.bridgeName];
const root = document.getElementById('root');
const WORDS = BRAND.words;
const IMAGE_LIMITS = imageLimits(BRAND.imageMaxBytes);

const state = {
  online: false,
  idle: false,
  noNetwork: false,
  starting: false,
  torFailed: false,
  keepWipePin: false,
  notMoved: null,
  wipePinLost: false,
  switchedOff: [],
  ownId: '',
  contacts: [],
  requests: [],
  selected: null,
  transcripts: new Map(),
  loaded: new Set(),
  newKeyMade: new Set(),
  unread: new Map(),
  groups: [],
  policy: {},
  userSettings: [],
  selectedGroup: null,
  groupTranscripts: new Map(),
  groupLoaded: new Set(),
  groupUnread: new Map(),
  proposals: new Map(),
  credentials: null,
  nativeCredentials: false,
  nativeScanner: false,
  nativeImageSave: false,
  askedExports: new Set(),
  capabilities: {},
  transports: null,
  networkChoice: {},
  images: new Map(),
  arrived: new Set(),
  waiting: new Set(),
  sentEarly: new Map(),
  storeFiles: [],
  quarantine: [],
  storeError: null,
  containerSizes: null,
  tor: null,
  updates: null,
  appVersion: null,
  desktopEntry: null,
  updateSaved: null,
  imageCache: createImageCache({ createUrl: (blob) => URL.createObjectURL(blob), revokeUrl: (url) => URL.revokeObjectURL(url) }),
};

const RETENTION = [
  ['off', 'Disappearing'],
  ['1h', 'Keep 1 hour'],
  ['1d', 'Keep 1 day'],
  ['1w', 'Keep 1 week'],
  ['forever', 'Keep until cleared'],
];
const RETENTION_RANK = new Map(RETENTION.map(([value], i) => [value, i]));

async function call(method, arg, transport) {
  const result = await api[method](withTransport(arg, transport));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function clock(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function contact(id) {
  return state.contacts.find((c) => c.id === id) ?? null;
}

const NO_CAPABILITIES = Object.freeze({});
const NOT_RUNNING = 'That contact\'s network is not running.';

function transportCapabilities(transport) {
  if (!state.transports) return state.capabilities;
  return state.transports.find((t) => t.id === transport)?.capabilities ?? NO_CAPABILITIES;
}

function capsOf(c) {
  return transportCapabilities(c?.transport);
}

function imageLimitsOf(c) {
  if (!state.transports) return IMAGE_LIMITS;
  return imageLimits(state.transports.find((t) => t.id === c?.transport)?.imageMaxBytes);
}

function onRunningNetwork(c) {
  return !state.transports || state.transports.some((t) => t.id === c?.transport);
}

function firstTransportWith(capability) {
  return state.transports?.find((t) => t.capabilities?.[capability])?.id;
}

function networkView(id) {
  return (BRAND.networks ?? []).find((n) => n.id === id) ?? { id, label: id, mark: null };
}

function drawMark(tree) {
  return tree ? markNode(document, tree) : null;
}

function networkBadge(id, className = 'network') {
  const network = networkView(id);
  return el('span', { class: className, title: network.label, 'aria-label': network.label }, network.label);
}

function contactBadge(id, c) {
  const network = networkView(id);
  const keyed = c.handshake === 'complete';
  const words = `${network.label}, ${keyed ? 'keys exchanged' : 'waiting for their key'}`;
  return el('span', { class: keyed ? 'network keyed' : 'network', title: words, 'aria-label': words }, network.label);
}

function networkTag(transport) {
  return state.transports && typeof transport === 'string' ? networkBadge(transport) : null;
}

function routeMark(line, contactId) {
  const c = contact(contactId);
  if (!state.transports || !Array.isArray(c?.routes) || c.routes.length < 2 || typeof line.route !== 'string') return null;
  return networkBadge(line.route, 'network route');
}

function contactRoutes(c) {
  if (!state.transports) return [];
  const routes = Array.isArray(c.routes) ? c.routes.filter((id) => typeof id === 'string') : [];
  if (routes.length) return routes;
  return typeof c.transport === 'string' ? [c.transport] : [];
}

function contactNetworkTags(c) {
  return contactRoutes(c).map((id) => contactBadge(id, c));
}

function contactHeadTags(c) {
  return contactRoutes(c).map((id) => networkBadge(id));
}

function shownOwnId() {
  return state.transports ? '' : state.ownId;
}

const CHECK_MARK = Object.freeze({
  tag: 'svg',
  attrs: { viewBox: '0 0 16 16' },
  children: [{
    tag: 'path',
    attrs: {
      d: 'M3 8.5L6.5 12L13 4.5', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    },
  }],
});

const VERIFIED_WORDS = 'Safety number verified';
const SAFETY_WAIT_WORDS = 'Working out the safety number…';

function verifiedCheck(c) {
  if (c.verified !== true || c.handshake !== 'complete' || c.keyChangePending) return null;
  return el('span', {
    class: 'verified-check', role: 'img', title: VERIFIED_WORDS, 'aria-label': VERIFIED_WORDS,
  }, drawMark(CHECK_MARK));
}

function networkChoice(capability, network) {
  if (network) return [];
  const choices = (state.transports ?? []).filter((t) => t.capabilities?.[capability]);
  if (choices.length < 2) return [];
  const picked = choices.some((t) => t.id === state.networkChoice[capability]) ? state.networkChoice[capability] : choices[0].id;
  const select = el('select', {
    class: 'network-choice',
    'data-action': 'network',
    'aria-label': 'Network',
    onchange: () => { state.networkChoice[capability] = select.value; },
  }, choices.map((t) => el('option', { value: t.id, selected: t.id === picked }, networkView(t.id).label)));
  return [select, ...choices.map((t) => el('p', { class: 'muted' }, `${networkView(t.id).label}. ${deliveryWords(t.delivery)}`))];
}

function chosenNetwork(capability, network) {
  if (network) return network;
  const choices = (state.transports ?? []).filter((t) => t.capabilities?.[capability]);
  return choices.find((t) => t.id === state.networkChoice[capability])?.id ?? firstTransportWith(capability);
}

function withTransport(arg, transport) {
  return transport === undefined ? arg : { ...arg, transport };
}

function memberAwake(caps, m) {
  return caps.presence ? !!m.online : m.heard === true;
}

function markHeard({ contactId, route }) {
  const from = contact(contactId);
  if (from && !transportCapabilities(route).presence) from.heard = true;
}

function awake(c) {
  return c.online === true || c.onlineOnSecondRoute === true || c.heard === true;
}

function transcript(id) {
  if (!state.transcripts.has(id)) state.transcripts.set(id, []);
  return state.transcripts.get(id);
}

function addLine(id, line) {
  const list = transcript(id);
  list.push(line);
  if (list.length > 500) list.splice(0, list.length - 500);
}

async function loadHistory(id, { force = false } = {}) {
  if (!capsOf(contact(id)).history || (state.loaded.has(id) && !force)) return;
  state.loaded.add(id);
  const kept = await call('history', { contactId: id });
  const live = force ? [] : transcript(id);
  const shown = new Set(live.map((l) => l.historyId).filter((h) => h != null));
  const shownImages = new Set(live.map((l) => l.image).filter((k) => k != null));
  const lines = kept.filter((l) => !l.r).map((l) => (l.image ? historyImageLine(id, l) : {
    kind: l.kind, text: l.text, at: l.at, warnings: l.warnings, status: l.status, historyId: l.id, route: l.route, expiresAt: l.expiresAt ?? null,
  })).filter((l) => !shown.has(l.historyId) && !(l.image && shownImages.has(l.image)));
  state.transcripts.set(id, [...lines, ...live]);
}

function historyImageLine(contactId, l) {
  const key = imageKey(contactId, l.image.id);
  const entry = state.images.get(key) ?? imageState(undefined, {
    type: 'announced', contactId, id: l.image.id, bytes: l.image.bytes,
  });
  state.images.set(key, l.image.state === 'gone' ? imageState(entry, { type: 'failed', reason: 'not-available' }) : entry);
  return {
    kind: l.kind,
    image: key,
    at: l.at,
    historyId: l.id,
    route: l.route,
    expiresAt: l.expiresAt ?? null,
    expiring: l.image.expiring,
    exportable: l.image.exportable === true,
    own: l.image.own === true,
  };
}

async function openConversation(id) {
  if (!state.selected && !state.selectedGroup) history.pushState({ chat: true }, '');
  state.selectedGroup = null;
  state.selected = id;
  state.unread.delete(id);
  await loadHistory(id);
  render();
  focusComposer();
}

function closeButton() {
  return el('button', {
    class: 'ghost btn small close', 'data-action': 'close-conversation', title: 'Close conversation', 'aria-label': 'Close conversation', onclick: closeConversation,
  }, '×');
}

function closeConversation() {
  if (history.state?.chat) history.back();
  else {
    state.selected = null;
    state.selectedGroup = null;
    render();
  }
}

window.addEventListener('popstate', () => {
  state.selected = null;
  state.selectedGroup = null;
  render();
});

function selectContact(id) {
  state.selected = id;
  state.selectedGroup = null;
}

function errorBox(message) {
  return el('div', { class: 'alert error' }, message);
}

function modalAction(value) {
  if (value === true) return 'confirm';
  if (value === false || value === null) return 'cancel';
  return String(value);
}

const openModals = new Set();

function closeModals() {
  for (const close of [...openModals].reverse()) close(null);
}

function modal(title, body, buttons, { opened = null, held = () => false } = {}) {
  return new Promise((resolve) => {
    const close = (value) => {
      openModals.delete(close);
      backdrop.remove();
      resolve(value);
    };
    openModals.add(close);
    const dismiss = (value) => { if (!held()) close(value); };
    const backdrop = el('div', { class: 'backdrop', onclick: (e) => { if (e.target === backdrop) dismiss(null); } }, [
      el('div', { class: 'modal', role: 'dialog' }, [
        el('h2', {}, title),
        ...[].concat(body),
        el('div', { class: 'buttons' }, buttons.map(({
          label, value, kind, action, id, outcome,
        }) => el('button', {
          class: kind ?? 'ghost', 'data-action': action ?? modalAction(value), 'data-id': id, 'data-outcome': outcome, disabled: held(), onclick: () => dismiss(value),
        }, label))),
      ]),
    ]);
    document.body.append(backdrop);
    backdrop.querySelector('button:last-child')?.focus();
    opened?.({ close, dialog: backdrop });
  });
}

async function confirmAction(title, text, label, kind = 'primary') {
  return (await modal(title, el('p', {}, text), [
    { label: 'Cancel', value: false },
    { label, value: true, kind },
  ])) === true;
}

const UPDATE_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

function updateDate(iso) {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : UPDATE_DATE.format(at);
}

async function readUpdates() {
  if (!bridgeHas('updateSettings')) return null;
  return call('updateSettings').catch(() => null);
}

async function readDesktopEntry() {
  if (!bridgeHas('desktopEntry')) return null;
  return call('desktopEntry').then((value) => value?.state ?? null, () => null);
}

function createDesktopEntryQuestion(entryState) {
  if (entryState !== 'absent') return null;
  const section = el('div', { class: 'desktop-entry', 'data-note': 'desktop-entry' });
  const answer = (action) => attempt(async () => {
    const value = await call('setDesktopEntry', action);
    state.desktopEntry = value?.state ?? null;
    if (action === 'add') {
      clear(section);
      section.append(el('p', { class: 'muted', 'data-note': 'desktop-entry-added' }, DESKTOP_ENTRY_WORDS.added(BRAND.productName)));
    } else {
      section.remove();
    }
  });
  section.append(
    el('p', {}, DESKTOP_ENTRY_WORDS.ask(BRAND.productName)),
    el('p', { class: 'muted' }, DESKTOP_ENTRY_WORDS.note),
    el('div', { class: 'row' }, [
      el('button', { class: 'ghost btn small', type: 'button', 'data-action': 'desktop-entry-decline', onclick: () => answer('decline') }, DESKTOP_ENTRY_WORDS.notNow),
      el('button', { class: 'primary btn small', type: 'button', 'data-action': 'desktop-entry-add', onclick: () => answer('add') }, DESKTOP_ENTRY_WORDS.add),
    ]),
  );
  return { section };
}

function desktopEntrySetting(entryState) {
  if (entryState === null) return null;
  const present = entryState === 'present';
  const action = present ? 'remove' : 'add';
  const button = el('button', {
    class: `ghost btn small${present ? ' danger' : ''}`,
    type: 'button',
    'data-action': `desktop-entry-${action}`,
    onclick: () => attempt(async () => {
      const value = await call('setDesktopEntry', action);
      state.desktopEntry = value?.state ?? null;
      button.replaceWith(el('p', { class: 'muted', 'data-note': present ? 'desktop-entry-removed' : 'desktop-entry-added' }, present ? DESKTOP_ENTRY_WORDS.removed : DESKTOP_ENTRY_WORDS.added(BRAND.productName)));
    }),
  }, present ? DESKTOP_ENTRY_WORDS.remove : DESKTOP_ENTRY_WORDS.addToApps);
  return button;
}

function currentVersionLine(version) {
  return version ? el('p', { class: 'muted', 'data-note': 'update-current' }, UPDATE_WORDS.current(version)) : null;
}

function newestSeenLine(view) {
  if (!view) return null;
  return el('p', { class: 'muted', 'data-note': 'update-newest-seen' }, view.newestSeen ? UPDATE_WORDS.newestSeen(view.newestSeen) : UPDATE_WORDS.notChecked);
}

function aboutVersion(view) {
  if (!view) return currentVersionLine(state.appVersion);
  const lines = el('div', { 'data-note': 'update-about' });
  const result = el('p', { class: 'muted', 'data-note': 'update-check-result' });
  const draw = (current) => {
    clear(lines);
    lines.append(
      currentVersionLine(current.current),
      newestSeenLine(current),
    );
  };
  draw(view);
  const button = el('button', {
    class: 'ghost btn small',
    type: 'button',
    'data-action': 'update-check-now',
    onclick: async () => {
      button.disabled = true;
      button.textContent = UPDATE_WORDS.checking;
      result.textContent = '';
      try {
        const checked = await call('checkUpdates');
        state.updates = { ...state.updates, ...checked };
        draw(checked);
        result.textContent = checked.offer ? UPDATE_WORDS.available(checked.offer.version) : UPDATE_WORDS.upToDate;
        if (checked.offer) {
          if (dismissedUpdate() === checked.offer.version) dismissUpdate(null);
          closeModals();
          render();
        }
      } catch (err) {
        result.textContent = err.message;
      } finally {
        button.disabled = false;
        button.textContent = UPDATE_WORDS.checkNow;
      }
    },
  }, UPDATE_WORDS.checkNow);
  return el('div', {}, [lines, bridgeHas('checkUpdates') ? button : null, result]);
}

function showLicense() {
  modal(ABOUT_WORDS.license, el('div', { class: 'license-text', tabindex: '0' }, textParagraphs(BRAND.license).map((p) => el('p', {}, p))), [
    { label: 'Close', value: true, kind: 'primary' },
  ]);
}

function copyableText(id, text) {
  const copyButton = el('button', { class: 'ghost btn small', type: 'button', 'data-action': 'copy', 'data-id': id, onclick: () => copyAddress(text, copyButton, actions, copyMessageText) }, 'Copy');
  const actions = el('div', { class: 'address-actions' }, copyButton);
  return [el('div', { class: 'mono selectable copy-lines', 'data-note': id }, text), actions];
}

function showAboutAddress(address) {
  modal(ABOUT_WORDS.webAddress, [el('p', {}, ABOUT_WORDS.openInBrowser), ...copyableText('address', address)], [
    { label: 'Close', value: true, kind: 'primary' },
  ]);
}

function withLiveStatus(transports, live) {
  if (!Array.isArray(live)) return transports.map((t) => ({ ...t, online: false, idle: false }));
  const byId = new Map(live.map((t) => [t.id, t]));
  return transports.map((t) => (byId.has(t.id) ? { ...t, online: byId.get(t.id).online === true, failed: byId.get(t.id).failed === true, idle: byId.get(t.id).idle === true } : t));
}

function termsNote(id, shown = true) {
  const terms = networkView(id).terms;
  if (!terms) return null;
  const link = el('button', {
    class: 'text-link', type: 'button', 'data-action': 'network-terms', 'data-id': id, onclick: () => showAboutAddress(terms.address),
  }, terms.link);
  const note = el('p', { class: 'muted', 'data-note': 'network-terms', 'data-id': id }, [`${terms.text} `, link]);
  note.hidden = !shown;
  return note;
}

function termsSwitchRow(id, checked) {
  const note = termsNote(id, checked);
  const toggled = switchRow(networkView(id).label, checked, () => { if (note) note.hidden = toggled.input.checked !== true; }, null, { id });
  return { ...toggled, note };
}

function reportedNetworks() {
  return [
    ...(state.transports ?? []).map((t) => ({ label: networkView(t.id).label, status: t.online ? 'connected' : 'notConnected' })),
    ...state.switchedOff.map((d) => ({ label: networkView(d.id).label, status: 'off' })),
  ];
}

function showReport(address) {
  const report = problemReport({
    product: BRAND.productName,
    version: state.updates?.current ?? state.appVersion,
    platform: platformName(navigator.userAgent),
    status: topLineWords(),
    networks: reportedNetworks(),
  });
  modal(REPORT_WORDS.title, [
    el('p', {}, REPORT_WORDS.sendTo), ...copyableText('report-address', address),
    el('p', {}, REPORT_WORDS.include), ...copyableText('report', report),
    el('p', { class: 'muted' }, REPORT_WORDS.contents),
  ], [{ label: 'Close', value: true, kind: 'primary' }]);
}

function aboutPart({ text, license, address, report }) {
  const link = (action, onclick, id) => el('button', { class: 'text-link', type: 'button', 'data-action': action, 'data-id': id, onclick }, text);
  if (license && BRAND.license) return link('about-license', showLicense);
  if (address) return link('about-address', () => showAboutAddress(address), address);
  if (report) return link('about-report', () => showReport(report));
  return text;
}

async function showAbout() {
  const [first, ...rest] = BRAND.about;
  const updates = await readUpdates();
  if (updates) state.updates = updates;
  modal(first.map(({ text }) => text).join(''), [...rest.map((line) => el('p', {}, line.map(aboutPart))), aboutVersion(updates)].filter(Boolean), [{ label: 'Close', value: true, kind: 'primary' }]);
}

async function attempt(fn) {
  try {
    await fn();
  } catch (err) {
    await modal('Something went wrong', el('p', {}, err.message), [{ label: 'OK', value: true, kind: 'primary' }]);
  }
}

function gate(title, fields, submitLabel, onSubmit, note, extras = []) {
  const error = el('div');
  const button = el('button', { class: 'primary', type: 'submit', 'data-action': 'submit' }, submitLabel);
  const form = el('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      clear(error);
      button.disabled = true;
      try {
        await onSubmit(fields.map((f) => f.value));
      } catch (err) {
        error.append(errorBox(err.message));
      } finally {
        for (const f of fields) f.value = '';
        button.disabled = false;
        fields[0]?.focus();
      }
    },
  }, [...fields, ...extras, error, button]);
  clear(root);
  const banner = updateBanner();
  if (banner) root.append(banner);
  root.append(el('div', { class: 'gate card' }, [
    el('div', { class: 'glyphs' }, drawMark(BRAND.wordmark) ?? BRAND.glyphs),
    el('h1', {}, title),
    note ? el('p', { class: 'muted' }, note) : null,
    form,
  ]));
  fields[0]?.focus();
}

function pinField(placeholder, action = 'pin') {
  return el('input', {
    type: 'password', class: 'pin-input', 'data-action': action, placeholder, autocomplete: 'off', spellcheck: 'false',
  });
}

function createNetworkChoice(networks) {
  const picked = Object.fromEntries(networks.map((n) => [n.id, n.on === true]));
  const notes = networks.map((n) => termsNote(n.id, picked[n.id])).filter(Boolean);
  const section = el('div', { class: 'network-choice-list' }, [
    el('button', { type: 'button', class: 'secondary', 'data-action': 'networks', onclick: () => attempt(chooseNetworks) }, 'Networks'),
    el('p', { class: 'muted' }, CHANGE_LATER_WORDS),
    ...notes,
  ]);
  async function chooseNetworks() {
    const switches = networks.map((n) => termsSwitchRow(n.id, picked[n.id]));
    const verdict = await modal('Networks', [
      ...networks.map((n, i) => el('div', { class: 'network-card' }, [switches[i].row, el('p', { class: 'muted' }, deliveryWords(n.delivery)), switches[i].note])),
      el('p', { class: 'muted' }, CHANGE_LATER_WORDS),
    ], [
      { label: 'Cancel', value: false },
      { label: 'Save', value: true, kind: 'primary' },
    ]);
    if (verdict !== true) return;
    networks.forEach((n, i) => { picked[n.id] = switches[i].input.checked === true; });
    for (const note of notes) note.hidden = picked[note.getAttribute('data-id')] !== true;
  }
  return { section, switches: () => ({ ...picked }) };
}

function createTorSettings(tor) {
  if (!tor?.available) return null;
  const settings = { ...tor.settings };
  const section = el('div', { class: 'tor-settings' });
  const options = el('div', { class: 'tor-options' });
  const save = () => attempt(() => call('setTorSettings', { settings: { ...settings } }));
  const given = { pasted: tor.pasted ?? null, open: false, refused: null };
  const holding = () => (given.pasted?.count ?? 0) > 0;
  async function refreshPasted() {
    given.pasted = (await call('torSettings').catch(() => null))?.pasted ?? given.pasted;
  }
  async function chooseBuiltIn(kind) {
    const before = settings.bridge;
    settings.bridge = kind;
    try {
      await call('setTorSettings', { settings: { ...settings } });
    } catch (err) {
      settings.bridge = before;
      if (!holding()) {
        draw();
        await attempt(() => { throw err; });
        return;
      }
      given.refused = err.message;
      draw();
      return;
    }
    given.open = false;
    given.refused = null;
    if (holding()) {
      await call('clearTorBridges').catch((err) => { given.refused = err.message; });
      await refreshPasted();
    }
    draw();
  }
  async function useGiven(field) {
    const text = field.value ?? '';
    field.value = '';
    try {
      await call('setTorBridges', { text });
      given.refused = null;
    } catch {
      given.refused = TOR_WORDS.given.refused;
    }
    await refreshPasted();
    draw();
  }
  async function removeGiven() {
    await call('clearTorBridges').catch((err) => { given.refused = err.message; });
    await refreshPasted();
    given.open = false;
    draw();
  }
  function givenControls() {
    if (given.pasted === null) return [];
    const radio = el('label', { class: 'size-row' }, [
      el('input', {
        type: 'radio',
        name: 'tor-bridge',
        'data-action': 'tor-bridge-given',
        checked: holding() || given.open,
        onchange: () => {
          given.open = true;
          draw();
        },
      }),
      ` ${TOR_WORDS.given.label}`,
    ]);
    if (!holding() && !given.open) return [radio];
    const field = el('textarea', {
      class: 'tor-bridge-text', 'data-action': 'tor-bridge-text', rows: 4, spellcheck: 'false', autocomplete: 'off',
    });
    return [
      radio,
      holding() ? el('p', { 'data-note': 'tor-bridge-held' }, TOR_WORDS.given.held(given.pasted.count, given.pasted.kinds)) : null,
      field,
      el('div', { class: 'row' }, [
        el('button', { type: 'button', 'data-action': 'tor-bridge-use', onclick: () => useGiven(field) }, TOR_WORDS.given.use),
        holding() ? el('button', { type: 'button', 'data-action': 'tor-bridge-remove', onclick: removeGiven }, TOR_WORDS.given.remove) : null,
      ].filter(Boolean)),
      given.refused ? el('p', { class: 'warn', 'data-note': 'tor-bridge-refused' }, given.refused) : null,
      el('p', { class: 'muted' }, TOR_WORDS.given.hint),
    ].filter(Boolean);
  }
  function draw() {
    clear(options);
    const own = switchRow(TOR_WORDS.own.label, settings.provider === 'external', () => {
      settings.provider = own.input.checked ? 'external' : 'bundled';
      draw();
      save();
    }, null, { action: 'tor-own' });
    const forget = switchRow(TOR_WORDS.forget.label, settings.keepState === false, () => {
      settings.keepState = !forget.input.checked;
      save();
    }, null, { action: 'tor-forget' });
    const bridges = Object.entries(TOR_WORDS.bridge.choices).map(([kind, label]) => el('label', { class: 'size-row' }, [
      el('input', {
        type: 'radio',
        name: 'tor-bridge',
        'data-action': 'tor-bridge',
        'data-id': kind,
        checked: !holding() && !given.open && settings.bridge === kind,
        onchange: () => chooseBuiltIn(kind),
      }),
      ` ${label}`,
    ]));
    const builtIn = settings.provider === 'bundled';
    options.append(...[
      builtIn ? el('fieldset', { class: 'size-choice' }, [
        el('legend', {}, TOR_WORDS.bridge.label),
        ...bridges,
        ...givenControls(),
        el('p', { class: 'muted' }, TOR_WORDS.bridge.hint),
        el('p', { class: 'muted', 'data-note': 'tor-bridge-next-unlock' }, NEXT_UNLOCK_WORDS),
      ]) : null,
      own.row,
      el('p', { class: 'muted' }, TOR_WORDS.own.hint),
      (settings.provider === 'bundled') !== tor.active ? el('p', { class: 'muted', 'data-note': 'tor-next-start' }, NEXT_START_WORDS) : null,
      builtIn ? forget.row : null,
      builtIn ? el('p', { class: 'muted' }, TOR_WORDS.forget.hint) : null,
    ].filter(Boolean));
  }
  draw();
  section.append(el('button', {
    class: 'ghost btn small',
    type: 'button',
    'data-action': 'tor-advanced',
    onclick: () => {
      modal(TOR_WORDS.advanced, options, [{ label: 'Close', value: true, kind: 'primary' }]);
    },
  }, TOR_WORDS.advanced));
  return section;
}

function createHalfChoice(halves, preset, tor = state.tor) {
  if (!Array.isArray(halves) || halves.length !== 2 || !halves.includes('tor') || !halves.includes('direct')) return null;
  const picked = halves.includes(preset) ? preset : halves[0];
  const hint = el('p', { class: 'muted' });
  const half = () => (input.checked ? 'tor' : 'direct');
  const torSettings = createTorSettings(tor);
  const hintOf = (chosen) => (chosen === 'tor' && tor?.active ? TOR_WORDS.builtInHint : HALF_WORDS[chosen].hint);
  const show = () => {
    hint.textContent = hintOf(half());
    if (torSettings) torSettings.hidden = half() !== 'tor';
  };
  const remember = () => {
    show();
    call('setHalf', { half: half() }).catch(() => {});
  };
  const { row, input } = switchRow(HALF_WORDS.tor.label, picked === 'tor', remember, null, { action: 'tor' });
  show();
  const section = el('fieldset', { class: 'half-choice' }, [
    el('p', { class: 'muted' }, halvesWords((BRAND.networks ?? []).map((n) => n.label))),
    row,
    hint,
    torSettings,
  ].filter(Boolean));
  return { section, half };
}

function createUpdateChoice(view) {
  if (!view?.settings) return null;
  let settings = { ...view.settings };
  const choices = el('div', { class: 'update-settings' });
  async function save(next) {
    try {
      await call('setUpdateSettings', { settings: next });
      settings = next;
      if (state.updates) state.updates = { ...state.updates, settings: { ...next } };
    } catch (err) {
      await attempt(() => { throw err; });
    }
    draw();
  }
  function draw() {
    clear(choices);
    const checks = switchRow(UPDATE_WORDS.checks, settings.on, () => save({ asked: true, on: checks.input.checked, testBuilds: false }), null, { action: 'update-checks' });
    choices.append(checks.row);
  }
  draw();
  return { choices };
}

function switchRow(label, checked, onChange = () => {}, lead = null, { action = 'network-switch', id } = {}) {
  const state = el('span');
  const showState = () => {
    state.className = `switch-state ${input.checked ? 'on' : 'off'}`;
    state.textContent = input.checked ? SWITCH_STATE_WORDS.on : SWITCH_STATE_WORDS.off;
  };
  const input = el('input', {
    type: 'checkbox', role: 'switch', class: 'switch', 'data-action': action, 'data-id': id, 'aria-label': label, checked,
    onchange: () => { showState(); onChange(); },
  });
  showState();
  return { row: el('label', { class: 'switch-row' }, [lead, `${label}: `, state, input]), input };
}

function halfArgs(halfChoice) {
  return halfChoice ? { half: halfChoice.half() } : {};
}

const GIB = 2 ** 30;

function createSizeChoice(sizes) {
  const offered = Array.isArray(sizes) ? sizes.filter((s) => s.on === true && Number.isSafeInteger(s.bytes)) : [];
  if (offered.length === 0) return null;
  const inputs = offered.map((s, i) => el('input', {
    type: 'radio', name: 'container-size', 'data-action': 'container-size', 'data-id': String(s.bytes), checked: i === 0,
  }));
  const section = el('fieldset', { class: 'size-choice' }, [
    el('legend', {}, 'Vault size'),
    ...offered.map((s, i) => el('label', { class: 'size-row' }, [inputs[i], ` ${s.bytes / GIB} GiB`])),
    el('p', { class: 'muted' }, 'The vault takes this much space on this computer from the start. Its size can\'t be changed after it is made.'),
  ]);
  const chosen = () => offered.find((s, i) => inputs[i].checked)?.bytes;
  return { section, chosen };
}

function showOnboarding(networks, halves, preset) {
  const choice = Array.isArray(networks) && networks.length > 1 ? createNetworkChoice(networks) : null;
  const onlyNetworkTerms = choice ? [] : (BRAND.networks ?? []).map((n) => termsNote(n.id)).filter(Boolean);
  const halfChoice = createHalfChoice(halves, preset);
  const sizeChoice = createSizeChoice(state.containerSizes);
  const updateChoice = createUpdateChoice(state.updates);
  const entryQuestion = createDesktopEntryQuestion(state.desktopEntry);
  const words = credentialWords(state.credentials);
  gate('Create your profile', [pinField(words.field), pinField(words.confirm, 'pin-confirm')], 'Create profile', async ([pin, confirm]) => {
    const created = await withUnlockProgress('create', () => call('createProfile', {
      pin, confirm, ...(choice ? { switches: choice.switches() } : {}), ...halfArgs(halfChoice), ...(sizeChoice ? { containerBytes: sizeChoice.chosen() } : {}),
    }));
    if (created === false) throw new Error(words.different);
    if (!state.nativeCredentials && await askDuress(words)) await showDuress();
    await enter();
  }, words.chooseNote, [halfChoice?.section, choice?.section, ...onlyNetworkTerms, sizeChoice?.section, updateChoice?.choices, entryQuestion?.section].filter(Boolean));
}

const encodeSecret = (input) => new TextEncoder().encode(input.value);

function wipeSecrets(arg) {
  for (const value of Object.values(arg)) if (value instanceof Uint8Array) value.fill(0);
}

async function whileBlocked(title, note, work) {
  const backdrop = el('div', { class: 'backdrop', 'data-modal': 'blocking-progress' }, [
    el('div', {
      class: 'modal unlock-progress', role: 'dialog', 'aria-modal': 'true', 'aria-busy': 'true',
    }, [
      el('h2', {}, title),
      el('div', { class: 'unlock-spinner', 'aria-hidden': 'true' }),
      el('p', { class: 'muted' }, note),
    ]),
  ]);
  const behind = [...document.body.children];
  for (const node of behind) node.setAttribute('inert', '');
  document.body.append(backdrop);
  try {
    return await work();
  } finally {
    backdrop.remove();
    for (const node of behind) node.removeAttribute('inert');
  }
}

async function changeCredentials(arg) {
  const words = credentialWords(state.credentials);
  try {
    return await whileBlocked(words.changing, CREDENTIAL_CHANGE_NOTE, () => call('changeCredentials', arg));
  } finally {
    wipeSecrets(arg);
  }
}

async function askDuress(words) {
  return (await modal(words.duressAsk, [el('p', { class: 'muted' }, words.duressNotice)], [
    { label: 'No', value: false, action: 'duress-no' },
    { label: 'Yes', value: true, kind: 'primary', action: 'duress-yes' },
  ])) === true;
}

async function showUpdated(words) {
  await modal(words.updated, [], [{ label: 'OK', value: true, kind: 'primary' }]);
}

function duressModeChoice(words, onPick) {
  const modes = [['set', words.duressSet], ['remove', words.duressRemove]];
  const inputs = modes.map(([mode], i) => el('input', {
    type: 'radio', name: 'duress-mode', 'data-action': 'duress-mode', 'data-id': mode, checked: i === 0, onchange: () => onPick(chosen()),
  }));
  const chosen = () => modes.find((m, i) => inputs[i].checked)?.[0] ?? 'set';
  const section = el('fieldset', { class: 'size-choice' }, modes.map(([, label], i) => el('label', { class: 'size-row' }, [inputs[i], ` ${label}`])));
  return { section, chosen };
}

async function showDuress() {
  const words = credentialWords(state.credentials);
  const current = pinField(words.currentField, 'pin-current');
  const duress = pinField(words.duressField, 'pin-duress');
  const confirm = pinField(words.confirm, 'pin-duress-confirm');
  const newFields = el('div', { class: 'duress-new' }, [duress, confirm]);
  const choice = duressModeChoice(words, (mode) => {
    if (mode === 'set') newFields.removeAttribute('hidden');
    else newFields.setAttribute('hidden', '');
  });
  const error = el('div');
  const currentError = el('div');
  const fields = [current, duress, confirm];
  try {
    for (;;) {
      const verdict = await modal(words.duressButton, [
        wipePinNotice(words), choice.section, newFields,
        el('p', { class: 'muted' }, words.duressRemoveNote),
        error,
      ], [
        { label: 'Cancel', value: false },
        { label: 'Save', value: true, kind: 'primary', action: 'save' },
      ]);
      if (verdict !== true) return false;
      const mode = choice.chosen();
      if (mode === 'remove' && !await confirmAction(words.duressRemoveConfirm, words.duressRemoveNote, 'Remove', 'danger')) continue;
      clear(error);
      clear(currentError);
      for (;;) {
        const confirmed = await modal(words.confirmCurrentTitle, [current, currentError], [
          { label: 'Back', value: false, action: 'back' },
          { label: 'Confirm', value: true, kind: 'primary', action: 'confirm-current' },
        ]);
        if (confirmed === null) return false;
        if (confirmed !== true) break;
        clear(currentError);
        const arg = mode === 'set'
          ? {
            current: encodeSecret(current), duress: encodeSecret(duress), duressConfirm: encodeSecret(confirm), duressMode: 'set',
          }
          : { current: encodeSecret(current), duressMode: 'remove' };
        current.value = '';
        try {
          if (await changeCredentials(arg)) {
            state.wipePinLost = false;
            await showUpdated(words);
            return true;
          }
          currentError.append(errorBox(words.incorrect));
        } catch (err) {
          error.append(errorBox(err.message));
          break;
        }
      }
      current.value = '';
    }
  } finally {
    for (const f of fields) f.value = '';
  }
}

async function showNormal() {
  const words = credentialWords(state.credentials);
  const current = pinField(words.currentField, 'pin-current');
  const next = pinField(words.newField, 'pin-new');
  const confirm = pinField(words.confirm, 'pin-confirm');
  const error = el('div');
  const currentError = el('div');
  const fields = [current, next, confirm];
  try {
    for (;;) {
      const verdict = await modal(words.normalHeading, [next, confirm, error], [
        { label: 'Cancel', value: false },
        { label: 'Save', value: true, kind: 'primary', action: 'save' },
      ]);
      if (verdict !== true) return false;
      clear(error);
      clear(currentError);
      for (;;) {
        const confirmed = await modal(words.confirmCurrentTitle, [current, currentError], [
          { label: 'Back', value: false, action: 'back' },
          { label: 'Confirm', value: true, kind: 'primary', action: 'confirm-current' },
        ]);
        if (confirmed === null) return false;
        if (confirmed !== true) break;
        clear(currentError);
        const arg = {
          current: encodeSecret(current), normal: encodeSecret(next), normalConfirm: encodeSecret(confirm), duressMode: 'keep',
        };
        current.value = '';
        try {
          if (await changeCredentials(arg)) {
            await showUpdated(words);
            return true;
          }
          currentError.append(errorBox(words.incorrect));
        } catch (err) {
          error.append(errorBox(err.message));
          break;
        }
      }
      current.value = '';
    }
  } finally {
    for (const f of fields) f.value = '';
  }
}

async function changePassphrase() {
  const words = credentialWords(state.credentials);
  let closeWith = null;
  const opens = (action, label) => el('button', {
    class: 'secondary', type: 'button', 'data-action': action, onclick: () => closeWith?.(action),
  }, label);
  const normalSection = el('section', { class: 'normal-section' }, [
    el('h3', {}, words.normalHeading),
    opens('normal', words.normalButton),
  ]);
  const duressSection = el('section', { class: 'duress-section' }, [
    el('h3', {}, words.duressButton),
    el('p', { class: 'muted' }, words.duressNotice),
    opens('duress', words.duressSettings),
  ]);
  const verdict = await modal(words.changeButton, [normalSection, duressSection], [
    { label: 'Close', value: false },
  ], { opened: ({ close }) => { closeWith = close; } });
  if (verdict === 'normal') await showNormal();
  if (verdict === 'duress') await showDuress();
}

const UNLOCK_PROGRESS_POLL_MS = 400;

function shownWhen(node, on) {
  if (on) node.removeAttribute('hidden');
  else node.setAttribute('hidden', '');
}

async function withUnlockProgress(kind, fn) {
  const stageLine = el('p', { class: 'unlock-stage', 'data-note': 'unlock-stage', 'aria-live': 'polite' }, unlockStageWords(kind, null));
  const bar = el('progress', { class: 'unlock-bar', 'data-note': 'unlock-bar', max: '100', value: '0', hidden: true });
  const slowLine = el('p', { class: 'muted', 'data-note': 'unlock-slow', hidden: true }, UNLOCK_PROGRESS_WORDS.slow);
  const backdrop = el('div', { class: 'backdrop', 'data-modal': 'unlock-progress' }, [
    el('div', {
      class: 'modal unlock-progress', role: 'dialog', 'aria-modal': 'true', 'aria-busy': 'true',
    }, [
      el('h2', {}, UNLOCK_PROGRESS_WORDS.title[kind]),
      el('div', { class: 'unlock-spinner', 'aria-hidden': 'true' }),
      stageLine,
      bar,
      slowLine,
    ]),
  ]);
  const show = (progress) => {
    stageLine.textContent = unlockStageWords(kind, progress);
    const onTor = progress?.stage === 'tor';
    bar.setAttribute('value', String(onTor ? torPercent(progress.bootstrap) : 0));
    shownWhen(bar, onTor);
    shownWhen(slowLine, onTor && progress.slow === true);
  };
  let done = false;
  let timer = null;
  const poll = async () => {
    const progress = await call('unlockProgress').catch(() => null);
    if (done) return;
    if (progress) show(progress);
    timer = setTimeout(poll, UNLOCK_PROGRESS_POLL_MS);
  };
  document.body.append(backdrop);
  if (bridgeHas('unlockProgress')) poll();
  try {
    return await fn();
  } finally {
    done = true;
    clearTimeout(timer);
    backdrop.remove();
  }
}

function showUnlock(halves, preset, { saveFailed = false, startFailed = false } = {}) {
  const halfChoice = createHalfChoice(halves, preset);
  const updateChoice = createUpdateChoice(state.updates);
  const entryQuestion = createDesktopEntryQuestion(state.desktopEntry);
  const words = credentialWords(state.credentials);
  const startWords = startFailed ? START_FAILED_WORDS : undefined;
  gate('Unlock', [pinField(words.field)], 'Unlock', ([pin]) => withUnlockProgress('unlock', async () => {
    if (!await call('unlock', { pin, ...halfArgs(halfChoice) })) throw new Error(words.incorrect);
    await enter();
  }), saveFailed ? SAVE_FAILED_WORDS : startWords, [halfChoice?.section, updateChoice?.choices, entryQuestion?.section].filter(Boolean));
}

let overviewsAsked = 0;
let overviewShown = 0;

async function refresh() {
  overviewsAsked += 1;
  const asked = overviewsAsked;
  const overview = await call('overview');
  if (asked < overviewShown) return;
  overviewShown = asked;
  state.online = overview.online;
  state.idle = overview.idle === true;
  state.noNetwork = overview.noNetwork === true;
  state.torFailed = overview.torFailed === true;
  state.starting = overview.starting === true;
  state.keepWipePin = overview.keepWipePin === true;
  state.wipePinLost = overview.wipePinLost === true;
  state.notMoved = overview.notMoved && typeof overview.notMoved === 'object' ? overview.notMoved : null;
  state.capabilities = overview.capabilities ?? {};
  state.transports = Array.isArray(overview.transports) ? overview.transports : null;
  state.switchedOff = Array.isArray(overview.switchedOff) ? overview.switchedOff : [];
  state.ownId = typeof overview.myToxId === 'string' ? overview.myToxId : '';
  state.contacts = overview.contacts;
  state.requests = overview.requests;
  state.network = overview.network;
  state.half = Object.hasOwn(HALF_WORDS, overview.half) ? overview.half : null;
  state.groups = overview.groups ?? [];
  pruneLooking();
  state.policy = overview.policy ?? {};
  state.userSettings = Array.isArray(overview.userSettings) ? overview.userSettings : [];
  if (state.selected && !contact(state.selected)) state.selected = null;
  if (state.selectedGroup && !group(state.selectedGroup)) state.selectedGroup = null;
  await refreshStore();
  render();
}

function ownDeviceTag(c) {
  return c?.ownDevice === true ? el('span', { class: 'tag', 'data-own-device': 'true' }, 'My device') : null;
}

function notVerifiedTag(c) {
  const marked = verificationProminent(state.policy) && c?.handshake === 'complete' && !c.keyChangePending;
  if (!marked || c.verified) return null;
  return el('span', { class: 'tag' }, NOT_VERIFIED_WORDS);
}

function snapshotKeptInputs() {
  const focused = document.activeElement;
  const kept = new Map();
  for (const input of root.querySelectorAll('[data-keep]')) {
    kept.set(input.getAttribute('data-keep'), {
      value: input.value, focused: input === focused, start: input.selectionStart, end: input.selectionEnd, scrollTop: input.scrollTop,
    });
  }
  return kept;
}

function restoreKeptInputs(kept) {
  for (const input of root.querySelectorAll('[data-keep]')) {
    const saved = kept.get(input.getAttribute('data-keep'));
    if (!saved) continue;
    input.value = saved.value;
    if (saved.focused) {
      input.focus();
      if (saved.start !== null && saved.end !== null) input.setSelectionRange(saved.start, saved.end);
    }
    if (saved.scrollTop > 0) input.scrollTop = saved.scrollTop;
  }
}

const transcriptStick = createTranscriptStick({ win: window });

function shownConversationKey() {
  if (state.selectedGroup) return `group:${state.selectedGroup}`;
  return state.selected ? `contact:${state.selected}` : null;
}

function render() {
  patchNetworkButtons();
  const draft = root.querySelector('.composer textarea')?.value ?? '';
  const kept = snapshotKeptInputs();
  clear(root);
  const open = state.selected || state.selectedGroup;
  if (headMenuOpenFor !== shownConversationKey()) {
    headMenuOpenFor = null;
    headMenuAlignStart = false;
  }
  shownHeadMenu = null;
  if (state.capabilities.store === true) {
    root.append(...[updateBanner(), topbar(false), torStallHint(), vaultHome()].filter(Boolean));
    restoreKeptInputs(kept);
    return;
  }
  const banner = updateBanner();
  if (banner) root.append(banner);
  root.append(...[topbar(Boolean(open)), torStallHint()].filter(Boolean), el('div',{ class: open ? 'layout chat-open' : 'layout' }, [sidebar(), state.selectedGroup ? groupConversation() : conversation()]));
  const composer = root.querySelector('.composer textarea');
  if (composer) composer.value = draft;
  restoreKeptInputs(kept);
  transcriptStick.attach(root.querySelector('.messages'), shownConversationKey(), composer);
}

function networkNote() {
  const net = state.network;
  if (!net || net.mode === 'direct') return null;
  const builtIn = net.mode === 'tor' && typeof net.bootstrap === 'number';
  if (builtIn) {
    if (state.torFailed || net.torRunning === false || (net.reachable === false && !state.online)) return el('span', { class: 'net warn' }, TOR_WORDS.notStarted);
    const notes = [
      !state.online && net.bootstrap < 100 ? TOR_WORDS.starting(net.bootstrap) : null,
      net.versionWarning === true ? TOR_WORDS.upgrade : null,
    ].filter(Boolean);
    if (notes.length === 0) return null;
    return el('span', { class: net.versionWarning === true ? 'net warn' : 'net off-chat' }, notes.join(' · '));
  }
  const via = net.mode === 'tor' ? `Tor at ${net.proxy}` : `via proxy ${net.proxy}`;
  if (state.online || net.reachable !== false) return el('span', { class: 'net off-chat' }, via);
  const why = net.mode === 'tor' ? credentialWords(state.credentials).torStart : 'Start the proxy.';
  return el('span', { class: 'net warn' }, `Nothing answers at ${net.proxy}. ${why}`);
}

const TOR_RETRY_KINDS = Object.freeze(['none', 'obfs4', 'snowflake']);

function wipePinNotice(words) {
  if (!state.wipePinLost) return null;
  return el('p', { class: 'wipe-pin-lost', 'data-note': 'wipe-pin-lost' }, words.lostText);
}

async function askKeepWipePin() {
  const words = credentialWords(state.credentials);
  const field = pinField(words.duressName, 'pin-keep-wipe');
  const error = el('div');
  try {
    for (;;) {
      const verdict = await modal(words.keepTitle, [el('p', {}, words.keepText), field, error], [
        { label: 'Skip', value: false, action: 'keep-wipe-skip' },
        { label: 'Keep', value: true, kind: 'primary', action: 'keep-wipe-pin' },
      ]);
      clear(error);
      if (verdict !== true) {
        await call('keepWipePin', { skip: true });
        return;
      }
      const pin = encodeSecret(field);
      field.value = '';
      try {
        if (await call('keepWipePin', { pin })) return;
        error.append(errorBox(words.incorrect));
      } catch (err) {
        error.append(errorBox(err.message));
      } finally {
        pin.fill(0);
      }
    }
  } finally {
    field.value = '';
  }
}

async function showNotMoved() {
  const words = MOVE_NOTICE_WORDS;
  const list = el('ul', {}, words.lines(state.notMoved).map((line) => el('li', {}, line)));
  await modal(words.title, [el('p', {}, words.intro), list], [
    { label: words.ok, value: true, kind: 'primary', action: 'not-moved-ok' },
  ]);
  await call('notMovedSeen');
}

function torStallHint() {
  const net = state.network;
  if (net?.torStalled !== true) return null;
  const words = TOR_WORDS.stalled;
  const retry = (bridge, label) => el('button', {
    class: 'ghost btn small',
    type: 'button',
    'data-action': 'tor-retry',
    'data-id': bridge,
    onclick: () => attempt(async () => {
      await call('retryTor', { bridge });
      await refresh();
    }),
  }, label);
  return el('div', { class: 'tor-stalled', 'data-note': 'tor-stalled' }, [
    el('p', {}, words.text(net.torBridge)),
    el('div', { class: 'row' }, [
      retry('same', words.again),
      ...TOR_RETRY_KINDS.filter((kind) => kind !== net.torBridge)
        .map((kind) => retry(kind, kind === 'none' ? words.without : words.use(TOR_WORDS.bridge.choices[kind]))),
    ]),
  ]);
}

function connectedNow() {
  return state.online && !state.torFailed && state.network?.torRunning !== false;
}

function deviceOffline() {
  return state.network?.mode === 'tor' && platformName(navigator.userAgent) !== 'Android' && navigator.onLine === false;
}

function routeUp() {
  const net = state.network;
  if (deviceOffline()) return false;
  if (state.torFailed || state.noNetwork || net?.torRunning === false) return false;
  return net?.reachable !== false && !(typeof net?.bootstrap === 'number' && net.bootstrap < 100);
}

function canReachNetwork() {
  return connectedNow() || routeUp();
}

function torState() {
  if (canReachNetwork()) return 'up';
  const net = state.network;
  const restarting = net?.reachable === null;
  return state.torFailed || net?.reachable === false || (net?.torRunning === false && !restarting) ? 'down' : 'starting';
}

function needsNetwork(button) {
  button.setAttribute('data-needs-network', 'true');
  if (!canReachNetwork()) button.disabled = true;
  return button;
}

function patchNetworkButtons() {
  for (const button of document.body.querySelectorAll('.modal [data-needs-network]')) {
    button.disabled = !canReachNetwork() || button.getAttribute('aria-busy') === 'true';
  }
}

function statusClass() {
  const route = state.half && !state.noNetwork && !state.torFailed ? ` route-${state.half}` : '';
  return `net off-chat${route}`;
}

const BRIDGE_RUNS = Object.freeze(['obfs4', 'snowflake', 'given']);

const overBridge = () => state.half === 'tor' && BRIDGE_RUNS.includes(state.network?.torBridge);

function routeWords() {
  if (!state.half) return '';
  return ` ${ROUTE_WORDS[overBridge() ? 'bridge' : state.half]}`;
}

function networkConnected(id) {
  if (!connectedNow()) return false;
  return !state.transports || typeof id !== 'string' || state.transports.some((t) => t.id === id && t.online === true);
}

function statusWords() {
  if (state.noNetwork) return 'No network is switched on.';
  if (state.torFailed) return `Not connected${state.half ? ` ${ROUTE_WORDS[state.half]}` : ''}`;
  const route = routeWords();
  if (connectedNow()) return `${WORDS.connected}${route}`;
  return state.idle && routeUp() ? `${NETWORK_STATE_WORDS.ready}${route}` : `Connecting${route}…`;
}

function showsTorLine() {
  return state.half === 'tor' && state.transports !== null && !state.noNetwork;
}

function topLineWords() {
  if (!showsTorLine()) return statusWords();
  const tor = torState();
  return TOR_LINE_WORDS[tor === 'up' && overBridge() ? 'bridge' : tor];
}

function topLineOn() {
  return showsTorLine() ? torState() === 'up' : connectedNow() || (state.idle && routeUp());
}

function networkState(t) {
  if (t.failed === true || state.torFailed) return 'failed';
  if (networkConnected(t.id)) return 'connected';
  return t.idle === true && routeUp() ? 'ready' : 'connecting';
}

const GO_STATES = Object.freeze(['connected', 'ready']);

function networkLine() {
  if (!state.transports) return null;
  const shown = [
    ...state.transports.map((t) => ({ id: t.id, status: networkState(t) })),
    ...state.switchedOff.map((d) => ({ id: d.id, status: 'disabled' })),
  ];
  if (shown.length === 0) return null;
  return el('span', { class: 'net-states' }, shown.map(({ id, status }) => el('span', { class: `net-state ${status}`, 'data-network-state': id, 'data-state': status }, [
    el('span', { class: GO_STATES.includes(status) ? 'dot on' : 'dot' }),
    `${networkView(id).label} `,
    el('span', { class: 'net-state-words' }, NETWORK_STATE_WORDS[status]),
  ])));
}

function networkWaitNote(id) {
  if (networkConnected(id)) return null;
  const named = typeof id === 'string' && state.transports ? NETWORK_STATUS_WORDS.connecting(networkView(id).label) : statusWords();
  const text = state.noNetwork || state.torFailed ? topLineWords() : named;
  return el('div', { class: 'net-wait', 'data-network-wait': typeof id === 'string' ? id : 'all' }, text);
}

const lookingSince = new Map();
const LOOKING_PATCH_MS = 30_000;

const lookingMinutes = (since) => Math.floor((Date.now() - since) / 60_000);

const isLooking = (c) => !!capsOf(c).presence && !c.online && networkConnected(c.transport);

function pruneLooking() {
  for (const id of lookingSince.keys()) {
    const c = state.contacts?.find((x) => x.id === id);
    if (!c || !isLooking(c)) lookingSince.delete(id);
  }
}

function lookingNote(c) {
  if (!isLooking(c)) {
    lookingSince.delete(c.id);
    return null;
  }
  if (!lookingSince.has(c.id)) lookingSince.set(c.id, Date.now());
  return el('div', { class: 'net-wait', 'data-note': 'looking', 'data-contact': String(c.id) }, lookingForWords(c.name, lookingMinutes(lookingSince.get(c.id))));
}

function patchLooking() {
  for (const node of document.body.querySelectorAll('[data-note="looking"]')) {
    const c = state.contacts.find((x) => String(x.id) === node.getAttribute('data-contact'));
    const since = c && lookingSince.get(c.id);
    if (since) node.textContent = lookingForWords(c.name, lookingMinutes(since));
  }
}

const UPDATE_DOWNLOAD_KEY = 'update-download';
const UPDATE_INSTALL_KEY = 'update-install';

function updateButton(action, label, key, run, busyLabel) {
  const button = showBusy(el('button', {
    class: 'ghost btn small', type: 'button', 'data-action': action, onclick: () => attempt(() => whileBusy(button, run, { key, label: busyLabel })),
  }, label), key, { label: busyLabel });
  return button;
}

async function installsAllowed() {
  if (state.updates?.install !== 'lock' || !bridgeHas('canInstallUpdates')) return true;
  if (await call('canInstallUpdates')) return true;
  const allow = await modal(UPDATE_WORDS.allowTitle, [el('p', {}, UPDATE_WORDS.allowFirst)], [
    { label: 'Cancel', value: false },
    { label: UPDATE_WORDS.allow, value: true, kind: 'primary', action: 'update-allow-installs' },
  ]);
  if (allow === true) await call('allowUpdateInstalls');
  return false;
}

async function downloadUpdate() {
  if (!await installsAllowed()) return;
  showUpdateProgress(0);
  let ready;
  try {
    ready = await call('downloadUpdate');
  } catch (err) {
    showUpdateProgress(null);
    throw err;
  }
  state.updates = { ...state.updates, ready };
  render();
}

async function installUpdate() {
  const outcome = await call('installUpdate');
  if (typeof outcome?.saved === 'string') {
    state.updateSaved = outcome.saved;
    render();
  }
}

function updateNoticeParts(view) {
  const { version } = view.offer;
  const download = () => updateButton('update-download', UPDATE_WORDS.download, UPDATE_DOWNLOAD_KEY, downloadUpdate, UPDATE_WORDS.downloading);
  if (view.install === 'lock') return view.ready ? [UPDATE_WORDS.readyLock(version)] : [UPDATE_WORDS.availableLock(version), download()];
  if (view.install === 'swap') {
    if (state.updateSaved) return [UPDATE_WORDS.saved(state.updateSaved)];
    if (view.ready) return [UPDATE_WORDS.downloaded(version), updateButton('update-restart', UPDATE_WORDS.restart, UPDATE_INSTALL_KEY, installUpdate)];
    return [UPDATE_WORDS.available(version), download()];
  }
  return [UPDATE_WORDS.available(version), ` ${UPDATE_WORDS.link(view.page)}`];
}

const DISMISSED_UPDATE_KEY = 'update-dismissed';

function dismissedUpdate() {
  try {
    return globalThis.sessionStorage?.getItem(DISMISSED_UPDATE_KEY) ?? state.updateDismissed ?? null;
  } catch {
    return state.updateDismissed ?? null;
  }
}

function dismissUpdate(version) {
  state.updateDismissed = version;
  try {
    if (version === null) globalThis.sessionStorage?.removeItem(DISMISSED_UPDATE_KEY);
    else globalThis.sessionStorage?.setItem(DISMISSED_UPDATE_KEY, version);
  } catch {}
}

function updateProgressText() {
  return Number.isInteger(state.updateProgress) && !state.updates?.ready ? UPDATE_WORDS.progress(state.updateProgress) : '';
}

function updateBanner() {
  const view = state.updates;
  if (!view?.offer || dismissedUpdate() === view.offer.version) return null;
  const [text, ...rest] = updateNoticeParts(view);
  const date = updateDate(view.offer.published);
  return el('div', { class: 'update-banner', role: 'status', 'data-note': 'update' }, [
    el('span', { 'data-note': 'update-text' }, text),
    date ? el('span', { class: 'muted' }, ` ${UPDATE_WORDS.published(date)} `) : null,
    ...rest,
    el('span', { class: 'muted', 'data-note': 'update-progress' }, updateProgressText()),
    el('span', { class: 'grow' }),
    el('button', {
      class: 'ghost btn small', type: 'button', 'data-action': 'update-dismiss', 'aria-label': UPDATE_WORDS.dismiss, onclick: () => {
        dismissUpdate(view.offer.version);
        for (const banner of document.body.querySelectorAll('.update-banner')) banner.remove();
      },
    }, '×'),
  ]);
}

function showUpdateProgress(percent) {
  state.updateProgress = percent;
  for (const node of document.body.querySelectorAll('[data-note="update-progress"]')) node.textContent = updateProgressText();
}

function topbar(chatOpen) {
  const caps = state.capabilities;
  const offChat = 'ghost btn small off-chat';
  return el('header', { class: chatOpen ? 'topbar chat-open' : 'topbar' }, [
    el('span', { class: 'brand' }, drawMark(BRAND.wordmark) ?? BRAND.glyphs),
    el('span', { class: 'title' }, BRAND.productName),
    el('span', { class: 'status-lines off-chat' }, [
      el('span', { class: statusClass() }, [el('span', { class: topLineOn() ? 'dot on' : 'dot' }), topLineWords()]),
      networkLine(),
    ].filter(Boolean)),
    networkNote(),
    el('span', { class: 'grow' }),
    state.transports && state.half !== 'tor' ? el('button', { class: offChat, 'data-action': 'networks', onclick: () => attempt(showNetworks) }, 'Networks') : null,
    shownSettings(state.userSettings).length > 0 ? el('button', { class: offChat, 'data-action': 'settings', onclick: () => attempt(showSettings) }, 'Settings') : null,
    state.nativeCredentials ? el('button', { class: offChat, 'data-action': 'change-pins', onclick: () => attempt(() => call('openCredentials')) }, 'Change PINs') : null,
    state.nativeCredentials ? null : el('button', { class: offChat, 'data-action': 'change-passphrase', onclick: () => attempt(changePassphrase) }, credentialWords(state.credentials).changeButton),
    caps.images && !caps.store ? el('button', { class: offChat, 'data-action': 'vault', onclick: () => attempt(showVault) }, 'File Vault') : null,
    caps.history && !caps.store ? el('button', { class: `${offChat} danger`, 'data-action': 'clear-messages', onclick: () => attempt(clearAll) }, 'Clear Messages') : null,
    el('button', { class: `${offChat} danger`, 'data-action': 'new-identity', onclick: () => attempt(newIdentity) }, 'New Identity'),
    el('button', { class: 'ghost btn small', 'data-action': 'lock', onclick: () => attempt(lockNow) }, 'Lock'),
  ]);
}

const HEAD_MENU_ID = 'head-menu-items';
const HEAD_MENU_EDGE_PX = 8;
let headMenuOpenFor = null;
let headMenuAlignStart = false;
let shownHeadMenu = null;

function showHeadMenu(menu, open) {
  if (open) menu.panel.removeAttribute('hidden');
  else menu.panel.setAttribute('hidden', '');
  if (open && headMenuAlignStart) menu.panel.setAttribute('data-align', 'start');
  else menu.panel.removeAttribute('data-align');
  menu.button.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function headMenuOverflowsStart(menu) {
  const button = menu.button.getBoundingClientRect();
  const panel = menu.panel.getBoundingClientRect();
  return button.width > 0 && button.right - panel.width < HEAD_MENU_EDGE_PX;
}

function closeHeadMenu({ refocus }) {
  headMenuOpenFor = null;
  headMenuAlignStart = false;
  if (!shownHeadMenu) return;
  showHeadMenu(shownHeadMenu, false);
  if (refocus) shownHeadMenu.button.focus();
}

function headMenuItem(action, label, run, { disabled = false } = {}) {
  return el('button', {
    class: 'ghost btn small', 'data-action': action, disabled,
    onclick: () => {
      closeHeadMenu({ refocus: false });
      return attempt(run);
    },
  }, label);
}

function headMenuRow(label, picker) {
  if (!picker) return null;
  return el('div', { class: 'head-menu-row' }, [el('span', {}, label), picker]);
}

function menuChoices({ className, label, title = null, choices, current, onPick }) {
  return el('div', { class: `menu-choices ${className}`, role: 'radiogroup', 'aria-label': label, title }, choices.map(([value, words]) => el('button', {
    class: value === current ? 'ghost btn small choice picked' : 'ghost btn small choice',
    type: 'button',
    role: 'radio',
    'aria-checked': value === current ? 'true' : 'false',
    'data-action': className,
    'data-id': value,
    'data-value': value,
    onclick: () => {
      closeHeadMenu({ refocus: false });
      return attempt(() => onPick(value));
    },
  }, words)));
}

function headMenu(items) {
  const shown = items.filter(Boolean);
  if (shown.length === 0) return null;
  const key = shownConversationKey();
  const panel = el('div', { class: 'head-menu-items', id: HEAD_MENU_ID }, shown);
  const button = el('button', {
    class: 'ghost btn small head-menu-button', 'data-action': 'chat-menu', 'aria-haspopup': 'true', 'aria-controls': HEAD_MENU_ID,
    onclick: () => {
      if (headMenuOpenFor === key) return closeHeadMenu({ refocus: true });
      headMenuOpenFor = key;
      headMenuAlignStart = false;
      showHeadMenu(menu, true);
      headMenuAlignStart = headMenuOverflowsStart(menu);
      return showHeadMenu(menu, true);
    },
  }, CHAT_MENU_WORDS);
  const wrap = el('div', {
    class: 'head-menu',
    onkeydown: (e) => {
      if (e.key !== 'Escape' || headMenuOpenFor !== key) return;
      e.preventDefault();
      closeHeadMenu({ refocus: true });
    },
  }, [button, panel]);
  const menu = { wrap, button, panel };
  shownHeadMenu = menu;
  showHeadMenu(menu, headMenuOpenFor === key);
  return wrap;
}

document.addEventListener('click', (e) => {
  if (headMenuOpenFor && shownHeadMenu && !shownHeadMenu.wrap.contains(e.target)) closeHeadMenu({ refocus: false });
});

function forgetImages() {
  state.imageCache.clear();
  state.images.clear();
  state.askedExports.clear();
  state.arrived.clear();
  state.waiting.clear();
  state.sentEarly.clear();
}

window.addEventListener('pagehide', forgetImages);

document.addEventListener('dragstart', (e) => e.preventDefault());

async function lockNow() {
  forgetImages();
  await call('lock');
}

async function showNetworks() {
  const { drivers } = await call('driverSwitches');
  const switches = drivers.map((d) => termsSwitchRow(d.id, d.on === true));
  const boxes = switches.map((s) => s.input);
  const rows = drivers.map((d, i) => el('div', { class: 'network-card' }, [
    switches[i].row,
    el('p', { class: 'muted' }, deliveryWords(d.delivery)),
    switches[i].note,
    d.on === d.running ? null : el('p', { class: 'muted tag' }, switchWords(d)),
  ]));
  const verdict = await modal('Networks', [
    el('p', {}, 'Choose which networks this app connects to on this device. A contact on a network that is off stays in your list, and you cannot send to them or receive from them until it is on again.'),
    ...rows,
    el('p', { class: 'muted' }, NEXT_UNLOCK_WORDS),
  ], [
    { label: 'Cancel', value: false },
    { label: 'Save', value: true, kind: 'primary' },
  ]);
  if (verdict !== true) return;
  await call('setDriverSwitches', { switches: Object.fromEntries(drivers.map((d, i) => [d.id, boxes[i].checked === true])) });
  await modal('Networks saved', el('p', {}, NEXT_UNLOCK_WORDS), [{ label: 'OK', value: true, kind: 'primary' }]);
}

async function resetExpiring() {
  if (!await confirmAction(
    'Reset expiring keys?',
    'Expiring messages and files on this device can no longer be opened, in every profile on this device. Sending and receiving start again within 2 days at most. Non-expiring messages and the Vault are not affected.',
    'Reset',
    'danger',
  )) return;
  await call('resetExpiringKeys');
  await refresh();
  if (state.selected) await loadHistory(state.selected, { force: true });
  render();
}

async function showSettings() {
  const { settings } = await call('settings');
  const entrySetting = desktopEntrySetting(await readDesktopEntry());
  const shown = settings.filter((s) => settingWords(s.key) !== null);
  const pickers = shown.map((s) => el('select', { class: 'setting-choice', 'data-action': 'setting', 'data-id': s.key }, settingWords(s.key).values
    .filter(([v]) => s.values.includes(v))
    .map(([v, , words]) => el('option', { value: String(v), selected: v === s.value }, words))));
  pickers.forEach((picker, i) => { picker.value = String(shown[i].value); });
  const rows = shown.map((s, i) => el('label', { class: 'setting-row' }, [settingWords(s.key).label, pickers[i]]));
  const verdict = await modal('Settings', [...rows, el('p', { class: 'muted' }, NEXT_START_WORDS), el('button', { class: 'ghost btn small', type: 'button', 'data-action': 'about', onclick: showAbout }, 'About'), el('button', { class: 'ghost btn small danger', type: 'button', 'data-action': 'reset-expiring', onclick: () => attempt(resetExpiring) }, 'Reset expiring keys'), entrySetting].filter(Boolean), [
    { label: 'Cancel', value: false },
    { label: 'Save', value: true, kind: 'primary' },
  ]);
  if (verdict !== true) return;
  const chosen = shown.map((s, i) => [s.key, s.values.find((v) => String(v) === pickers[i].value) ?? s.value]);
  await call('setSettings', { settings: Object.fromEntries(chosen) });
  await modal('Settings saved', el('p', {}, NEXT_START_WORDS), [{ label: 'OK', value: true, kind: 'primary' }]);
}

async function clearAll() {
  if (!await confirmAction('Clear messages?', 'Every kept message, in every conversation, is deleted from this app now. Deleted data may still be recoverable from this device\'s storage.', 'Clear Messages', 'danger')) return;
  await call('clearAllHistory');
  state.transcripts.clear();
  state.loaded.clear();
  state.groupTranscripts.clear();
  state.groupLoaded.clear();
  if (state.selected) await loadHistory(state.selected);
  if (state.selectedGroup && !group(state.selectedGroup)?.invitation) await loadGroupHistory(state.selectedGroup);
  render();
}

function newIdentityWords({ plural }) {
  if (state.capabilities.store === true) {
    return `Deletes this vault and every file in it from this computer, and this profile's ${plural}. You then make a new profile. `
      + "Sealed copies you saved are not affected, and deleted data may still be recoverable from this device's storage.";
  }
  return `Deletes this profile from this app: its identities, contacts, messages, groups and ${plural}. You then make a new profile. `
    + 'Your contacts keep their own keys and can still read the messages you exchanged, and deleted data may still be recoverable from this device\'s storage.';
}

async function newIdentity() {
  const words = credentialWords(state.credentials);
  if (!await confirmAction('Start a new identity?', newIdentityWords(words), 'New Identity', 'danger')) return;
  if (state.nativeCredentials) {
    await call('openNewIdentity');
    return;
  }
  const field = pinField(words.field);
  const error = el('div');
  for (;;) {
    const verdict = await modal(words.enterTitle, [el('p', {}, words.enterNote), field, error], [
      { label: 'Cancel', value: false },
      { label: 'New Identity', value: true, kind: 'danger' },
    ]);
    const pin = field.value;
    field.value = '';
    if (verdict !== true) return;
    const reply = await call('newIdentity', { pin });
    if (reply !== false) {
      forgetImages();
      forgetTranscripts();
      state.containerSizes = reply.containerSizes ?? null;
      showOnboarding(reply.networks, reply.halves, reply.half);
      return;
    }
    clear(error);
    error.append(errorBox(words.incorrect));
  }
}

function forgetTranscripts() {
  state.transcripts.clear();
  state.loaded.clear();
  state.newKeyMade.clear();
  state.groupTranscripts.clear();
  state.groupLoaded.clear();
  state.selected = null;
  state.selectedGroup = null;
}

const COPIED_MS = 1500;

function bridgeHas(method) {
  return typeof api[method] === 'function';
}

function addressActions(text, title, { modules = null, oneTime = false } = {}) {
  const copyButton = el('button', { class: 'ghost btn small', 'data-action': 'copy', onclick: () => copyAddress(text, copyButton, actions) }, 'Copy');
  const qrButton = (action, words, onclick) => el('button', { class: 'ghost btn small', type: 'button', 'data-action': action, onclick }, words);
  const actions = el('div', { class: 'address-actions' }, [
    el('div', { class: 'buttons' }, [
      copyButton,
      canShare(navigator) ? el('button', { class: 'ghost btn small', 'data-action': 'share', onclick: () => shareText(navigator, { title, text }) }, 'Share') : null,
      modules && !oneTime ? qrButton('save-qr', SAVE_QR_IMAGE_WORDS, () => saveQrImage(modules, actions)) : null,
      modules && bridgeHas('copyQrImage') ? qrButton('copy-qr', COPY_QR_IMAGE_WORDS, () => copyQrImage(text, actions)) : null,
    ]),
  ]);
  return actions;
}

async function saveQrImage(modules, actions) {
  let blob;
  try {
    blob = await qrPngBlob(document, modules);
  } catch {
    noteUnder(actions, NOT_SAVED_WORDS);
    return;
  }
  const url = URL.createObjectURL(blob);
  try {
    el('a', { href: url, download: QR_FILE_NAME }).click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), SEALED_URL_MS);
  }
}

async function copyQrImage(text, actions) {
  let copied = false;
  try {
    copied = await call('copyQrImage', { text }) === true;
  } catch {
    copied = false;
  }
  noteUnder(actions, copied ? COPIED_WORDS : NOT_COPIED_WORDS);
}

async function copyAddress(text, copyButton, actions, copy = copyText) {
  if (await copy(api, navigator, text)) {
    copyButton.classList.add('copied');
    copyButton.textContent = 'Copied';
    setTimeout(() => {
      copyButton.classList.remove('copied');
      copyButton.textContent = 'Copy';
    }, COPIED_MS);
  } else if (!actions.querySelector('.copy-fallback')) {
    actions.append(el('p', { class: 'muted copy-fallback' }, 'Select it and copy'));
  }
}

function qrBlock(modules) {
  return modules ? qrSvg(document, modules) : el('p', { class: 'muted' }, 'Too long for a QR code');
}

function linkBox(link, title, { oneTime = false } = {}) {
  const modules = qrModules(link);
  return [qrBlock(modules), el('div', { class: 'mono selectable' }, link), addressActions(link, title, { modules, oneTime })];
}

function showMyId(title = `Your ${WORDS.ownId}`) {
  return modal(title, [
    el('p', {}, 'Give this to a friend so they can add you. Anyone who has it can send you a friend request.'),
    ...linkBox(state.ownId, title),
  ], [{ label: 'Close', value: true, kind: 'primary' }]);
}

function oneTimeLinkHint(transport) {
  if (state.transports) {
    return transportCapabilities(transport).invite ? el('p', { class: 'muted' }, oneTimeLinkHintWords(networkView(transport).label)) : null;
  }
  return state.capabilities.invite ? el('p', { class: 'muted' }, 'For one person, an invitation link from "+ Invite a contact" is better: it works only once.') : null;
}

let contactFlowOpen = false;

async function oneContactFlow(run) {
  if (contactFlowOpen) return;
  contactFlowOpen = true;
  try {
    await run();
  } finally {
    contactFlowOpen = false;
  }
}

function contactOpener(attributes, children, run) {
  return needsNetwork(el('button', { ...attributes, onclick: () => attempt(() => oneContactFlow(run)) }, children));
}

async function showMyAddress(transport) {
  const label = transport === undefined ? null : networkView(transport).label;
  const title = label === null ? 'Your address' : myNetworkIdWords(label);
  const body = el('div', { class: 'address-view', 'aria-busy': 'true' }, [
    el('div', { class: 'unlock-spinner', 'aria-hidden': 'true' }),
    el('p', { class: 'muted', role: 'status' }, contactingRelayWords(label)),
  ]);
  let waiting = true;
  let dialog;
  const closed = modal(title, body, [{ label: 'Close', value: true, kind: 'primary' }], {
    held: () => waiting,
    opened: (made) => { dialog = made.dialog; },
  });
  let shown;
  try {
    const address = await call('myAddress', undefined, transport);
    shown = [
      el('p', {}, 'Anyone who has this address can ask to connect with you. You see each request and accept or decline it.'),
      ...linkBox(address, title),
      oneTimeLinkHint(transport),
    ].filter(Boolean);
  } catch (err) {
    shown = [errorBox(err.message)];
  }
  body.removeAttribute('aria-busy');
  clear(body);
  body.append(...shown);
  waiting = false;
  const closer = dialog.querySelector('[data-action="confirm"]');
  closer.disabled = false;
  closer.focus();
  await closed;
}

function brandOrder(id) {
  const at = (BRAND.networks ?? []).findIndex((n) => n.id === id);
  return at < 0 ? Infinity : at;
}

function addContactOpeners() {
  const running = state.transports
    .filter((t) => typeof t.id === 'string' && (t.capabilities?.addById || t.capabilities?.invite))
    .map((t) => ({ id: t.id, transport: t, on: true }));
  const off = state.switchedOff
    .filter((d) => typeof d.id === 'string' && d.capabilities?.addById && !running.some((r) => r.id === d.id))
    .map((d) => ({ id: d.id, on: false }));
  return [...running, ...off]
    .sort((x, y) => brandOrder(x.id) - brandOrder(y.id))
    .map((n) => (n.on ? addContactButton(n.transport) : el('p', { class: 'muted switched-off' }, addByIdOffWords({ label: networkView(n.id).label, ownId: WORDS.ownId }))));
}

function addContactButton(transport) {
  return contactOpener(
    { class: 'btn block', 'data-action': 'add-contact', 'data-id': transport.id },
    [addNetworkContactWords(networkView(transport.id).label), networkBadge(transport.id)],
    () => chooseAddContact(transport),
  );
}

async function chooseAddContact({ id, capabilities: caps, delivery }) {
  const { label } = networkView(id);
  const canInvite = caps.addById ? !!state.ownId : !!caps.invite;
  const said = deliveryWords(delivery);
  const choice = await modal(addNetworkContactTitle(label), said ? [el('p', { class: 'muted' }, `${label}. ${said}`)] : [], [
    canInvite ? { label: caps.addById ? myNetworkIdWords(label) : ONE_TIME_CODE_WORDS, value: 'invite', kind: 'primary' } : null,
    caps.address && !caps.addById ? { label: myNetworkIdWords(label), value: 'address', kind: 'primary' } : null,
    { label: USE_CODE_WORDS, value: 'code', kind: 'primary' },
    { label: 'Cancel', value: null },
  ].filter(Boolean));
  if (choice === 'address') await showMyAddress(id);
  else if (choice === 'invite' && caps.addById) await showMyId(myNetworkIdWords(label));
  else if (choice === 'invite') await openContactForm('invite', id);
  else if (choice === 'code') await useContactCode(caps.addById ? 'add' : 'connect', id);
}

async function useContactCode(adding, network) {
  const how = state.nativeScanner ? await modal(USE_CODE_WORDS, [], [
    { label: SCAN_QR_WORDS, value: 'scan', kind: 'primary' },
    { label: ENTER_MANUALLY_WORDS, value: 'manual', kind: 'primary' },
    { label: 'Cancel', value: null },
  ]) : 'manual';
  if (!how) return;
  const form = openContactForm(adding, network);
  if (how === 'scan') await call('openScanner', scanPurpose(adding === 'add' ? 'add' : 'connect', network));
  await form;
}

const noneYet = (words) => (state.starting ? [] : [el('p', { class: 'muted' }, words)]);

function sidebar() {
  const caps = state.capabilities;
  const parts = [];
  const requests = state.requests.map(requestCard).filter(Boolean);
  if (requests.length) parts.push(el('section', {}, [el('h3', {}, WORDS.requests), ...requests]));
  parts.push(el('section', {}, [
    el('h3', {}, 'Contacts'),
    ...(state.contacts.length ? state.contacts.map(contactItem) : noneYet('No contacts yet.')),
  ]));
  const opener = (adding, label, kind) => contactOpener({ class: kind, 'data-action': `open-${adding}` }, label, () => openContactForm(adding, null));
  if (state.transports) parts.push(...addContactOpeners());
  else {
    if (caps.addById) parts.push(opener('add', '+ Add contact', 'btn block'));
    if (caps.invite) {
      parts.push(opener('invite', '+ Invite a contact', 'btn block'));
      parts.push(opener('connect', 'Use a link I was given', 'ghost btn block'));
    }
    if (caps.address && !caps.addById) {
      parts.push(contactOpener({ class: 'ghost btn block', 'data-action': 'my-address' }, MY_ADDRESS_WORDS, () => showMyAddress(undefined)));
    }
  }
  parts.push(groupsSection());
  return el('aside', { class: 'sidebar' }, parts);
}

function requestRef(request) {
  if (typeof request?.publicKey === 'string' && request.publicKey) return { publicKey: request.publicKey };
  if (Number.isSafeInteger(request?.requestId)) return { requestId: request.requestId };
  return null;
}

function requestCard(request) {
  const found = requestRef(request);
  if (!found) return null;
  const ref = withTransport(found, state.transports && typeof request.transport === 'string' ? request.transport : undefined);
  const id = ref.publicKey ?? ref.requestId;
  const name = el('input', {
    'data-action': 'request-name', 'data-id': id, placeholder: 'Their name', maxlength: '64', 'data-keep': `request-${id}`,
  });
  const key = `request:${id}`;
  const accept = needsNetwork(showBusy(el('button', {
    class: 'primary btn small',
    'data-action': 'request-accept',
    'data-id': id,
    onclick: () => attempt(() => whileBusy(accept, async () => {
      const added = await call('acceptRequest', { ...ref, name: name.value });
      selectContact(added.id);
      await refresh();
    }, { key })),
  }, 'Accept'), key));
  const decline = showBusy(el('button', {
    class: 'ghost btn small',
    'data-action': 'request-decline',
    'data-id': id,
    onclick: () => attempt(() => whileBusy(decline, async () => { await call('declineRequest', { ...ref }); await refresh(); }, { key })),
  }, 'Decline'), key);
  return el('div', { class: 'request' }, [
    ref.publicKey
      ? el('div', { class: 'mono' }, ref.publicKey)
      : el('div', {}, `Received ${clock(request.receivedAt)}`),
    el('div', { class: 'muted tag' }, ref.publicKey ? 'Check with them that this key is theirs.' : 'Requests carry no identity. Check with the person you gave your address to.'),
    name,
    el('div', { class: 'buttons' }, [accept, decline]),
  ]);
}

function statusTag(c, place) {
  const words = stateWords(c, { presence: !!capsOf(c).presence, newKeyMade: state.newKeyMade.has(c.id) });
  const text = words[place];
  return text ? el('span', { class: words.warn ? 'tag warn' : 'tag' }, text) : null;
}

function contactItem(c) {
  const unread = state.unread.get(c.id) ?? 0;
  return el('button', {
    class: c.id === state.selected ? 'contact-item active' : 'contact-item',
    'data-action': 'open-contact',
    'data-id': c.id,
    onclick: () => attempt(() => openConversation(c.id)),
  }, [
    el('span', { class: awake(c) ? 'dot on' : 'dot' }),
    el('span', { class: 'contact-lines' }, [
      el('span', { class: 'contact-top' }, [
        el('span', { class: 'name' }, c.name),
        verifiedCheck(c),
        ownDeviceTag(c),
        unread ? el('span', { class: 'unread' }, String(unread)) : null,
      ]),
      el('span', { class: 'contact-sub' }, [
        ...contactNetworkTags(c),
        notVerifiedTag(c),
        statusTag(c, 'sheet'),
      ]),
    ]),
  ]);
}

function groupTransport(g) {
  return state.transports && typeof g?.transport === 'string' ? g.transport : undefined;
}

function groupCapabilities(g) {
  const transport = groupTransport(g);
  return transport === undefined ? state.capabilities : transportCapabilities(transport);
}

function introducedByLink(g) {
  const caps = groupCapabilities(g);
  return !caps.addById && !!caps.invite;
}

function group(id) {
  return state.groups.find((g) => g.id === id) ?? null;
}

function groupTranscript(id) {
  if (!state.groupTranscripts.has(id)) state.groupTranscripts.set(id, []);
  return state.groupTranscripts.get(id);
}

function addGroupLine(id, line) {
  const list = groupTranscript(id);
  list.push(line);
  if (list.length > 500) list.splice(0, list.length - 500);
}

function forgetGroup(id) {
  state.groupTranscripts.delete(id);
  state.groupLoaded.delete(id);
  state.groupUnread.delete(id);
  state.proposals.delete(id);
  if (state.selectedGroup === id) state.selectedGroup = null;
}

async function loadGroupHistory(id) {
  if (state.groupLoaded.has(id)) return;
  state.groupLoaded.add(id);
  const kept = await call('groupHistory', { groupId: id });
  const lines = kept.map((l) => ({
    kind: l.kind, text: l.text, at: l.at, from: l.from, historyId: l.id,
  }));
  const live = groupTranscript(id);
  const shown = new Set(live.map((l) => l.historyId).filter((h) => h != null));
  state.groupTranscripts.set(id, [...lines.filter((l) => !shown.has(l.historyId)), ...live]);
}

async function openGroup(id) {
  if (!state.selected && !state.selectedGroup) history.pushState({ chat: true }, '');
  state.selected = null;
  state.selectedGroup = id;
  state.groupUnread.delete(id);
  if (!group(id)?.invitation) await loadGroupHistory(id);
  render();
  focusComposer();
}

function groupsSection() {
  const items = state.groups.map((g) => {
    const unread = state.groupUnread.get(g.id) ?? 0;
    return el('button', {
      class: g.id === state.selectedGroup ? 'contact-item active' : 'contact-item',
      'data-action': 'open-group',
      'data-id': g.id,
      onclick: () => attempt(() => openGroup(g.id)),
    }, [
      el('span', { class: 'name' }, g.name),
      networkTag(groupTransport(g)),
      unread ? el('span', { class: 'unread' }, String(unread)) : null,
      el('span', { class: 'tag' }, g.invitation ? 'invitation' : `${g.members.length} members`),
    ]);
  });
  return el('section', {}, [
    el('h3', {}, 'Groups'),
    ...(items.length ? items : noneYet('No groups yet.')),
    ...newGroupOpeners(),
  ]);
}

function newGroupOpeners() {
  if (!state.transports) return [el('button', { class: 'btn block', 'data-action': 'new-group', onclick: () => attempt(() => newGroup()) }, '+ New group')];
  return state.transports
    .filter((t) => typeof t.id === 'string')
    .sort((x, y) => brandOrder(x.id) - brandOrder(y.id))
    .map((t) => el('button', {
      class: 'btn block', 'data-action': 'new-group', 'data-id': t.id, onclick: () => attempt(() => newGroup(t.id)),
    }, [newNetworkGroupWords(networkView(t.id).label), networkBadge(t.id)]));
}

async function newGroup(transport) {
  const name = el('input', {
    class: 'group-name', 'data-action': 'group-name', placeholder: 'Group name', maxlength: '48',
  });
  const open = el('input', { type: 'checkbox', 'data-action': 'member-proposals' });
  const verdict = await modal(transport === undefined ? 'New group' : newNetworkGroupTitle(networkView(transport).label), [
    el('p', {}, 'A group has at most 8 members. Each message is sealed separately for every member, so it is only as private as the people you add.'),
    name,
    el('label', { class: 'check' }, [open, ' Let any member propose someone to add (you approve each one)']),
  ], [
    { label: 'Cancel', value: false },
    { label: 'Create group', value: true, kind: 'primary' },
  ]);
  if (verdict !== true) return;
  const created = await call('createGroup', {
    name: name.value, invitePolicy: open.checked ? 'member-proposals' : 'owner-contacts',
  }, transport);
  await refresh();
  await openGroup(created.id);
}

function memberTag(m) {
  if (m.self) return el('span', { class: 'tag' }, 'you');
  if (m.status === 'pending') return statusTag(m, 'sheet');
  if (!m.paired) return el('span', { class: 'tag' }, 'connecting');
  if (m.introduced) return el('span', { class: 'tag warn' }, 'introduced, not verified');
  return null;
}

function membersBar(g) {
  return el('div', { class: 'members' }, g.members.map((m) => el('span', { class: 'member' }, [
    el('span', { class: m.self || memberAwake(groupCapabilities(g), m) ? 'dot on' : 'dot' }),
    el('span', { class: 'name' }, m.name),
    m.owner ? el('span', { class: 'tag' }, 'owner') : null,
    memberTag(m),
    g.isOwner && !m.self ? el('button', {
      class: 'ghost btn small', 'data-action': 'remove-member', 'data-id': m.id, onclick: () => attempt(() => removeMember(g, m)),
    }, 'Remove') : null,
  ])));
}

async function removeMember(g, m) {
  if (!await confirmAction(`Remove ${m.name}?`, `${m.name} is taken out of ${g.name} and gets no further group messages. They stay in your contacts.`, 'Remove', 'danger')) return;
  await call('removeFromGroup', { groupId: g.id, memberId: m.id });
  await refresh();
}

function candidateWithNetworks(c) {
  const labels = contactRoutes(c).map((id) => networkView(id).label);
  return labels.length ? `${c.name} (${labels.join(', ')})` : c.name;
}

async function inviteToGroup(g) {
  const names = new Set(g.members.map((m) => m.name));
  const network = groupTransport(g);
  const label = network === undefined ? null : networkView(network).label;
  const candidates = state.contacts.filter((c) => c.handshake === 'complete' && !c.keyChangePending && !names.has(c.name)
    && (network === undefined || contactRoutes(c).includes(network)));
  if (!candidates.length) {
    const why = label === null
      ? 'Only contacts whose keys are exchanged can be invited, and they must not be in the group already.'
      : `Nobody to invite over ${label}. Only contacts with a ${label} connection whose keys are exchanged can join this group, and they must not be in it already.`;
    await modal('Nobody to invite', el('p', {}, why), [{ label: 'Close', value: true, kind: 'primary' }]);
    return;
  }
  const listsNetworks = !!state.transports && network === undefined;
  const pick = el('select', { 'data-action': 'contact' }, candidates.map((c) => el('option', { value: c.id }, listsNetworks ? candidateWithNetworks(c) : c.name)));
  const how = introducedByLink(g)
    ? 'Everyone in the group will learn each other\'s names, and each member gets a one-time link to connect to the newcomer.'
    : 'Everyone in the group will learn each other\'s names and be offered a connection.';
  const verdict = await modal(`Invite to ${g.name}`, [
    label === null ? null : el('p', {}, groupNetworkWords(label)),
    el('p', {}, `${how} People you add start unverified for the others, who should compare safety numbers with them.`),
    pick,
  ], [
    { label: 'Cancel', value: false },
    { label: 'Invite', value: true, kind: 'primary' },
  ]);
  if (verdict !== true) return;
  await call('inviteToGroup', { groupId: g.id, contactId: pick.value });
  await refresh();
}

async function proposeByLink(g) {
  const name = el('input', {
    'data-action': 'name', placeholder: 'Their name', maxlength: '64', 'data-keep': 'propose-name',
  });
  const link = el('input', {
    'data-action': 'link', placeholder: 'A link from them: their address or an invitation', class: 'mono', spellcheck: 'false',
  });
  const verdict = await modal(`Propose someone for ${g.name}`, [
    el('p', {}, 'The group owner decides. Proposing sends this name and link to the owner, who can use the link to connect to them. Ask the person for a link they are happy for the owner to use.'),
    name,
    link,
  ], [
    { label: 'Cancel', value: false },
    { label: 'Propose', value: true, kind: 'primary' },
  ]);
  if (verdict !== true) return null;
  await call('proposeToGroup', { groupId: g.id, name: name.value, link: link.value });
  return name.value.trim();
}

async function proposeContact(g) {
  const names = new Set(g.members.map((m) => m.name));
  const candidates = state.contacts.filter((c) => !names.has(c.name));
  if (!candidates.length) {
    await modal('Nobody to propose', el('p', {}, 'Add a contact first; you can propose any contact that is not in the group yet.'), [{ label: 'Close', value: true, kind: 'primary' }]);
    return null;
  }
  const pick = el('select', { 'data-action': 'contact' }, candidates.map((c) => el('option', { value: c.id }, c.name)));
  const verdict = await modal(`Propose someone for ${g.name}`, [
    el('p', {}, `The group owner decides. Proposing shares this contact's name and ${WORDS.ownId} with the owner.`),
    pick,
  ], [
    { label: 'Cancel', value: false },
    { label: 'Propose', value: true, kind: 'primary' },
  ]);
  if (verdict !== true) return null;
  await call('proposeToGroup', { groupId: g.id, contactId: pick.value });
  return contact(pick.value)?.name ?? '';
}

async function proposeToGroup(g) {
  const proposed = introducedByLink(g) ? await proposeByLink(g) : await proposeContact(g);
  if (proposed === null) return;
  addGroupLine(g.id, { kind: 'system', text: `You proposed ${proposed || 'someone'} to the owner.` });
  render();
}

async function leaveGroup(g) {
  const text = g.isOwner
    ? `You own ${g.name}. Leaving ends the group for everyone; your 1:1 conversations stay.`
    : `You stop receiving messages from ${g.name}. Your 1:1 conversations stay.`;
  if (!await confirmAction(`Leave ${g.name}?`, text, 'Leave', 'danger')) return;
  await call('leaveGroup', { groupId: g.id });
  forgetGroup(g.id);
  await refresh();
}

function proposalAction(p, g) {
  const caps = groupCapabilities(g);
  const transport = groupTransport(g);
  if (caps.addById) return { label: 'Add contact', how: 'Add them as a contact', act: () => call('addFriend', { toxId: p.address, name: p.name }, transport) };
  if (caps.invite) return { label: 'Connect', how: 'Connect with their link', act: () => call('connect', { link: p.address, name: p.name }, transport) };
  return null;
}

function proposalsBar(g) {
  const list = state.proposals.get(g.id) ?? [];
  if (!g.isOwner || !list.length) return [];
  const drop = (p) => state.proposals.set(g.id, (state.proposals.get(g.id) ?? []).filter((x) => x !== p));
  return list.map((p) => {
    const action = proposalAction(p, g);
    const then = action ? `${action.how}, then invite them once keys are exchanged.` : 'Invite them once they are your contact and keys are exchanged.';
    return el('div', { class: 'alert info banner' }, [
      el('p', {}, `${p.fromName || 'A member'} proposes adding ${p.name}. ${then}`),
      el('div', { class: 'buttons' }, [
        action ? el('button', {
          class: 'primary btn small',
          'data-action': 'proposal-accept',
          'data-id': p.name,
          onclick: () => attempt(async () => {
            await action.act();
            drop(p);
            await refresh();
          }),
        }, action.label) : null,
        el('button', {
          class: 'ghost btn small',
          'data-action': 'proposal-dismiss',
          'data-id': p.name,
          onclick: () => {
            drop(p);
            render();
          },
        }, 'Dismiss'),
      ]),
    ]);
  });
}

function invitationView(g) {
  const how = introducedByLink(g) ? 'you will be connected to each member by a one-time link' : 'you will be offered a connection to each member';
  return el('main', { class: 'conversation' }, [
    el('div', { class: 'conv-head' }, [
      el('button', { class: 'ghost btn small back', 'data-action': 'back', onclick: closeConversation }, '‹ Contacts'),
      el('span', { class: 'name' }, g.name),
      networkTag(groupTransport(g)),
      el('span', { class: 'grow' }),
      closeButton(),
    ]),
    el('div', { class: 'empty' }, [
      el('p', {}, `You are invited to ${g.name}. If you join, everyone in it will learn your name, and ${how}.`),
      membersBar(g),
      el('div', { class: 'buttons' }, [
        el('button', {
          class: 'primary btn',
          'data-action': 'join-group',
          onclick: () => attempt(async () => {
            await call('acceptGroupInvite', { groupId: g.id });
            await refresh();
            await loadGroupHistory(g.id);
            render();
          }),
        }, 'Join'),
        el('button', {
          class: 'ghost btn',
          'data-action': 'decline-group',
          onclick: () => attempt(async () => {
            await call('declineGroupInvite', { groupId: g.id });
            forgetGroup(g.id);
            await refresh();
          }),
        }, 'Decline'),
      ]),
    ]),
  ]);
}

function groupConversation() {
  const g = group(state.selectedGroup);
  if (!g) return emptyConversation();
  if (g.invitation) return invitationView(g);
  const canInvite = g.isOwner;
  const canPropose = !g.isOwner && g.invitePolicy === 'member-proposals';
  const head = el('div', { class: 'conv-head' }, [
    el('button', { class: 'ghost btn small back', 'data-action': 'back', onclick: closeConversation }, '‹ Contacts'),
    el('span', { class: 'name' }, g.name),
    networkTag(groupTransport(g)),
    el('span', { class: 'grow' }),
    ...groupActions(g, canInvite, canPropose),
    closeButton(),
  ]);
  const messages = el('div', { class: 'messages' }, groupTranscript(g.id).map((line) => groupLineView(line, g.id)));
  const input = el('textarea', {
    'data-action': 'message',
    placeholder: `Message ${g.name}`,
    'data-keep': `composer-group-${g.id}`,
    onkeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendToGroup(input, g);
      }
    },
  });
  const composer = el('div', { class: 'composer' }, [input, el('button', { class: 'primary', 'data-action': 'send', onclick: () => sendToGroup(input, g) }, 'Send')]);
  return el('main', { class: 'conversation' }, [head, networkWaitNote(groupTransport(g)), membersBar(g), ...proposalsBar(g), messages, composer].filter(Boolean));
}

function groupActions(g, canInvite, canPropose) {
  const items = [
    canInvite ? headMenuItem('invite', 'Invite', () => inviteToGroup(g)) : null,
    canInvite ? headMenuItem('toggle-proposals', g.invitePolicy === 'member-proposals' ? 'Stop proposals' : 'Allow proposals', () => togglePolicy(g)) : null,
    canPropose ? headMenuItem('propose', 'Propose someone', () => proposeToGroup(g)) : null,
    headMenuItem('leave', 'Leave', () => leaveGroup(g)),
  ].filter(Boolean);
  return items.length > 1 ? [headMenu(items)] : items;
}

async function togglePolicy(g) {
  const next = g.invitePolicy === 'member-proposals' ? 'owner-contacts' : 'member-proposals';
  await call('setGroupPolicy', { groupId: g.id, invitePolicy: next });
  await refresh();
}

function groupLineView(line, groupId) {
  if (line.kind === 'system') return el('div', { class: line.warn ? 'system warn' : 'system' }, line.text);
  const out = line.kind === 'out';
  const status = out && line.total !== undefined ? ` · delivered to ${line.delivered ?? 0} of ${line.total}` : '';
  return bubble(line, { groupId }, [
    out ? null : el('div', { class: 'from' }, [line.from, line.introduced ? ' (introduced, not verified)' : '']),
    el('div', { class: 'text' }, line.text),
    el('div', { class: 'meta' }, `${clock(line.at)}${status}`),
  ]);
}

async function sendToGroup(input, g) {
  const text = input.value;
  if (!text.trim()) return;
  input.value = '';
  await attempt(async () => {
    try {
      const result = await call('sendGroup', { groupId: g.id, text });
      addGroupLine(g.id, {
        kind: 'out', text, at: Date.now(), n: result.n, delivered: 0, total: result.sent,
      });
      if (result.failed || result.unreachable) {
        addGroupLine(g.id, {
          kind: 'system', warn: true, text: `Not sent to ${result.failed + result.unreachable} member(s): not connected yet, or unreachable.`,
        });
      }
    } catch (err) {
      const box = composerBox();
      if (box && !box.value && state.selectedGroup === g.id) box.value = text;
      throw err;
    }
    render();
    focusComposer();
  });
}

function onGroupEvent(event) {
  switch (event.type) {
    case 'groupMessage':
      addGroupLine(event.groupId, {
        kind: 'in', text: event.text, at: event.at, from: event.name, introduced: event.introduced, historyId: event.historyId,
      });
      if (event.groupId !== state.selectedGroup) state.groupUnread.set(event.groupId, (state.groupUnread.get(event.groupId) ?? 0) + 1);
      break;
    case 'groupReceipt': {
      const line = groupTranscript(event.groupId).find((l) => l.kind === 'out' && l.n === event.n);
      if (line) line.delivered = (line.delivered ?? 0) + 1;
      break;
    }
    case 'groupProposal': {
      const list = state.proposals.get(event.groupId) ?? [];
      state.proposals.set(event.groupId, [...list, event]);
      break;
    }
    case 'groupEnded':
      forgetGroup(event.groupId);
      break;
    default:
  }
  refresh().catch(() => {});
}

function formModal(title, fields, submitLabel, onSubmit, { label, extra = [], qrInput = null, reachesNetwork = false } = {}) {
  return new Promise((resolve) => {
    let sending = false;
    const error = el('div');
    const qrImport = qrInput && !state.nativeScanner ? qrImageImport(qrInput, error) : null;
    const key = `form:${title}`;
    const submit = showBusy(el('button', { class: 'primary', type: 'submit', 'data-action': 'submit' }, submitLabel), key, { label });
    if (reachesNetwork) needsNetwork(submit);
    const close = (value) => {
      backdrop.remove();
      resolve(value);
    };
    const dismiss = () => { if (!sending) close(null); };
    const hold = (on) => {
      sending = on;
      for (const button of form.querySelectorAll('button')) if (button !== submit) button.disabled = on;
    };
    const form = el('form', {
      class: 'inline-form',
      onsubmit: async (e) => {
        e.preventDefault();
        if (sending) return;
        clear(error);
        hold(true);
        try {
          let result;
          await whileBusy(submit, async () => { result = await onSubmit(); }, { label, key });
          if (result !== undefined) close(result);
        } catch (err) {
          error.append(errorBox(err.message));
        } finally {
          hold(false);
          patchNetworkButtons();
        }
      },
    }, [
      ...fields, error,
      el('div', { class: 'buttons' }, [
        ...extra.filter(Boolean),
        ...(qrImport?.controls ?? []),
        el('button', {
          class: 'ghost', type: 'button', 'data-action': 'cancel', onclick: dismiss,
        }, 'Cancel'),
        submit,
      ]),
    ]);
    if (qrImport) {
      form.addEventListener('paste', qrImport.onPaste);
      form.addEventListener('dragover', qrImport.onDragOver);
      form.addEventListener('drop', qrImport.onDrop);
    }
    const backdrop = el('div', { class: 'backdrop', onclick: (e) => { if (e.target === backdrop) dismiss(); } }, [
      el('div', { class: 'modal', role: 'dialog' }, [el('h2', {}, title), form]),
    ]);
    document.body.append(backdrop);
    fields[0]?.focus();
  });
}

function makeQrWorker() {
  return new Worker(new URL('./qrWorker.js', import.meta.url), { type: 'module' });
}

function firstImageFile(files) {
  return [...(files ?? [])].find((file) => IMAGE_INPUT_TYPES.includes(file?.type)) ?? null;
}

function qrImageImport(input, error) {
  let newest = 0;
  const readInto = async (file) => {
    newest += 1;
    const read = newest;
    clear(error);
    const result = await readQrImage(file, { makeWorker: makeQrWorker });
    if (read !== newest || !input.isConnected) return;
    if (typeof result.text === 'string') {
      input.value = result.text;
      input.focus();
    } else {
      error.append(errorBox(qrReadErrorWords(result.error)));
    }
  };
  const picker = el('input', {
    type: 'file', accept: PICKER_ACCEPT, hidden: true, 'data-action': 'qr-file',
    onchange: () => {
      const file = picker.files?.[0];
      picker.value = '';
      return file ? readInto(file) : undefined;
    },
  });
  const button = el('button', {
    class: 'ghost btn small', type: 'button', 'data-action': 'open-qr', onclick: () => picker.click(),
  }, OPEN_QR_IMAGE_WORDS);
  const fromEvent = (files, event) => {
    const file = firstImageFile(files);
    if (!file) return undefined;
    event.preventDefault();
    return readInto(file);
  };
  return {
    controls: [picker, button],
    onPaste: (event) => fromEvent(event.clipboardData?.files, event),
    onDragOver: (event) => {
      if ([...(event.dataTransfer?.types ?? [])].includes('Files')) event.preventDefault();
    },
    onDrop: (event) => fromEvent(event.dataTransfer?.files, event),
  };
}

function scanButton(network, purpose) {
  if (network) return null;
  return state.nativeScanner ? el('button', { class: 'ghost btn small', type: 'button', 'data-action': 'scan', onclick: () => attempt(() => call('openScanner', scanPurpose(purpose, null))) }, 'Scan a code') : null;
}

const SCAN_PURPOSES = new Set(['add', 'connect', 'device']);

const scanPurpose = (purpose, network) => ({ purpose, network: network ?? null });

let scanWhileStarting = null;

function keepScanWhileStarting(event) {
  const text = codeText(event?.text);
  if (text === null || !SCAN_PURPOSES.has(event.purpose)) return;
  const network = typeof event.network === 'string' ? event.network : null;
  scanWhileStarting = { text, purpose: event.purpose, network };
}

async function reopenScanned({ text, purpose, network }) {
  if (network !== null && !state.transports?.some((t) => t.id === network)) return;
  const opening = purpose === 'device' ? addDevice() : openContactForm(purpose, network);
  applyScan({ text }, scanTarget());
  await opening;
}

function scanTarget() {
  return ['device-card', 'add-address', 'connect-link']
    .map((keep) => document.body.querySelector(`[data-keep="${keep}"]`))
    .find(Boolean) ?? null;
}

function openContactForm(adding, network) {
  if (adding === 'add') return addContactById(network);
  if (adding === 'invite') return inviteContact(network);
  return connectContact(network);
}

async function addContactById(network) {
  const address = el('input', {
    'data-action': 'address', placeholder: WORDS.idPlaceholder, class: 'mono', spellcheck: 'false', 'data-keep': 'add-address',
  });
  const name = el('input', {
    'data-action': 'name', placeholder: 'Their name', maxlength: '64', 'data-keep': 'add-name',
  });
  await formModal(network ? USE_CODE_WORDS : 'Add contact', [address, name, ...networkChoice('addById', network)], 'Send request', async () => {
    const added = await call('addFriend', { toxId: address.value, name: name.value }, chosenNetwork('addById', network));
    selectContact(added.id);
    state.loaded.add(added.id);
    await refresh();
    return added;
  }, {
    label: 'Sending…', extra: [scanButton(network, 'add')], qrInput: address, reachesNetwork: true,
  });
}

async function inviteContact(network) {
  const name = el('input', {
    'data-action': 'name', placeholder: 'Their name', maxlength: '64', 'data-keep': 'invite-name',
  });
  const made = await formModal(network ? ONE_TIME_CODE_WORDS : 'Invite a contact', [name, ...networkChoice('invite', network)], 'Make link', async () => {
    const result = await call('invite', { name: name.value }, chosenNetwork('invite', network));
    selectContact(result.contact.id);
    await refresh();
    return result;
  }, { label: contactingRelayWords(null), reachesNetwork: true });
  if (!made) return;
  const { contact: added, link } = made;
  await modal(`Invitation for ${added.name}`, [
    el('p', {}, `Send this link to ${added.name} privately. It works once: the first person to use it becomes this contact.`),
    ...linkBox(link, `Invitation for ${added.name}`, { oneTime: true }),
  ], [{ label: 'Done', value: true, kind: 'primary' }]);
}

async function connectContact(network) {
  const link = el('input', {
    'data-action': 'link', placeholder: 'Their invitation link or address', class: 'mono', spellcheck: 'false', 'data-keep': 'connect-link',
  });
  const name = el('input', {
    'data-action': 'name', placeholder: 'Their name', maxlength: '64', 'data-keep': 'connect-name',
  });
  await formModal(network ? USE_CODE_WORDS : 'Use a link', [link, name, ...networkChoice('invite', network)], 'Connect', async () => {
    const added = await call('connect', { link: link.value, name: name.value }, chosenNetwork('invite', network));
    selectContact(added.id);
    await refresh();
    return added;
  }, {
    label: contactingRelayWords(null), extra: [scanButton(network, 'connect')], qrInput: link, reachesNetwork: true,
  });
}

function emptyConversation() {
  const caps = state.capabilities;
  const kept = caps.history
    ? keepMessagesWords(state.policy.retentionDefault)
    : 'This app keeps no copy of what you send or receive: a conversation is gone when you lock.';
  const carried = BRAND.carrier ? ` and carried over ${BRAND.carrier}` : '';
  return el('main', { class: 'conversation' }, el('div', { class: 'empty' }, [
    el('p', {}, `Every message is sealed with a post-quantum hybrid key exchange${carried}. ${kept}`),
    ...(shownOwnId() ? [
      el('p', {}, `Your ${WORDS.ownId} - give it to a friend, or add theirs on the left:`),
      ...linkBox(state.ownId, `Your ${WORDS.ownId}`),
    ] : []),
  ]));
}

function conversation() {
  const c = contact(state.selected);
  if (!c) return emptyConversation();
  const caps = capsOf(c);
  const running = onRunningNetwork(c);
  const relayRoute = running ? relayRouteFor(c) : null;
  const directRoute = running ? directRouteFor(c) : null;

  const head = el('div', { class: 'conv-head' }, [
    el('button', { class: 'ghost btn small back', 'data-action': 'back', onclick: closeConversation }, '‹ Contacts'),
    el('span', { class: awake(c) ? 'dot on' : 'dot' }),
    el('span', { class: 'name' }, c.name),
    ...contactHeadTags(c),
    verifiedCheck(c),
    ownDeviceTag(c),
    notVerifiedTag(c),
    statusTag(c, 'bar'),
    el('span', { class: 'grow' }),
    headMenu([
      headMenuItem('safety-number', 'Safety number', () => showSafety(c), { disabled: c.handshake !== 'complete' }),
      relayRoute ? headMenuItem('offer-relay', OFFER_RELAY_WORDS, () => offerRelay(c, relayRoute)) : null,
      directRoute ? headMenuItem('offer-direct', OFFER_DIRECT_WORDS, () => offerDirect(c, directRoute)) : null,
      outgoingOfferLabel(c) ? headMenuItem('withdraw-offer', WITHDRAW_OFFER_WORDS, () => withdrawOffer(c, outgoingOfferLabel(c))) : null,
      running ? headMenuRow(ROUTE_POLICY_WORDS, routePolicyPicker(c)) : null,
      caps?.retention ? headMenuRow('Keep messages', retentionPicker(c)) : null,
      caps?.history ? headMenuItem('clear', 'Clear', () => clearConversation(c)) : null,
      c.keyRefused && !c.keyChangePending ? headMenuItem('undo-refusal', UNDO_REFUSAL_WORDS, () => undoRefusal(c), { disabled: !running }) : null,
      headMenuItem('new-key', 'New key', () => rotate(c), { disabled: !running }),
      headMenuItem('remove', 'Remove', () => remove(c)),
    ]),
    closeButton(),
  ]);

  const banners = [];
  if (!running) {
    banners.push(el('div', { class: 'alert info banner' }, `${NOT_RUNNING} Nothing can be sent to ${c.name} or received from them until it is.`));
  } else if (c.keyChangePending) {
    banners.push(el('div', { class: 'alert error banner' }, [
      el('p', {}, `${c.name} sent a new key. Nothing can be sent until you decide. Ask ${c.name} by voice or in person whether they made a new key. After you accept, compare the new safety number.`),
      el('div', { class: 'buttons' }, [
        el('button', {
          class: 'primary btn small', 'data-action': 'accept-key', onclick: () => attempt(() => acceptKey(c)), disabled: !running,
        }, 'Accept new key'),
        el('button', {
          class: 'ghost btn small', 'data-action': 'keep-old-key', onclick: () => attempt(async () => { await call('rejectKey', { contactId: c.id }); await refresh(); }), disabled: !running,
        }, 'Keep old key'),
      ]),
    ]));
  } else if (c.keysKeepChanging) {
    banners.push(el('div', { class: 'alert error banner', 'data-note': 'keys-keep-changing' }, [
      el('p', {}, keysKeepChangingWords(c.name)),
      el('div', { class: 'buttons' }, [
        el('button', {
          class: 'primary btn small', 'data-action': 'keys-keep-changing-rotate', onclick: () => attempt(() => rotate(c)), disabled: !running,
        }, 'Make new key'),
      ]),
    ]));
  } else if (c.stranded) {
    banners.push(el('div', { class: 'alert error banner', 'data-note': 'stranded' }, [
      el('p', {}, c.strandedRing
        ? `This device's clock was ahead, so its keys for now were deleted. Messages with ${c.name} can't be sent or read until you reset expiring keys on this device once, then make a new key with ${c.name}. ${c.name} may be asked to accept it; compare safety numbers after that.`
        : `This device's clock was ahead, so messages with ${c.name} can't be sent or read until you exchange a new key. ${c.name} may be asked to accept it; compare safety numbers after that.`),
      el('div', { class: 'buttons' }, [
        c.strandedRing ? el('button', { class: 'btn small danger', 'data-action': 'stranded-reset', onclick: () => attempt(resetExpiring) }, 'Reset expiring keys') : null,
        el('button', { class: 'primary btn small', 'data-action': 'stranded-new-key', disabled: c.strandedRing, onclick: () => attempt(() => rotate(c)) }, 'New key'),
      ].filter(Boolean)),
    ]));
  } else if (!caps.presence && c.connected === false) {
    banners.push(el('div', { class: 'alert info banner' }, `Waiting for ${c.name} to use the link. Keys are exchanged once they connect; you can write then.`));
  } else if (c.handshake !== 'complete' && state.newKeyMade.has(c.id)) {
    banners.push(el('div', { class: 'alert info banner', 'data-note': 'new-key-made' }, `Waiting for ${c.name} to get your new key. You can write once the keys are exchanged.`));
  } else if (c.handshake !== 'complete') {
    banners.push(el('div', { class: 'alert info banner' }, caps.presence
      ? `Waiting for ${c.name} to accept and for keys to be exchanged. You can send messages once that is done.`
      : `Connected to ${c.name}; exchanging keys. You can write once that completes.`));
  }

  if (running) banners.push(routeOfferSheet(c), outgoingOfferBanner(c), fallbackPendingBanner(c));
  const messages = el('div', { class: 'messages' }, transcript(c.id).map((line) => lineView(line, c.id)));
  const input = el('textarea', {
    'data-action': 'message',
    placeholder: `Message ${c.name}`,
    'data-keep': `composer-${c.id}`,
    onkeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendFrom(input, c);
      }
    },
  });
  const composer = el('div', { class: 'composer' }, [input, ...imagePicker(c), el('button', { class: 'primary', 'data-action': 'send', disabled: !canSendTo(c), onclick: () => sendFrom(input, c) }, 'Send')]);
  return el('main', { class: 'conversation' }, [head, networkWaitNote(c.transport), lookingNote(c), ...banners, messages, composer].filter(Boolean));
}

function relayRouteFor(c) {
  if (!state.transports || c.handshake !== 'complete' || c.keyChangePending || c.routeOffer || c.outgoingRouteOffer) return null;
  const held = new Set([c.transport, ...(Array.isArray(c.routes) ? c.routes : [])]);
  return state.transports.find((t) => t.delivery === 'relays' && t.capabilities?.invite && !held.has(t.id))?.id ?? null;
}

async function offerRelay(c, transport) {
  const { label } = networkView(transport);
  if (!await confirmAction(`${OFFER_RELAY_WORDS} to ${c.name}?`, offerRelayWords({ name: c.name, label }), 'Offer')) return;
  await call('offerRoute', { contactId: c.id, transport });
  addLine(c.id, { kind: 'system', text: `You offered ${c.name} a ${label} route.` });
  await refresh();
}

function directRouteFor(c) {
  if (!directOfferShown(state.policy) || !state.transports || c.handshake !== 'complete' || c.keyChangePending || c.routeOffer || c.outgoingRouteOffer) return null;
  if (state.transports.find((t) => t.id === c.transport)?.delivery !== 'relays') return null;
  const held = new Set([c.transport, ...(Array.isArray(c.routes) ? c.routes : [])]);
  return state.transports.find((t) => t.delivery === 'direct' && !t.capabilities?.invite && t.capabilities?.addById && !held.has(t.id))?.id ?? null;
}

async function offerDirect(c, transport) {
  const { label } = networkView(transport);
  if (!await confirmAction(`${OFFER_DIRECT_WORDS} to ${c.name}?`, offerDirectWords({ name: c.name, label, half: state.half }), 'Offer')) return;
  await call('offerRoute', { contactId: c.id, transport });
  await refresh();
}

function outgoingOfferLabel(c) {
  const offered = c.outgoingRouteOffer?.transport;
  return typeof offered === 'string' && onRunningNetwork(c) ? networkView(offered).label : null;
}

function outgoingOfferBanner(c) {
  const label = outgoingOfferLabel(c);
  if (label === null) return null;
  return el('div', { class: 'alert info banner route-offer-out' }, [
    el('p', {}, outgoingOfferWords({ name: c.name, label })),
    el('div', { class: 'buttons' }, [
      el('button', { class: 'ghost btn small', 'data-action': 'withdraw', onclick: () => attempt(() => withdrawOffer(c, label)) }, WITHDRAW_OFFER_WORDS),
    ]),
  ]);
}

async function withdrawOffer(c, label) {
  const lane = state.transports?.find((t) => t.id === c.outgoingRouteOffer?.transport);
  const byAddress = !!lane && !lane.capabilities?.invite && !!lane.capabilities?.addById;
  if (!await confirmAction(`Withdraw the ${label} route offer to ${c.name}?`, withdrawOfferWords({ name: c.name, label, byAddress }), WITHDRAW_OFFER_WORDS)) return;
  await call('withdrawRoute', { contactId: c.id });
  await refresh();
}

function routeOfferSheet(c) {
  const offered = c.routeOffer?.transport;
  if (typeof offered !== 'string' || c.handshake !== 'complete' || c.keyChangePending) return null;
  const lane = state.transports?.find((t) => t.id === offered);
  if (!lane) return null;
  const caps = lane.capabilities ?? NO_CAPABILITIES;
  const words = routeOfferWords({
    name: c.name, label: networkView(offered).label, delivery: lane.delivery, byAddress: !caps.invite && !!caps.addById, half: state.half,
  });
  const key = `route-offer:${c.id}`;
  const accept = needsNetwork(showBusy(el('button', {
    class: 'primary btn small',
    'data-action': 'accept-route',
    onclick: () => attempt(() => whileBusy(accept, () => answerRouteOffer(c, 'acceptRoute'), { key })),
  }, 'Accept'), key));
  const decline = showBusy(el('button', {
    class: 'ghost btn small',
    'data-action': 'decline-route',
    onclick: () => attempt(() => whileBusy(decline, () => answerRouteOffer(c, 'declineRoute'), { key })),
  }, 'Decline'), key);
  return el('div', { class: 'alert info banner route-offer' }, [
    ...words.map((text) => el('p', {}, text)),
    el('div', { class: 'buttons' }, [accept, decline]),
  ]);
}

function routeChoicesOf(c) {
  if (!state.transports || !Array.isArray(c.routes) || c.routes.length < 2) return null;
  return routePolicyChoices(c.routes.map((id) => ({
    id, label: networkView(id).label, delivery: state.transports.find((t) => t.id === id)?.delivery,
  })));
}

async function chooseFallback(c, choices) {
  const either = choices.find(([value]) => value === 'auto')[1];
  if (!await confirmAction(ROUTE_POLICY_WORDS, either, CONFIRM_FALLBACK_WORDS)) return;
  await call('setRoutePolicy', { contactId: c.id, policy: 'auto', consent: true });
  await refresh();
}

function routePolicyPicker(c) {
  const choices = routeChoicesOf(c);
  if (!choices) return null;
  return menuChoices({
    className: 'route-policy',
    label: ROUTE_POLICY_WORDS,
    choices,
    current: c.routePolicy,
    onPick: async (policy) => {
      if (policy === c.routePolicy) return;
      if (policy === 'auto' && fallbackAsked(state.policy)) return chooseFallback(c, choices);
      await call('setRoutePolicy', { contactId: c.id, policy });
      await refresh();
    },
  });
}

function fallbackPendingBanner(c) {
  const choices = c.fallbackPending === true ? routeChoicesOf(c) : null;
  if (!choices) return null;
  return el('div', { class: 'alert info banner fallback-pending' }, [
    el('p', {}, FALLBACK_PENDING_WORDS),
    el('div', { class: 'buttons' }, [
      el('button', { class: 'btn small', 'data-action': 'confirm-fallback', onclick: () => attempt(() => chooseFallback(c, choices)) }, CONFIRM_FALLBACK_WORDS),
    ]),
  ]);
}

async function answerRouteOffer(c, method) {
  await call(method, { contactId: c.id });
  await refresh();
}

function retentionPicker(c) {
  return menuChoices({
    className: 'retention',
    label: 'Keep messages',
    title: 'How long this conversation is kept on this device',
    choices: RETENTION,
    current: c.retention,
    onPick: (value) => changeRetention(c, value),
  });
}

async function changeRetention(c, value) {
  if (value === c.retention) return;
  if (RETENTION_RANK.get(value) < RETENTION_RANK.get(c.retention)) {
    const text = value === 'off'
      ? `Messages with ${c.name} will no longer be kept, and the ones kept so far are deleted now.`
      : `Kept messages with ${c.name} older than ${value === '1h' ? 'an hour' : 'a day'} are deleted now.`;
    if (!await confirmAction(value === 'off' ? 'Make this conversation disappearing?' : 'Keep messages for less time?', text, 'Change', 'danger')) return;
  }
  await call('setRetention', { contactId: c.id, retention: value });
  await loadHistory(c.id, { force: true });
  await refresh();
}

async function clearConversation(c) {
  if (!await confirmAction(`Clear the conversation with ${c.name}?`, 'Its kept messages are deleted from this device now.', 'Clear', 'danger')) return;
  await call('clearHistory', { contactId: c.id });
  state.transcripts.set(c.id, []);
  render();
}

function imagePicker(c) {
  if (!canShowPicker(capsOf(c))) return [];
  const key = `image:${c.id}`;
  const button = showBusy(el('button', {
    class: 'ghost btn small', type: 'button', 'data-action': 'image', disabled: !canSendTo(c), onclick: () => picker.click(),
  }, 'Image'), key);
  const picker = el('input', {
    type: 'file',
    'data-action': 'image-file',
    accept: PICKER_ACCEPT,
    hidden: true,
    onchange: () => {
      const file = picker.files?.[0];
      picker.value = '';
      if (file) attempt(() => whileBusy(button, () => chooseAndSendImage(c, file), { key }));
    },
  });
  return [picker, button];
}

function cacheImage(key, blob) {
  const { url, evicted } = state.imageCache.put(key, blob);
  for (const old of evicted) {
    state.images.set(old, imageState(state.images.get(old), { type: 'evicted' }));
    patchImage(old);
  }
  return url;
}

async function chooseAndSendImage(c, file) {
  const words = imageExpiryWords(c.retention);
  const choice = await modal(words.title, [el('p', {}, words.expiringText), el('p', {}, words.nonExpiringText)], [
    { label: 'Cancel', value: null },
    ...(words.defaultExpiring
      ? [{ label: words.nonExpiring, value: false, action: 'non-expiring' }, {
        label: words.expiring, value: true, kind: 'primary', action: 'expiring',
      }]
      : [{ label: words.expiring, value: true, action: 'expiring' }, {
        label: words.nonExpiring, value: false, kind: 'primary', action: 'non-expiring',
      }]),
  ]);
  if (typeof choice === 'boolean') await sendImage(c, file, choice);
}

async function sendImage(c, file, expiringChoice) {
  if (!canSendTo(c)) return;
  const prepared = await prepareImage(file, imageLimitsOf(c));
  const { id, total, expiring } = await call('sendImage', { contactId: c.id, bytes: prepared.bytes, expiring: expiringChoice });
  const key = imageKey(c.id, id);
  const url = cacheImage(key, new Blob([prepared.bytes], { type: prepared.mime }));
  const sending = Number.isSafeInteger(total) && total > 0;
  let entry = imageState(undefined, {
    type: sending ? 'sending' : 'sent', contactId: c.id, id, bytes: prepared.bytes.length, url, total, at: Date.now(),
  });
  const early = state.sentEarly.get(key);
  state.sentEarly.delete(key);
  if (early) entry = imageState(entry, { type: 'sent-progress', sent: early.sent, total: early.total, at: Date.now() });
  state.images.set(key, entry);
  addLine(c.id, {
    kind: 'out', image: key, at: Date.now(), own: true, ...(typeof expiring === 'boolean' ? { expiring } : {}),
  });
  render();
}

function updateImage(key, action) {
  const entry = state.images.get(key);
  if (!entry) return;
  state.images.set(key, imageState(entry, action));
  patchImage(key);
}

function patchImage(key) {
  for (const node of root.querySelectorAll('[data-image-key]')) {
    if (node.getAttribute('data-image-key') === key) node.replaceWith(imageView(key));
  }
}

async function fetchImageBytes(key, { retry = true } = {}) {
  const entry = state.images.get(key);
  if (entry?.state !== 'loading') return;
  let status;
  try {
    ({ status } = await call('fetchImage', { contactId: entry.contactId, id: entry.id }));
  } catch (err) {
    updateImage(key, { type: 'failed', reason: 'not-available' });
    throw err;
  }
  if (status !== 'arriving' || !retry) return;
  if (state.arrived.has(key)) await fetchImageBytes(key, { retry: false });
  else state.waiting.add(key);
}

async function loadImage(key) {
  if (!canTap(state.images.get(key))) return;
  updateImage(key, { type: 'tap', at: Date.now() });
  await fetchImageBytes(key);
}

const MAX_SENT_EARLY = 16;
const IN_FLIGHT_PATCH_MS = 10_000;

function patchImagesInFlight() {
  for (const [key, entry] of state.images) if (entry.state === 'loading' || entry.state === 'sending') patchImage(key);
}

function onImageProgress(event) {
  const key = imageKey(event.contactId, event.id);
  if (event.sent !== undefined) {
    if (state.images.has(key)) updateImage(key, { type: 'sent-progress', sent: event.sent, total: event.total, at: Date.now() });
    else if (state.sentEarly.has(key) || state.sentEarly.size < MAX_SENT_EARLY) state.sentEarly.set(key, event);
    return;
  }
  if (event.received === undefined) return;
  updateImage(key, { type: 'progress', received: event.received, total: event.total, at: Date.now() });
  if (event.total < 1 || event.received < event.total) return;
  state.arrived.add(key);
  if (state.waiting.delete(key)) fetchImageBytes(key, { retry: false }).catch(() => {});
}

function settleImage(key) {
  state.arrived.delete(key);
  state.waiting.delete(key);
}

async function showImageData(event) {
  const key = imageKey(event.contactId, event.id);
  settleImage(key);
  if (state.images.get(key)?.state !== 'loading') return;
  updateImage(key, { type: 'data' });
  let blob;
  try {
    blob = await displayImage(event, IMAGE_LIMITS);
  } catch {
    updateImage(key, { type: 'failed', reason: 'decode' });
    return;
  } finally {
    event.bytes?.fill?.(0);
  }
  if (state.images.get(key)?.state !== 'decoding') return;
  updateImage(key, { type: 'shown', url: cacheImage(key, blob) });
}

function imageView(key, { alt } = {}) {
  const view = imageContent(key);
  view.setAttribute('data-image-key', key);
  if (alt !== undefined && view.tagName === 'IMG') view.setAttribute('alt', alt);
  return view;
}

function imageContent(key) {
  const entry = state.images.get(key);
  if (shouldShowImage(entry)) {
    const picture = el('img', { class: 'picture', src: entry.url, alt: entry.outgoing ? 'Image you sent' : 'Image', draggable: 'false' });
    if (entry.state !== 'sending') return picture;
    return el('div', { class: 'image-sending' }, [picture, el('div', { class: 'image-status', role: 'status' }, imageLabel(entry))]);
  }
  return el('button', {
    class: 'image-placeholder', type: 'button', 'data-action': 'load-image', 'data-id': key, disabled: !canTap(entry), onclick: () => attempt(() => loadImage(key)),
  }, imageLabel(entry));
}

function within(node, top, className) {
  for (let up = node; up && up !== top; up = up.parentNode) if (up.classList?.contains(className)) return true;
  return false;
}

function endsSelection() {
  return Boolean(window.getSelection?.()?.toString());
}

function bubble(line, target, children) {
  const node = el('div', { class: line.kind === 'out' ? 'msg out' : 'msg' }, children);
  node.addEventListener('click', (e) => {
    if (within(e.target, node, 'image-placeholder') || endsSelection()) return undefined;
    return bubbleActions(line, target, node);
  });
  return node;
}

let bubbleActionsOpen = false;

async function bubbleActions(line, target, node) {
  if (bubbleActionsOpen) return;
  bubbleActionsOpen = true;
  const entry = line.image ? state.images.get(line.image) : undefined;
  const direct = !!line.image && target.groupId === undefined;
  const keepable = direct && canKeepInVault(line, entry);
  const exportable = direct && canExport(line, entry);
  const allowable = direct && canAllowExport(line, entry);
  const askable = direct && canAskExport(line, entry);
  const asked = askable && state.askedExports.has(line.image);
  const words = exportWords({ name: contact(target.contactId)?.name ?? '', product: BRAND.productName });
  let choice;
  try {
    const notes = keepable && !exportable ? [words.notAllowed, ...(asked ? [words.asked] : [])] : [];
    choice = await modal('Message', notes.map((text) => el('p', { class: 'muted' }, text)), [
      line.image ? null : { label: 'Copy text', value: 'copy' },
      keepable ? { label: 'Save to Vault', value: 'vault' } : null,
      exportable ? { label: words.save, value: 'export' } : null,
      askable && !asked ? { label: words.ask, value: 'ask-export' } : null,
      allowable && !line.exportable ? { label: words.allow, value: 'allow-export' } : null,
      allowable && line.exportable ? { label: words.allowAgain, value: 'allow-export-again' } : null,
      { label: 'Delete', value: 'delete', kind: 'danger' },
      { label: 'Cancel', value: null },
    ].filter(Boolean));
  } finally {
    bubbleActionsOpen = false;
  }
  if (choice === 'copy') await copyLine(line, node);
  if (choice === 'vault') await attempt(() => keepInVault(line, target, node));
  if (choice === 'export') await attempt(() => exportLine(line, target, node, words));
  if (choice === 'allow-export' || choice === 'allow-export-again') await attempt(() => allowExport(line, target, node, words));
  if (choice === 'ask-export') await attempt(() => askExport(line, target, node, words));
  if (choice === 'delete') await attempt(() => deleteLine(line, target));
}

async function askExport(line, target, node, words) {
  const request = imageRequest(line, target);
  if (!request || !await confirmAction(words.askTitle, words.askText, words.askConfirm)) return;
  await call('askExport', request);
  state.askedExports.add(line.image);
  noteUnder(node, words.asked);
}

function imageRequest(line, target) {
  const entry = state.images.get(line.image);
  if (!entry) return null;
  return line.historyId != null ? { contactId: target.contactId, historyId: line.historyId } : { contactId: target.contactId, imageId: entry.id };
}

async function allowExport(line, target, node, words) {
  const request = imageRequest(line, target);
  if (!request || !await confirmAction(words.allowTitle, words.allowText, words.allow)) return;
  await call('allowExport', request);
  line.exportable = true;
  noteUnder(node, words.allowed);
}

async function exportLine(line, target, node, words) {
  const request = imageRequest(line, target);
  if (!request || !await confirmAction(words.saveTitle, words.saveText, words.saveConfirm)) return;
  await saveExported(await call('exportImage', request), node, words);
}

async function saveExported(image, node, words) {
  try {
    const name = savedImageName(image.mime, Date.now());
    if (!name || !(image.bytes instanceof Uint8Array)) throw new Error(words.notSaved);
    if (state.nativeImageSave) {
      const result = await call('saveImage', { name, mime: image.mime, bytes: image.bytes });
      if (node) noteUnder(node, result === 'saved' ? words.saved : words.notSaved);
      return;
    }
    const url = URL.createObjectURL(new Blob([image.bytes], { type: image.mime }));
    try {
      el('a', { href: url, download: name }).click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), SEALED_URL_MS);
    }
  } finally {
    image.bytes?.fill?.(0);
  }
}

function noteUnder(node, text) {
  const note = el('div', { class: 'muted copy-status', role: 'status' }, text);
  node.append(note);
  setTimeout(() => note.remove(), COPIED_MS);
}

async function copyLine(line, node) {
  noteUnder(node, await copyMessageText(api, navigator, line.text) ? 'Copied' : 'Couldn\'t copy');
}

async function keepInVault(line, target, node) {
  const entry = state.images.get(line.image);
  if (!entry) return;
  const request = line.historyId != null ? { contactId: target.contactId, historyId: line.historyId } : { contactId: target.contactId, imageId: entry.id };
  await call('keepInVault', request);
  noteUnder(node, 'Saved to the Vault');
}

async function saveSealedBytes(bytes, node) {
  const name = sealedFileName(Date.now());
  if (state.nativeImageSave) {
    const result = await call('saveImage', { name, mime: SEALED_FILE_TYPE, bytes });
    if (node) noteUnder(node, result === 'saved' ? 'Saved' : 'Not saved');
    return;
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: SEALED_FILE_TYPE }));
  try {
    el('a', { href: url, download: name }).click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), SEALED_URL_MS);
  }
}

const SEALED_URL_MS = 60_000;
const VAULT_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const OWN_DEVICES_CHOICE = '\u0000own-devices';
const SEND_OWN_WORDS = {
  accepted: (name) => `Sent to ${name}. Accept it on that device to keep it.`,
  declined: (name) => `${name} did not take the file.`,
  NO_ANSWER: (name) => `${name} did not answer. The file was not sent.`,
  SEND_CUT: () => 'The connection was cut before the file was sent.',
  SEND_OPEN: () => 'A file is already being sent.',
  DEVICE_UNREACHABLE: () => 'That device is not reachable now.',
  NOT_OWN_DEVICE: () => 'That contact is not one of your paired devices.',
  KEY_CHANGE_PENDING: () => 'That device sent a new key. Accept it or keep the old key first.',
  DRIVER_OFF: () => 'The network that device is on is switched off.',
  NOT_EXPORTABLE: () => 'The sender has not allowed export of this file.',
  NO_CARRIER: (name) => `The network ${name} is on does not carry files.`,
  TOO_LARGE: (name) => `This file is too large for ${name}.`,
  WRONG_TYPE: (name) => `${name} takes only JPEG and PNG images.`,
  CANNOT_RECEIVE: (name) => `${name} cannot take files from your devices. It may need an update.`,
};
const sendOwnTitle = (name) => `Send to ${name}`;
const sendOwnConfirmWords = (name, kind) => [
  `A copy of this file goes to ${name}. The copy here stays.`,
  `The copy there does not expire, and this profile's ${credentialWords(state.credentials).duressName} does not cover it.`,
  kind === 'vault'
    ? 'It waits on that device until you accept it there.'
    : `It waits on that device until you accept it there. ${BRAND.productName} drops waiting files when it locks.`,
];
const FROM_DEVICES_CHOICE = '\u0000from-devices';
const fromDevicesTitle = (count) => `From my devices (${count})`;
const FROM_DEVICES_NOTE = 'Files from your paired devices wait here until this device locks. Accept one to keep it in the Vault.';
const DEVICE_FILE_WORDS = {
  VAULT_FULL: 'The Vault is full. Remove a file, then accept again.',
  NOT_AVAILABLE: 'That file is no longer waiting.',
};
const notTakenNotice = (name) => `A file from ${name} was not taken.`;
const deviceFileDetails = (file) => [file.name, storeTypeWords(file.mime), formatSize(file.bytes)].join(' · ');
const MARK_OWN_WORDS = {
  WRONG_DIGITS: 'The digits do not match.',
  OWN_DEVICES_FULL: 'At most 4 devices can be paired.',
  KEY_CHANGE_PENDING: 'That device sent a new key. Accept it or keep the old key first.',
  INTRODUCED: 'A contact added through a group cannot be paired. Add the device by its own link.',
};
const OWN_DEVICE_NOTICE = 'Paired devices see when each other is online, and may see each other\'s IP address.';

async function sendOwnOutcome(vaultId, device) {
  await refresh();
  const peer = contact(device.contactId);
  if (peer && !onRunningNetwork(peer)) return 'DRIVER_OFF';
  const confirmed = await modal(sendOwnTitle(device.name), sendOwnConfirmWords(device.name, device.kind).map((line) => el('p', {}, line)), [
    { label: 'Cancel', value: false },
    { label: 'Send', value: true, kind: 'primary', action: 'vault-send-confirm' },
  ]);
  if (confirmed !== true) return null;
  return (await withProgress(VAULT_PROGRESS_WORDS.sending(device.name), () => call('sendVaultFileToDevice', { vaultId, contactId: device.contactId }))).outcome;
}

async function sendToOwnDevice(vaultId, device) {
  const outcome = await sendOwnOutcome(vaultId, device);
  if (outcome === null) return;
  await modal(sendOwnTitle(device.name), el('p', {}, SEND_OWN_WORDS[outcome]?.(device.name) ?? 'The file was not sent.'), [
    { label: 'Close', value: true, kind: 'primary', outcome, action: 'send-own-result' },
  ]);
}

async function markOwnDevice(devices) {
  const taken = new Set(devices.map((d) => d.contactId));
  const candidates = state.contacts.filter((c) => c.handshake === 'complete' && !c.keyChangePending && !taken.has(c.id));
  const picked = await modal('Add one of your devices', [
    el('p', { class: 'muted' }, candidates.length ? 'Which contact is your other device?' : 'No contact can be paired yet.'),
    el('p', { class: 'muted' }, OWN_DEVICE_NOTICE),
  ], [
    ...candidates.map((c) => ({
      label: c.name, value: c.id, action: 'own-device-candidate', id: c.id,
    })),
    { label: 'Cancel', value: null },
  ]);
  if (!picked) return;
  const { digits } = await call('safetyNumber', { contactId: picked });
  const sure = await modal('Compare the digits', [
    el('div', { class: 'safety-digits', 'data-keep': 'own-digits', 'aria-label': digits }, safetyRowViews(digits)),
    el('p', {}, 'Both devices must show these digits.'),
    el('p', { class: 'muted' }, OWN_DEVICE_NOTICE),
  ], [{ label: 'Cancel', value: false }, { label: 'They match', value: true, kind: 'primary', action: 'own-digits-match' }]);
  if (sure !== true) return;
  const result = await call('markOwnDevice', { contactId: picked, digits });
  if (result.code) await modal('Not paired', el('p', {}, MARK_OWN_WORDS[result.code] ?? 'The device was not paired.'), [{ label: 'OK', value: true, kind: 'primary' }]);
}

async function showOwnDevices() {
  for (;;) {
    const devices = await call('ownDevices');
    const rows = devices.length === 0
      ? [el('p', { class: 'muted' }, 'No devices paired yet.')]
      : devices.map((d) => el('p', {}, d.keyChangePending ? `${d.name} (new key waiting)` : d.name));
    const picked = await modal('My other devices', rows, [
      ...devices.map((d) => ({
        label: `Unpair ${d.name}`, value: { unpair: d }, action: 'own-device-unpair', id: d.contactId,
      })),
      devices.length < 4 ? { label: 'Add device', value: 'add', action: 'own-device-add' } : null,
      { label: 'Close', value: null, kind: 'primary' },
    ].filter(Boolean));
    if (picked?.unpair) await unpairOwnDevice(picked.unpair);
    else if (picked === 'add') await markOwnDevice(devices);
    else return;
  }
}

async function unpairOwnDevice(device) {
  const sure = await modal(`Unpair ${device.name}?`, [
    el('p', {}, `${device.name} stays a contact. Files can no longer be sent to it or from it as one of your devices, and files from it that wait here are dropped.`),
    el('p', { class: 'muted' }, 'To pair it again, compare the digits again.'),
  ], [
    { label: 'Cancel', value: false },
    { label: 'Unpair', value: true, kind: 'danger', action: 'own-device-unpair-confirm' },
  ]);
  if (sure !== true) return;
  await call('unmarkOwnDevice', { contactId: device.contactId });
  await refresh();
}

async function showVault() {
  for (;;) {
    const files = [...await call('vaultFiles')].sort((x, y) => y.at - x.at);
    const waiting = await call('deviceFiles');
    const body = files.length === 0
      ? el('p', { class: 'muted' }, 'File Vault is empty. Choosing "Save to Vault" on a non-expiring file, or accepting a file from your devices, stores a copy here.')
      : el('p', { class: 'muted' }, 'Non-expiring images kept on this device. Clear Messages leaves them here.');
    const picked = await modal('File Vault', body, [
      ...files.map((f) => ({
        label: `${VAULT_DATE.format(f.at)} · ${formatSize(f.bytes)}`, value: f.id, action: 'vault-file', id: f.id,
      })),
      { label: fromDevicesTitle(waiting.length), value: FROM_DEVICES_CHOICE, action: 'from-devices' },
      { label: 'My other devices', value: OWN_DEVICES_CHOICE, action: 'own-devices' },
      { label: 'Close', value: null, kind: 'primary' },
    ]);
    if (!picked) return;
    if (picked === OWN_DEVICES_CHOICE) await showOwnDevices();
    else if (picked === FROM_DEVICES_CHOICE) await showDeviceFiles();
    else await showVaultFile(picked, files.find((f) => f.id === picked)?.exportable === true);
  }
}

async function showDeviceFiles() {
  for (;;) {
    const files = await call('deviceFiles');
    const picked = await modal(fromDevicesTitle(files.length), el('p', { class: 'muted' }, FROM_DEVICES_NOTE), [
      ...files.map((f) => ({
        label: deviceFileDetails(f), value: f.id, action: 'device-file', id: f.id,
      })),
      { label: 'Close', value: null, kind: 'primary' },
    ]);
    if (!picked) return;
    const file = files.find((f) => f.id === picked);
    if (file) await showDeviceFile(file);
  }
}

async function showDeviceFile(file) {
  const choice = await modal('File from a paired device', el('p', {}, deviceFileDetails(file)), [
    { label: 'Close', value: null },
    { label: 'Discard', value: 'discard', kind: 'danger', action: 'device-file-discard', id: file.id },
    { label: 'Accept', value: 'accept', kind: 'primary', action: 'device-file-accept', id: file.id },
  ]);
  if (choice === 'accept') {
    const { code } = await call('acceptDeviceFile', { id: file.id });
    if (code) await modal('Not accepted', el('p', {}, DEVICE_FILE_WORDS[code] ?? 'The file was not accepted.'), [{ label: 'OK', value: true, kind: 'primary' }]);
  }
  if (choice === 'discard' && await confirmAction('Discard this file?', 'The waiting copy is deleted from this device. The copy on the sending device is not affected.', 'Discard', 'danger')) {
    await call('discardDeviceFile', { id: file.id });
  }
}

const VAULT_PROGRESS_WORDS = Object.freeze({ opening: 'Opening…', sending: (name) => `Sending to ${name}…` });

async function withProgress(words, work) {
  const backdrop = el('div', { class: 'backdrop', 'data-progress': 'true' }, [
    el('div', { class: 'modal', role: 'status', 'aria-busy': 'true' }, [el('p', {}, words)]),
  ]);
  document.body.append(backdrop);
  try {
    return await work();
  } finally {
    backdrop.remove();
  }
}

async function showVaultFile(vaultId, exportable) {
  const blob = await withProgress(VAULT_PROGRESS_WORDS.opening, async () => {
    const image = await call('vaultImage', { vaultId });
    try {
      return await displayImage(image, IMAGE_LIMITS);
    } finally {
      image.bytes?.fill?.(0);
    }
  });
  const key = imageKey('vault', vaultId);
  const url = cacheImage(key, blob);
  state.images.set(key, imageState(undefined, {
    type: 'sent', contactId: 'vault', id: vaultId, bytes: blob.size, url,
  }));
  try {
    const words = exportWords({ name: '', product: BRAND.productName });
    const devices = exportable ? await call('sendChoices', { vaultId }) : [];
    const blocked = devices.filter((d) => d.blocked).map((d) => el('p', { class: 'muted', 'data-blocked': d.blocked, 'data-id': d.contactId }, SEND_OWN_WORDS[d.blocked]?.(d.name) ?? sendOwnTitle(d.name)));
    const choice = await modal('Vault file', [imageView(key), ...blocked], [
      ...devices.filter((d) => !d.blocked).map((d) => ({
        label: sendOwnTitle(d.name), value: `send:${d.contactId}`, action: 'vault-send-own', id: d.contactId,
      })),
      exportable ? { label: words.save, value: 'export', action: 'vault-export' } : null,
      { label: 'Remove', value: 'remove', kind: 'danger' },
      { label: 'Close', value: null, kind: 'primary' },
    ].filter(Boolean));
    if (choice === 'export' && await confirmAction(words.saveTitle, words.saveText, words.saveConfirm)) {
      await saveExported(await call('exportVaultImage', { vaultId }), null, words);
    }
    if (typeof choice === 'string' && choice.startsWith('send:')) {
      await sendToOwnDevice(vaultId, devices.find((d) => d.contactId === choice.slice('send:'.length)));
    }
    if (choice === 'remove' && await confirmAction('Remove from the Vault?', 'The copy in the Vault is deleted from this device. Any copy in a conversation stays.', 'Remove', 'danger')) {
      await call('removeFromVault', { vaultId });
    }
  } finally {
    state.imageCache.drop(key);
    state.images.delete(key);
  }
}

const DEVICES_CHOICE = '\u0000devices';
const fingerprintGroups = (hex) => hex.match(/.{1,4}/g).join(' ');
const commandText = (purpose) => purpose.join(' ');
const deviceWarning = () => `A file sealed for a device opens there for as long as that device keeps its key: it does not expire there, and this profile's ${credentialWords(state.credentials).duressName} does not cover it.`;

async function showDevices() {
  for (;;) {
    const devices = await call('vaultDevices');
    const rows = devices.length === 0
      ? [el('p', { class: 'muted' }, 'No devices yet. Add a device card to seal Vault files for that device.')]
      : devices.map((d) => el('div', { class: 'device-row' }, [
        el('p', {}, d.name),
        el('p', { class: 'mono' }, fingerprintGroups(d.fingerprint)),
        el('p', { class: 'muted mono' }, commandText(d.purpose)),
      ]));
    const picked = await modal('Devices', rows, [
      ...devices.map((d) => ({
        label: `Remove ${d.name}`, value: `remove:${d.name}`, kind: 'danger', action: 'remove-device', id: d.name,
      })),
      devices.length < 4 ? { label: 'Add device', value: 'add' } : null,
      { label: 'Close', value: null, kind: 'primary' },
    ].filter(Boolean));
    if (!picked) return;
    if (picked === 'add') await addDevice();
    else if (picked.startsWith('remove:')) {
      const name = picked.slice('remove:'.length);
      if (await confirmAction(`Remove ${name}?`, 'Files already sealed for it still open there.', 'Remove', 'danger')) await call('removeVaultDevice', { name });
    }
  }
}

async function addDevice() {
  const name = el('input', {
    'data-action': 'device-name', placeholder: 'Name (lowercase, digits, dashes)', maxlength: '32', 'data-keep': 'device-name', spellcheck: 'false',
  });
  const card = el('textarea', {
    'data-action': 'device-card', placeholder: 'PHD1:…', class: 'mono', 'data-keep': 'device-card', spellcheck: 'false',
  });
  const entered = await modal('Add device', [name, card, scanButton(null, 'device')].filter(Boolean), [
    { label: 'Cancel', value: false },
    { label: 'Next', value: true, kind: 'primary' },
  ]);
  if (entered !== true) return;
  const checked = await call('checkDeviceCard', { card: card.value.trim() });
  const shown = [
    el('p', {}, `Fingerprint: ${fingerprintGroups(checked.fingerprint)}`),
    el('p', { class: 'mono' }, `Opens with: ${commandText(checked.purpose)}`),
    el('p', {}, 'Compare the fingerprint with the one the device shows.'),
    el('p', { class: 'muted' }, deviceWarning()),
  ];
  if (await modal(`Add ${name.value}?`, shown, [{ label: 'Cancel', value: false }, { label: 'Add device', value: true, kind: 'primary' }]) !== true) return;
  const added = await call('addVaultDevice', { name: name.value, card: card.value.trim() });
  if (!added.exists) return;
  const replace = await modal(`Replace ${name.value}?`, [
    el('p', {}, `The Vault already has a device named ${name.value}.`),
    el('p', { class: 'mono' }, `Now: ${added.previous ? fingerprintGroups(added.previous) : 'unreadable'}`),
    el('p', { class: 'mono' }, `New: ${fingerprintGroups(added.fingerprint)}`),
  ], [{ label: 'Keep the old one', value: false }, { label: 'Replace', value: true, kind: 'danger' }]);
  if (replace === true) await call('addVaultDevice', { name: name.value, card: card.value.trim(), replace: true });
}

async function sealForDevice(vaultId, devices) {
  const name = await modal('Seal for a device', el('p', {}, 'Which device should open it?'), [
    ...devices.map((d) => ({
      label: d.name, value: d.name, action: 'device', id: d.name,
    })),
    { label: 'Cancel', value: null },
  ]);
  const device = devices.find((d) => d.name === name);
  if (!device) return;
  const sure = await modal(`Seal for ${device.name}?`, [
    el('p', { class: 'mono' }, fingerprintGroups(device.fingerprint)),
    el('p', { class: 'muted mono' }, commandText(device.purpose)),
    el('p', { class: 'muted' }, deviceWarning()),
  ], [{ label: 'Cancel', value: false }, { label: 'Seal and save', value: true, kind: 'primary' }]);
  if (sure !== true) return;
  await saveSealedBytes(await call('sealVaultImageFor', { vaultId, name: device.name }), null);
}

const storeKey = (id) => imageKey('store', id);
const storeBusyKey = (action, entry) => `${action}:${entry.id}`;
const titleFromName = (name) => String(name ?? '').replace(/\.[^.]*$/, '').slice(0, STORE_TITLE_MAX);

function storeSize(bytes) {
  if (bytes < 1024 * 1024) return formatSize(bytes);
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function storeDetails(entry) {
  return [storeTypeWords(entry.mime), storeSize(entry.bytes), entry.at > 0 ? VAULT_DATE.format(entry.at) : null].filter(Boolean).join(' · ');
}

async function storeCall(method, arg) {
  try {
    return await call(method, arg);
  } catch (err) {
    throw storeRefusalOf(err.message) ?? err;
  }
}

async function refreshStore() {
  if (state.capabilities.store !== true || state.starting) {
    state.storeFiles = [];
    state.quarantine = [];
    state.storeError = null;
    return;
  }
  try {
    const [files, quarantine] = await Promise.all([call('storeFiles'), call('quarantined')]);
    state.storeFiles = [...files].sort((x, y) => y.at - x.at);
    state.quarantine = [...quarantine].sort((x, y) => y.at - x.at);
    state.storeError = null;
  } catch (err) {
    state.storeFiles = [];
    state.quarantine = [];
    state.storeError = err.message;
  }
}

async function reloadStore() {
  await refreshStore();
  render();
}

function filePicker(action, label, accept, onFile) {
  const button = showBusy(el('button', {
    class: 'ghost btn small', type: 'button', 'data-action': action, onclick: () => picker.click(),
  }, label), action);
  const picker = el('input', {
    type: 'file',
    'data-action': `${action}-file`,
    accept,
    hidden: true,
    onchange: async () => {
      const file = picker.files?.[0];
      picker.value = '';
      if (file) await attempt(() => whileBusy(button, () => onFile(file), { key: action }));
    },
  });
  return [picker, button];
}

async function addStoreFile(file) {
  checkStoreFileSize(file.size);
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    const mime = checkStoreFile(bytes);
    const title = el('input', {
      'data-action': 'store-title', maxlength: String(STORE_TITLE_MAX), placeholder: 'Title (optional)', spellcheck: 'false',
    });
    title.value = titleFromName(file.name);
    const verdict = await modal('Add file', [el('p', { class: 'muted' }, `${storeTypeWords(mime)} · ${storeSize(bytes.length)}`), title], [
      { label: 'Cancel', value: false },
      { label: 'Add', value: true, kind: 'primary' },
    ]);
    if (verdict !== true) return;
    await storeCall('addToStore', { mime, title: title.value.trim(), bytes });
  } finally {
    bytes.fill(0);
  }
  await reloadStore();
}

async function takeSealed(file) {
  if (file.size === 0) throw new StoreRefusal('EMPTY');
  if (!(file.size <= STORE_FILE_MAX_BYTES)) throw new StoreRefusal('TOO_LARGE');
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    await storeCall('takeSealedFile', { bytes });
  } finally {
    bytes.fill(0);
  }
  await reloadStore();
}

async function readStoreBytes(id) {
  const { size } = await call('readStoreFile', { id, from: 0, to: 0 });
  if (!Number.isSafeInteger(size) || size < 1 || size > STORE_FILE_MAX_BYTES) throw new StoreRefusal('TOO_LARGE');
  const bytes = new Uint8Array(size);
  for (let from = 0; from < size; from += STORE_READ_STEP_BYTES) {
    const { bytes: part } = await call('readStoreFile', { id, from, to: Math.min(size, from + STORE_READ_STEP_BYTES) });
    bytes.set(part, from);
    part.fill?.(0);
  }
  return bytes;
}

async function storeView(entry, bytes) {
  if (entry.mime === 'application/pdf') {
    const { pdfView } = await import('./pdf.js');
    const view = await pdfView(bytes);
    view.setAttribute('draggable', 'false');
    return view;
  }
  const blob = await displayImage({ mime: entry.mime, bytes }, STORE_IMAGE_LIMITS);
  const key = storeKey(entry.id);
  state.images.set(key, imageState(undefined, {
    type: 'sent', contactId: 'store', id: entry.id, bytes: blob.size, url: cacheImage(key, blob),
  }));
  return imageView(key, { alt: entry.title || storeTypeWords(entry.mime) });
}

function guarded(action, entry, run) {
  return whileBusy(null, () => run(entry), { key: storeBusyKey(action, entry) });
}

async function showStoreFile(entry) {
  const key = storeKey(entry.id);
  try {
    const bytes = await readStoreBytes(entry.id);
    let view;
    try {
      view = await storeView(entry, bytes);
    } finally {
      bytes.fill(0);
    }
    const choice = await modal(entry.title || storeTypeWords(entry.mime), [view, el('p', { class: 'muted' }, storeDetails(entry))], [
      { label: 'Save sealed', value: 'seal', action: 'store-seal', id: entry.id },
      { label: 'Remove', value: 'remove', kind: 'danger', action: 'store-remove', id: entry.id },
      { label: 'Close', value: null, kind: 'primary' },
    ]);
    if (choice === 'seal') await guarded('store-seal', entry, saveStoreSealed);
    if (choice === 'remove') await guarded('store-remove', entry, removeStoreFile);
  } finally {
    state.imageCache.drop(key);
    state.images.delete(key);
  }
}

async function saveStoreSealed(entry) {
  await saveSealedBytes(await storeCall('sealStoreFile', { id: entry.id }), null);
}

async function removeStoreFile(entry) {
  if (!await confirmAction('Remove this file?', 'It is removed from this vault. A sealed copy you saved is not affected.', 'Remove', 'danger')) return;
  await call('removeFromStore', { id: entry.id });
  await reloadStore();
}

async function acceptWaiting(entry) {
  await storeCall('acceptQuarantined', { id: entry.id });
  await reloadStore();
}

async function discardWaiting(entry) {
  if (!await confirmAction('Discard this file?', 'The waiting file is deleted from this vault.', 'Discard', 'danger')) return;
  await call('discardQuarantined', { id: entry.id });
  await reloadStore();
}

async function storeCardOrUpgrade() {
  try {
    return await storeCall('storeCard');
  } catch (err) {
    if (err?.code !== 'OLDER_IDENTITY') throw err;
    if (!await confirmAction(STORE_UPGRADE_WORDS.title, `${err.message} ${STORE_UPGRADE_WORDS.body}`, STORE_UPGRADE_WORDS.button)) return null;
    await call('upgradeStoreIdentity');
    return call('storeCard');
  }
}

async function showStoreCard() {
  const card = await storeCardOrUpgrade();
  if (!card) return;
  const { text, fingerprint } = card;
  await modal('This vault\'s card', [
    el('p', {}, 'Someone who has this card can seal a non-expiring file for this vault. When that file is opened here, it waits until you accept or discard it.'),
    el('p', { class: 'mono store-card' }, text),
    el('p', {}, `Fingerprint: ${fingerprintGroups(fingerprint)}`),
  ], [{ label: 'Close', value: true, kind: 'primary' }]);
}

function storeAction(action, entry, label, run, kind = 'ghost') {
  const key = storeBusyKey(action, entry);
  const button = showBusy(el('button', {
    class: `${kind} btn small`, type: 'button', 'data-action': action, 'data-id': entry.id, onclick: () => attempt(() => whileBusy(button, () => run(entry), { key })),
  }, label), key);
  return button;
}

function storeRow(entry) {
  return el('li', { class: 'store-file' }, [
    el('div', { class: 'store-text' }, [
      el('span', { class: 'store-title' }, entry.title || storeTypeWords(entry.mime)),
      el('span', { class: 'muted' }, storeDetails(entry)),
    ]),
    el('div', { class: 'buttons' }, [
      storeAction('store-view', entry, 'View', showStoreFile),
      storeAction('store-seal', entry, 'Save sealed', saveStoreSealed),
      storeAction('store-remove', entry, 'Remove', removeStoreFile, 'danger'),
    ]),
  ]);
}

function waitingRow(entry) {
  return el('li', { class: 'store-file' }, [
    el('div', { class: 'store-text' }, [el('span', { class: 'muted' }, storeDetails(entry))]),
    el('div', { class: 'buttons' }, [
      storeAction('quarantine-accept', entry, 'Accept', acceptWaiting, 'primary'),
      storeAction('quarantine-discard', entry, 'Discard', discardWaiting, 'danger'),
    ]),
  ]);
}

function vaultHome() {
  if (state.storeError) return el('main', { class: 'vault-home' }, errorBox(state.storeError));
  const files = state.storeFiles;
  const waiting = state.quarantine;
  return el('main', { class: 'vault-home' }, [
    el('div', { class: 'buttons vault-actions' }, [
      ...filePicker('store-add', 'Add file', STORE_PICKER_ACCEPT, addStoreFile),
      ...filePicker('store-take', 'Open sealed file', SEALED_PICKER_ACCEPT, takeSealed),
      el('button', {
        class: 'ghost btn small', type: 'button', 'data-action': 'store-card', onclick: () => attempt(showStoreCard),
      }, 'Card'),
    ]),
    el('h2', {}, 'Files'),
    ...(files.length === 0
      ? noneYet('No files yet. Add a PDF, JPEG or PNG file from this computer.')
      : [el('ul', { class: 'store-list' }, files.map(storeRow))]),
    waiting.length === 0 ? null : el('section', { class: 'store-waiting' }, [
      el('h2', {}, 'Waiting files'),
      el('p', { class: 'muted' }, 'Sealed files opened into this vault. A waiting file joins your files only when you accept it.'),
      el('ul', { class: 'store-list' }, waiting.map(waitingRow)),
    ]),
  ]);
}

async function deleteLine(line, target) {
  if (!await confirmAction('Delete message?', 'It is removed from this device. They keep their copy.', 'Delete', 'danger')) return;
  if (target.groupId !== undefined) {
    if (line.historyId != null) await call('deleteGroupMessage', { groupId: target.groupId, historyId: line.historyId });
    dropLine(groupTranscript(target.groupId), line);
  } else if (line.image) {
    const entry = state.images.get(line.image);
    if (entry && capsOf(contact(target.contactId)).history) await call('deleteMessage', { contactId: target.contactId, imageId: entry.id });
    state.imageCache.drop(line.image);
    state.images.delete(line.image);
    dropLine(transcript(target.contactId), line);
  } else {
    if (line.historyId != null && capsOf(contact(target.contactId)).history) await call('deleteMessage', { contactId: target.contactId, historyId: line.historyId });
    dropLine(transcript(target.contactId), line);
  }
  render();
}

function dropLine(list, line) {
  const same = list.includes(line) ? (l) => l === line : (l) => line.historyId != null && l.historyId === line.historyId;
  const at = list.findIndex(same);
  if (at !== -1) list.splice(at, 1);
}

function expirySuffix(line) {
  const text = line.image && line.expiring === false ? 'non-expiring' : expiryText(line.expiresAt, Date.now()) || (line.image && line.expiring === true ? 'expiring' : '');
  return text ? ` · ${text}` : '';
}

function lineView(line, contactId) {
  const target = { contactId };
  if (line.image) return bubble(line, target, [imageView(line.image), el('div', { class: 'meta' }, `${clock(line.at)}${expirySuffix(line)}`)]);
  if (line.kind === 'system') return el('div', { class: line.warn ? 'system warn' : 'system' }, line.text);
  const status = line.kind === 'out' ? {
    queued: ' · waiting to send', unsent: ' · not sent', sent: ' · sent', delivered: ' · delivered ✓',
  }[line.status] ?? '' : '';
  return bubble(line, target, [
    el('div', { class: 'text' }, line.text),
    ...(line.warnings ?? []).map((w) => el('div', { class: 'warn' }, `⚠ ${w}`)),
    el('div', { class: 'meta' }, [routeMark(line, contactId), `${clock(line.at)}${status}${expirySuffix(line)}`]),
  ]);
}

// Events can replace the composer mid-send: always act on the one on screen.
const composerBox = () => root.querySelector('.composer textarea');
const focusComposer = () => focusUnlessTouch(window, composerBox());

function canSendTo(c) {
  return onRunningNetwork(c) && c.handshake === 'complete' && !c.keyChangePending;
}

async function sendFrom(input, c) {
  const text = input.value;
  if (!text.trim() || !canSendTo(c)) return;
  input.value = ''; // cleared at once: a second Enter can't send it twice
  await attempt(async () => {
    try {
      const {
        localId, status, historyId, route,
      } = await call('send', { contactId: c.id, text });
      addLine(c.id, {
        kind: 'out', text, at: Date.now(), localId, status, historyId, route,
      });
    } catch (err) {
      const box = composerBox();
      if (box && !box.value && state.selected === c.id) box.value = text;
      throw err;
    }
    render();
    focusComposer();
  });
}

let safetyModalShown = false;

function safetyRowViews(digits) {
  return safetyNumberRows(digits).map((row) => el('div', { class: 'safety-row' }, row.map((group) => el('span', { class: 'safety-group' }, group))));
}

function showSafetyRows(node, digits) {
  clear(node);
  node.setAttribute('aria-label', digits);
  node.append(...safetyRowViews(digits));
}

async function safetyModal(c, { title, before, after = [], buttons, confirm }) {
  if (safetyModalShown) return null;
  safetyModalShown = true;
  try {
    const digits = el('div', { class: 'safety-digits', 'data-note': 'safety-waiting' }, SAFETY_WAIT_WORDS);
    let shown = null;
    let failure = null;
    const verdict = await modal(title, [...before, digits, ...after], buttons, {
      opened: ({ close, dialog }) => {
        const confirmButton = dialog.querySelector(`[data-action="${confirm}"]`);
        if (confirmButton) confirmButton.disabled = true;
        call('safetyNumber', { contactId: c.id }).then((number) => {
          shown = number;
          showSafetyRows(digits, number.digits);
          digits.removeAttribute('data-note');
          if (confirmButton) confirmButton.disabled = false;
        }, (err) => {
          failure = err;
          close(null);
        });
      },
    });
    if (failure) throw failure;
    return shown ? { verdict, digits: shown.digits } : null;
  } finally {
    safetyModalShown = false;
  }
}

async function showSafety(c) {
  const shown = await safetyModal(c, {
    title: `Safety number with ${c.name}`,
    before: [el('p', {}, `Read this to ${c.name} in person or by voice, and listen to theirs. If they are exactly the same, no one has replaced the keys between you.`)],
    buttons: [
      { label: 'Close', value: 'close' },
      ...(!c.verified && !c.keyChangePending ? [{ label: 'They match - mark verified', value: 'verify', kind: 'primary' }] : []),
    ],
    confirm: 'verify',
  });
  if (shown?.verdict === 'verify') {
    await call('verify', { contactId: c.id });
    await refresh();
  }
}

async function acceptKey(c) {
  const change = c.keyChangeId;
  if (!await confirmAction(`Accept ${c.name}'s new key?`, `Only accept if ${c.name} confirms they made a new key. Then compare the new safety number with ${c.name}; they stay unverified until you do.`, 'Accept new key')) return;
  await call('acceptKey', { contactId: c.id, change });
  await loadHistory(c.id, { force: true });
  addLine(c.id, { kind: 'system', text: `You accepted ${c.name}'s new key. Compare the new safety number with ${c.name} once the keys are exchanged.` });
  await refresh();
}

const UNDO_REFUSAL_WORDS = 'Undo refusal';
const PROFILE_WARNINGS = new Set(['MINT_FAILED']);

async function rotate(c) {
  if (!await confirmAction('Make a new key?', `Messages to ${c.name} wait until they have your new key. ${c.name} may be asked to accept it.`, 'Make new key')) return;
  await call('rotateKey', { contactId: c.id });
  const kept = capsOf(c).history;
  if (kept) state.transcripts.set(c.id, []);
  state.newKeyMade.add(c.id);
  const made = `You made a new key. Messages wait until ${c.name} has it; ${c.name} may be asked to accept it.`;
  addLine(c.id, { kind: 'system', text: kept ? `${made} Kept messages from before are gone.` : made });
  await refresh();
}

async function undoRefusal(c) {
  if (!await confirmAction(`${UNDO_REFUSAL_WORDS}?`, `If ${c.name} sends the key you refused again, you are asked to accept it or keep the old key.`, UNDO_REFUSAL_WORDS)) return;
  await call('undoRefusal', { contactId: c.id });
  addLine(c.id, { kind: 'system', text: `The key you refused is no longer refused. If ${c.name} sends it again, you are asked about it.` });
  await refresh();
}

async function remove(c) {
  if (!await confirmAction(`Remove ${c.name}?`, 'Their keys and this conversation are deleted. To talk again you would need to connect anew.', 'Remove', 'danger')) return;
  await call('removeContact', { contactId: c.id });
  state.transcripts.delete(c.id);
  state.loaded.delete(c.id);
  state.newKeyMade.delete(c.id);
  state.unread.delete(c.id);
  if (state.selected === c.id) state.selected = null;
  await refresh();
}

function onEvent(event) {
  switch (event.type) {
    case 'saveFailed':
      lockNow().catch(() => {});
      return;
    case 'engine':
      if (event.ok === false) {
        lockNow().catch(() => {});
        return;
      }
      if (!entered) return;
      break;
    case 'online':
      state.online = event.online;
      state.idle = event.idle === true;
      if (state.transports && (Array.isArray(event.transports) || event.online === false)) state.transports = withLiveStatus(state.transports, event.transports);
      pruneLooking();
      render();
      return;
    case 'message': {
      markHeard(event);
      addLine(event.contactId, {
        kind: 'in', text: event.text, at: event.at, warnings: event.warnings, historyId: event.historyId, route: event.route,
      });
      if (event.contactId !== state.selected) state.unread.set(event.contactId, (state.unread.get(event.contactId) ?? 0) + 1);
      render();
      return;
    }
    case 'sent':
    case 'receipt': {
      const line = transcript(event.contactId).find((l) => l.kind === 'out' && l.localId === event.localId);
      if (line && line.status !== 'delivered') line.status = event.type === 'receipt' ? 'delivered' : 'sent';
      if (line && typeof event.route === 'string') line.route = event.route;
      render();
      return;
    }
    case 'group':
    case 'groupEnded':
    case 'groupProposal':
    case 'groupMessage':
    case 'groupReceipt':
      onGroupEvent(event);
      return;
    case 'reaction':
      return;
    case 'image:announced': {
      markHeard(event);
      const key = imageKey(event.contactId, event.id);
      if (state.images.has(key)) return;
      state.images.set(key, imageState(undefined, {
        type: 'announced', contactId: event.contactId, id: event.id, bytes: event.bytes,
      }));
      addLine(event.contactId, {
        kind: 'in', image: key, at: Date.now(), ...(typeof event.expiring === 'boolean' ? { expiring: event.expiring } : {}),
      });
      if (event.contactId !== state.selected) state.unread.set(event.contactId, (state.unread.get(event.contactId) ?? 0) + 1);
      render();
      return;
    }
    case 'image:progress':
      onImageProgress(event);
      return;
    case 'image:failed': {
      const key = imageKey(event.contactId, event.id);
      settleImage(key);
      updateImage(key, { type: 'failed', reason: event.reason });
      return;
    }
    case 'image:data':
      showImageData(event).catch(() => {});
      return;
    case 'device-files':
      if (event.taken === false) addLine(event.contactId, { kind: 'system', warn: true, text: notTakenNotice(event.name) });
      break;
    case 'image:export-asked':
      addLine(event.contactId, { kind: 'system', text: exportWords({ name: event.name, product: BRAND.productName }).askedNotice });
      break;
    case 'image:exportable': {
      const key = imageKey(event.contactId, event.id);
      const line = transcript(event.contactId).find((l) => l.image === key);
      if (!line || line.kind !== 'in') return;
      line.exportable = true;
      render();
      return;
    }
    case 'connected':
      addLine(event.contactId, { kind: 'system', text: `${event.name} connected; exchanging keys.` });
      break;
    case 'handshake':
      state.newKeyMade.delete(event.contactId);
      addLine(event.contactId, { kind: 'system', text: `🔒 Keys exchanged with ${event.name}. Compare safety numbers to be sure no one has replaced the keys between you.` });
      break;
    case 'keyChanged':
      addLine(event.contactId, { kind: 'system', warn: true, text: event.keysKeepChanging ? keysChangedAgainWords(event.name) : `${event.name} sent a new key.` });
      break;
    case 'routeAdded':
      addLine(event.contactId, { kind: 'system', text: `${networkView(event.transport).label} route added for ${event.name}.` });
      break;
    case 'scan':
      if (!applyScan(event, scanTarget()) && !startedUp) keepScanWhileStarting(event);
      return;
    case 'warning':
      if (event.contactId) addLine(event.contactId, { kind: 'system', warn: true, text: event.text });
      else if (PROFILE_WARNINGS.has(event.code)) modal(event.text, [], [{ label: 'OK', value: true, kind: 'primary' }]);
      break;
    case 'update':
      readUpdates().then((view) => {
        if (!view) return;
        state.updates = view;
        render();
      }).catch(() => {});
      return;
    case 'updateProgress':
      if (Number.isInteger(event.percent)) showUpdateProgress(event.percent);
      return;
    default:
  }
  refresh().catch(() => {});
}

let entered = false;
let startedUp = false;

async function enter() {
  entered = true;
  state.updates = await readUpdates();
  await refresh();
  if (state.keepWipePin && !state.nativeCredentials) {
    await askKeepWipePin();
    await refresh();
  }
  if (state.notMoved) {
    await showNotMoved();
    await refresh();
  }
  if (state.selected) await loadHistory(state.selected);
  render();
  startedUp = true;
  const scanned = scanWhileStarting;
  scanWhileStarting = null;
  if (scanned) attempt(() => oneContactFlow(() => reopenScanned(scanned)));
  setInterval(() => { if (!state.online && state.capabilities.store !== true) refresh().catch(() => {}); }, 10000);
  setInterval(patchImagesInFlight, IN_FLIGHT_PATCH_MS);
  setInterval(patchLooking, LOOKING_PATCH_MS);
}

async function start() {
  document.title = BRAND.productName;
  api.onEvent(onEvent);
  const {
    hasProfiles, unlocked, credentials, scanner, imageSave, networks, halves, half, create, containerSizes, saveFailed, startFailed, appVersion,
  } = await call('state');
  state.appVersion = appVersion ?? null;
  state.containerSizes = containerSizes ?? null;
  state.tor = Array.isArray(halves) && halves.length === 2 ? await call('torSettings').catch(() => null) : null;
  state.updates = unlocked ? null : await readUpdates();
  state.desktopEntry = unlocked ? null : await readDesktopEntry();
  state.credentials = credentials === 'native' ? 'native' : null;
  state.nativeCredentials = credentials === 'native';
  state.nativeScanner = scanner === 'native';
  state.nativeImageSave = imageSave === 'native';
  if (unlocked) return enter();
  if (state.nativeCredentials) return lockNow();
  return hasProfiles && !create ? showUnlock(halves, half, { saveFailed: saveFailed === true, startFailed: startFailed === true }) : showOnboarding(networks, halves, half);
}

start().catch((err) => {
  clear(root);
  root.append(el('div', { class: 'gate' }, errorBox(err.message)));
});
