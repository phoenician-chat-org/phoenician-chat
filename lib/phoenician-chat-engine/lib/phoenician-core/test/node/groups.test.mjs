import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGroupLayer, INVITE_LIFETIME_MS } from '../../node/groups.js';
import {
  GROUP_MAX_MEMBERS, GROUPS_MAX, GROUP_FRAME_PREFIX, GroupFrameError, newGroupId, encodeGroupFrame,
  GROUPS_RECORD_BYTES, GROUP_DEDUPE_WINDOW, GROUP_NAME_MAX_CHARS, GROUP_TRANSPORT_MAX_CHARS, MEMBER_NAME_MAX_CHARS,
  MEMBER_ADDRESS_MAX_CHARS, groupsFitRecord,
} from '../../js/core/group.js';

function makeNet() {
  let inflight = 0;
  return {
    deliver(peer, fromContactId, text) {
      inflight += 1;
      setImmediate(async () => {
        try {
          await peer.layer.receive(fromContactId, text);
        } finally {
          inflight -= 1;
        }
      });
    },
    async settle() {
      do {
        await new Promise((resolve) => setImmediate(resolve));
      } while (inflight > 0);
    },
  };
}

function makePeer(net, name, { clock = { now: 1_000_000 } } = {}) {
  const contacts = [];
  const events = { group: [], groupMessage: [], groupEnded: [], introduce: [], proposal: [], warning: [] };
  const store = {
    data: [],
    saves: 0,
    async load() { return structuredClone(this.data); },
    async save(groups) { this.data = groups; this.saves += 1; },
  };
  const layer = createGroupLayer({
    getContacts: () => contacts.map(({ id, name: contactName }) => ({ id, name: contactName })),
    sendToContact: async (contactId, text) => {
      const contact = contacts.find((entry) => entry.id === contactId);
      if (!contact) throw new Error('no such contact');
      if (contact.broken) throw new Error('offline');
      net.deliver(contact.peer, contact.theirId, text);
      return `sent:${contactId}`;
    },
    store,
    now: () => clock.now,
    selfName: name,
  });
  for (const type of Object.keys(events)) layer.on(type, (event) => events[type].push(event));
  return { name, layer, contacts, events, store, clock };
}

function befriend(a, b) {
  a.contacts.push({ id: `${a.name}>${b.name}`, name: b.name, peer: b, theirId: `${b.name}>${a.name}` });
  b.contacts.push({ id: `${b.name}>${a.name}`, name: a.name, peer: a, theirId: `${a.name}>${b.name}` });
}

async function startAll(peers) {
  await Promise.all(peers.map((peer) => peer.layer.start()));
}

async function pairMembers(peers, groupId) {
  for (const a of peers) {
    for (const b of peers) {
      if (a === b) continue;
      const view = a.layer.groups().find((group) => group.id === groupId);
      const member = view?.members.find((entry) => entry.name === b.name);
      if (!member || member.contactId) continue;
      if (!a.contacts.some((contact) => contact.peer === b)) befriend(a, b);
      await a.layer.bindMember(groupId, member.id, `${a.name}>${b.name}`);
    }
  }
}

async function buildGroup(net, names, { invitePolicy } = {}) {
  const peers = names.map((name) => makePeer(net, name));
  const [owner, ...others] = peers;
  await startAll(peers);
  const group = await owner.layer.createGroup({ name: 'Crew', invitePolicy });
  for (const other of others) {
    befriend(owner, other);
    await owner.layer.invite(group.id, `${owner.name}>${other.name}`);
    await net.settle();
    await other.layer.acceptInvite(group.id, { address: `addr-${other.name}` });
    await net.settle();
    await pairMembers(peers, group.id);
    await net.settle();
  }
  return { peers, owner, others, groupId: group.id };
}

const viewOf = (peer, groupId) => peer.layer.groups().find((group) => group.id === groupId);
const textsOf = (peer) => peer.events.groupMessage.map((event) => event.text);

