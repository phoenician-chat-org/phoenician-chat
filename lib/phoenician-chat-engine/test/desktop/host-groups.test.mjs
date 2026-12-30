import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import {
  MODES, modesFor, makeHost, quiet, befriend,
} from './helpers.mjs';

async function user(t, net, pin, options) {
  const h = await makeHost(t, net, options);
  await h.value('profile:create', { pin, confirm: pin });
  return h;
}

async function duo(t, makeNet, { invitePolicy } = {}) {
  const net = makeNet();
  const ada = await user(t, net, 'ada-pin-12');
  const bo = await user(t, net, 'bo-pin-123');
  const { aId: boId } = await befriend(net, ada, bo, 'request', { aName: 'Bo', bName: 'Ada' });
  const group = await ada.value('group:create', { name: 'Crew', invitePolicy });
  await ada.value('group:invite', { groupId: group.id, contactId: boId });
  await quiet(net, ada, bo);
  return {
    net, ada, bo, boId, groupId: group.id,
  };
}

for (const [mode, makeNet] of modesFor('groupIntroduction')) {
  const linkMode = makeNet().driver.capabilities.groupIntroduction === 'link';

  test(`${mode}: the overview carries the groups, an invitation arrives as an event, and both sides can talk`, async (t) => {
    const {
      net, ada, bo, groupId,
    } = await duo(t, makeNet);
    const invited = bo.events.find((e) => e.type === 'group' && e.invitation);
    assert.equal(invited.group.name, 'Crew');
    assert.equal((await bo.value('chat:overview')).groups[0].invitation, true);
    await bo.value('group:accept', { groupId });
    await quiet(net, ada, bo);
    const sent = await bo.value('group:send', { groupId, text: 'hello group' });
    assert.equal(sent.sent, 1);
    await quiet(net, ada, bo);
    const got = ada.events.find((e) => e.type === 'groupMessage');
    assert.deepEqual([got.groupId, got.text, got.name, got.introduced], [groupId, 'hello group', 'Bo', false]);
    assert.equal(typeof got.historyId, 'number');
    assert.ok(bo.events.some((e) => e.type === 'groupReceipt' && e.groupId === groupId));
    const kept = await ada.value('group:history', { groupId });
    assert.deepEqual(kept.map((l) => [l.kind, l.text, l.from]), [['in', 'hello group', 'Bo']]);
    const mine = await bo.value('group:history', { groupId });
    assert.deepEqual(mine.map((l) => [l.kind, l.text, l.status]), [['out', 'hello group', 'sent']]);
  });

  test(`${mode}: declining, removing, leaving and policy changes work through the host`, async (t) => {
    const first = await duo(t, makeNet);
    await first.bo.value('group:decline', { groupId: first.groupId });
    await quiet(first.net, first.ada, first.bo);
    assert.deepEqual((await first.bo.value('chat:overview')).groups, []);

    const {
      net, ada, bo, groupId,
    } = await duo(t, makeNet, { invitePolicy: 'member-proposals' });
    await bo.value('group:accept', { groupId });
    await quiet(net, ada, bo);
    const changed = await ada.value('group:policy', { groupId, invitePolicy: 'owner-contacts' });
    assert.equal(changed.invitePolicy, 'owner-contacts');
    const boMember = changed.members.find((m) => m.name === 'Bo');
    await ada.value('group:remove', { groupId, memberId: boMember.id });
    await quiet(net, ada, bo);
    assert.ok(bo.events.some((e) => e.type === 'groupEnded' && e.groupId === groupId && e.reason === 'removed'));
    assert.equal(await ada.value('group:leave', { groupId }), true);
  });

  test(`${mode}: a proposal reaches the owner as an event, with an address or a link as the driver introduces`, async (t) => {
    const {
      net, ada, bo, groupId,
    } = await duo(t, makeNet, { invitePolicy: 'member-proposals' });
    await bo.value('group:accept', { groupId });
    await quiet(net, ada, bo);
    const dee = await user(t, net, 'dee-pin-123');
    const proposed = linkMode
      ? { link: (await dee.value('chat:invite', { name: 'Stranger' })).link }
      : { address: await dee.value('chat:address') };
    assert.equal(await bo.value('group:propose', { groupId, name: 'Dee', ...proposed }), true);
    await quiet(net, ada, bo);
    const proposal = ada.events.find((e) => e.type === 'groupProposal');
    assert.deepEqual([proposal.fromName, proposal.name, proposal.address], ['Bo', 'Dee', proposed.link ?? proposed.address]);
  });

  test(`${mode}: every group channel refuses malformed input before the engine sees it`, async (t) => {
    const { ada, groupId } = await duo(t, makeNet);
    assert.match(await ada.failure('group:send', { groupId: 'x', text: 'hi' }), /invalid group id/);
    assert.match(await ada.failure('group:send', { groupId, text: '' }), /invalid message/);
    assert.match(await ada.failure('group:create', { name: 5 }), /invalid group name/);
    assert.match(await ada.failure('group:create', { name: 'x', invitePolicy: 'anyone' }), /invalid invite policy/);
    assert.match(await ada.failure('group:invite', { groupId, contactId: '../x' }), /invalid contact id/);
    assert.match(await ada.failure('group:remove', { groupId, memberId: 'x' }), /invalid group id/);
    assert.match(await ada.failure('group:policy', { groupId, invitePolicy: 7 }), /invalid invite policy/);
    assert.match(await ada.failure('group:propose', { groupId, name: 'Z' }), linkMode ? /invalid link/ : /invalid address/);
    if (linkMode) assert.match(await ada.failure('group:propose', { groupId, name: 'Z', link: 'x'.repeat(5000) }), /invalid link/);
    assert.match(await ada.failure('group:propose', { groupId, contactId: '../x' }), /invalid contact id/);
    assert.match(await ada.failure('group:history', null), /invalid group id/);
    assert.match(await ada.failure('group:accept', null), /invalid group id/);
  });

  test(`${mode}: group channels need an unlocked profile`, async (t) => {
    const h = await makeHost(t, makeNet());
    assert.deepEqual(await h.call('group:create', { name: 'x' }), { ok: false, error: 'locked' });
  });

  test(`${mode}: peer text in group events is made safe before it crosses`, async (t) => {
    const {
      net, ada, bo, groupId,
    } = await duo(t, makeNet);
    await bo.value('group:accept', { groupId });
    await quiet(net, ada, bo);
    await bo.value('group:send', { groupId, text: 'a‮b\u001b[2J' });
    await quiet(net, ada, bo);
    assert.equal(ada.events.find((e) => e.type === 'groupMessage').text, 'a�b�[2J');
    for (const line of await ada.value('group:history', { groupId })) assert.doesNotMatch(line.text, /[\u001b‮]/);
  });

  test(`${mode}: a host built with a default invite policy uses it for new groups`, async (t) => {
    const h = await user(t, makeNet(), 'ada-pin-12', { groupInvitePolicy: 'member-proposals' });
    assert.equal((await h.value('group:create', { name: 'Crew' })).invitePolicy, 'member-proposals');
    assert.equal((await h.value('group:create', { name: 'Closed', invitePolicy: 'owner-contacts' })).invitePolicy, 'owner-contacts');
  });
}

