import { envelopeAliasName } from '../../src/session/deviceKeys.js';
import { createHash } from 'node:crypto';
import { historyAliasName } from '../../lib/phoenician-core/js/lib/room.js';
import { World, settle } from './roomDriver.mjs';

export const ID = 'p1';
export const SOLE = '1111';
export const REAL = '2222';
export const DURESS = '3333';
export const MODES = Object.freeze(['lost', 'landed', 'torn']);

const roomScreens = new Set(['room', 'fresh']);

export async function soleWorld(platform) {
  const w = new World({ platform, seed: `sole ${platform}` });
  await w.create(ID, SOLE);
  const u = await w.unlock(SOLE);
  await w.save(u.session, { history: 'h1', cellText: 'img' });
  return w;
}

export async function pairWorld(platform) {
  const w = new World({ platform, seed: `pair ${platform}` });
  await w.create(ID, REAL);
  const u = await w.unlock(REAL, { duressPin: DURESS });
  await w.save(u.session, { history: 'h1', cellText: 'img' });
  return w;
}

export async function emptyWorld(platform) {
  return new World({ platform, seed: `empty ${platform}` });
}

async function unlockAndSave(w) {
  const u = await w.unlock(REAL);
  if (u.screen !== 'room') return u;
  await w.save(u.session, { history: 'h2', cellText: 'img2' });
  return u;
}

export const FLOWS = Object.freeze({
  'sole unlock': { world: soleWorld, run: (w) => w.unlock(SOLE), recover: SOLE },
  'real unlock': { world: pairWorld, run: (w) => w.unlock(REAL), recover: REAL },
  'duress unlock': { world: pairWorld, run: (w) => w.unlock(DURESS), recover: DURESS },
  'session save': { world: pairWorld, run: unlockAndSave, recover: REAL },
  create: { world: emptyWorld, run: (w) => w.create(ID, SOLE), recover: SOLE },
  delete: { world: soleWorld, run: (w) => w.remove(ID), recover: SOLE },
});