test('a three-member group delivers every message once to every other member', async () => {
  const net = makeNet();
  const { owner, others: [bo, cy], groupId } = await buildGroup(net, ['Ada', 'Bo', 'Cy']);
  const sent = await bo.layer.send(groupId, 'hello all');
  assert.equal(sent.sent.length, 2);
  await net.settle();
  assert.deepEqual(textsOf(owner), ['hello all']);
  assert.deepEqual(textsOf(cy), ['hello all']);
  assert.deepEqual(textsOf(bo), []);
  assert.equal(cy.events.groupMessage[0].name, 'Bo');
  assert.equal(viewOf(cy, groupId).members.length, 3);
});

test('the newcomer is told to expect existing members and existing members are told to connect', async () => {
  const net = makeNet();
  const { owner, others: [bo, cy], groupId } = await buildGroup(net, ['Ada', 'Bo', 'Cy']);
  assert.deepEqual(cy.events.introduce.map((e) => [e.name, e.initiate]), [['Bo', false]]);
  assert.deepEqual(bo.events.introduce.map((e) => [e.name, e.initiate, e.address]), [['Cy', true, 'addr-Cy']]);
  assert.deepEqual(owner.events.introduce, []);
  assert.equal(viewOf(owner, groupId).members.find((m) => m.name === 'Cy').address, 'addr-Cy');
});

test('a replayed counter from a member is dropped', async () => {
  const net = makeNet();
  const { others: [bo, cy], groupId } = await buildGroup(net, ['Ada', 'Bo', 'Cy']);
  const frame = encodeGroupFrame({ k: 'msg', g: groupId, n: 1, t: 'once' });
  const viaCy = bo.contacts.find((contact) => contact.peer === cy).theirId;
  await cy.layer.receive(viaCy, frame);
  await cy.layer.receive(viaCy, frame);
  assert.deepEqual(textsOf(cy), ['once']);
});

test('frames never reach the chat as plain text and plain text is not handled', async () => {
  const net = makeNet();
  const { owner, others: [bo], groupId } = await buildGroup(net, ['Ada', 'Bo']);
  const from = owner.contacts[0].theirId;
  assert.deepEqual(await bo.layer.receive(from, 'just talking'), { handled: false });
  assert.deepEqual(await bo.layer.receive(from, `${GROUP_FRAME_PREFIX}{broken`), { handled: true });
  assert.deepEqual(await bo.layer.receive(from, encodeGroupFrame({ k: 'msg', g: newGroupId(), n: 1, t: 'x' })), { handled: true });
  assert.equal(bo.events.warning.filter((w) => w.code === 'FRAME_INVALID').length, 2);
  assert.deepEqual(textsOf(bo), []);
  assert.ok(viewOf(bo, groupId));
});

test('peer text is made safe: control and bidi characters in names and messages are replaced', async () => {
  const net = makeNet();
  const { owner, others: [bo], groupId } = await buildGroup(net, ['Ada', 'Bo']);
  const from = bo.contacts[0].theirId;
  const evil = '‮evil\u0007';
  await owner.layer.receive(`${owner.name}>${bo.name}`, encodeGroupFrame({ k: 'msg', g: groupId, n: 1, t: evil }));
  assert.deepEqual(textsOf(owner), ['�evil�']);
  assert.ok(from);
  const peer = makePeer(net, 'Dee');
  await peer.layer.start();
  peer.contacts.push({ id: 'ada', name: 'Ada', peer: owner, theirId: 'x' });
  const ownerId = newGroupId();
  const me = newGroupId();
  const invite = encodeGroupFrame({
    k: 'invite', g: newGroupId(), h: 'Crew', p: 'owner-contacts', r: 1, y: me, m: [{ i: ownerId, d: 'Ada‮' }, { i: me, d: 'x' }],
  });
  await peer.layer.receive('ada', invite);
  assert.equal(peer.layer.groups()[0].members[0].name, 'Ada�');
});

