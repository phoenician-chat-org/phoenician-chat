import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultDataDir, emptyHistory, fitHistory, HISTORY_RECORD_BYTES, GROUPS_RECORD_BYTES, HALVES, recordField,
} from '../../src/session/session.js';
import { createContactRecord } from '../../lib/phoenician-core/js/core/contact.js';
import { createGroup } from '../../lib/phoenician-core/js/core/group.js';
import { deriveUnlockVaultKey } from '../../lib/phoenician-core/js/core/security.js';
import { decryptVault } from '../../lib/phoenician-core/js/lib/crypto.js';
import {
  tempDir, DRIVER_BUILDS, readSlotFile, identitiesOf, secretHex, toxLikeDriver,
} from '../helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const NORMAL = 'correct horse 1';
const DURESS = 'duress horse 2';

const entry = (i, over = {}) => ({
  c: 'contact-1', d: i % 2 ? 'out' : 'in', w: Buffer.alloc(100, i % 256).toString('base64'), at: 1_700_000_000_000 + i, x: 1_900_000_000_000, ...over,
});

test('the exported record sizes are the ones both apps use', () => {
  assert.equal(HISTORY_RECORD_BYTES, 256 * 1024);
  assert.equal(GROUPS_RECORD_BYTES, 131072);
  assert.deepEqual(emptyHistory(), { v: 1, messages: [] });
});

