import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILDS, bridgedHost, buildDriver, runRenderer, settle,
} from './renderer-helpers.mjs';
import { engineWarningText } from '../../src/text/warnings.js';

const BUILD = 'tox-like';
const { brand } = BUILDS[BUILD];

async function unlocked(t) {
  const net = BUILDS[BUILD].makeNet();
  const a = await bridgedHost(t, net, buildDriver(net, BUILD), { bridgeName: brand.bridgeName });
  assert.equal((await a.api.createProfile({ pin: 'pin-123456', confirm: 'pin-123456' })).ok, true);
  const shown = await runRenderer(t, { brand, driver: a.driver, api: a.api });
  await settle(net, a);
  return { net, a, ...shown };
}

test('a failed upgrade mint is told in a dialog of its own words', async (t) => {
  const s = await unlocked(t);
  const text = engineWarningText({ code: 'MINT_FAILED' });
  s.a.emit({ type: 'warning', contactId: null, code: 'MINT_FAILED', text });
  await settle(s.net, s.a);
  const dialog = s.doc.body.querySelector('.modal');
  assert.ok(dialog, 'the notice shows');
  assert.match(dialog.textContent, /Some contacts could not get their new keys\. They will get them the next time you unlock\./);
});

test('other warnings without a contact still show no dialog', async (t) => {
  const s = await unlocked(t);
  s.a.emit({ type: 'warning', contactId: null, code: 'INTERNAL', text: 'Internal error: x' });
  await settle(s.net, s.a);
  assert.equal(s.doc.body.querySelector('.modal'), null);
});
