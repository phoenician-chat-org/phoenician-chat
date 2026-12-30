import {
  MODES, makeUser, restart, connect, settle, pubOf,
} from './helpers.mjs';
import { TEST_BLOCKS, contentOf, patterned } from '../helpers/containerFiles.mjs';
import { listStreamIdOf } from '../../src/engine/mirror.js';
import { streamIdOf } from '../../src/engine/transfer.js';
import { CONTAINER_SIZES } from '../../lib/phoenician-core/js/lib/container.js';
import { concatBytes } from '../../lib/phoenician-core/js/lib/bytes.js';
import { encodeMessageWire, decodeMessageWire } from '../../lib/phoenician-core/js/core/message.js';
import { COMPACT64 } from '../../lib/phoenician-core/js/lib/wire-text.js';
import { splitTextRun, createTextJoiner } from '../../lib/phoenician-core/js/lib/parts.js';
import { NO_LIFETIME } from '../../lib/phoenician-core/js/lib/envelope.js';
import {
  encodeMirrorFrame, decodeMirrorFrame, isMirrorFrame, sealManifestList, manifestDigest,
} from '../../lib/phoenician-core/js/core/mirror.js';

export const CONTAINER = { containerBytes: CONTAINER_SIZES[0], containerBlocks: TEST_BLOCKS };
export const pdf = (length, salt = 0) => concatBytes(new TextEncoder().encode('%PDF-1.7\n'), patterned(length, salt));
export const fileOf = (bytes) => ({ size: bytes.length, read: async (position, length) => bytes.slice(position, position + length) });
export const containerContent = async (dataDir) => Object.fromEntries(Object.entries(await contentOf(dataDir)).filter(([file]) => file.startsWith('container/')));
const WATCHED = ['sendText', 'fileControl', 'fileSendStream'];

export function recordingDriver(net) {
  const calls = [];
  const conns = [];
  const driver = {
    ...net.driver,
    open(context) {
      const conn = net.driver.open(context);
      for (const name of WATCHED) {
        const method = conn[name].bind(conn);
        conn[name] = (...args) => {
          calls.push({ name, args });
          return method(...args);
        };
      }
      conns.push(conn);
      return conn;
    },
  };
  return { driver, calls, conns };
}

export async function vault(t, net, options = {}) {
  const recorder = recordingDriver(net);
  const user = await makeUser(t, net, { ...CONTAINER, drivers: [recorder.driver], ...options });
  return Object.assign(user, {
    calls: recorder.calls, conns: recorder.conns, recorder, pub: pubOf(await user.engine.myAddress()),
  });
}

export async function messenger(t, net, { capabilities } = {}) {
  const recorder = recordingDriver(net);
  const driver = capabilities ? { ...recorder.driver, capabilities } : recorder.driver;
  const user = await makeUser(t, net, { drivers: [driver] });
  return Object.assign(user, {
    calls: recorder.calls, recorder: { ...recorder, driver }, pub: pubOf(await user.engine.myAddress()),
  });
}

export async function reopen(t, net, user, pin = user.pin) {
  const again = await restart(t, net, user, pin, { containerBlocks: TEST_BLOCKS, drivers: [user.recorder.driver] });
  return Object.assign(again, {
    calls: user.calls, conns: user.conns, recorder: user.recorder, pub: pubOf(await again.engine.myAddress()),
  });
}

export const callsOf = (user, names, mark = 0) => user.calls.slice(mark).filter((call) => names.includes(call.name));
export const said = (user, mark = 0) => callsOf(user, ['sendText', 'fileControl'], mark);
export const marks = (...users) => users.map((user) => user.calls.length);

export async function pairUp(net, a, b) {
  const { aId, bId } = await connect(net, a, b);
  const { digits } = await a.engine.safetyNumber(aId);
  await a.engine.markOwnDevice(aId, digits);
  await b.engine.markOwnDevice(bId, digits);
  return { aId, bId };
}

export async function vaults(t, count = 2) {
  const net = MODES['tox-like']();
  const users = [];
  for (let i = 0; i < count; i += 1) users.push(await vault(t, net));
  const links = [];
  for (let i = 0; i + 1 < count; i += 1) links.push(await pairUp(net, users[i], users[i + 1]));
  const run = () => settle(net, users.map((user) => user.engine));
  return {
    net, users, links, run, alice: users[0], bob: users[1], aId: links[0].aId, bId: links[0].bId,
  };
}

export async function stored(user, doc, title = 'Lease') {
  return user.engine.addToStore({ mime: 'application/pdf', title, ...fileOf(doc) });
}

export async function textsSent(sender, receiver, receiverContactId, mark = 0) {
  const joiner = createTextJoiner({ codec: COMPACT64, timeoutMs: 120_000 });
  const contact = await receiver.session.store.getContact(receiverContactId);
  const texts = [];
  for (const { args: [ref, text] } of callsOf(sender, ['sendText'], mark)) {
    if (ref !== receiver.pub) continue;
    const result = joiner.add(text);
    if (result.status !== 'complete') continue;
    const { plaintext } = await decodeMessageWire({ contact, wire: COMPACT64.decode(result.text), ring: receiver.session.ring?.get() ?? null });
    texts.push(plaintext);
  }
  return texts;
}

export async function framesSent(...args) {
  return (await textsSent(...args)).map((plaintext) => (isMirrorFrame(plaintext) ? decodeMirrorFrame(plaintext) : { k: 'text' }));
}

export const kindsSent = async (...args) => (await framesSent(...args)).map((frame) => frame.k);

export async function inject(net, from, contactId, to, frame, { lifetime = NO_LIFETIME, raw = false } = {}) {
  const contact = await from.session.store.getContact(contactId);
  const text = raw ? frame : encodeMirrorFrame(frame);
  const { wire } = await encodeMessageWire({
    contact, message: text, now: Date.now(), lifetime, ring: from.session.ring?.get() ?? null,
  });
  const pieces = splitTextRun(COMPACT64.encode(wire), { codec: COMPACT64, unit: 'bytes', limit: net.driver.capabilities.maxTextBytes });
  for (const piece of pieces) net.inject(from.pub, to.pub, piece);
}

export async function addFrameOf(user, id) {
  const entry = (await user.session.container.index()).files.find((file) => file.id === id);
  return {
    k: 'add', id, h: entry.h, n: entry.n, mime: entry.mime, key: entry.k, ...(entry.title ? { title: entry.title } : {}),
  };
}

export const ids = async (user) => (await user.engine.storeFiles()).map((file) => file.id).sort();
export const indexOf = (user) => user.session.container.index();
export const HELLO = { k: 'hello', v: 1, role: 'vault' };
export const SOURCE = { k: 'hello', v: 1, role: 'source' };

export async function sync(run, ...pairs) {
  for (const [user, contactId] of pairs) await user.engine.startExchange(contactId);
  await run();
}

export async function injectList(net, from, fromId, to, list, { stream = true } = {}) {
  const { bytes, list: ref } = await sealManifestList(list);
  await inject(net, from, fromId, to, { k: 'manifest', digest: await manifestDigest(list), list: ref });
  if (stream) net.injectStream(from.pub, to.pub, { id: listStreamIdOf(ref.id), bytes });
  return { bytes, ref };
}

export async function injectBody(net, from, to, id, { streamId = null } = {}) {
  return net.injectStream(from.pub, to.pub, { id: streamId ?? streamIdOf(id), bytes: await from.session.container.body(id) });
}
