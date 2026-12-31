import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createPrivateKey } from 'node:crypto';
import { toHex } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/bytes.js';
import { wipe } from '../../lib/phoenician-chat-engine/lib/phoenician-core/node/tty.js';
import { checkNetwork, socksAddress } from './proxy.js';

const require = createRequire(import.meta.url);
const ADDON_PATH = '../../build/simplex.node';

export const SIMPLEX_DISPLAY_NAME = '𐤔𐤋𐤌';
export const NATIVE_MAX_TEXT_BYTES = 15000;
const DB_SUFFIXES = ['_chat.db', '_agent.db'];
const SQLITE_SIDE_FILES = ['', '-wal', '-shm', '-journal', '.bak', '.exported'];
const HISTORY_PAGE = 200;
const UNWRITABLE_FILES_FOLDER = '/proc/self';
export const PRIVATE_ROUTING = Object.freeze({ smpProxyMode: 'always', smpProxyFallback: 'allowProtected' });

let addon = null;
let loadError = null;
let addonPath = null;

export function setAddonPath(file) {
  if (addon) {
    if (file === addonPath) return;
    throw new Error('the SimpleX addon is already loaded');
  }
  if (typeof file !== 'string' || !file.startsWith('/')) throw new Error('setAddonPath takes an absolute path');
  addonPath = file;
  loadError = null;
}

export function loadAddon() {
  if (addon) return addon;
  if (loadError) throw loadError;
  try {
    let loaded;
    if (addonPath) {
      const module = { exports: {} };
      process.dlopen(module, addonPath);
      loaded = module.exports;
    } else {
      loaded = require(ADDON_PATH);
    }
    loaded.init();
    addon = loaded;
  } catch (err) {
    loadError = new Error(
      `SimpleX native addon not available (run scripts/fetch-libsimplex.sh and \`npm run build:native\` on Linux): ${err.message}`,
    );
    throw loadError;
  }
  return addon;
}

export function nativeAvailable() {
  try {
    loadAddon();
    return true;
  } catch {
    return false;
  }
}

export function databaseFiles(dbPrefix) {
  return DB_SUFFIXES.flatMap((suffix) => SQLITE_SIDE_FILES.map((side) => `${dbPrefix}${suffix}${side}`));
}

function parse(json) {
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    throw simplexError('badJson', 'unparseable response from libsimplex');
  }
  if (!value || typeof value !== 'object') throw simplexError('badJson', 'unexpected response from libsimplex');
  return value;
}

function simplexError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function failure(code, message, { fatal = false, cause } = {}) {
  const err = simplexError(code, message);
  if (fatal) err.fatal = true;
  if (cause) err.cause = cause;
  return err;
}

function isStoppedReply(json) {
  try {
    const response = parse(json);
    return (response.result ?? response.resp ?? response).type === 'chatStopped';
  } catch {
    return false;
  }
}

function errorCode(error) {
  const e = error?.chatError ?? error;
  return e?.errorType?.type ?? e?.storeError?.type ?? e?.agentError?.type ?? e?.type ?? 'unknown';
}

const REASON_WORD = /^[A-Za-z_]{1,32}$/;

function errorReason(error) {
  const reason = (error?.chatError ?? error)?.agentError?.brokerErr?.type;
  return typeof reason === 'string' && REASON_WORD.test(reason) ? reason : null;
}

function isPositiveInt(n) {
  return Number.isSafeInteger(n) && n > 0;
}

function contactIdOf(chatInfo) {
  const id = chatInfo?.type === 'direct' ? chatInfo.contact?.contactId : undefined;
  return isPositiveInt(id) ? id : null;
}

function itemText(chatItem) {
  const mc = chatItem?.content?.msgContent;
  return mc?.type === 'text' && typeof mc.text === 'string' ? mc.text : null;
}

const RECEIVE_QUEUES_SQL = "/sql agent select q.host, q.port, hex(s.key_hash), hex(q.rcv_id), hex(q.rcv_private_key) from rcv_queues q join servers s on s.host = q.host and s.port = q.port where q.status = 'active'";
const CONNECTION_CHECK_CHATS = 20;
const HEX = /^(?:[0-9A-F]{2})+$/;
const DEFAULT_RELAY_PORT = 5223;

