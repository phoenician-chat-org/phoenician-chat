import * as room from '../../js/lib/room.js';
import { bytesFrom } from './roomReference.mjs';

export const keysFor = (seed) => room.pinKeys(bytesFrom(`A ${seed}`, 32));

export async function pairWorld(seed = 'pair') {
  const real = await keysFor(`${seed} real`);
  const duress = await keysFor(`${seed} duress`);
  const S = room.duressS({ ...duress, M: bytesFrom(`${seed} Md`, 32), rho: 1, fill: bytesFrom(`${seed} fill`, 158) });
  const sid = bytesFrom(`${seed} sid`, 16);
  const pred = bytesFrom(`${seed} pred`, 16);
  const { records } = await room.commitRecords({
    keys: real, D: bytesFrom(`${seed} D`, 32), position: 1, keepOther: 1, rho: 0, S, sid, pred,
  });
  return { real, duress, S, sid, pred, records };
}

export async function soleWorld(seed = 'sole') {
  const sole = await keysFor(`${seed} sole`);
  const sid = bytesFrom(`${seed} sid`, 16);
  const pred = bytesFrom(`${seed} pred`, 16);
  const { records } = await room.commitRecords({
    keys: sole, D: bytesFrom(`${seed} D`, 32), position: 0, keepOther: 0, rho: 1, S: bytesFrom(`${seed} S`, 256), sid, pred,
  });
  return { sole, sid, pred, records };
}

export const otherSlot = (seed) => ({
  sid: bytesFrom(`${seed} other sid`, 16),
  pred: bytesFrom(`${seed} other pred`, 16),
  records: [bytesFrom(`${seed} other r0`, 512), bytesFrom(`${seed} other r1`, 512)],
});
