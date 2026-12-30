import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFakeDriverNetwork } from '../../lib/phoenician-chat-engine/src/driver/fake.js';
import { createDesktopHost } from '../../lib/phoenician-chat-engine/desktop/host.js';
import { networkViews } from '../../lib/phoenician-chat-engine/desktop/networkMarks.js';
import { resolvePolicy } from '../../lib/phoenician-chat-engine/src/policy/policy.js';
import { PHOENICIAN_BRAND } from '../../src/brand.js';
import { encodeRgbPng } from './png.mjs';

export const OWN_PASSPHRASE = 'walnut harbour lantern sixty one';
export const TOR_NETWORK = Object.freeze({ mode: 'tor', proxy: '127.0.0.1:9050' });

export const PICNIC_TEXTS = Object.freeze([
  ['hanno', 'Perfect. I will bring snacks!'],
  ['me', "Great, I'll bring the drinks."],
  ['hanno', 'Look at how well the tree is doing 😊'],
  ['me', "It's loving that window! See you at the picnic."],
]);

const PICTURE_BEFORE_TEXT = 2;

export const OWN_NAME = 'Dido';

export const HANNO = Object.freeze({ key: 'hanno', name: 'Hanno', network: 'simplex' });

const HANNO_PASSPHRASE = 'hanno meadow copper violin';

const fakeOptions = Object.freeze({
  simplex: {
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
  },
  tox: { id: 'tox', recordBytes: 4096, prefix: 'tox' },
});

const capabilityPatches = Object.freeze({
  simplex: { addById: false, reactions: false },
  tox: { invite: false, address: false },
});

export function insideTmp(dir) {
  const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(dir));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function builtInTor() {
  return {
    start: async () => {},
    stop: async () => {},
    restart: async () => {},
    onExit() {},
    status: () => ({
      running: true, bootstrap: 100, versionWarning: false, port: 9150,
    }),
  };
}