export function parseReceiveQueueRow(row) {
  const fields = typeof row === 'string' ? row.split('|') : [];
  if (fields.length !== 5) return null;
  const [hosts, portText, keyHashHex, rcvIdHex, rcvKeyHex] = fields;
  const [host, second] = hosts.split(',');
  const port = portText === '' ? DEFAULT_RELAY_PORT : Number(portText);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (![keyHashHex, rcvIdHex, rcvKeyHex].every((hex) => HEX.test(hex))) return null;
  const keyHash = Buffer.from(Buffer.from(keyHashHex, 'hex').toString('latin1'), 'base64');
  if (keyHash.length !== 32) return null;
  let rcvPrivateKey;
  try {
    rcvPrivateKey = createPrivateKey({ key: Buffer.from(rcvKeyHex, 'hex'), format: 'der', type: 'pkcs8' });
  } catch {
    return null;
  }
  if (rcvPrivateKey.asymmetricKeyType !== 'ed25519') return null;
  return {
    host, onionHost: second?.endsWith('.onion') ? second : null, port, keyHash, rcvId: Buffer.from(rcvIdHex, 'hex'), rcvPrivateKey,
  };
}

export function isReadyContact(contact) {
  const raw = contact?.activeConn?.connStatus;
  const status = typeof raw === 'string' ? raw : raw?.type;
  return contact?.contactStatus === 'active' && (status === 'ready' || status === 'sndReady');
}

export function chatHoldsConnection(chat) {
  const info = chat?.chatInfo;
  if (typeof info?.type !== 'string') throw simplexError('badChatList', 'SimpleX did not return a chat list');
  if (info.type === 'local') return false;
  return info.type !== 'direct' || !!info.contact?.activeConn;
}

function isLinkText(value) {
  return typeof value === 'string' && value.length > 0 && !/\s/.test(value);
}

export function shownLink(connLink) {
  if (isLinkText(connLink?.connShortLink)) return connLink.connShortLink;
  if (isLinkText(connLink?.connFullLink)) return connLink.connFullLink;
  throw simplexError('badLink', 'SimpleX did not return a link');
}

const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

export function connectableLink(link) {
  const clean = String(link ?? '').trim();
  if (!PRINTABLE_ASCII.test(clean)) throw new Error('unknown or expired link');
  return clean;
}

export function resolvedLinks(planResult) {
  const full = planResult?.connLink?.connFullLink;
  if (planResult?.type !== 'connectionPlan' || !isLinkText(full)) {
    throw simplexError('badPlan', 'SimpleX could not resolve the link');
  }
  const short = planResult.connLink.connShortLink;
  return {
    full,
    short: isLinkText(short) ? short : null,
    ownAddress: planResult.connectionPlan?.contactAddressPlan?.type === 'ownLink',
  };
}

class NativeSimplex extends EventEmitter {
  #addon;
  #dbPrefix;
  #dbKey;
  #fresh;
  #makeDirectory;
  #proxy;
  #handle = null;
  #userId = null;
  #running = false;
  #closed = false;
  #hosts = new Set();

  constructor({
    dbPrefix, dbKey, fresh = false, makeDirectory = true, network, addon: givenAddon,
  } = {}) {
    super();
    if (typeof dbPrefix !== 'string' || !dbPrefix.startsWith('/')) throw new Error('dbPrefix must be an absolute path');
    if (!(dbKey instanceof Uint8Array) || dbKey.length === 0) throw new Error('dbKey must be bytes');
    this.#addon = givenAddon ?? loadAddon();
    this.#dbPrefix = dbPrefix;
    this.#dbKey = Uint8Array.from(dbKey);
    this.#fresh = fresh;
    this.#makeDirectory = makeDirectory;
    this.#proxy = checkNetwork(network);
  }