test('a removed member gets the new list, ends the group and receives nothing further', async () => {
  const net = makeNet();
  const { owner, others: [bo, cy], groupId } = await buildGroup(net, ['Ada', 'Bo', 'Cy']);
  const boId = viewOf(owner, groupId).members.find((m) => m.name === 'Bo').id;
  await owner.layer.remove(groupId, boId);
  await net.settle();
  assert.deepEqual(bo.events.groupEnded.map((e) => e.reason), ['removed']);
  assert.equal(viewOf(bo, groupId), undefined);
  assert.equal(viewOf(cy, groupId).members.length, 2);
  await owner.layer.send(groupId, 'after');
  await net.settle();
  assert.deepEqual(textsOf(cy), ['after']);
  assert.deepEqual(textsOf(bo), []);
  await assert.rejects(bo.layer.send(groupId, 'x'), (error) => error.code === 'NO_SUCH_GROUP');
});

test('only the owner can remove, and removing yourself or a stranger is refused', async () => {
  const net = makeNet();
  const { owner, others: [bo], groupId } = await buildGroup(net, ['Ada', 'Bo']);
  const boId = viewOf(owner, groupId).members.find((m) => m.name === 'Bo').id;
  await assert.rejects(bo.layer.remove(groupId, boId), (error) => error.code === 'NOT_OWNER');
  await assert.rejects(owner.layer.remove(groupId, viewOf(owner, groupId).ownerId), (error) => error.code === 'NOT_A_MEMBER');
  await assert.rejects(owner.layer.remove(groupId, newGroupId()), (error) => error.code === 'NOT_A_MEMBER');
});

test('a member that leaves is dropped by everyone and the owner bumps the revision', async () => {
  const net = makeNet();
  const { owner, others: [bo, cy], groupId } = await buildGroup(net, ['Ada', 'Bo', 'Cy']);
  const before = viewOf(owner, groupId).rev;
  await bo.layer.leave(groupId);
  await net.settle();
  assert.equal(viewOf(owner, groupId).rev, before + 1);
  assert.deepEqual(viewOf(owner, groupId).members.map((m) => m.name).sort(), ['Ada', 'Cy']);
  assert.deepEqual(viewOf(cy, groupId).members.map((m) => m.name).sort(), ['Ada', 'Cy']);
  assert.equal(viewOf(bo, groupId), undefined);
});

test('when the owner leaves the group ends for everyone', async () => {
  const net = makeNet();
  const { owner, others: [bo, cy], groupId } = await buildGroup(net, ['Ada', 'Bo', 'Cy']);
  await owner.layer.leave(groupId);
  await net.settle();
  for (const peer of [bo, cy]) {
    assert.deepEqual(peer.events.groupEnded.map((e) => e.reason), ['owner-left']);
    assert.equal(viewOf(peer, groupId), undefined);
  }
});

test('a lagging member asks the owner for the list when a message shows a newer revision', async () => {
  const net = makeNet();
  const { owner, others: [bo, cy], groupId } = await buildGroup(net, ['Ada', 'Bo', 'Cy']);
  const dee = makePeer(net, 'Dee');
  await dee.layer.start();
  befriend(owner, dee);
  const ownerToCy = owner.contacts.find((contact) => contact.peer === cy);
  ownerToCy.broken = true;
  await owner.layer.invite(groupId, `${owner.name}>${dee.name}`);
  await net.settle();
  await dee.layer.acceptInvite(groupId, { address: 'addr-Dee' });
  await net.settle();
  assert.equal(viewOf(cy, groupId).members.length, 3);
  assert.ok(viewOf(owner, groupId).rev > viewOf(cy, groupId).rev);
  ownerToCy.broken = false;
  await owner.layer.send(groupId, 'newer');
  await net.settle();
  await owner.layer.send(groupId, 'newer again');
  await net.settle();
  assert.equal(viewOf(cy, groupId).rev, viewOf(owner, groupId).rev);
  assert.equal(viewOf(cy, groupId).members.length, 4);
  assert.deepEqual(textsOf(cy), ['newer', 'newer again']);
  assert.ok(bo);
});