test('defaultDataDir needs the app name and follows XDG_DATA_HOME', (t) => {
  assert.throws(() => defaultDataDir(), /name/);
  const before = process.env.XDG_DATA_HOME;
  t.after(() => {
    if (before === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = before;
  });
  process.env.XDG_DATA_HOME = '/data';
  assert.match(defaultDataDir('tox-phoenician'), /data[\\/]tox-phoenician$/);
});

test('openProfiles refuses a build without drivers, or with a driver id that would clash in the slot', async (t) => {
  const dataDir = await tempDir(t);
  await assert.rejects(openSlotProfiles(dataDir, {}), /drivers is required/);
  await assert.rejects(openSlotProfiles(dataDir, { drivers: [] }), /drivers is required/);
  const tox = toxLikeDriver();
  await assert.rejects(openSlotProfiles(dataDir, { drivers: [tox, tox] }), /bad driver id/);
  for (const id of ['history', 'groups', 'vault', 'contacts', 'security', 'Tox']) {
    await assert.rejects(openSlotProfiles(dataDir, { drivers: [{ ...tox, id }] }), /bad driver id/);
  }
  await assert.rejects(openSlotProfiles(dataDir, { drivers: [{ ...tox, recordBytes: 0 }] }), /recordBytes/);
  await assert.rejects(openSlotProfiles(dataDir, { drivers: [{ ...tox, decodeIdentity: undefined }] }), /decodeIdentity/);
});

for (const [buildName, makeDrivers] of Object.entries(DRIVER_BUILDS)) {
  const ids = makeDrivers().map((driver) => driver.id);

  async function setUp(t) {
    const drivers = makeDrivers();
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers });
    const session = await profiles.create({ normalPin: NORMAL, duressPin: DURESS, name: 'Work' });
    await session.store.addContact({ ...(await createContactRecord('Zed')), fakeRef: 'ab'.repeat(16) });
    await session.saveHistory({ v: 1, messages: [entry(1), entry(2, { s: 'delivered' }), entry(3)] });
    await session.saveGroups([createGroup({ name: 'Crew' })]);
    const identities = identitiesOf(session, drivers);
    for (const id of ids) assert.equal(session.fresh(id), true);
    session.lock();
    await profiles.close();
    return {
      drivers, dataDir, slotId: session.slotId, identities,
    };
  }

  async function unlock(t, env, pin) {
    const profiles = await openSlotProfiles(env.dataDir, { drivers: env.drivers });
    t.after(() => profiles.close());
    return profiles.unlock(pin);
  }

  async function once(env, pin) {
    const profiles = await openSlotProfiles(env.dataDir, { drivers: env.drivers });
    try {
      const { outcome, session } = await profiles.unlock(pin);
      const result = {
        outcome,
        identities: identitiesOf(session, env.drivers),
        fresh: ids.map((id) => session.fresh(id)),
        contacts: await session.store.getContacts(),
        messages: session.history.messages,
        groups: session.groups.map((g) => g.name),
      };
      session.lock();
      return result;
    } finally {
      await profiles.close();
    }
  }

  test(`${buildName}: a normal unlock restores every identity, the contacts, history and groups`, async (t) => {
    const env = await setUp(t);
    const { outcome, session } = await unlock(t, env, NORMAL);
    assert.equal(outcome, 'normal');
    assert.deepEqual(identitiesOf(session, env.drivers), env.identities);
    for (const id of ids) assert.equal(session.fresh(id), false);
    assert.equal(session.dataDir, env.dataDir);
    assert.equal(session.slotId, env.slotId);
    const contacts = await session.store.getContacts();
    assert.deepEqual(contacts.map((c) => c.name), ['Zed']);
    assert.deepEqual(session.history.messages, [entry(1), entry(2, { s: 'delivered' }), entry(3)]);
    assert.deepEqual(session.groups.map((g) => g.name), ['Crew']);
  });

  test(`${buildName}: a wrong PIN is rejected and changes nothing`, async (t) => {
    const env = await setUp(t);
    const before = await readSlotFile(env.dataDir, env.slotId);
    assert.deepEqual(await unlock(t, env, 'wrong pin 3'), { outcome: 'reject' });
    assert.equal(await readSlotFile(env.dataDir, env.slotId), before);
  });

  test(`${buildName}: PINs given as bytes work like the same PIN as a string`, async (t) => {
    const drivers = makeDrivers();
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers });
    t.after(() => profiles.close());
    const bytes = (s) => new TextEncoder().encode(s);
    const created = await profiles.create({ normalPin: bytes('byte pin 1'), duressPin: bytes('byte pin 2') });
    const identities = identitiesOf(created, drivers);
    created.lock();

    const normal = await profiles.unlock('byte pin 1');
    assert.equal(normal.outcome, 'normal');
    assert.deepEqual(identitiesOf(normal.session, drivers), identities);
    normal.session.lock();
    assert.equal((await profiles.unlock(bytes('byte pin 1'))).outcome, 'normal');
    assert.equal((await profiles.unlock(bytes('byte pin 3'))).outcome, 'reject');
  });

  test(`${buildName}: the duress PIN opens an empty profile`, async (t) => {
    const env = await setUp(t);
    const { outcome, session } = await unlock(t, env, DURESS);
    assert.equal(outcome, 'duress');
    assert.deepEqual(await session.store.getContacts(), []);
    assert.deepEqual(session.history.messages, []);
    assert.deepEqual(session.groups, []);
    for (const id of ids) {
      assert.notEqual(secretHex(session.identity(id)), env.identities[id]);
      assert.equal(session.fresh(id), true);
    }
  });

  test(`${buildName}: after a duress unlock the normal PIN finds nothing from before, then keeps its identities`, async (t) => {
    const env = await setUp(t);
    const duress = await once(env, DURESS);
    const next = await once(env, NORMAL);
    assert.equal(next.outcome, 'normal');
    assert.deepEqual(next.contacts, []);
    assert.deepEqual(next.messages, []);
    assert.deepEqual(next.groups, []);
    assert.deepEqual(next.fresh, ids.map(() => true));
    for (const id of ids) {
      assert.notEqual(next.identities[id], env.identities[id]);
      assert.notEqual(next.identities[id], duress.identities[id]);
    }
    const again = await once(env, NORMAL);
    assert.deepEqual(again.identities, next.identities);
    assert.deepEqual(again.fresh, ids.map(() => false));
  });

  test(`${buildName}: an unlock writes the slot twice, with one set of fields and record sizes`, async (t) => {
    const shapes = {};
    for (const pin of [NORMAL, DURESS]) {
      const env = await setUp(t);
      const before = JSON.parse(await readSlotFile(env.dataDir, env.slotId));
      const { session } = await unlock(t, env, pin);
      const raw = await readSlotFile(env.dataDir, env.slotId);
      const after = JSON.parse(raw);
      shapes[pin] = {
        keys: Object.keys(after),
        contactsType: after.contacts.type,
        records: Object.fromEntries([...ids, 'history', 'groups', 'vault'].map((field) => [field, [after[field].type, after[field].ciphertext.length]])),
        writes: after.seq - before.seq,
        securityUnchanged: JSON.stringify(after.security) === JSON.stringify(before.security),
        sessionKeys: Object.keys(session).sort(),
      };
      session.lock();
    }
    assert.deepEqual(shapes[DURESS], shapes[NORMAL]);
    assert.equal(shapes[NORMAL].writes, 2);
    for (const id of ids) assert.equal(shapes[NORMAL].records[id][0], `encrypted-${id}`);
    assert.equal(shapes[NORMAL].records.history[0], 'encrypted-history');
    assert.equal(shapes[NORMAL].records.groups[0], 'encrypted-groups');
  });

  test(`${buildName}: an unlock re-seals the profile, duress, identity, history, group and Vault records`, async (t) => {
    for (const pin of [NORMAL, DURESS]) {
      const env = await setUp(t);
      const before = JSON.parse(await readSlotFile(env.dataDir, env.slotId));
      const { outcome, session } = await unlock(t, env, pin);
      const after = JSON.parse(await readSlotFile(env.dataDir, env.slotId));
      for (const field of ['profile', 'duress', ...ids, 'history', 'groups', 'vault']) {
        assert.notEqual(after[field].iv, before[field].iv, `${field} re-sealed (${outcome})`);
      }
      if (outcome === 'normal') {
        assert.equal(await session.store.getProfileName(), 'Work');
        assert.equal(await session.store.getDuressState(), true);
      }
      session.lock();
    }
  });

  const sealedFields = ['contacts', ...ids, 'history', 'profile', 'duress', 'historyKey', 'groups', 'vault'];

  async function sealedFieldsOpeningUnder(pin, doc) {
    const { vaultKey } = await deriveUnlockVaultKey(pin, doc.security);
    const opening = [];
    for (const field of sealedFields) {
      try {
        await decryptVault(vaultKey, doc[field]);
        opening.push(field);
      } catch {}
    }
    return opening;
  }

  test(`${buildName}: after either unlock every sealed record opens under that PIN and none under the other`, async (t) => {
    for (const [pin, otherPin] of [[NORMAL, DURESS], [DURESS, NORMAL]]) {
      const env = await setUp(t);
      const before = JSON.parse(await readSlotFile(env.dataDir, env.slotId));
      assert.deepEqual(Object.keys(before).filter((k) => before[k]?.ciphertext).sort(), [...sealedFields].sort());
      assert.deepEqual(await sealedFieldsOpeningUnder(NORMAL, before), sealedFields);

      const { outcome, session } = await unlock(t, env, pin);
      session.lock();
      const after = JSON.parse(await readSlotFile(env.dataDir, env.slotId));
      assert.deepEqual(await sealedFieldsOpeningUnder(pin, after), sealedFields, `all open under the ${outcome} PIN`);
      assert.deepEqual(await sealedFieldsOpeningUnder(otherPin, after), [], `none left under the other PIN (${outcome})`);
    }
  });

  test(`${buildName}: an unlock makes a fixed number of WebCrypto calls of each kind and returns one shape`, async (t) => {
    const { subtle } = globalThis.crypto;
    const OPERATIONS = ['encrypt', 'decrypt', 'importKey', 'exportKey', 'deriveBits', 'deriveKey', 'digest', 'generateKey'];
    const counted = {};
    for (const name of OPERATIONS) {
      const original = subtle[name];
      subtle[name] = function countedOperation(...args) {
        counted[name] = (counted[name] ?? 0) + 1;
        return original.apply(this, args);
      };
      t.after(() => { delete subtle[name]; });
    }
    const observed = {};
    for (const pin of [NORMAL, DURESS]) {
      const env = await setUp(t);
      const profiles = await openSlotProfiles(env.dataDir, { drivers: env.drivers });
      t.after(() => profiles.close());
      for (const name of OPERATIONS) delete counted[name];
      const result = await profiles.unlock(pin);
      observed[result.outcome] = {
        work: { ...counted },
        resultKeys: Object.keys(result).sort(),
        sessionKeys: Object.keys(result.session).sort(),
      };
      result.session.lock();
    }
    assert.ok(observed.normal.work.decrypt > 0, 'the unlock was counted');
    assert.deepEqual(observed.duress, observed.normal);
  });

  test(`${buildName}: the history record is the same size empty or full, and keeps the newest that fit`, async (t) => {
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers: makeDrivers() });
    t.after(() => profiles.close());
    const session = await profiles.create({ normalPin: 'some pin 1' });
    const size = async () => JSON.parse(await readSlotFile(dataDir, session.slotId)).history.ciphertext.length;
    const empty = await size();
    await session.saveHistory({ v: 1, messages: [entry(1)] });
    assert.equal(await size(), empty);
    const many = Array.from({ length: 3000 }, (_, i) => entry(i));
    const kept = await session.saveHistory({ v: 1, messages: many });
    assert.equal(await size(), empty);
    assert.ok(kept.messages.length > 1000 && kept.messages.length < 3000, `${kept.messages.length} kept`);
    assert.deepEqual(kept.messages.at(-1), many.at(-1));
    assert.deepEqual(kept.messages[0], many[3000 - kept.messages.length]);
    assert.ok(JSON.stringify(fitHistory({ messages: many })).length <= HISTORY_RECORD_BYTES);
  });

  test(`${buildName}: identity records keep their size when the identity is saved`, async (t) => {
    const drivers = makeDrivers();
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers });
    t.after(() => profiles.close());
    const session = await profiles.create({ normalPin: 'some pin 1' });
    const sizes = async () => {
      const doc = JSON.parse(await readSlotFile(dataDir, session.slotId));
      return ids.map((id) => doc[id].ciphertext.length);
    };
    const before = await sizes();
    for (const id of ids) {
      await session.saveIdentity(id, { ...session.identity(id), settings: { proxy: '127.0.0.1:9050' } });
    }
    assert.deepEqual(await sizes(), before);
    session.lock();
    const { session: again } = await profiles.unlock('some pin 1');
    for (const id of ids) assert.deepEqual(again.identity(id).settings, { proxy: '127.0.0.1:9050' });
  });

  test(`${buildName}: an identity too large for its record is refused and the old one stays`, async (t) => {
    const drivers = makeDrivers();
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers });
    t.after(() => profiles.close());
    const session = await profiles.create({ normalPin: 'some pin 1' });
    const [first] = drivers;
    const kept = secretHex(session.identity(first.id));
    const huge = { ...session.identity(first.id), settings: { pad: 'x'.repeat(first.recordBytes) } };
    await assert.rejects(session.saveIdentity(first.id, huge), /record too large/);
    assert.equal(secretHex(session.identity(first.id)), kept);
    await session.saveHistory({ v: 1, messages: [entry(1)] });
    session.lock();
    const { session: again } = await profiles.unlock('some pin 1');
    assert.equal(secretHex(again.identity(first.id)), kept);
  });

  test(`${buildName}: only stored history fields are saved, and malformed entries are dropped`, async (t) => {
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers: makeDrivers() });
    t.after(() => profiles.close());
    const session = await profiles.create({ normalPin: 'some pin 1' });
    const reaction = {
      c: 'contact-1', d: 'out', r: { target: 'm1', gesture: 'heart', extra: 1 }, at: 5,
    };
    const kept = await session.saveHistory({
      v: 1,
      messages: [{ ...entry(1), id: 7, text: 'never stored' }, { c: 'x', d: 'sideways', w: '', at: 1 }, null, reaction,
        { ...reaction, r: { target: 'm1', gesture: 'shrug' } }, { ...entry(2), g: 'group-1' }],
    });
    assert.deepEqual(kept.messages, [entry(1), { ...reaction, r: { target: 'm1', gesture: 'heart' } }, { ...entry(2), g: 'group-1' }]);
  });

  test(`${buildName}: a route mark o is kept through seal and open, the record keeps its size, and entries without one are as before`, async (t) => {
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers: makeDrivers() });
    t.after(() => profiles.close());
    const session = await profiles.create({ normalPin: 'some pin 1' });
    const size = async () => JSON.parse(await readSlotFile(dataDir, session.slotId)).history.ciphertext.length;
    await session.saveHistory({ v: 1, messages: [entry(1), entry(2)] });
    const unrouted = await size();
    const routed = [entry(1, { o: 'tox' }), entry(2, { o: 'simplex', s: 'delivered' }), entry(3), entry(4, { o: 'a-1'.repeat(5) + 'z' })];
    assert.deepEqual((await session.saveHistory({ v: 1, messages: routed })).messages, routed);
    assert.equal(await size(), unrouted);
    session.lock();
    const { session: again } = await profiles.unlock('some pin 1');
    assert.deepEqual(again.history.messages, routed);
  });

  test(`${buildName}: a route mark over 16 characters, outside [a-z0-9-] or not a string is dropped and the entry kept`, async (t) => {
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers: makeDrivers() });
    t.after(() => profiles.close());
    const session = await profiles.create({ normalPin: 'some pin 1' });
    const bad = ['a'.repeat(17), 'Tox', 'tox<b>', 'to x', 'tox\n', '', 7, null, { id: 'tox' }];
    const kept = await session.saveHistory({ v: 1, messages: bad.map((o, i) => entry(i, { o })) });
    assert.deepEqual(kept.messages, bad.map((_, i) => entry(i)));
  });

  test(`${buildName}: the profile file reveals no names or identities`, async (t) => {
    const env = await setUp(t);
    const raw = await readSlotFile(env.dataDir, env.slotId);
    const opaque = new Set(['ciphertext', 'iv', 'salt']);
    const readable = JSON.stringify(JSON.parse(raw), (key, value) => (opaque.has(key) ? '' : value));
    assert.ok(raw.length > readable.length + 4096, 'the encrypted records are there');
    for (const secret of ['Zed', 'Work', 'Crew', 'secret', 'fakeRef']) {
      assert.ok(!readable.includes(secret), `slot file contains ${secret}`);
    }
    for (const hex of Object.values(env.identities)) {
      const base64 = Buffer.from(hex, 'hex').toString('base64');
      for (const secret of [hex, base64, base64.replace(/=+$/, '')]) assert.ok(!raw.includes(secret), 'slot file contains an identity');
    }
  });

  test(`${buildName}: each profile gets its own identities`, async (t) => {
    const drivers = makeDrivers();
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers });
    t.after(() => profiles.close());
    const one = await profiles.create({ normalPin: 'profile one 1' });
    const two = await profiles.create({ normalPin: 'profile two 2' });
    for (const id of ids) assert.notEqual(secretHex(one.identity(id)), secretHex(two.identity(id)));
    await assert.rejects(profiles.create({ normalPin: 'profile one 1' }), /collides/);
    assert.deepEqual((await profiles.listProfileIds()).sort(), [one.slotId, two.slotId].sort());

    const { session } = await profiles.unlock('profile two 2');
    assert.equal(session.slotId, two.slotId);
    assert.deepEqual(identitiesOf(session, drivers), identitiesOf(two, drivers));
  });

  test(`${buildName}: a locked session forgets its identities and cannot save`, async (t) => {
    const drivers = makeDrivers();
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers });
    t.after(() => profiles.close());
    const session = await profiles.create({ normalPin: 'some pin 1' });
    await session.saveHistory({ v: 1, messages: [entry(1)] });
    const states = ids.map((id) => session.identity(id));
    assert.throws(() => session.identity('nope'), /no driver/);
    await session.lock();
    assert.equal(session.locked, true);
    for (const state of states) assert.ok(state.secret.every((b) => b === 0), 'identity bytes zeroed');
    for (const id of ids) assert.equal(session.identity(id), null);
    assert.deepEqual(session.history.messages, []);
    assert.deepEqual(session.groups, []);
    await assert.rejects(session.saveIdentity(ids[0], states[0]), /locked/);
    await assert.rejects(session.saveHistory({ v: 1, messages: [] }), /locked/);
    await assert.rejects(session.saveGroups([]), /locked/);
  });
}