async function look(w, pin) {
  const c = w.clone(`${w.seed} look ${pin}`);
  const r = await settle(() => c.unlock(pin));
  if (!r.value) return { screen: r.failed ? `error ${r.err.code}` : 'stopped' };
  const out = { screen: r.value.screen, history: r.value.history };
  if (r.value.session && r.value.screen === 'room') out.cells = await c.cellTexts(r.value.session);
  if (roomScreens.has(out.screen)) {
    const again = await settle(() => c.unlock(pin));
    out.again = again.value?.screen ?? 'error';
  }
  return out;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const roomWith = (history, cells) => ({ screen: 'room', history, cells, again: 'room' });

function judge(flow, seen) {
  const { sole, real, duress, start } = seen;
  if (start.status !== 'ok') return `start ${start.status}`;
  if (start.tmp) return 'a .tmp survived the start';
  if (flow === 'sole unlock') return same(sole, roomWith('h1', ['img 0'])) ? null : 'sole room changed';
  if (flow === 'real unlock') {
    if (!same(real, roomWith('h1', ['img 0']))) return 'real room changed';
    return duress.screen === 'fresh' && duress.again === 'room' ? null : 'duress pin lost';
  }
  if (flow === 'duress unlock') {
    const before = same(real, roomWith('h1', ['img 0'])) && duress.screen === 'fresh';
    const after = real.screen === 'wrong' && duress.screen === 'room' && duress.again === 'room' && duress.history.startsWith('gen');
    return before || after ? null : 'neither before nor after the duress commit';
  }
  if (flow === 'session save') {
    const ok = same(real, roomWith('h1', ['img 0'])) || same(real, roomWith('h2', ['img 0', 'img2 0']));
    if (!ok) return 'saved room neither before nor after';
    return duress.screen === 'fresh' ? null : 'duress pin lost';
  }
  if (flow === 'create') {
    const none = start.ids.length === 0 && sole.screen === 'wrong';
    const made = start.ids.length === 1 && sole.screen === 'room' && sole.again === 'room';
    return none || made ? null : 'create half made';
  }
  if (flow === 'delete') {
    const kept = same(sole, roomWith('h1', ['img 0']));
    const gone = start.ids.length === 0 && sole.screen === 'wrong' && !start.db;
    return kept || gone ? null : 'delete half done';
  }
  return 'unknown flow';
}

async function aliasLeak(w) {
  if (w.platform !== 'android') return null;
  const named = new Set();
  if (w.disk.exists('rooms')) {
    for (const id of w.disk.list('rooms')) {
      const head = w.disk.read(`rooms/${id}/head`);
      for (const j of [0, 1]) named.add(envelopeAliasName(head.subarray(j * 4096 + 91, j * 4096 + 175)));
      const read = await w.store.read(id);
      if (read.current >= 0) named.add(await historyAliasName(read.slots[read.current].sid));
    }
  }
  const extra = [...w.keys.aliases.keys()].filter((a) => !named.has(a));
  return extra.length ? `aliases no head names: ${extra.length}` : null;
}

export async function inspect(flow, w) {
  const probe = w.clone(`${w.seed} probe`);
  const st = await probe.start();
  const start = {
    status: st.status, ids: st.ids,
    tmp: probe.disk.exists('rooms') && probe.disk.list('rooms').some((n) => n.endsWith('.tmp')),
    db: probe.disk.exists(`db/${ID}`),
  };
  const seen = { start };
  if (st.status === 'ok') {
    if (flow.startsWith('sole') || flow === 'create' || flow === 'delete') seen.sole = await look(w, SOLE);
    else {
      seen.real = await look(w, REAL);
      seen.duress = await look(w, DURESS);
    }
  }
  const problem = judge(flow, seen) ?? (await aliasLeak(probe));
  return { problem, seen };
}

const recovery = (flow, w) => (flow === 'create' || flow === 'delete' ? w.start() : w.unlock(FLOWS[flow].recover));

export async function baseline(flow, platform) {
  const base = await FLOWS[flow].world(platform);
  const trial = base.clone(`${base.seed} count`);
  const from = trial.disk.opCount;
  await FLOWS[flow].run(trial);
  const ops = trial.disk.opCount - from;
  const again = trial.disk.opCount;
  await recovery(flow, trial);
  return { base, ops, recoveryOps: trial.disk.opCount - again };
}

export async function afterStop(base, flow, k, mode, seed) {
  const w = base.clone(`${base.seed} stop ${k} ${mode} ${seed}`);
  w.disk.control = { stopAt: w.disk.opCount + k };
  const r = await settle(() => FLOWS[flow].run(w));
  w.disk.control = null;
  if (!r.stopped) return { w, ran: true };
  w.disk.crash(mode, seed);
  return { w, ran: false };
}

export async function singleStop(base, flow, k, mode, seed = 0) {
  const { w } = await afterStop(base, flow, k, mode, seed);
  return inspect(flow, w);
}

export async function singleFailure(base, flow, k, mode, seed = 0) {
  const w = base.clone(`${base.seed} fail ${k}`);
  w.disk.control = { failAt: w.disk.opCount + k };
  await settle(() => FLOWS[flow].run(w));
  w.disk.control = null;
  const st = await w.start();
  if (st.status === 'reboot') w.disk.crash(mode, seed);
  else if (st.status !== 'ok') return { problem: `start after failure: ${st.status}`, seen: { st } };
  const out = await inspect(flow, w);
  return { ...out, rebooted: st.status === 'reboot' };
}

export async function recoveryStops(base, flow, k, later, mode, seed = 0) {
  const { w } = await afterStop(base, flow, k, mode, seed);
  for (const [n, j] of later.entries()) {
    w.disk.control = { stopAt: w.disk.opCount + j };
    const r = await settle(() => recovery(flow, w));
    w.disk.control = null;
    if (r.stopped) w.disk.crash(mode, seed + n + 1);
  }
  return inspect(flow, w);
}

export const stopThenRecoveryStop = (base, flow, k, j, mode, seed) => recoveryStops(base, flow, k, [j], mode, seed);
export const tripleStop = (base, flow, k, j, i, mode, seed) => recoveryStops(base, flow, k, [j, i], mode, seed);

export function sample(n, count, seed) {
  if (count >= n) return Array.from({ length: n }, (_, i) => i);
  const picked = new Set();
  let i = 0;
  while (picked.size < count) {
    picked.add(createHash('sha256').update(`${seed}:${i++}`).digest().readUInt32BE(0) % n);
  }
  return [...picked].sort((a, b) => a - b);
}

export { historyAliasName };
