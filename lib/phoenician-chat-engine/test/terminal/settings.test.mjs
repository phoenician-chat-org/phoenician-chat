import test from 'node:test';
import assert from 'node:assert/strict';
import { createController } from '../../terminal/controller.js';
import { NEXT_START_WORDS, SETTING_WORDS } from '../../desktop/renderer/words.js';
import { terminalBuildsFor, friends, makeNet, makeUser } from './helpers.mjs';

const rowOf = (digits, row) => digits.split(' ').slice(row * 4, row * 4 + 4).join(' ');

for (const build of terminalBuildsFor()) {
  test(`${build}: verificationProminent shows the safety number on /chat and marks an unverified contact in /contacts`, async (t) => {
    const { a, alice } = await friends(t, build, { policy: { verificationProminent: true } });
    const [bob] = await alice.engine.contacts();
    const { digits, glyphs } = await alice.engine.safetyNumber(bob.id);
    const opened = await a.lines('/chat Bob');
    assert.ok(opened.includes(`  ${rowOf(digits, 0)}`) && opened.includes(`  ${rowOf(digits, 2)}`), opened.join('\n'));
    assert.ok(!opened.some((l) => l.includes(glyphs)), 'no glyph line');
    assert.ok(opened.some((l) => l.startsWith('(Not verified yet')));
    assert.match((await a.lines('/contacts')).join('\n'), /Bob.* - .*unverified/);

    await a.lines('/verify Bob');
    const again = await a.lines('/chat Bob');
    assert.ok(again.includes(`  ${rowOf(digits, 0)}`), 'the number stays on the contact screen');
    assert.ok(!again.some((l) => l.startsWith('(Not verified yet')));
    const listed = (await a.lines('/contacts')).join('\n');
    assert.match(listed, /Bob.* - .*verified/);
    assert.doesNotMatch(listed, /unverified/);
  });

  test(`${build}: verificationProminent false keeps the safety number behind /safety and marks nobody`, async (t) => {
    const { a, alice } = await friends(t, build, { policy: { verificationProminent: false } });
    const [bob] = await alice.engine.contacts();
    const { digits } = await alice.engine.safetyNumber(bob.id);
    const opened = await a.lines('/chat Bob');
    assert.ok(!opened.includes(`  ${rowOf(digits, 0)}`), opened.join('\n'));
    assert.ok(!opened.some((l) => l.startsWith('(Not verified yet')));
    assert.doesNotMatch((await a.lines('/contacts')).join('\n'), /unverified/);
    assert.ok((await a.lines('/safety Bob')).includes(`  ${rowOf(digits, 1)}`));
  });
}

function settingsStore(rows) {
  const writes = [];
  let current = rows.map((r) => ({ ...r }));
  return {
    writes,
    settings: {
      read: async () => current.map((r) => ({ ...r, values: [...r.values] })),
      write: async (next) => {
        writes.push(next);
        current = current.map((r) => (Object.hasOwn(next, r.key) ? { ...r, value: next[r.key] } : r));
      },
    },
  };
}

const ROWS = [
  { key: 'retentionDefault', value: '1d', values: ['off', '1h', '1d', '1w', 'forever'] },
  { key: 'verificationProminent', value: true, values: [true, false] },
];

async function withSettings(t, store) {
  const net = makeNet('tox-like');
  const user = await makeUser(t, net, 'tox-like');
  const out = [];
  const controller = createController({
    engine: user.engine, capabilities: user.driver.capabilities, write: (line) => out.push(line), settings: store?.settings ?? null,
  });
  return async (line) => {
    const before = out.length;
    await controller.handleLine(line);
    await controller.flush();
    return out.slice(before);
  };
}

test('offerTox is a setting row with its own words; /set offer-direct on writes offer', async (t) => {
  const store = settingsStore([{ key: 'offerTox', value: 'off', values: ['off', 'offer'] }]);
  const lines = await withSettings(t, store);
  const listed = await lines('/settings');
  assert.ok(listed.includes(`  offer-direct off - ${SETTING_WORDS.offerTox.label}: Not shown`), listed.join('\n'));
  assert.ok(listed.includes('    choices: off|on'), listed.join('\n'));
  const set = await lines('/set offer-direct on');
  assert.deepEqual(store.writes, [{ offerTox: 'offer' }]);
  assert.equal(set.at(-1), `${SETTING_WORDS.offerTox.label}: Shown. ${NEXT_START_WORDS}`);
});

test('/settings lists exactly the brand\'s user settings with their choices; /set writes one', async (t) => {
  const store = settingsStore(ROWS);
  const lines = await withSettings(t, store);
  const listed = await lines('/settings');
  assert.equal(listed[0], `Settings on this device. ${NEXT_START_WORDS}`);
  assert.ok(listed.includes(`  retention 1d - ${SETTING_WORDS.retentionDefault.label}: Keep 1 day`), listed.join('\n'));
  assert.ok(listed.includes('    choices: off|1h|1d|1w|forever'));
  assert.ok(listed.includes(`  safety-number on - ${SETTING_WORDS.verificationProminent.label}: Shown`));
  assert.equal(listed.filter((l) => /^ {2}\S/.test(l)).length, 2);
  assert.deepEqual(store.writes, [], 'listing writes nothing');

  const set = await lines('/set safety-number off');
  assert.deepEqual(store.writes, [{ verificationProminent: false }]);
  assert.equal(set.at(-1), `${SETTING_WORDS.verificationProminent.label}: Behind the Safety number button. ${NEXT_START_WORDS}`);
  assert.ok((await lines('/settings')).includes(`  safety-number off - ${SETTING_WORDS.verificationProminent.label}: Behind the Safety number button`));

  for (const bad of ['/set', '/set retention', '/set retention week', '/set typing on', '/set retention 1h extra']) {
    const shown = await lines(bad);
    assert.match(shown.join('\n'), /Usage|No setting/, bad);
  }
  assert.equal(store.writes.length, 1);
});

test('without user settings, /settings and /set say there is nothing to change', async (t) => {
  for (const store of [null, settingsStore([])]) {
    const lines = await withSettings(t, store);
    assert.match((await lines('/settings')).join('\n'), /no settings to change/);
    assert.match((await lines('/set retention 1h')).join('\n'), /no settings to change/);
  }
});