const TWO_HALVES = ['direct', 'tor'];

test('HALVES and recordField name the Direct record by the driver id and the Tor record with a tor: prefix', () => {
  assert.deepEqual(HALVES, ['direct', 'tor']);
  assert.ok(Object.isFrozen(HALVES));
  assert.equal(recordField('direct', 'tox'), 'tox');
  assert.equal(recordField('tor', 'simplex'), 'tor:simplex');
  assert.throws(() => recordField('x', 'tox'), RangeError);
});

test('openProfiles opens one half or the Direct half then the Tor half, and refuses any other halves', async (t) => {
  const dataDir = await tempDir(t);
  for (const halves of [['tor'], ['direct', 'x'], ['tor', 'direct'], ['direct', 'tor', 'tor'], [], 'direct', null]) {
    await assert.rejects(openSlotProfiles(dataDir, { drivers: [toxLikeDriver()], halves }), RangeError, JSON.stringify(halves));
  }
});

for (const [buildName, makeDrivers] of Object.entries(DRIVER_BUILDS)) {
  const ids = makeDrivers().map((driver) => driver.id);

  async function createProfileWith(t, halves) {
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers: makeDrivers(), halves });
    const session = await profiles.create({ normalPin: NORMAL, duressPin: DURESS, name: 'Work' });
    t.after(() => profiles.close().catch(() => {}));
    return { dataDir, profiles, session };
  }

  async function reopenWith(env, halves, pin = NORMAL) {
    env.session.lock();
    await env.profiles.close();
    env.profiles = await openSlotProfiles(env.dataDir, { drivers: makeDrivers(), halves });
    const { session } = await env.profiles.unlock(pin);
    env.session = session;
    return session;
  }

  const torIdentities = (session) => Object.fromEntries(ids.map((id) => [id, secretHex(session.forHalf('tor').identity(id))]));

  test(`${buildName}: two halves hold distinct identities per driver, both kept across a reopen`, async (t) => {
    const env = await createProfileWith(t, TWO_HALVES);
    const direct = identitiesOf(env.session, makeDrivers());
    const tor = torIdentities(env.session);
    for (const id of ids) {
      assert.notEqual(tor[id], direct[id]);
      assert.equal(env.session.forHalf('direct').identity(id), env.session.identity(id));
      assert.equal(env.session.forHalf('tor').fresh(id), true);
    }
    const session = await reopenWith(env, TWO_HALVES);
    assert.deepEqual(identitiesOf(session, makeDrivers()), direct);
    assert.deepEqual(torIdentities(session), tor);
    for (const id of ids) assert.equal(session.forHalf('tor').fresh(id), false);
    session.lock();
  });

  test(`${buildName}: the Tor view saves only its own record and shares the session's history, groups and lock`, async (t) => {
    const env = await createProfileWith(t, TWO_HALVES);
    const view = env.session.forHalf('tor');
    assert.ok(Object.isFrozen(view));
    assert.equal(view.half, 'tor');
    assert.equal(view.slotId, env.session.slotId);
    assert.equal(view.store, env.session.store);
    const recordFields = ids.flatMap((id) => [id, `tor:${id}`]);
    const openRecords = async () => {
      const doc = JSON.parse(await readSlotFile(env.dataDir, env.session.slotId));
      const { vaultKey } = await deriveUnlockVaultKey(NORMAL, doc.security);
      return Object.fromEntries(await Promise.all(recordFields.map(async (field) => [field, await decryptVault(vaultKey, doc[field])])));
    };
    const before = await openRecords();
    await view.saveIdentity(ids[0], { ...view.identity(ids[0]), settings: { theme: 'dark' } });
    const after = await openRecords();
    assert.deepEqual(recordFields.filter((field) => after[field] !== before[field]), [`tor:${ids[0]}`]);
    assert.deepEqual(view.identity(ids[0]).settings, { theme: 'dark' });
    assert.notDeepEqual(env.session.identity(ids[0]).settings, { theme: 'dark' });

    await view.saveHistory({ v: 1, messages: [entry(1)] });
    assert.deepEqual(env.session.history.messages, [entry(1)]);
    assert.deepEqual(view.history.messages, [entry(1)]);
    view.lock();
    assert.equal(env.session.locked, true);
    assert.equal(view.locked, true);
    assert.equal(view.identity(ids[0]), null);
  });

  test(`${buildName}: forHalf refuses a half the session did not open`, async (t) => {
    const one = await createProfileWith(t, ['direct']);
    assert.throws(() => one.session.forHalf('tor'), RangeError);
    assert.equal(one.session.forHalf('direct').identity(ids[0]), one.session.identity(ids[0]));
    const two = await createProfileWith(t, TWO_HALVES);
    assert.throws(() => two.session.forHalf('x'), RangeError);
    one.session.lock();
    two.session.lock();
  });

  test(`${buildName}: a one-half slot unlocked with two halves gains its Tor records at full size in the one write`, async (t) => {
    const env = await createProfileWith(t, ['direct']);
    const direct = identitiesOf(env.session, makeDrivers());
    const before = JSON.parse(await readSlotFile(env.dataDir, env.session.slotId));
    for (const id of ids) assert.equal(before[`tor:${id}`], undefined);

    const session = await reopenWith(env, TWO_HALVES);
    assert.deepEqual(identitiesOf(session, makeDrivers()), direct);
    const doc = JSON.parse(await readSlotFile(env.dataDir, session.slotId));
    const { vaultKey } = await deriveUnlockVaultKey(NORMAL, doc.security);
    for (const [index, id] of ids.entries()) {
      assert.equal(session.forHalf('tor').fresh(id), true);
      assert.equal(session.fresh(id), false);
      const plain = await decryptVault(vaultKey, doc[`tor:${id}`]);
      assert.equal(new TextEncoder().encode(plain).byteLength, makeDrivers()[index].recordBytes);
    }
    session.lock();
  });

  test(`${buildName}: a two-half slot reopened with one half keeps its Tor records byte for byte`, async (t) => {
    const env = await createProfileWith(t, TWO_HALVES);
    const torFieldsOf = async () => {
      const doc = JSON.parse(await readSlotFile(env.dataDir, env.session.slotId));
      return Object.fromEntries(ids.map((id) => [id, JSON.stringify(doc[`tor:${id}`])]));
    };
    const before = await torFieldsOf();
    const session = await reopenWith(env, ['direct']);
    await session.saveIdentity(ids[0], { ...session.identity(ids[0]), settings: { theme: 'dark' } });
    assert.deepEqual(await torFieldsOf(), before);
    session.lock();
  });
}

