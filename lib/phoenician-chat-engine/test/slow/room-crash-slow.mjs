// Usage: node test/slow/room-crash-slow.mjs [--platforms linux,android] [--flows a,b] [--kinds singles,failures,pairs,triples] [--modes lost,landed,torn] [--pair-every N] [--triples N] [--workers N] [--out file.json]
import os from 'node:os';
import fs from 'node:fs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import {
  FLOWS, MODES, baseline, sample, singleFailure, singleStop, stopThenRecoveryStop, tripleStop,
} from '../helpers/roomCrash.mjs';

function parseArgs(argv) {
  const out = {
    platforms: ['linux', 'android'], flows: Object.keys(FLOWS), kinds: ['singles', 'failures', 'pairs', 'triples'],
    modes: [...MODES], pairEvery: 1, triples: 200, workers: Math.max(1, Math.min(8, os.cpus().length - 1)), out: null,
  };
  for (let i = 2; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === '--platforms') out.platforms = value.split(',');
    else if (flag === '--flows') out.flows = value.split(',');
    else if (flag === '--kinds') out.kinds = value.split(',');
    else if (flag === '--modes') out.modes = value.split(',');
    else if (flag === '--pair-every') out.pairEvery = Number(value);
    else if (flag === '--triples') out.triples = Number(value);
    else if (flag === '--workers') out.workers = Number(value);
    else if (flag === '--out') out.out = value;
    else throw new Error(`unknown flag ${flag}`);
  }
  return out;
}

export async function casesFor(platform, flow, opts) {
  const { ops, recoveryOps } = await baseline(flow, platform);
  const cases = [];
  if (opts.kinds.includes('singles')) {
    for (let k = 0; k < ops; k += 1) for (const mode of opts.modes) cases.push({ platform, flow, kind: 'stop', k, mode });
  }
  if (opts.kinds.includes('failures')) {
    for (let k = 0; k < ops; k += 1) cases.push({ platform, flow, kind: 'fail', k, mode: opts.modes[k % opts.modes.length] });
  }
  if (opts.kinds.includes('pairs')) {
    for (let k = 0; k < ops; k += opts.pairEvery) {
      for (let j = 0; j < recoveryOps; j += opts.pairEvery) cases.push({ platform, flow, kind: 'pair', k, j, mode: 'torn' });
    }
  }
  if (opts.kinds.includes('triples')) {
    for (const n of sample(ops * recoveryOps * recoveryOps, opts.triples, `${platform} ${flow} triples`)) {
      const k = Math.floor(n / (recoveryOps * recoveryOps));
      const j = Math.floor(n / recoveryOps) % recoveryOps;
      cases.push({ platform, flow, kind: 'triple', k, j, i: n % recoveryOps, mode: 'torn' });
    }
  }
  return cases;
}

const bases = new Map();
async function baseOf(platform, flow) {
  const key = `${platform} ${flow}`;
  if (!bases.has(key)) bases.set(key, (await baseline(flow, platform)).base);
  return bases.get(key);
}

export async function runCase(c) {
  const base = await baseOf(c.platform, c.flow);
  if (c.kind === 'stop') return singleStop(base, c.flow, c.k, c.mode, c.k);
  if (c.kind === 'fail') return singleFailure(base, c.flow, c.k, c.mode, c.k);
  if (c.kind === 'pair') return stopThenRecoveryStop(base, c.flow, c.k, c.j, c.mode, c.k);
  return tripleStop(base, c.flow, c.k, c.j, c.i, c.mode, c.k);
}

if (!isMainThread) {
  const problems = [];
  for (const c of workerData.cases) {
    const r = await runCase(c);
    if (r.problem) problems.push({ ...c, problem: r.problem, seen: r.seen });
    parentPort.postMessage({ done: 1 });
  }
  parentPort.postMessage({ problems });
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv);
  const started = Date.now();
  const cases = [];
  for (const platform of opts.platforms) for (const flow of opts.flows) cases.push(...(await casesFor(platform, flow, opts)));
  const slices = Array.from({ length: opts.workers }, (_, w) => cases.filter((_, i) => i % opts.workers === w));
  let done = 0;
  const problems = [];
  await Promise.all(slices.map((slice) => new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { cases: slice } });
    worker.on('message', (m) => {
      if (m.done) {
        done += 1;
        if (done % 200 === 0) process.stderr.write(`${done}/${cases.length}\n`);
      } else {
        problems.push(...m.problems);
        resolve();
      }
    });
    worker.on('error', reject);
  })));
  const counts = {};
  for (const c of cases) counts[`${c.platform} ${c.flow} ${c.kind}`] = (counts[`${c.platform} ${c.flow} ${c.kind}`] ?? 0) + 1;
  const summary = { cases: cases.length, problems: problems.length, seconds: Math.round((Date.now() - started) / 1000), counts };
  console.log(JSON.stringify(summary, null, 2));
  for (const p of problems.slice(0, 30)) console.log(JSON.stringify(p).slice(0, 400));
  if (opts.out) fs.writeFileSync(opts.out, JSON.stringify({ summary, problems }, null, 2));
  process.exitCode = problems.length ? 1 : 0;
}