test('one failed send does not stop the others and is reported', async () => {
  const net = makeNet();
  const { owner, others: [bo, cy], groupId } = await buildGroup(net, ['Ada', 'Bo', 'Cy']);
  owner.contacts.find((contact) => contact.peer === bo).broken = true;
  const result = await owner.layer.send(groupId, 'partial');
  await net.settle();
  assert.deepEqual(result.failed.map((f) => f.contactId), ['Ada>Bo']);
  assert.deepEqual(result.sent.map((s) => s.contactId), ['Ada>Cy']);
  assert.deepEqual(textsOf(cy), ['partial']);
  assert.deepEqual(textsOf(bo), []);
  assert.ok(owner.events.warning.some((w) => w.code === 'SEND_FAILED'));
});

test('members not yet paired are reported as unreachable, not silently skipped', async () => {
  const net = makeNet();
  const peers = ['Ada', 'Bo', 'Cy'].map((name) => makePeer(net, name));
  const [owner, bo, cy] = peers;
  await startAll(peers);
  const group = await owner.layer.createGroup({ name: 'Crew' });
  for (const other of [bo, cy]) {
    befriend(owner, other);
    await owner.layer.invite(group.id, `${owner.name}>${other.name}`);
    await net.settle();
    await other.layer.acceptInvite(group.id, { address: `addr-${other.name}` });
    await net.settle();
  }
  const result = await bo.layer.send(group.id, 'hi');
  assert.equal(result.sent.length, 1);
  assert.equal(result.unreachable.length, 1);
});

test('sending needs text within the cap and an active membership', async () => {
  const net = makeNet();
  const { owner, groupId } = await buildGroup(net, ['Ada', 'Bo']);
  await assert.rejects(owner.layer.send(groupId, ''), (error) => error.code === 'NOTHING_TO_SEND');
  await assert.rejects(owner.layer.send(groupId, 'x'.repeat(4000)), (error) => error.code === 'TEXT_TOO_LONG');
  await assert.rejects(owner.layer.send(newGroupId(), 'x'), (error) => error.code === 'NO_SUCH_GROUP');
});

test('a member that is not in the list cannot post, and frames from strangers are refused', async () => {
  const net = makeNet();
  const { owner, groupId } = await buildGroup(net, ['Ada', 'Bo']);
  owner.contacts.push({ id: 'stranger', name: 'Eve', peer: owner, theirId: 'x' });
  await owner.layer.receive('stranger', encodeGroupFrame({ k: 'msg', g: groupId, n: 1, t: 'sneak' }));
  assert.deepEqual(textsOf(owner), []);
  assert.ok(owner.events.warning.some((w) => w.code === 'UNKNOWN_SENDER'));
});

test('a members frame from anyone but the owner is refused', async () => {
  const net = makeNet();
  const { owner, others: [bo, cy], groupId } = await buildGroup(net, ['Ada', 'Bo', 'Cy']);
  const forged = encodeGroupFrame({
    k: 'members', g: groupId, r: 99, p: 'owner-contacts', m: [{ i: viewOf(cy, groupId).selfId, d: 'Cy' }],
  });
  await cy.layer.receive(cy.contacts.find((contact) => contact.peer === bo).id, forged);
  assert.equal(viewOf(cy, groupId).rev, viewOf(owner, groupId).rev);
  assert.ok(cy.events.warning.some((w) => w.code === 'NOT_OWNER'));
});