test('fitHistory keeps an image entry with all four mask fields or none, and drops one with some or a bad nonce', () => {
  const i = {
    id: 'AAAAAAAAAAAAAAAAAAAAAA', mime: 'image/png', b: 100, w: 4, h: 3, k: Buffer.alloc(32, 1).toString('base64'), cell: 2, z: 300,
  };
  const mask = {
    n: Buffer.alloc(16, 2).toString('base64'), c: 'h', s: 3_000_000, e: 1_800_000_000,
  };
  const entry = (body) => ({
    c: 'contact-1', d: 'in', at: 1, i: body,
  });
  const kept = fitHistory({ v: 1, messages: [entry(i), entry({ ...i, ...mask })] }).messages;
  assert.deepEqual(kept.map((m) => m.i), [i, { ...i, ...mask }]);
  const partial = [
    { ...i, n: mask.n },
    { ...i, n: mask.n, c: 'h', s: 1 },
    { ...i, ...mask, n: Buffer.alloc(15).toString('base64') },
    { ...i, ...mask, n: 'not base64 at all!!!!!==' },
    { ...i, ...mask, c: 'x' },
    { ...i, ...mask, s: -1 },
    { ...i, ...mask, e: 1.5 },
  ];
  assert.deepEqual(fitHistory({ v: 1, messages: partial.map(entry) }).messages, []);
});
