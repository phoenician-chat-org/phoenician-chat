// Usage: node test/slow/room-migrate-crash-slow.mjs [--branches normal,duress] [--modes lost,landed,torn] [--step N] [--workers N] [--android] [--copies] [--out file.json]
import os from 'node:os';
import fs from 'node:fs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { MODES, migrationOps, stopAndJudge } from '../helpers/roomMigrateFake.mjs';

function parseArgs(argv) {
  const out = {
    branches: ['normal', 'duress'], modes: [...MODES], step: 1,
    workers: Math.max(1, Math.min(8, os.cpus().length - 1)), out: null, android: false, copies: false,
  };
  for (let i = 2; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === '--android' || flag === '--copies') {
      out[flag.slice(2)] = true;
      i -= 1;
    } else if (flag === '--branches') out.branches = value.split(',');
    else if (flag === '--modes') out.modes = value.split(',');
    else if (flag === '--step') out.step = Number(value);
    else if (flag === '--workers') out.workers = Number(value);
    else if (flag === '--out') out.out = value;
    else throw new Error(`unknown flag ${flag}`);
  }
  return out;
}

if (!isMainThread) {
  const problems = [];
  for (const c of workerData.cases) {
    const verdict = await stopAndJudge({
      at: c.at, mode: c.mode, duress: c.branch === 'duress', seed: c.at, android: workerData.android, copies: workerData.copies,
    });
    if (verdict) problems.push({ ...c, problem: verdict });
    parentPort.postMessage({ done: 1 });
  }
  parentPort.postMessage({ problems });
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv);
  const started = Date.now();
  const cases = [];
  const ops = {};
  for (const branch of opts.branches) {
    ops[branch] = await migrationOps({ duress: branch === 'duress', android: opts.android, copies: opts.copies });
    for (let at = 0; at < ops[branch]; at += opts.step) for (const mode of opts.modes) cases.push({ branch, at, mode });
  }
  const slices = Array.from({ length: opts.workers }, (_, w) => cases.filter((_, i) => i % opts.workers === w));
  let done = 0;
  const problems = [];
  await Promise.all(slices.map((slice) => new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { cases: slice, android: opts.android, copies: opts.copies } });
    worker.on('message', (m) => {
      if (m.done) {
        done += 1;
        if (done % 100 === 0) process.stderr.write(`${done}/${cases.length}\n`);
      } else {
        problems.push(...m.problems);
        resolve();
      }
    });
    worker.on('error', reject);
  })));
  const summary = {
    android: opts.android, copies: opts.copies, cases: cases.length, ops, problems: problems.length, seconds: Math.round((Date.now() - started) / 1000),
  };
  console.log(JSON.stringify(summary, null, 2));
  for (const p of problems.slice(0, 30)) console.log(JSON.stringify(p).slice(0, 400));
  if (opts.out) fs.writeFileSync(opts.out, JSON.stringify({ summary, problems }, null, 2));
  process.exitCode = problems.length ? 1 : 0;
}