test('an old members frame is ignored', async () => {
  const net = makeNet();
  const { owner, others: [bo], groupId } = await buildGroup(net, ['Ada', 'Bo']);
  const rev = viewOf(bo, groupId).rev;
  const stale = encodeGroupFrame({ k: 'members', g: groupId, r: rev, p: 'owner-contacts', m: [{ i: viewOf(bo, groupId).selfId, d: 'Bo' }] });
  await bo.layer.receive(bo.contacts.find((contact) => contact.peer === owner).id, stale);
  assert.equal(viewOf(bo, groupId).members.length, 2);
});

test('the invite cap is eight members', async () => {
  const net = makeNet();
  const owner = makePeer(net, 'Ada');
  await owner.layer.start();
  const group = await owner.layer.createGroup({ name: 'Crew' });
  for (let i = 1; i < GROUP_MAX_MEMBERS; i++) {
    const peer = makePeer(net, `P${i}`);
    befriend(owner, peer);
    await owner.layer.invite(group.id, `Ada>P${i}`);
  }
  const extra = makePeer(net, 'Extra');
  befriend(owner, extra);
  await assert.rejects(owner.layer.invite(group.id, 'Ada>Extra'), (error) => error.code === 'GROUP_FULL');
  await assert.rejects(owner.layer.invite(group.id, 'Ada>P1'), (error) => error.code === 'ALREADY_MEMBER');
});

test('only the owner invites, and only a known contact', async () => {
  const net = makeNet();
  const { owner, others: [bo], groupId } = await buildGroup(net, ['Ada', 'Bo']);
  await assert.rejects(bo.layer.invite(groupId, bo.contacts[0].id), (error) => error.code === 'NOT_OWNER');
  await assert.rejects(owner.layer.invite(groupId, 'nobody'), (error) => error.code === 'NO_CONTACT');
});

test('a failed invite send leaves no pending member behind', async () => {
  const net = makeNet();
  const owner = makePeer(net, 'Ada');
  const bo = makePeer(net, 'Bo');
  await owner.layer.start();
  befriend(owner, bo);
  owner.contacts[0].broken = true;
  const group = await owner.layer.createGroup({ name: 'Crew' });
  await assert.rejects(owner.layer.invite(group.id, 'Ada>Bo'));
  assert.equal(viewOf(owner, group.id).members.length, 1);
});

test('an invitation waits for the user and expires after seven days', async () => {
  const net = makeNet();
  const owner = makePeer(net, 'Ada');
  const bo = makePeer(net, 'Bo');
  await startAll([owner, bo]);
  befriend(owner, bo);
  const group = await owner.layer.createGroup({ name: 'Crew' });
  await owner.layer.invite(group.id, 'Ada>Bo');
  await net.settle();
  assert.equal(bo.events.group.at(-1).invitation, true);
  assert.equal(viewOf(bo, group.id).members.find((m) => m.name === 'Bo').status, 'pending');
  await assert.rejects(bo.layer.send(group.id, 'x'), (error) => error.code === 'CANNOT_POST');
  const reopened = createGroupLayer({
    getContacts: () => [], sendToContact: async () => {}, store: bo.store, now: () => bo.clock.now + INVITE_LIFETIME_MS + 1,
  });
  const ended = [];
  reopened.on('groupEnded', (event) => ended.push(event.reason));
  await reopened.start();
  assert.deepEqual(ended, ['invitation-expired']);
  assert.deepEqual(reopened.groups(), []);
});

test('declining an invitation tells the owner and forgets the group', async () => {
  const net = makeNet();
  const owner = makePeer(net, 'Ada');
  const bo = makePeer(net, 'Bo');
  await startAll([owner, bo]);
  befriend(owner, bo);
  const group = await owner.layer.createGroup({ name: 'Crew' });
  await owner.layer.invite(group.id, 'Ada>Bo');
  await net.settle();
  await bo.layer.declineInvite(group.id);
  await net.settle();
  assert.deepEqual(bo.layer.groups(), []);
  assert.deepEqual(viewOf(owner, group.id).members.map((m) => m.name), ['Ada']);
});

