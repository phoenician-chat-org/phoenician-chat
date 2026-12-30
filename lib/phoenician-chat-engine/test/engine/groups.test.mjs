import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { groupErrorText, GROUP_LINK_ADDRESS } from '../../src/engine/engine.js';
import { encodeGroupFrame, GROUP_FRAME_PREFIX } from '../../lib/phoenician-core/js/core/group.js';
import { encodeMessage, decodeMessageWire } from '../../lib/phoenician-core/js/core/message.js';
import { decodeGlyphs } from '../../lib/phoenician-core/js/lib/phoenician.js';
import { toBase64, fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import {
  modesFor, makeUser, restart, connect, settle, pubOf, holdTimers, runSaves,
} from './helpers.mjs';

const WAY = { 'tox-like': 'request', 'simplex-like': 'invitation' };
const memberId = () => randomBytes(16).toString('base64');
const rawFrame = (frame) => `${GROUP_FRAME_PREFIX}${JSON.stringify(frame)}`;
const names = async (user) => (await user.engine.contacts()).map((c) => c.name).sort();
const texts = (user) => user.events.groupMessage.map((e) => e.text);
const contactNamed = async (user, name) => (await user.engine.contacts()).find((c) => c.name === name);
const memberNamed = async (user, name) => (await user.engine.groups())[0].members.find((m) => m.name === name);
const groupWarnings = (user, code) => user.events.warning.filter((w) => w.group && w.code === code);
const pubOfUser = async (user) => pubOf(await user.engine.myAddress());

function crewOf(mode, makeNet) {
  const byAddress = mode === 'tox-like';
  const linkMode = (net) => net.driver.capabilities.groupIntroduction === 'link';

  async function befriend(net, a, b, aName, bName) {
    return connect(net, a, b, WAY[mode], { aName, bName });
  }

  async function trio(t, { invitePolicy } = {}) {
    const net = makeNet();
    const ada = await makeUser(t, net);
    const bo = await makeUser(t, net);
    const cy = await makeUser(t, net);
    const users = [ada, bo, cy];
    const run = () => settle(net, users.map((u) => u.engine));
    await befriend(net, ada, bo, 'Bo', 'Ada');
    await befriend(net, ada, cy, 'Cy', 'Ada');
    const group = await ada.engine.createGroup('Crew', invitePolicy);
    for (const [user, name] of [[bo, 'Bo'], [cy, 'Cy']]) {
      await ada.engine.inviteToGroup(group.id, (await contactNamed(ada, name)).id);
      await run();
      await user.engine.acceptGroupInvite(group.id);
      await run();
    }
    return {
      net, ada, bo, cy, users, run, groupId: group.id,
    };
  }

  async function joinFourth(t, crew) {
    const dee = await makeUser(t, crew.net);
    await befriend(crew.net, crew.ada, dee, 'Dee', 'Ada');
    crew.users.push(dee);
    await crew.ada.engine.inviteToGroup(crew.groupId, (await contactNamed(crew.ada, 'Dee')).id);
    await crew.run();
    return dee;
  }

  return {
    byAddress, linkMode, befriend, trio, joinFourth,
  };
}

for (const [mode, makeNet] of modesFor('groupIntroduction', 'address')) {
  const {
    byAddress, linkMode, befriend, trio, joinFourth,
  } = crewOf(mode, makeNet);

  test(`${mode}: members are introduced to each other without any action and the group works end to end`, async (t) => {
    const {
      net, ada, bo, cy, run, groupId,
    } = await trio(t);
    assert.equal(linkMode(net), !byAddress);
    assert.deepEqual(await names(bo), ['Ada', 'Cy']);
    assert.deepEqual(await names(cy), ['Ada', 'Bo']);
    assert.deepEqual((await bo.engine.contacts()).map((c) => [c.name, c.handshake, c.introduced]).sort(), [
      ['Ada', 'complete', false], ['Cy', 'complete', true],
    ]);
    const [view] = await cy.engine.groups();
    assert.equal(view.members.length, 3);
    assert.ok(view.members.every((m) => m.paired));

    const result = await bo.engine.sendGroup(groupId, 'hello everyone');
    await run();
    assert.deepEqual([result.sent, result.failed, result.unreachable], [2, 0, 0]);
    assert.deepEqual(texts(ada), ['hello everyone']);
    assert.deepEqual(texts(cy), ['hello everyone']);
    assert.equal(cy.events.groupMessage[0].name, 'Bo');
    assert.equal(cy.events.groupMessage[0].introduced, true);
    assert.equal(ada.events.groupMessage[0].introduced, false);
    assert.deepEqual(texts(bo), []);
    for (const user of [ada, bo, cy]) assert.deepEqual(user.events.message, []);
  });

  test(`${mode}: a member view carries the driver's fields and the delivery mode's reachability`, async (t) => {
    const { ada, cy } = await trio(t);
    const [view] = await cy.engine.groups();
    const self = view.members.find((m) => m.self);
    const owner = view.members.find((m) => m.owner);
    const other = view.members.find((m) => !m.self && !m.owner);
    assert.equal(self.fakeRef, null);
    assert.equal(owner.fakeRef, await pubOfUser(ada));
    assert.equal(other.fakeRef, (await contactNamed(cy, 'Bo')).fakeRef);
    const reach = byAddress ? 'online' : 'ready';
    assert.ok(view.members.every((m) => typeof m[reach] === 'boolean'));
    assert.equal(owner[reach], true);
    assert.equal(self[reach], false);
    assert.equal(view.isOwner, false);
    assert.equal((await ada.engine.groups())[0].isOwner, true);
  });

  test(`${mode}: under owner-contacts a proposal is refused; under member-proposals the owner sees it`, async (t) => {
    const refused = await trio(t);
    const someone = byAddress ? { name: 'Dee', address: 'fake:'.padEnd(37, 'a') } : { name: 'Dee', link: 'fake-invite:'.padEnd(44, 'a') };
    await assert.rejects(refused.bo.engine.proposeToGroup(refused.groupId, someone), /does not take proposals/);
    const open = await trio(t, { invitePolicy: 'member-proposals' });
    await open.bo.engine.proposeToGroup(open.groupId, someone);
    await open.run();
    assert.deepEqual(open.ada.events.groupProposal.map((p) => [p.name, p.fromName, p.address]), [
      ['Dee', 'Bo', someone.address ?? someone.link],
    ]);
  });

  test(`${mode}: a proposal names a contact by their shareable address where introductions go by address`, async (t) => {
    const {
      ada, bo, run, groupId,
    } = await trio(t, { invitePolicy: 'member-proposals' });
    holdTimers(t);
    const cyForBo = await contactNamed(bo, 'Cy');
    if (!byAddress) {
      await assert.rejects(bo.engine.proposeToGroup(groupId, { contactId: cyForBo.id }), /Give a link/);
      await assert.rejects(bo.engine.proposeToGroup(groupId, { name: 'Dee', link: 'not a link' }), /not a link/);
      return;
    }
    await bo.engine.proposeToGroup(groupId, { contactId: cyForBo.id });
    await run();
    assert.equal(ada.events.groupProposal.length, 1);
    assert.equal(ada.events.groupProposal[0].fromName, 'Bo');
    assert.equal(ada.events.groupProposal[0].name, 'Cy');
    assert.equal(ada.events.groupProposal[0].address, (await bo.session.store.getContact(cyForBo.id)).fakeAddress);
    await assert.rejects(bo.engine.proposeToGroup(groupId, { name: 'Dee', address: 'not an id' }), /not an address/);
    const adaForBo = await contactNamed(bo, 'Ada');
    await bo.session.store.updateContact(adaForBo.id, { fakeAddress: null });
    await assert.rejects(bo.engine.proposeToGroup(groupId, { contactId: adaForBo.id }), /Give their address/);
  });

  test(`${mode}: groups survive a restart and every member stays paired`, async (t) => {
    const {
      net, ada, bo, cy, groupId,
    } = await trio(t);
    const again = await restart(t, net, bo);
    await settle(net, [ada.engine, cy.engine, again.engine]);
    const [view] = await again.engine.groups();
    assert.equal(view.id, groupId);
    assert.ok(view.members.every((m) => m.paired));
    await again.engine.sendGroup(groupId, 'back');
    await settle(net, [ada.engine, cy.engine, again.engine]);
    assert.deepEqual(texts(ada), ['back']);
    assert.deepEqual(texts(cy), ['back']);
  });

  test(`${mode}: the normal unlock keeps groups and the duress unlock finds none`, async (t) => {
    const net = makeNet();
    const ada = await makeUser(t, net);
    await ada.engine.createGroup('Crew');
    const normal = await restart(t, net, ada);
    assert.equal(normal.outcome, 'normal');
    assert.equal((await normal.engine.groups()).length, 1);
    const duress = await restart(t, net, normal, normal.duressPin);
    assert.equal(duress.outcome, 'duress');
    assert.deepEqual(await duress.engine.groups(), []);
  });

  test(`${mode}: a fourth member is introduced to each member and each pairing is bound to the right member`, async (t) => {
    const crew = await trio(t);
    const dee = await joinFourth(t, crew);
    await dee.engine.acceptGroupInvite(crew.groupId);
    await crew.run();
    assert.deepEqual(await names(dee), ['Ada', 'Bo', 'Cy']);
    await crew.bo.engine.sendGroup(crew.groupId, 'from bo');
    await crew.cy.engine.sendGroup(crew.groupId, 'from cy');
    await crew.run();
    assert.deepEqual(dee.events.groupMessage.map((e) => [e.name, e.text]).sort(), [['Bo', 'from bo'], ['Cy', 'from cy']]);
    for (const name of ['Bo', 'Cy']) {
      assert.equal((await memberNamed(dee, name)).id, (await memberNamed(crew.ada, name)).id);
    }
  });

  test(`${mode}: a member who is away gets the group message when they come back`, async (t) => {
    const {
      net, bo, cy, run, groupId,
    } = await trio(t);
    net.setOnline(await pubOfUser(cy), false);
    await run();
    const result = await bo.engine.sendGroup(groupId, 'while away');
    await run();
    assert.equal(result.sent, 2);
    assert.deepEqual(texts(cy), []);
    net.setOnline(await pubOfUser(cy), true);
    await run();
    assert.deepEqual(texts(cy), ['while away']);
  });

  test(`${mode}: hostile: a membership change from a member who is not the owner is refused`, async (t) => {
    const {
      ada, bo, cy, run, groupId,
    } = await trio(t);
    const before = (await cy.engine.groups())[0];
    const forged = {
      k: 'members', g: groupId, r: before.rev + 5, p: 'member-proposals',
      m: [{ i: (await memberNamed(cy, 'Ada')).id, d: 'Ada' }, { i: (await memberNamed(cy, 'Bo')).id, d: 'Bo' }, { i: memberId(), d: 'Mallory', a: 'fake:'.padEnd(37, 'b') }],
    };
    await bo.engine.send((await contactNamed(bo, 'Cy')).id, encodeGroupFrame(forged));
    await bo.engine.send((await contactNamed(bo, 'Ada')).id, encodeGroupFrame(forged));
    await run();
    assert.ok(groupWarnings(cy, 'NOT_OWNER').length >= 1);
    assert.deepEqual(cy.events.groupEnded, []);
    const after = (await cy.engine.groups())[0];
    assert.deepEqual([after.rev, after.invitePolicy, after.members.map((m) => m.id)], [before.rev, before.invitePolicy, before.members.map((m) => m.id)]);
    assert.equal((await ada.engine.groups())[0].members.length, 3);
    assert.deepEqual(await names(cy), ['Ada', 'Bo']);
  });

  test(`${mode}: hostile: a contact outside the group cannot post, re-invite or take over the group`, async (t) => {
    const crew = await trio(t);
    const { net, bo, groupId } = crew;
    const dee = await makeUser(t, net);
    await befriend(net, dee, bo, 'Bo', 'Dee');
    const boForDee = await contactNamed(dee, 'Bo');
    const run = () => settle(net, [...crew.users, dee].map((u) => u.engine));
    await dee.engine.send(boForDee.id, encodeGroupFrame({
      k: 'msg', g: groupId, n: 1, t: 'let me in',
    }));
    const deeId = memberId();
    const boId = (await memberNamed(bo, 'Bo')).id;
    await dee.engine.send(boForDee.id, encodeGroupFrame({
      k: 'invite', g: groupId, h: 'Crew', p: 'owner-contacts', r: 99, y: boId, m: [{ i: deeId, d: 'Dee' }, { i: boId, d: 'Bo' }],
    }));
    await dee.engine.send(boForDee.id, encodeGroupFrame({ k: 'leave', g: groupId }));
    await run();
    assert.deepEqual(texts(bo), []);
    assert.ok(groupWarnings(bo, 'UNKNOWN_SENDER').length >= 2);
    assert.equal(groupWarnings(bo, 'INVITE_DUPLICATE').length, 1);
    const [view] = await bo.engine.groups();
    assert.equal(view.members.find((m) => m.owner).name, 'Ada');
    assert.equal(view.members.length, 3);
    assert.deepEqual(bo.events.groupEnded, []);
    assert.deepEqual(bo.events.message, []);
  });

  test(`${mode}: hostile: a fresh invitation only waits for the user and introduces nobody`, async (t) => {
    const net = makeNet();
    const bo = await makeUser(t, net);
    const dee = await makeUser(t, net);
    const eve = await makeUser(t, net);
    await befriend(net, dee, bo, 'Bo', 'Dee');
    const wireBefore = net.wire.length;
    const boId = memberId();
    await dee.engine.send((await contactNamed(dee, 'Bo')).id, encodeGroupFrame({
      k: 'invite',
      g: memberId(),
      h: 'Trap',
      p: 'owner-contacts',
      r: 1,
      y: boId,
      m: [{ i: memberId(), d: 'Dee' }, { i: memberId(), d: 'Eve', a: await eve.engine.myAddress() }, { i: boId, d: 'Bo' }],
    }));
    await settle(net, [bo.engine, dee.engine, eve.engine]);
    const [view] = await bo.engine.groups();
    assert.equal(view.invitation, true);
    assert.equal(view.members.find((m) => m.name === 'Eve').paired, false);
    assert.deepEqual(await names(bo), ['Dee']);
    const eveId = await pubOfUser(eve);
    assert.deepEqual(net.wire.slice(wireBefore).filter((w) => w.to === eveId), []);
    assert.deepEqual(eve.engine.pendingRequests(), []);
  });

  test(`${mode}: hostile: an invitation for a group larger than eight members is dropped`, async (t) => {
    const net = makeNet();
    const bo = await makeUser(t, net);
    const dee = await makeUser(t, net);
    await befriend(net, dee, bo, 'Bo', 'Dee');
    const boId = memberId();
    const members = [{ i: memberId(), d: 'Dee' }, ...Array.from({ length: 7 }, (_, k) => ({ i: memberId(), d: `M${k}` })), { i: boId, d: 'Bo' }];
    await dee.engine.send((await contactNamed(dee, 'Bo')).id, rawFrame({
      k: 'invite', g: memberId(), h: 'Big', p: 'owner-contacts', r: 1, y: boId, m: members,
    }));
    await settle(net, [bo.engine, dee.engine]);
    assert.deepEqual(await bo.engine.groups(), []);
    assert.equal(groupWarnings(bo, 'FRAME_INVALID').length, 1);
    assert.deepEqual(bo.events.message, []);
  });

  test(`${mode}: hostile: a replayed invitation does not come back after it was declined`, async (t) => {
    const crew = await trio(t);
    const { net, ada } = crew;
    const dee = await makeUser(t, net);
    await befriend(net, ada, dee, 'Dee', 'Ada');
    crew.users.push(dee);
    const deePub = await pubOfUser(dee);
    const adaPub = await pubOfUser(ada);
    const start = net.wire.length;
    await ada.engine.inviteToGroup(crew.groupId, (await contactNamed(ada, 'Dee')).id);
    await crew.run();
    const invite = net.wire.slice(start).filter((w) => w.kind === 'text' && w.from === adaPub && w.to === deePub);
    assert.ok(invite.length >= 1);
    await dee.engine.declineGroupInvite(crew.groupId);
    await crew.run();
    for (const piece of invite) net.inject(adaPub, deePub, piece.text);
    await crew.run();
    assert.deepEqual(await dee.engine.groups(), []);
    assert.equal(dee.events.group.filter((e) => e.invitation).length, 1);
    if (!byAddress) assert.equal(groupWarnings(dee, 'REPLAY').length, 1);
  });

  test(`${mode}: hostile: a member address from another network is never used`, async (t) => {
    const crew = await trio(t);
    const dee = await joinFourth(t, crew);
    const adaForDee = await contactNamed(dee, 'Ada');
    const foreign = byAddress ? `fake-invite:${'c'.repeat(32)}` : `fake:${'c'.repeat(32)}`;
    await dee.engine.send(adaForDee.id, encodeGroupFrame({ k: 'accept', g: crew.groupId, a: byAddress ? foreign : GROUP_LINK_ADDRESS }));
    await crew.run();
    await dee.engine.send(adaForDee.id, encodeGroupFrame({
      k: 'link', g: crew.groupId, i: (await memberNamed(crew.ada, 'Bo')).id, a: foreign,
    }));
    await crew.run();
    assert.equal((await crew.bo.engine.groups())[0].members.length, 4);
    assert.deepEqual(await names(crew.bo), ['Ada', 'Cy']);
    assert.deepEqual(await names(crew.cy), ['Ada', 'Bo']);
    if (byAddress) assert.ok(groupWarnings(crew.bo, 'BAD_GROUP_ADDRESS').length >= 1);
    else assert.ok(groupWarnings(crew.bo, 'LINK_FAILED').length >= 1);
  });

  test(`${mode}: hostile: a link not relayed by the owner is refused`, async (t) => {
    const {
      net, ada, bo, cy, run, groupId,
    } = await trio(t);
    const dee = await makeUser(t, net);
    const { link: deeLink } = await dee.engine.createInvitation('Stranger');
    await bo.engine.send((await contactNamed(bo, 'Cy')).id, encodeGroupFrame({
      k: 'link', g: groupId, i: (await memberNamed(cy, 'Ada')).id, a: deeLink,
    }));
    await run();
    assert.ok(groupWarnings(cy, 'LINK_REFUSED').length >= 1);
    assert.deepEqual(await names(cy), ['Ada', 'Bo']);

    await ada.engine.send((await contactNamed(ada, 'Bo')).id, encodeGroupFrame({
      k: 'link', g: groupId, i: (await memberNamed(bo, 'Cy')).id, a: deeLink,
    }));
    await settle(net, [ada.engine, bo.engine, cy.engine, dee.engine]);
    assert.deepEqual(await names(bo), ['Ada', 'Cy']);
    assert.deepEqual(dee.events.connected, []);
  });
}

test('acceptance in link mode sends the constant link address the SimpleX app sends', () => {
  assert.equal(GROUP_LINK_ADDRESS, 'simplex-one-time-links');
});

test('group errors are worded for people', () => {
  assert.match(groupErrorText({ code: 'GROUP_FULL' }), /at most 8/);
  assert.equal(groupErrorText({ code: 'ODD', message: 'raw' }), 'raw');
  assert.equal(groupErrorText(undefined), 'Group action failed.');
});

for (const [mode, makeNet] of modesFor()) {
  const { befriend, trio, joinFourth } = crewOf(mode, makeNet);

  test(`${mode}: group frames never show up as plain messages, in a contact's history or as sealed text`, async (t) => {
    const {
      ada, bo, run, groupId,
    } = await trio(t);
    await bo.engine.sendGroup(groupId, 'in the group');
    await run();
    assert.deepEqual(ada.events.message, []);
    const adaForBo = await contactNamed(bo, 'Ada');
    const boForAda = await contactNamed(ada, 'Bo');
    assert.deepEqual(await bo.engine.history(adaForBo.id), []);
    assert.deepEqual(await ada.engine.history(boForAda.id), []);
    const [line] = await ada.engine.groupHistory(groupId);
    await bo.engine.send(adaForBo.id, 'private');
    await run();
    assert.deepEqual(ada.events.message.map((m) => m.text), ['private']);
  });

  test(`${mode}: group history keeps both directions and reopens them`, async (t) => {
    const {
      ada, bo, run, groupId,
    } = await trio(t);
    await bo.engine.sendGroup(groupId, 'one');
    await run();
    await ada.engine.sendGroup(groupId, 'two');
    await run();
    const lines = await ada.engine.groupHistory(groupId);
    assert.deepEqual(lines.map((l) => [l.kind, l.text, l.from]), [['in', 'one', 'Bo'], ['out', 'two', null]]);
    assert.equal(lines[0].id, ada.events.groupMessage[0].historyId);
    assert.deepEqual((await bo.engine.groupHistory(groupId)).map((l) => [l.kind, l.text]), [['out', 'one'], ['in', 'two']]);
  });

  test(`${mode}: group history written by the glyph build reopens`, async (t) => {
    const {
      net, ada, bo, run, groupId,
    } = await trio(t);
    holdTimers(t);
    await bo.engine.sendGroup(groupId, 'one');
    await run();
    await runSaves(t, ada);
    const kept = ada.session.history.messages.find((m) => m.g === groupId && m.d === 'in');
    const adaForBo = await bo.session.store.getContact((await contactNamed(bo, 'Ada')).id);
    const boForAda = await ada.session.store.getContact(kept.c);
    const { plaintext } = await decodeMessageWire({ contact: boForAda, wire: fromBase64(kept.w), ring: ada.session.ring.get() });
    const frame = { ...JSON.parse(plaintext.slice(GROUP_FRAME_PREFIX.length)), t: 'kept by the glyph build' };
    const { glyphs } = await encodeMessage({ contact: adaForBo, message: encodeGroupFrame(frame), ring: bo.session.ring.get() });
    const old = { ...kept, w: toBase64(decodeGlyphs(glyphs)), id: kept.id + 1000 };
    await ada.session.saveHistory({ ...ada.session.history, messages: [...ada.session.history.messages, old] });
    t.mock.timers.reset();
    const again = await restart(t, net, ada);
    assert.deepEqual((await again.engine.groupHistory(groupId)).map((l) => [l.kind, l.text]), [['in', 'one'], ['in', 'kept by the glyph build']]);
  });

  test(`${mode}: deleting one group message forgets it on this device only and keeps the rest across a restart`, async (t) => {
    const {
      net, ada, bo, cy, run, groupId,
    } = await trio(t);
    await bo.engine.sendGroup(groupId, 'one');
    await run();
    await ada.engine.sendGroup(groupId, 'two');
    await run();
    const [first] = await ada.engine.groupHistory(groupId);
    await ada.engine.deleteGroupMessage(groupId, first.id);
    assert.deepEqual((await ada.engine.groupHistory(groupId)).map((l) => l.text), ['two']);
    assert.deepEqual((await bo.engine.groupHistory(groupId)).map((l) => l.text), ['one', 'two']);
    const again = await restart(t, net, ada);
    await settle(net, [again.engine, bo.engine, cy.engine]);
    assert.deepEqual((await again.engine.groupHistory(groupId)).map((l) => l.text), ['two']);
  });

  test(`${mode}: deleteGroupMessage refuses a contact's message, another group's id and an unknown id, saving nothing`, async (t) => {
    const {
      ada, bo, run, groupId,
    } = await trio(t);
    holdTimers(t);
    await bo.engine.sendGroup(groupId, 'in the group');
    const boForAda = await contactNamed(ada, 'Bo');
    await ada.engine.send(boForAda.id, 'private');
    await run();
    const [groupLine] = await ada.engine.groupHistory(groupId);
    const [privateLine] = await ada.engine.history(boForAda.id);
    const other = await ada.engine.createGroup('Other');
    await runSaves(t, ada);
    let saves = 0;
    const save = ada.session.saveHistory;
    ada.session.saveHistory = (...args) => {
      saves += 1;
      return save(...args);
    };
    await assert.rejects(ada.engine.deleteGroupMessage(groupId, privateLine.id), { message: 'No such message.' });
    await assert.rejects(ada.engine.deleteGroupMessage(other.id, groupLine.id), { message: 'No such message.' });
    await assert.rejects(ada.engine.deleteGroupMessage(groupId, groupLine.id + 1000), { message: 'No such message.' });
    await assert.rejects(ada.engine.deleteGroupMessage('no-such-group', groupLine.id), /No such group/);
    await assert.rejects(ada.engine.deleteMessage(boForAda.id, groupLine.id), { message: 'No such message.' });
    await runSaves(t, ada);
    assert.equal(saves, 0);
    assert.equal((await ada.engine.groupHistory(groupId)).length, 1);
    assert.equal((await ada.engine.history(boForAda.id)).length, 1);
  });

  test(`${mode}: receipts come back per member`, async (t) => {
    const { ada, run, groupId } = await trio(t);
    const { n } = await ada.engine.sendGroup(groupId, 'ping');
    await run();
    const receipts = ada.events.groupReceipt.filter((r) => r.groupId === groupId);
    assert.equal(receipts.length, 2);
    assert.equal(new Set(receipts.map((r) => r.memberId)).size, 2);
    assert.ok(receipts.every((r) => r.n === n));
  });

  test(`${mode}: a request from someone outside the group is not accepted on its own`, async (t) => {
    const { net, bo, run } = await trio(t);
    const dee = await makeUser(t, net);
    await dee.engine.addFriend(await bo.engine.myAddress(), 'Bo');
    await settle(net, [bo.engine, dee.engine]);
    await run();
    assert.equal(bo.engine.pendingRequests().length, 1);
    assert.deepEqual(await names(bo), ['Ada', 'Cy']);
  });

  test(`${mode}: the owner removes a member: they leave the group and get nothing further`, async (t) => {
    const {
      ada, bo, cy, run, groupId,
    } = await trio(t);
    await ada.engine.removeFromGroup(groupId, (await memberNamed(ada, 'Bo')).id);
    await run();
    assert.deepEqual(bo.events.groupEnded.map((e) => e.reason), ['removed']);
    assert.deepEqual(await bo.engine.groups(), []);
    assert.equal((await cy.engine.groups())[0].members.length, 2);
    await ada.engine.sendGroup(groupId, 'after');
    await run();
    assert.deepEqual(texts(cy), ['after']);
    assert.deepEqual(texts(bo), []);
    await assert.rejects(bo.engine.groupHistory(groupId), /No such group/);
  });

  test(`${mode}: the owner leaving ends the group for everyone, forgets its messages and keeps the 1:1 contacts`, async (t) => {
    const {
      ada, bo, cy, run, groupId,
    } = await trio(t);
    await bo.engine.sendGroup(groupId, 'one');
    await run();
    assert.equal((await cy.engine.groupHistory(groupId)).length, 1);
    await ada.engine.leaveGroup(groupId);
    await run();
    for (const user of [bo, cy]) {
      assert.deepEqual(user.events.groupEnded.map((e) => e.reason), ['owner-left']);
      assert.deepEqual(await user.engine.groups(), []);
      await assert.rejects(user.engine.groupHistory(groupId), /No such group/);
    }
    assert.deepEqual(await names(bo), ['Ada', 'Cy']);
  });

  test(`${mode}: deleting a contact drops that member from the group`, async (t) => {
    const { ada, run } = await trio(t);
    await ada.engine.removeContact((await contactNamed(ada, 'Bo')).id);
    await run();
    const { members } = (await ada.engine.groups())[0];
    assert.equal(members.length, 2);
    assert.ok(!members.some((m) => m.name === 'Bo'));
    assert.ok(groupWarnings(ada, 'MEMBER_DROPPED').length >= 1);
  });

  test(`${mode}: group errors are worded for people, not codes`, async (t) => {
    const { ada, bo, groupId } = await trio(t);
    await assert.rejects(ada.engine.createGroup('', undefined), /1 to 48 characters/);
    await assert.rejects(ada.engine.sendGroup('nope', 'x'), /No such group/);
    await assert.rejects(ada.engine.sendGroup(groupId, ''), /Nothing to send/);
    await assert.rejects(ada.engine.inviteToGroup('missing', 'x'), /No such group/);
    await assert.rejects(ada.engine.removeFromGroup(groupId, 'missing'), /not in the group/);
    await assert.rejects(ada.engine.leaveGroup('missing'), /No such group/);
    await assert.rejects(bo.engine.acceptGroupInvite(groupId), /no invitation to answer/);
    await assert.rejects(bo.engine.setGroupInvitePolicy(groupId, 'member-proposals'), /Only the group owner/);
    await assert.rejects(ada.engine.setGroupInvitePolicy(groupId, 'anyone'), /owner-contacts or member-proposals/);
  });

  test(`${mode}: a group made before groups carried a network still shows, sends and invites; an empty one takes its first invitee's`, async (t) => {
    const crew = await trio(t);
    const { net, bo, cy } = crew;
    const empty = await crew.ada.engine.createGroup('Later');
    assert.equal(empty.transport, net.driver.id);
    await crew.ada.engine.idle();
    await crew.ada.session.saveGroups(crew.ada.session.groups.map(({ transport, ...group }) => group));
    const ada = await restart(t, net, crew.ada);
    crew.ada = ada;
    crew.users[0] = ada;
    const run = () => settle(net, crew.users.map((u) => u.engine));
    await run();
    assert.ok(ada.session.groups.every((g) => g.transport === undefined));
    const views = await ada.engine.groups();
    assert.deepEqual(views.map((g) => [g.name, g.transport]), [['Crew', net.driver.id], ['Later', null]]);

    await ada.engine.sendGroup(crew.groupId, 'still here');
    await run();
    assert.deepEqual(texts(bo), ['still here']);
    assert.deepEqual(texts(cy), ['still here']);

    await ada.engine.inviteToGroup(empty.id, (await contactNamed(ada, 'Bo')).id);
    await run();
    assert.equal(ada.session.groups.find((g) => g.id === empty.id).transport, net.driver.id);
    assert.equal(ada.session.groups.find((g) => g.id === crew.groupId).transport, undefined);
    const dee = await joinFourth(t, crew);
    await dee.engine.acceptGroupInvite(crew.groupId);
    await crew.run();
    assert.equal((await dee.engine.groups()).find((g) => g.id === crew.groupId).transport, net.driver.id);
  });

  test(`${mode}: an invitation can be declined, creates no contacts, and the owner forgets the pending member`, async (t) => {
    const crew = await trio(t);
    const dee = await joinFourth(t, crew);
    assert.equal(dee.events.group.at(-1).invitation, true);
    assert.equal((await dee.engine.groups())[0].invitation, true);
    await dee.engine.declineGroupInvite(crew.groupId);
    await crew.run();
    assert.deepEqual(await dee.engine.groups(), []);
    assert.deepEqual(await names(dee), ['Ada']);
    assert.ok(!(await crew.ada.engine.groups())[0].members.some((m) => m.name === 'Dee'));
    await assert.rejects(dee.engine.acceptGroupInvite(crew.groupId), /No such group/);
  });

  test(`${mode}: the owner can switch the invite policy and a member sees it`, async (t) => {
    const {
      ada, bo, run, groupId,
    } = await trio(t);
    await ada.engine.setGroupInvitePolicy(groupId, 'member-proposals');
    await run();
    assert.equal((await bo.engine.groups())[0].invitePolicy, 'member-proposals');
  });

  test(`${mode}: the engine's groupInvitePolicy is the default for a new group`, async (t) => {
    const { ada } = await trio(t);
    assert.equal((await ada.engine.createGroup('Default')).invitePolicy, 'owner-contacts');
    assert.equal((await ada.engine.createGroup('Open', 'member-proposals')).invitePolicy, 'member-proposals');
  });

  test(`${mode}: a key change in one pairwise contact still waits for the user`, async (t) => {
    const {
      ada, bo, cy, run, groupId,
    } = await trio(t);
    await bo.engine.rotateKey((await contactNamed(bo, 'Cy')).id);
    await run();
    const boForCy = await contactNamed(cy, 'Bo');
    assert.equal(boForCy.keyChangePending, true);
    assert.equal(boForCy.introduced, true);
    const result = await cy.engine.sendGroup(groupId, 'still here');
    await run();
    assert.deepEqual([result.sent, result.failed], [1, 1]);
    assert.deepEqual(texts(ada), ['still here']);
    assert.equal((await contactNamed(cy, 'Bo')).keyChangePending, true);
  });

  test(`${mode}: peer-controlled group and member names are shown as one safe line`, async (t) => {
    const net = makeNet();
    const bo = await makeUser(t, net);
    const dee = await makeUser(t, net);
    await befriend(net, dee, bo, 'Bo', 'Dee');
    const boId = memberId();
    await dee.engine.send((await contactNamed(dee, 'Bo')).id, encodeGroupFrame({
      k: 'invite', g: memberId(), h: 'Crew‮\u001b[2J', p: 'owner-contacts', r: 1, y: boId,
      m: [{ i: memberId(), d: 'Dee' }, { i: memberId(), d: 'Eve\nline‮' }, { i: boId, d: 'Bo' }],
    }));
    await settle(net, [bo.engine, dee.engine]);
    const [view] = await bo.engine.groups();
    for (const text of [view.name, ...view.members.map((m) => m.name)]) {
      assert.doesNotMatch(text, /[\u0000-\u001f‮]/);
    }
  });
}