function twoNets() {
  const tox = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  const simplex = createFakeDriverNetwork({
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
  });
  return [tox, simplex];
}

test('two drivers: group:create takes a network, and an unknown one is refused with no group made', async (t) => {
  const [tox, simplex] = twoNets();
  const h = await user(t, tox, 'ada-pin-12', { drivers: [tox.driver, simplex.driver] });
  const onTox = await h.value('group:create', { name: 'Tox crew', transport: 'tox' });
  assert.equal(onTox.transport, 'tox');
  const onRelays = await h.value('group:create', { name: 'Relay crew', invitePolicy: 'member-proposals', transport: 'simplex' });
  assert.deepEqual([onRelays.transport, onRelays.invitePolicy], ['simplex', 'member-proposals']);
  for (const transport of ['nowhere', 7, null, '', 'Tox']) {
    assert.equal(await h.failure('group:create', { name: 'Lost', transport }), 'invalid network');
  }
  const { groups } = await h.value('chat:overview');
  assert.deepEqual(groups.map((g) => [g.name, g.transport]), [['Tox crew', 'tox'], ['Relay crew', 'simplex']]);
});

test('one driver: group:create without a network stores the build\'s one, and the view leaves it out', async (t) => {
  const net = MODES['tox-like']();
  const h = await user(t, net, 'ada-pin-12');
  const made = await h.value('group:create', { name: 'Crew' });
  assert.equal(made.transport, undefined);
  assert.equal(await h.failure('group:create', { name: 'Lost', transport: 'simplex' }), 'invalid network');
  assert.equal((await h.value('group:create', { name: 'Same', transport: net.driver.id })).name, 'Same');
});