function withCapabilities(driver, patch) {
  return Object.freeze({ ...driver, capabilities: Object.freeze({ ...driver.capabilities, ...patch }) });
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TREE_SEED = 7;
const TREE_PADS = 6;

export function oliveTreePicture(width = 480, height = 360) {
  const rgb = Buffer.alloc(width * height * 3);
  const random = mulberry32(TREE_SEED);
  const scale = height / 360;
  const set = (x, y, colour) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const at = (y * width + x) * 3;
    rgb[at] = colour[0];
    rgb[at + 1] = colour[1];
    rgb[at + 2] = colour[2];
  };
  const tableTop = height * 0.8;
  const tableFront = height * 0.93;
  const frame = 16 * scale;
  const inFrame = (x, y) => x < frame || x >= width - frame || y < frame
    || Math.abs(x - width / 2) < frame / 2 || Math.abs(y - height * 0.42) < frame / 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const grain = ((x * 5 + Math.floor(y / 3) * 41) % 23) / 3;
      let colour = [150 + y / 6, 196 + y / 9, 232 - y / 30];
      if (y >= tableFront) colour = [108 - grain, 72 - grain, 46 - grain];
      else if (y >= tableTop) colour = [150 - grain, 106 - grain, 70 - grain];
      else if (inFrame(x, y)) colour = [236, 230, 216];
      set(x, y, colour);
    }
  }
  const fill = (x0, y0, x1, y1, inside, colour) => {
    for (let y = Math.floor(y0); y <= Math.ceil(y1); y += 1) {
      for (let x = Math.floor(x0); x <= Math.ceil(x1); x += 1) {
        if (inside(x, y)) set(x, y, typeof colour === 'function' ? colour(x, y) : colour);
      }
    }
  };
  const capsule = (a, b, ra, rb, colour) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy || 1;
    const r = Math.max(ra, rb);
    fill(Math.min(a.x, b.x) - r, Math.min(a.y, b.y) - r, Math.max(a.x, b.x) + r, Math.max(a.y, b.y) + r, (x, y) => {
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len2));
      const px = a.x + t * dx - x;
      const py = a.y + t * dy - y;
      return px * px + py * py <= (ra + (rb - ra) * t) ** 2;
    }, colour);
  };
  const ellipse = (cx, cy, rx, ry, angle, colour) => {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const r = Math.max(rx, ry);
    fill(cx - r, cy - r, cx + r, cy + r, (x, y) => {
      const u = ((x - cx) * cos + (y - cy) * sin) / rx;
      const v = (-(x - cx) * sin + (y - cy) * cos) / ry;
      return u * u + v * v <= 1;
    }, colour);
  };

  const cx = width / 2;
  const potTop = height * 0.74;
  const potBottom = height * 0.86;
  const potHalfTop = width * 0.25;
  const potHalfBottom = width * 0.2;
  fill(cx - potHalfTop + 6 * scale, potTop - 4 * scale, cx + potHalfTop - 6 * scale, potTop + 2 * scale, () => true, [92, 72, 54]);
  const bark = (x, y) => {
    const grain = ((x * 3 + y * 7) % 11) / 2;
    return [104 - grain, 88 - grain, 72 - grain];
  };
  const wobble = () => (random() - 0.5) * 2;
  const trunk = [{ x: cx - 6 * scale, y: potTop }];
  const lean = [-1, 1.3, -1.2, 0.9, -0.6];
  for (let i = 0; i < lean.length; i += 1) {
    const prev = trunk.at(-1);
    trunk.push({ x: prev.x + (lean[i] * 20 + wobble() * 6) * scale, y: prev.y - (30 + wobble() * 4) * scale });
  }
  const radius = (i) => (20 - i * 3) * scale;
  for (let i = 0; i + 1 < trunk.length; i += 1) capsule(trunk[i], trunk[i + 1], radius(i), radius(i + 1), bark);
  const flareTop = potTop - 14 * scale;
  fill(trunk[0].x - 32 * scale, flareTop, trunk[0].x + 32 * scale, potTop - 2 * scale, (x, y) => {
    const half = 12 * scale + 20 * scale * ((y - flareTop) / (potTop - 2 * scale - flareTop)) ** 2;
    return Math.abs(x - trunk[0].x) <= half;
  }, bark);
  const highlight = [124, 106, 86];
  for (let i = 0; i + 1 < trunk.length; i += 1) {
    const a = { x: trunk[i].x - radius(i) * 0.45, y: trunk[i].y - (i === 0 ? 14 * scale : 0) };
    const b = { x: trunk[i + 1].x - radius(i + 1) * 0.45, y: trunk[i + 1].y };
    capsule(a, b, radius(i) * 0.18, radius(i + 1) * 0.18, highlight);
  }

  const padCentres = [];
  for (let i = 0; i < TREE_PADS; i += 1) {
    const side = i % 2 === 0 ? -1 : 1;
    const level = i / (TREE_PADS - 1);
    const from = trunk[Math.min(trunk.length - 1, 1 + Math.round(level * (trunk.length - 2)))];
    const reach = (96 - level * 52 + wobble() * 10) * scale;
    padCentres.push({
      from,
      x: from.x + side * reach,
      y: from.y - (18 + wobble() * 8) * scale,
      rx: (56 - level * 14 + wobble() * 6) * scale,
      ry: (24 - level * 4 + wobble() * 3) * scale,
    });
  }
  padCentres.push({ from: trunk.at(-1), x: trunk.at(-1).x, y: trunk.at(-1).y - 16 * scale, rx: 40 * scale, ry: 20 * scale });
  for (const pad of padCentres) {
    const elbow = { x: (pad.from.x + pad.x) / 2, y: pad.from.y - 4 * scale + wobble() * 6 * scale };
    capsule(pad.from, elbow, 7 * scale, 5 * scale, bark);
    capsule(elbow, { x: pad.x, y: pad.y + pad.ry * 0.3 }, 5 * scale, 3 * scale, bark);
  }
  const leafTones = [[86, 108, 78], [112, 132, 98], [146, 162, 132], [178, 188, 160]];
  for (const pad of padCentres) {
    ellipse(pad.x, pad.y + pad.ry * 0.25, pad.rx * 0.9, pad.ry * 0.7, 0, leafTones[0]);
    const count = Math.round(pad.rx * pad.ry / (14 * scale * scale));
    for (let k = 0; k < count; k += 1) {
      const a = random() * Math.PI * 2;
      const d = Math.sqrt(random());
      const lx = pad.x + Math.cos(a) * d * pad.rx;
      const ly = pad.y + Math.sin(a) * d * pad.ry;
      const lift = (pad.y + pad.ry - ly) / (2 * pad.ry);
      const tone = leafTones[Math.min(3, Math.floor(lift * 2.2 + random() * 1.6))];
      ellipse(lx, ly, 7 * scale, 2.4 * scale, -0.5 + random() * 1.0 + (random() < 0.5 ? Math.PI / 2.4 : 0), tone);
    }
  }
  fill(cx - potHalfTop - 4 * scale, potTop + 10 * scale, cx + potHalfTop + 4 * scale, potBottom + 6 * scale, (x, y) => {
    const u = (x - cx) / (potHalfTop * 1.05);
    const v = (y - potBottom - 2 * scale) / (8 * scale);
    return u * u + v * v <= 1;
  }, [112, 78, 52]);
  fill(cx - potHalfTop, potTop, cx + potHalfTop, potBottom, (x, y) => {
    const t = (y - potTop) / (potBottom - potTop);
    return Math.abs(x - cx) <= potHalfTop + (potHalfBottom - potHalfTop) * t;
  }, (x, y) => {
    const band = y < potTop + 6 * scale ? 14 : 0;
    const side = Math.abs(x - cx) / potHalfTop * 18;
    return [178 + band - side, 104 + band - side, 72 + band - side];
  });

  return encodeRgbPng(width, height, rgb);
}