test('a second invitation to the same group is ignored', async () => {
  const net = makeNet();
  const owner = makePeer(net, 'Ada');
  const bo = makePeer(net, 'Bo');
  await startAll([owner, bo]);
  befriend(owner, bo);
  const group = await owner.layer.createGroup({ name: 'Crew' });
  await owner.layer.invite(group.id, 'Ada>Bo');
  await net.settle();
  const again = encodeGroupFrame({
    k: 'invite', g: group.id, h: 'Other', p: 'owner-contacts', r: 1, y: newGroupId(), m: [{ i: newGroupId(), d: 'x' }],
  });
  await bo.layer.receive('Bo>Ada', again);
  assert.equal(viewOf(bo, group.id).name, 'Crew');
  assert.ok(bo.events.warning.some((w) => w.code === 'INVITE_DUPLICATE'));
});

test('the number of groups is capped', async () => {
  const net = makeNet();
  const owner = makePeer(net, 'Ada');
  await owner.layer.start();
  for (let i = 0; i < GROUPS_MAX; i++) await owner.layer.createGroup({ name: `g${i}` });
  await assert.rejects(owner.layer.createGroup({ name: 'one more' }), (error) => error.code === 'GROUPS_FULL');
});

test('under owner-contacts a proposal is refused; under member-proposals it reaches the owner', async () => {
  const net = makeNet();
  const closed = await buildGroup(net, ['Ada', 'Bo']);
  await assert.rejects(closed.others[0].layer.propose(closed.groupId, { name: 'Cy', address: 'a' }), (error) => error.code === 'POLICY');
  const forged = encodeGroupFrame({ k: 'propose', g: closed.groupId, m: [{ i: newGroupId(), d: 'Cy', a: 'a' }] });
  await closed.owner.layer.receive('Ada>Bo', forged);
  assert.deepEqual(closed.owner.events.proposal, []);
  assert.ok(closed.owner.events.warning.some((w) => w.code === 'PROPOSAL_REFUSED'));

  const open = await buildGroup(net, ['Ada', 'Bo'], { invitePolicy: 'member-proposals' });
  await open.others[0].layer.propose(open.groupId, { name: 'Cy‮', address: 'cy-address' });
  await net.settle();
  assert.deepEqual(open.owner.events.proposal.map((p) => [p.name, p.address]), [['Cy�', 'cy-address']]);
});

test('the owner can switch the invite policy and members learn it', async () => {
  const net = makeNet();
  const { owner, others: [bo], groupId } = await buildGroup(net, ['Ada', 'Bo']);
  await owner.layer.setInvitePolicy(groupId, 'member-proposals');
  await net.settle();
  assert.equal(viewOf(bo, groupId).invitePolicy, 'member-proposals');
  await assert.rejects(bo.layer.setInvitePolicy(groupId, 'owner-contacts'), (error) => error.code === 'NOT_OWNER');
  await assert.rejects(owner.layer.setInvitePolicy(groupId, 'anyone'), (error) => error.code === 'POLICY_INVALID');
});

test('links go to the owner and are relayed to their target as introductions', async () => {
  const net = makeNet();
  const { owner, others: [bo], groupId } = await buildGroup(net, ['Ada', 'Bo']);
  const cy = makePeer(net, 'Cy');
  await cy.layer.start();
  befriend(owner, cy);
  await owner.layer.invite(groupId, 'Ada>Cy');
  await net.settle();
  const boId = viewOf(cy, groupId).members.find((m) => m.name === 'Bo').id;
  await cy.layer.acceptInvite(groupId, { address: 'addr-Cy', links: { [boId]: 'link-for-bo' } });
  await net.settle();
  const cyId = viewOf(owner, groupId).members.find((m) => m.name === 'Cy').id;
  assert.ok(bo.events.introduce.some((e) => e.memberId === cyId && e.address === 'link-for-bo' && e.initiate === true));
});

