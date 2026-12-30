// Usage: node test/slow/room-migrate-timing-slow.mjs [--rounds N] [--contacts N] [--tolerance 0.15] [--out file.json]
import fs from 'node:fs';
import {
  DURESS, MigrateWorld, NORMAL, fullOld, oldDisk,
} from '../helpers/roomMigrateFake.mjs';
import { MIGRATED_CONTACTS } from '../../src/session/migrate.js';

function parseArgs(argv) {
  const out = {
    rounds: 7, contacts: MIGRATED_CONTACTS, tolerance: 0.15, out: null,
  };
  for (let i = 2; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === '--rounds') out.rounds = Number(value);
    else if (flag === '--contacts') out.contacts = Number(value);
    else if (flag === '--tolerance') out.tolerance = Number(value);
    else if (flag === '--out') out.out = value;
    else throw new Error(`unknown flag ${flag}`);
  }
  return out;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

async function timedMove(duress, contacts, round) {
  const made = await oldDisk();
  const { old, ring } = await fullOld(made.old, { contacts });
  const w = new MigrateWorld(made.disk, { seed: `timing ${round}`, ring, contacts: MIGRATED_CONTACTS });
  const started = performance.now();
  const session = await w.migrate(duress ? DURESS : NORMAL, old, duress);
  const ms = performance.now() - started;
  await session.lock();
  return ms;
}

const args = parseArgs(process.argv);
const times = { normal: [], duress: [] };
for (let round = 0; round < args.rounds; round += 1) {
  for (const duress of round % 2 ? [true, false] : [false, true]) {
    times[duress ? 'duress' : 'normal'].push(await timedMove(duress, args.contacts, round));
  }
  process.stdout.write(`round ${round + 1}/${args.rounds}\n`);
}
const normal = median(times.normal);
const duress = median(times.duress);
const spread = Math.abs(normal - duress) / Math.max(normal, duress);
const report = {
  contacts: args.contacts, rounds: args.rounds, medianMs: { normal, duress }, spread, tolerance: args.tolerance, times,
};
if (args.out) fs.writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`median normal ${normal.toFixed(0)} ms, duress ${duress.toFixed(0)} ms, spread ${(spread * 100).toFixed(1)}%\n`);
process.exitCode = spread <= args.tolerance ? 0 : 1;