async function hostIn(dataDir, drivers, extra = {}) {
  const listeners = new Set();
  const host = createDesktopHost({
    dataDir,
    drivers,
    send: (event) => { for (const listener of listeners) listener(event); },
    unlockFailureDelayMs: 0,
    ...extra,
  });
  const value = async (channel, arg) => {
    const result = await host.handlers[channel](arg);
    if (!result.ok) throw new Error(`${channel}: ${result.error}`);
    return result.value;
  };
  return { host, listeners, value };
}

export function androidCreateState(state, brand) {
  const views = networkViews(brand);
  const labelOf = (id) => views.find((v) => v.id === id)?.label ?? String(id);
  const networkTerms = views.filter((v) => v.terms).map(({ id, terms }) => ({ id, ...terms }));
  return {
    ...state,
    ...(networkTerms.length > 0 ? { networkTerms } : {}),
    networks: Array.isArray(state.networks) ? state.networks.map((n) => ({ ...n, label: labelOf(n.id) })) : state.networks,
  };
}

function capturingIdentity(driver) {
  const opened = { identity: null };
  return { opened, driver: Object.freeze({ ...driver, open: (context) => { opened.identity = context.identity; return driver.open(context); } }) };
}

export async function buildFixture({ dataDir, brand = PHOENICIAN_BRAND } = {}) {
  if (typeof dataDir !== 'string' || !insideTmp(dataDir)) throw new Error('the fixture writes only under the system temp directory');
  const nets = {
    simplex: createFakeDriverNetwork(fakeOptions.simplex),
    tox: createFakeDriverNetwork(fakeOptions.tox),
  };
  const driverOf = (id) => withCapabilities(nets[id].driver, capabilityPatches[id]);
  const drivers = brand.drivers.map((d) => driverOf(d.id));
  const switches = Object.fromEntries(drivers.map((d) => [d.id, true]));
  const own = await hostIn(dataDir, drivers, {
    switches,
    torDrivers: drivers,
    torNetwork: TOR_NETWORK,
    torProbe: async () => true,
    defaultHalf: 'tor',
    tor: builtInTor(),
    groupInvitePolicy: brand.groupInvitePolicy,
    policy: resolvePolicy(brand, {}),
    userSettings: brand.userSettings ?? [],
  });
  const hannoDir = await fs.mkdtemp(path.join(os.tmpdir(), `phoenician-shot-${HANNO.key}-`));
  const hannoDriver = capturingIdentity(driverOf(HANNO.network));
  let hanno = null;
  const everyone = () => [own, hanno].filter(Boolean);
  const settle = async () => {
    const wire = () => nets.simplex.wire.length + nets.tox.wire.length;
    let still = 0;
    for (let round = 0; round < 400 && still < 2; round += 1) {
      const before = wire();
      await nets.simplex.settle();
      await nets.tox.settle();
      await Promise.all(everyone().map((h) => h.host.idle()));
      still = wire() === before ? still + 1 : 0;
    }
    if (still < 2) throw new Error('the fake networks did not settle');
  };
  const close = async () => {
    for (const h of everyone()) await h.host.close();
    await fs.rm(hannoDir, { recursive: true, force: true });
  };

  let createScreen = null;
  try {
    createScreen = { state: androidCreateState(await own.value('app:state'), brand), tor: await own.value('tor:read') };
    await own.value('profile:create', { pin: OWN_PASSPHRASE, confirm: OWN_PASSPHRASE, half: 'tor' });
    hanno = await hostIn(hannoDir, [hannoDriver.driver]);
    await hanno.value('profile:create', { pin: HANNO_PASSPHRASE, confirm: HANNO_PASSPHRASE });
    await settle();
  } catch (err) {
    await close();
    throw err;
  }

  const hannoOnline = (online) => nets.simplex.setOnline({ identity: hannoDriver.opened.identity }, online);
  let ownId = null;
  let hannoId = null;

  return {
    host: own.host,
    brand,
    drivers,
    onEvent(listener) {
      own.listeners.add(listener);
      return () => own.listeners.delete(listener);
    },
    createScreen,
    settle,
    close,
    async hannoUsesLink(link) {
      const invited = (await own.value('chat:overview')).contacts.find((c) => c.name === HANNO.name);
      ownId = invited.id;
      hannoOnline(false);
      await settle();
      hannoId = (await hanno.value('chat:connect', { link, name: OWN_NAME })).id;
      await settle();
    },
    async finishKeyExchange() {
      hannoOnline(true);
      await settle();
    },
    async exchangeMessages({ sendOwn = (text) => own.value('chat:send', { contactId: ownId, text }) } = {}) {
      let treePicture = null;
      for (const [index, [who, text]] of PICNIC_TEXTS.entries()) {
        if (index === PICTURE_BEFORE_TEXT) {
          const { id } = await hanno.value('image:send', { contactId: hannoId, bytes: oliveTreePicture(), expiring: false });
          await settle();
          await own.value('image:fetch', { contactId: ownId, id });
          await settle();
          treePicture = id;
        }
        if (who === 'me') await sendOwn(text);
        else await hanno.value('chat:send', { contactId: hannoId, text });
        await settle();
      }
      await own.value('vault:keep', { contactId: ownId, imageId: treePicture });
      await settle();
    },
  };
}