  get dbPrefix() { return this.#dbPrefix; }

  get running() { return this.#running && !this.#closed; }

  #assertOpen() {
    if (this.#closed) throw new Error('simplex instance is closed');
  }

  #assertRunning() {
    this.#assertOpen();
    if (!this.#running) throw new Error('simplex instance is not started');
  }

  async #cmd(command) {
    const response = parse(await this.#addon.sendCmd(this.#handle, command));
    if (response.error || response.result?.type === 'chatCmdError') {
      const refusal = response.error ?? response.result;
      const code = errorCode(refusal);
      const reason = errorReason(refusal);
      const err = simplexError(code, `SimpleX refused ${command.split(' ', 2).join(' ')}: ${reason ? `${code} ${reason}` : code}`);
      if (reason) err.reason = reason;
      throw err;
    }
    return response.result ?? response.resp ?? response;
  }

  async start() {
    this.#assertOpen();
    if (this.#running) return;
    const directory = dirname(databaseFiles(this.#dbPrefix)[0]);
    if (this.#makeDirectory) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    } else if (!(await stat(directory).then((s) => s.isDirectory(), () => false))) {
      throw simplexError('noDatabaseDirectory', 'the database directory does not exist');
    }
    if (this.#fresh) {
      for (const file of databaseFiles(this.#dbPrefix)) await rm(file, { force: true });
    }
    const keyText = new TextEncoder().encode(toHex(this.#dbKey));
    let opened;
    try {
      opened = await this.#addon.open(this.#dbPrefix, keyText, 'yesUp');
    } catch (err) {
      if (err?.code === 'controllerNotStopped') err.fatal = true;
      throw err;
    } finally {
      wipe(keyText);
      wipe(this.#dbKey);
    }
    this.#handle = opened.handle;
    try {
      await this.#startStopped(opened);
    } catch (err) {
      this.#closed = true;
      await this.#stopAndClose({ controller: opened.stopped !== '', cause: err });
      throw err;
    }
    this.#running = true;
  }

  async #startStopped(opened) {
    const stopped = isStoppedReply(opened.stopped);
    const notStopped = () => failure('controllerNotStopped', 'SimpleX did not stop at open', { fatal: true });
    if (!stopped && opened.stopped !== '') throw notStopped();
    const migration = parse(opened.result);
    if (migration.type === 'errorNotADatabase') throw simplexError('notADatabase', 'not a database (wrong key)');
    if (migration.type !== 'ok') {
      throw simplexError(migration.type ?? 'migrationFailed', `SimpleX database could not be opened: ${migration.type}`);
    }
    if (!stopped) throw notStopped();
    this.#addon.startRecv(this.#handle, (json) => this.#onEvent(json));
    this.#userId = await this.#activeUserId();
    // before /_start: SimpleX must never connect without these settings (docs/DESIGN.md, "Network (Tor and SOCKS)")
    await this.#cmd(`/_files_folder ${UNWRITABLE_FILES_FOLDER}`);
    await this.#applyNetwork();
    await this.#cmd(`/_start main=on`);
  }

  async #stopAndClose({ controller = true, cause } = {}) {
    const stopped = !controller
      || await Promise.resolve().then(() => this.#addon.sendCmd(this.#handle, '/_stop')).then(isStoppedReply, () => false);
    const closed = await Promise.resolve().then(() => this.#addon.close(this.#handle)).then((left) => left === '', () => false);
    if (cause?.fatal) return;
    if (!stopped) throw failure('controllerNotStopped', 'SimpleX did not confirm that it stopped', { fatal: true, cause });
    if (!closed) throw failure('closeFailed', 'SimpleX did not close its database', { cause });
  }

  async #applyNetwork() {
    const { networkConfig } = await this.#cmd('/network');
    if (!networkConfig || typeof networkConfig !== 'object') {
      throw simplexError('badNetworkConfig', 'SimpleX did not return its network settings');
    }
    const socksProxy = this.#proxy ? socksAddress(this.#proxy) : undefined;
    const { socksProxy: _stale, ...rest } = networkConfig;
    const wanted = {
      ...rest,
      ...PRIVATE_ROUTING,
      ...(socksProxy ? { socksProxy, socksMode: 'always', hostMode: 'onionViaSocks' } : {}),
    };
    await this.#cmd(`/_network ${JSON.stringify(wanted)}`);
    const { networkConfig: applied } = await this.#cmd('/network');
    if (socksProxy && (applied?.socksProxy !== socksProxy || applied.socksMode !== 'always')) {
      throw simplexError('proxyNotApplied', `SimpleX did not take the SOCKS proxy ${socksProxy}`);
    }
    if (!socksProxy && applied?.socksProxy) throw simplexError('proxyNotApplied', 'SimpleX kept a SOCKS proxy');
    if (Object.entries(PRIVATE_ROUTING).some(([k, v]) => applied?.[k] !== v)) {
      throw simplexError('privateRoutingNotApplied', 'SimpleX did not take private routing');
    }
  }

  async #activeUserId() {
    try {
      const { user } = await this.#cmd('/u');
      if (isPositiveInt(user?.userId)) return user.userId;
    } catch (err) {
      if (err.code !== 'noActiveUser') throw err;
    }
    const profile = { displayName: SIMPLEX_DISPLAY_NAME, fullName: '' };
    const { user } = await this.#cmd(`/_create user ${JSON.stringify({ profile, pastTimestamp: false })}`);
    if (!isPositiveInt(user?.userId)) throw simplexError('badUser', 'SimpleX did not create a user');
    return user.userId;
  }

  async stop() {
    if (this.#closed) return;
    this.#closed = true;
    this.#running = false;
    this.removeAllListeners();
    if (this.#handle) await this.#stopAndClose();
  }

  kill() {
    this.stop().catch(() => {});
  }

  async receiveQueues() {
    this.#assertRunning();
    const { rows } = await this.#cmd(RECEIVE_QUEUES_SQL);
    return (Array.isArray(rows) ? rows.slice(1) : []).map(parseReceiveQueueRow).filter(Boolean);
  }

  async hasConnections() {
    this.#assertRunning();
    const { chats } = await this.#cmd(`/_get chats ${this.#userId} pcc=on count=${CONNECTION_CHECK_CHATS}`);
    if (!Array.isArray(chats)) throw simplexError('badChatList', 'SimpleX did not return a chat list');
    if (chats.map(chatHoldsConnection).includes(true) || chats.length >= CONNECTION_CHECK_CHATS) return true;
    try {
      await this.#cmd(`/_show_address ${this.#userId}`);
      return true;
    } catch (err) {
      if (err.code !== 'userContactLinkNotFound') throw err;
      return false;
    }
  }

  async address() {
    this.#assertRunning();
    try {
      const shown = await this.#cmd(`/_show_address ${this.#userId}`);
      const connLink = shown.contactLink?.connLinkContact;
      if (connLink) return shownLink(connLink);
    } catch (err) {
      if (err.code !== 'userContactLinkNotFound') throw err;
    }
    const created = await this.#cmd(`/_address ${this.#userId}`);
    if (!created.connLinkContact) throw simplexError('badAddress', 'SimpleX did not return an address');
    return shownLink(created.connLinkContact);
  }

  async createInvitation() {
    this.#assertRunning();
    const r = await this.#cmd(`/_connect ${this.#userId}`);
    const connId = r.connection?.pccConnId;
    if (!r.connLinkInvitation || !isPositiveInt(connId)) throw simplexError('badInvitation', 'SimpleX did not return an invitation');
    return { connId, link: shownLink(r.connLinkInvitation) };
  }

  async connect(link) {
    this.#assertRunning();
    const clean = connectableLink(link);
    const { full, short, ownAddress } = resolvedLinks(await this.#cmd(`/_connect plan ${this.#userId} ${clean}`));
    if (ownAddress) throw simplexError('ownLink', 'That is your own address.');
    const r = await this.#cmd(`/_connect ${this.#userId} ${full}${short ? ` ${short}` : ''}`);
    const connId = r.connection?.pccConnId;
    if (!isPositiveInt(connId)) throw simplexError('badConnect', `SimpleX did not start a connection (${r.type})`);
    return { connId };
  }

  async acceptRequest(requestId) {
    this.#assertRunning();
    if (!isPositiveInt(requestId)) throw new Error(`request ${requestId} not found`);
    const r = await this.#cmd(`/_accept ${requestId}`);
    const contactId = r.contact?.contactId;
    if (!isPositiveInt(contactId)) throw simplexError('badAccept', 'SimpleX did not accept the request');
    return { contactId };
  }

  async rejectRequest(requestId) {
    this.#assertRunning();
    if (!isPositiveInt(requestId)) throw new Error(`request ${requestId} not found`);
    await this.#cmd(`/_reject ${requestId}`);
  }

  async deleteContact(contactId) {
    this.#assertRunning();
    if (!isPositiveInt(contactId)) throw new Error(`contact ${contactId} not found`);
    await this.#cmd(`/_delete @${contactId} full notify=off`);
  }

  async contactIds() {
    this.#assertRunning();
    const { contacts } = await this.#cmd(`/_contacts ${this.#userId}`);
    return (Array.isArray(contacts) ? contacts : [])
      .filter(isReadyContact)
      .map((c) => c.contactId)
      .filter(isPositiveInt);
  }

  async sendText(contactId, text) {
    this.#assertRunning();
    if (!isPositiveInt(contactId)) throw new Error(`contact ${contactId} not found`);
    if (typeof text !== 'string' || text.length === 0) throw new Error('message is empty');
    const size = Buffer.byteLength(text, 'utf8');
    if (size > NATIVE_MAX_TEXT_BYTES) throw new Error(`message too long (${size} > ${NATIVE_MAX_TEXT_BYTES} bytes)`);
    const message = [{ msgContent: { type: 'text', text } }];
    const r = await this.#cmd(`/_send @${contactId} json ${JSON.stringify(message)}`);
    const itemId = r.chatItems?.[0]?.chatItem?.meta?.itemId;
    if (!isPositiveInt(itemId)) throw simplexError('badSend', 'SimpleX did not accept the message');
    return { itemId };
  }

  async deleteItem(contactId, itemId) {
    this.#assertRunning();
    if (!isPositiveInt(contactId) || !isPositiveInt(itemId)) throw new Error(`item ${itemId} not found`);
    await this.#cmd(`/_delete item @${contactId} ${itemId} internal`);
  }

  async clearItems(contactId) {
    this.#assertRunning();
    if (!isPositiveInt(contactId)) throw new Error(`contact ${contactId} not found`);
    await this.#cmd(`/_clear chat @${contactId}`);
  }

  async items(contactId) {
    this.#assertOpen();
    if (!isPositiveInt(contactId)) throw new Error(`contact ${contactId} not found`);
    const r = await this.#cmd(`/_get chat @${contactId} count=${HISTORY_PAGE}`);
    const chatItems = Array.isArray(r.chat?.chatItems) ? r.chat.chatItems : [];
    if (chatItems.length >= HISTORY_PAGE) throw simplexError('historyPageFull', 'more chat items are kept than one page holds');
    return chatItems
      .map((ci) => ({
        itemId: ci?.meta?.itemId,
        text: itemText(ci) ?? '',
        sent: typeof ci?.content?.type === 'string' && ci.content.type.startsWith('snd'),
      }))
      .filter((item) => isPositiveInt(item.itemId));
  }

  #onEvent(json) {
    if (this.#closed) return;
    let event;
    try {
      event = parse(json);
    } catch {
      return;
    }
    const r = event.result ?? event.resp;
    if (!r || typeof r.type !== 'string') return;
    if (isPositiveInt(this.#userId) && r.user?.userId !== undefined && r.user.userId !== this.#userId) return;
    switch (r.type) {
      case 'hostConnected':
      case 'hostDisconnected':
        this.#onHost(r);
        break;
      case 'receivedContactRequest': {
        const id = r.contactRequest?.contactRequestId;
        if (isPositiveInt(id)) this.emit('request', id);
        break;
      }
      case 'contactConnected': {
        const contactId = r.contact?.contactId;
        if (!isPositiveInt(contactId)) break;
        const connId = r.contact?.activeConn?.connId;
        this.emit('connected', contactId, isPositiveInt(connId) ? connId : null);
        this.emit('ready', contactId);
        break;
      }
      case 'newChatItems':
        for (const { chatInfo, chatItem } of Array.isArray(r.chatItems) ? r.chatItems : []) {
          if (chatItem?.content?.type !== 'rcvMsgContent') continue;
          const contactId = contactIdOf(chatInfo);
          const text = itemText(chatItem);
          const itemId = chatItem.meta?.itemId;
          if (contactId === null || !isPositiveInt(itemId)) continue;
          if (text === null) this.emit('unsupported', contactId, itemId);
          else this.emit('message', contactId, text, itemId);
        }
        break;
      case 'chatItemsStatusesUpdated':
        for (const { chatInfo, chatItem } of Array.isArray(r.chatItems) ? r.chatItems : []) {
          if (chatItem?.meta?.itemStatus?.type !== 'sndRcvd') continue;
          const contactId = contactIdOf(chatInfo);
          const itemId = chatItem.meta.itemId;
          if (contactId !== null && isPositiveInt(itemId)) this.emit('receipt', contactId, itemId);
        }
        break;
      default:
        break;
    }
  }

  #onHost(r) {
    const host = `${r.protocol ?? ''}:${r.transportHost ?? ''}`;
    const before = this.#hosts.size > 0;
    if (r.type === 'hostConnected') this.#hosts.add(host); else this.#hosts.delete(host);
    const after = this.#hosts.size > 0;
    if (before !== after) this.emit('online', after);
  }
}

export function createNativeSimplex(options) {
  return new NativeSimplex(options);
}
