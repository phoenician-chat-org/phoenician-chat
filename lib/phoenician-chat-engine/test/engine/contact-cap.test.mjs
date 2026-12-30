import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CONTACTS } from '../../lib/phoenician-core/js/lib/store.js';
import {
  modesFor, makeUser, connect, settle,
} from './helpers.mjs';

const CONNECTION_CALLS = ['addById', 'acceptRequest', 'createInvitation', 'connect'];

async function watchedUser(t, net) {
  const connection = { calls: [] };
  const driver = {
    ...net.driver,
    open(context) {
      const conn = net.driver.open(context);
      for (const name of CONNECTION_CALLS) {
        const method = conn[name].bind(conn);
        conn[name] = (...args) => { connection.calls.push(name); return method(...args); };
      }
      return conn;
    },
  };
  const user = await makeUser(t, net, { drivers: [driver] });
  user.connection = connection;
  return user;
}

function fillUp(t, user) {
  t.mock.method(user.session.store, 'hasRoomForContact', async () => false);
}

test('the engine is built against a 64-contact cap', () => {
  assert.equal(MAX_CONTACTS, 64);
});

for (const [mode, makeNet] of modesFor('addById', 'invite', 'groupIntroduction')) {
  const capabilities = makeNet().driver.capabilities;

  if (capabilities.addById) {
    test(`${mode}: a full profile refuses addFriend before any network call, and the peer sees no request`, async (t) => {
      const net = makeNet();
      const alice = await watchedUser(t, net);
      const bob = await watchedUser(t, net);
      fillUp(t, alice);

      await assert.rejects(alice.engine.addFriend(await bob.engine.myAddress(), 'Bob'), { code: 'CONTACTS_FULL' });
      await settle(net, [alice.engine, bob.engine]);
      assert.deepEqual(alice.connection.calls, []);
      assert.deepEqual(bob.engine.pendingRequests(), []);
      assert.deepEqual(await alice.engine.contacts(), []);
    });

    test(`${mode}: a full profile refuses acceptRequest before any network call, and the request stays pending`, async (t) => {
      const net = makeNet();
      const alice = await watchedUser(t, net);
      const bob = await watchedUser(t, net);
      await alice.engine.addFriend(await bob.engine.myAddress(), 'Bob');
      await settle(net, [alice.engine, bob.engine]);
      const [request] = bob.engine.pendingRequests();
      fillUp(t, bob);

      await assert.rejects(bob.engine.acceptRequest(request.requester, 'Alice'), { code: 'CONTACTS_FULL' });
      assert.deepEqual(bob.connection.calls, []);
      assert.equal(bob.engine.pendingRequests().length, 1);
      assert.deepEqual(await bob.engine.contacts(), []);
    });
  }

  if (capabilities.invite) {
    test(`${mode}: a full profile refuses createInvitation before any network call`, async (t) => {
      const net = makeNet();
      const alice = await watchedUser(t, net);
      fillUp(t, alice);

      await assert.rejects(alice.engine.createInvitation('Bob'), { code: 'CONTACTS_FULL' });
      assert.deepEqual(alice.connection.calls, []);
      assert.deepEqual(await alice.engine.contacts(), []);
    });

    test(`${mode}: a full profile refuses a link before any network call, and the link still works afterwards`, async (t) => {
      const net = makeNet();
      const alice = await watchedUser(t, net);
      const bob = await watchedUser(t, net);
      const { link } = await alice.engine.createInvitation('Bob');
      fillUp(t, bob);

      await assert.rejects(bob.engine.addContact(link, 'Alice'), { code: 'CONTACTS_FULL' });
      assert.deepEqual(bob.connection.calls, []);
      t.mock.restoreAll();
      await bob.engine.addContact(link, 'Alice');
      assert.equal((await bob.engine.contacts()).length, 1);
    });
  }

  if (capabilities.groupIntroduction === 'link') {
    async function threeInAGroup(t) {
      const net = makeNet();
      const ada = await watchedUser(t, net);
      const bo = await watchedUser(t, net);
      const cy = await watchedUser(t, net);
      const users = [ada, bo, cy];
      const run = () => settle(net, users.map((u) => u.engine));
      await connect(net, ada, bo, 'invitation', { aName: 'Bo', bName: 'Ada' });
      await connect(net, ada, cy, 'invitation', { aName: 'Cy', bName: 'Ada' });
      const group = await ada.engine.createGroup('Crew');
      const contactId = async (name) => (await ada.engine.contacts()).find((c) => c.name === name).id;
      await ada.engine.inviteToGroup(group.id, await contactId('Bo'));
      await run();
      await bo.engine.acceptGroupInvite(group.id);
      await run();
      await ada.engine.inviteToGroup(group.id, await contactId('Cy'));
      await run();
      return {
        ada, bo, cy, run, groupId: group.id,
      };
    }

    test(`${mode}: a full profile refuses a group invitation that needs a link per member, before any network call`, async (t) => {
      const { cy, groupId } = await threeInAGroup(t);
      const contactsBefore = await cy.engine.contacts();
      const callsBefore = cy.connection.calls.length;
      fillUp(t, cy);

      await assert.rejects(cy.engine.acceptGroupInvite(groupId), { code: 'CONTACTS_FULL' });
      assert.equal(cy.connection.calls.length, callsBefore);
      assert.deepEqual(await cy.engine.contacts(), contactsBefore);
    });

    test(`${mode}: a full member is not introduced by link and makes no network call for it`, async (t) => {
      const {
        bo, cy, run, groupId,
      } = await threeInAGroup(t);
      const callsBefore = bo.connection.calls.length;
      const contactsBefore = await bo.engine.contacts();
      fillUp(t, bo);

      await cy.engine.acceptGroupInvite(groupId);
      await run();
      assert.equal(bo.connection.calls.slice(callsBefore).filter((name) => name === 'connect').length, 0);
      assert.deepEqual((await bo.engine.contacts()).map((c) => c.id), contactsBefore.map((c) => c.id));
      assert.ok(bo.events.warning.some((w) => w.group && w.code === 'LINK_FAILED'));
    });
  }
}