test('a link from a non-owner, or for an unknown member, is refused', async () => {
  const net = makeNet();
  const { owner, others: [bo], groupId } = await buildGroup(net, ['Ada', 'Bo']);
  const frame = encodeGroupFrame({ k: 'link', g: groupId, i: newGroupId(), a: 'x' });
  await bo.layer.receive('Bo>Ada', frame);
  await owner.layer.receive('Ada>Bo', frame);
  assert.equal(bo.events.warning.filter((w) => w.code === 'LINK_REFUSED').length, 1);
  assert.equal(owner.events.warning.filter((w) => w.code === 'LINK_REFUSED').length, 1);
});

test('forgetting a contact drops that member; the owner updates the list, and losing the owner ends the group', async () => {
  const net = makeNet();
  const { owner, others: [bo, cy], groupId } = await buildGroup(net, ['Ada', 'Bo', 'Cy']);
  await owner.layer.forgetContact('Ada>Bo');
  await net.settle();
  assert.deepEqual(viewOf(owner, groupId).members.map((m) => m.name).sort(), ['Ada', 'Cy']);
  assert.deepEqual(viewOf(cy, groupId).members.map((m) => m.name).sort(), ['Ada', 'Cy']);
  assert.ok(owner.events.warning.some((w) => w.code === 'MEMBER_DROPPED'));
  await cy.layer.forgetContact('Cy>Ada');
  assert.equal(viewOf(cy, groupId), undefined);
  assert.deepEqual(cy.events.groupEnded.map((e) => e.reason), ['owner-contact-removed']);
  assert.ok(bo);
});

test('state is saved after changes and reloads intact', async () => {
  const net = makeNet();
  const { owner, others: [bo], groupId } = await buildGroup(net, ['Ada', 'Bo']);
  await bo.layer.send(groupId, 'one');
  await net.settle();
  const reloaded = createGroupLayer({ getContacts: () => [], sendToContact: async () => {}, store: owner.store });
  await reloaded.start();
  assert.deepEqual(reloaded.groups(), owner.layer.groups());
  assert.ok(owner.store.saves > 0);
});

test('a group transport survives a save and a reload', async () => {
  const net = makeNet();
  const owner = makePeer(net, 'Ada');
  await owner.layer.start();
  const group = await owner.layer.createGroup({ name: 'Crew', transport: 'simplex' });
  assert.equal(group.transport, 'simplex');
  assert.equal(owner.store.data[0].transport, 'simplex');
  const reloaded = createGroupLayer({ getContacts: () => [], sendToContact: async () => {}, store: owner.store });
  await reloaded.start();
  assert.equal(viewOf({ layer: reloaded }, group.id).transport, 'simplex');
  await assert.rejects(owner.layer.createGroup({ name: 'Bad', transport: 'Tox!' }), (error) => error.code === 'TRANSPORT_INVALID');
});

test('setGroupTransport sets the transport once and refuses a change', async () => {
  const net = makeNet();
  const owner = makePeer(net, 'Ada');
  await owner.layer.start();
  const group = await owner.layer.createGroup({ name: 'Crew' });
  assert.equal('transport' in group, false);
  await assert.rejects(owner.layer.setGroupTransport(group.id, 'TOX'), (error) => error.code === 'TRANSPORT_INVALID');
  await assert.rejects(owner.layer.setGroupTransport(newGroupId(), 'tox'), (error) => error.code === 'NO_SUCH_GROUP');
  const set = await owner.layer.setGroupTransport(group.id, 'tox');
  assert.equal(set.transport, 'tox');
  assert.equal(owner.store.data[0].transport, 'tox');
  assert.equal((await owner.layer.setGroupTransport(group.id, 'tox')).transport, 'tox');
  await assert.rejects(owner.layer.setGroupTransport(group.id, 'simplex'), (error) => error.code === 'TRANSPORT_SET');
  assert.equal(viewOf(owner, group.id).transport, 'tox');
});

test('an invited group gets no transport from the frame and the member can set it', async () => {
  const net = makeNet();
  const ada = makePeer(net, 'Ada');
  const bo = makePeer(net, 'Bo');
  await startAll([ada, bo]);
  befriend(ada, bo);
  const groupId = newGroupId();
  const self = newGroupId();
  const frame = {
    k: 'invite', g: groupId, h: 'Crew', p: 'owner-contacts', r: 1, y: self, m: [{ i: newGroupId(), d: 'Ada' }, { i: self, d: 'Bo' }], transport: 'tox',
  };
  await bo.layer.receive('Bo>Ada', `${GROUP_FRAME_PREFIX}${JSON.stringify(frame)}`);
  const view = viewOf(bo, groupId);
  assert.ok(view);
  assert.equal('transport' in view, false);
  assert.equal((await bo.layer.setGroupTransport(groupId, 'simplex')).transport, 'simplex');
});

test('the most groups the layer allows, each with the longest transport and full members, fit the sealed record', async () => {
  const net = makeNet();
  const owner = makePeer(net, 'Ada');
  await owner.layer.start();
  for (let i = 0; i < GROUPS_MAX; i++) {
    await owner.layer.createGroup({ name: 'g'.repeat(GROUP_NAME_MAX_CHARS), transport: 't'.repeat(GROUP_TRANSPORT_MAX_CHARS) });
  }
  const worst = owner.store.data.map((group) => {
    const members = Array.from({ length: GROUP_MAX_MEMBERS }, () => ({
      id: newGroupId(), name: 'n'.repeat(MEMBER_NAME_MAX_CHARS), address: 'a'.repeat(MEMBER_ADDRESS_MAX_CHARS), status: 'active', contactId: crypto.randomUUID(), introduced: true,
    }));
    const seen = Object.fromEntries(members.map((m) => [m.id, Array.from({ length: GROUP_DEDUPE_WINDOW }, (_, i) => 2_000_000_000 + i)]));
    return { ...group, members, seen, sent: 2_000_000_000, rev: 2_000_000_000, invitedAt: 2_000_000_000_000 };
  });
  assert.equal(worst.length, GROUPS_MAX);
  assert.ok(worst.every((group) => group.transport.length === GROUP_TRANSPORT_MAX_CHARS));
  assert.ok(new TextEncoder().encode(JSON.stringify(worst)).length <= GROUPS_RECORD_BYTES);
  assert.equal(groupsFitRecord(worst), true);
});

test('seen counters survive a reload so a replay after restart is still dropped', async () => {
  const net = makeNet();
  const { owner, others: [bo], groupId } = await buildGroup(net, ['Ada', 'Bo']);
  await bo.layer.send(groupId, 'one');
  await net.settle();
  const reloaded = createGroupLayer({ getContacts: () => [], sendToContact: async () => {}, store: owner.store });
  await reloaded.start();
  const seen = [];
  reloaded.on('groupMessage', (event) => seen.push(event.text));
  await reloaded.receive('Ada>Bo', encodeGroupFrame({ k: 'msg', g: groupId, n: 1, t: 'one' }));
  assert.deepEqual(seen, []);
});

test('a handler that throws is reported as a warning and does not break the queue', async () => {
  const net = makeNet();
  const { owner, others: [bo], groupId } = await buildGroup(net, ['Ada', 'Bo']);
  const original = owner.store.save;
  owner.store.save = async () => { throw new Error('disk full'); };
  await owner.layer.receive('Ada>Bo', encodeGroupFrame({ k: 'msg', g: groupId, n: 5, t: 'x' }));
  owner.store.save = original;
  assert.ok(owner.events.warning.some((w) => w.code === 'FRAME_FAILED'));
  await bo.layer.send(groupId, 'after');
  await net.settle();
  assert.ok(textsOf(owner).includes('after'));
});

test('GroupFrameError carries a code', () => {
  assert.equal(new GroupFrameError('X').code, 'X');
});
