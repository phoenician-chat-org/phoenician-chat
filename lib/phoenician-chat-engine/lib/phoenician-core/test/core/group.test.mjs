import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GROUP_MAX_MEMBERS, GROUPS_MAX, GROUPS_RECORD_BYTES, GROUP_DEDUPE_WINDOW, GROUP_FRAME_PREFIX, GROUP_FRAME_MAX_BYTES,
  GROUP_NAME_MAX_CHARS, MEMBER_NAME_MAX_CHARS, MEMBER_ADDRESS_MAX_CHARS, GROUP_TEXT_MAX_BYTES, FRAME_KINDS,
  GroupFrameError, newGroupId, createGroup, groupFromInvite, membersFrame, applyMembership, setMemberStatus,
  canPost, nextSendCounter, acceptMessage, endGroup, groupsFitRecord, encodeGroupFrame, decodeGroupFrame,
  isGroupFrameText, isGroupTransport, GROUP_TRANSPORT_MAX_CHARS,
} from '../../js/core/group.js';

const entry = (name = 'Ada', extra = {}) => ({ i: newGroupId(), d: name, ...extra });

function sampleFrames(g = newGroupId()) {
  const me = newGroupId();
  return {
    invite: { k: 'invite', g, h: 'Crew', p: 'owner-contacts', r: 1, y: me, m: [entry('Owner'), entry('Bo', { a: 'addr' })] },
    accept: { k: 'accept', g, a: 'tox-address' },
    propose: { k: 'propose', g, m: [entry('Cy', { a: 'x' })] },
    members: { k: 'members', g, r: 2, p: 'member-proposals', m: [entry('Owner'), entry('Bo')] },
    msg: { k: 'msg', g, n: 1, r: 2, t: 'hello' },
    leave: { k: 'leave', g },
    sync: { k: 'sync', g, r: 3 },
    link: { k: 'link', g, i: newGroupId(), a: 'simplex-link' },
  };
}

const knownFor = (g) => [{ id: g }];

test('every frame kind round-trips', () => {
  const g = newGroupId();
  const frames = sampleFrames(g);
  assert.deepEqual(Object.keys(frames).sort(), [...FRAME_KINDS].sort());
  for (const frame of Object.values(frames)) {
    const text = encodeGroupFrame(frame);
    assert.ok(text.startsWith(GROUP_FRAME_PREFIX));
    assert.deepEqual(decodeGroupFrame(text, knownFor(g)), frame);
  }
});

test('plain text is not a frame and is not flagged as one', () => {
  assert.equal(isGroupFrameText('hello'), false);
  assert.equal(decodeGroupFrame('hello', []), null);
  assert.equal(isGroupFrameText(42), false);
});

test('malformed frames decode to null but are still recognised as frame text', () => {
  const g = newGroupId();
  const bad = [
    GROUP_FRAME_PREFIX,
    `${GROUP_FRAME_PREFIX}not json`,
    `${GROUP_FRAME_PREFIX}[]`,
    `${GROUP_FRAME_PREFIX}null`,
    `${GROUP_FRAME_PREFIX}${JSON.stringify({ k: 'nope', g })}`,
    `${GROUP_FRAME_PREFIX}${JSON.stringify({ k: 'msg', g: 'short', n: 1, t: 'x' })}`,
    `${GROUP_FRAME_PREFIX}${JSON.stringify({ k: 'msg', g, n: 0, t: 'x' })}`,
    `${GROUP_FRAME_PREFIX}${JSON.stringify({ k: 'msg', g, n: 1.5, t: 'x' })}`,
    `${GROUP_FRAME_PREFIX}${JSON.stringify({ k: 'msg', g, n: 1, t: '' })}`,
    `${GROUP_FRAME_PREFIX}${JSON.stringify({ k: 'msg', g, n: 1, t: 5 })}`,
    `${GROUP_FRAME_PREFIX}${JSON.stringify({ k: 'sync', g, r: -1 })}`,
    `${GROUP_FRAME_PREFIX}${JSON.stringify({ k: 'propose', g, m: [entry(), entry()] })}`,
  ];
  for (const text of bad) {
    assert.equal(isGroupFrameText(text), true);
    assert.equal(decodeGroupFrame(text, knownFor(g)), null, text);
  }
});

test('a frame for an unknown group decodes to null, except an invite', () => {
  const frames = sampleFrames();
  assert.equal(decodeGroupFrame(encodeGroupFrame(frames.msg), []), null);
  assert.equal(decodeGroupFrame(encodeGroupFrame(frames.msg), [{ id: newGroupId() }]), null);
  assert.deepEqual(decodeGroupFrame(encodeGroupFrame(frames.invite), []), frames.invite);
});

test('member lists reject duplicates, too many entries, long names and long addresses', () => {
  const g = newGroupId();
  const one = entry();
  const tooMany = Array.from({ length: GROUP_MAX_MEMBERS + 1 }, () => entry());
  const atLimit = Array.from({ length: GROUP_MAX_MEMBERS }, () => entry());
  const base = { k: 'members', g, r: 2, p: 'owner-contacts' };
  assert.throws(() => encodeGroupFrame({ ...base, m: [one, one] }), GroupFrameError);
  assert.throws(() => encodeGroupFrame({ ...base, m: tooMany }), GroupFrameError);
  assert.throws(() => encodeGroupFrame({ ...base, m: [] }), GroupFrameError);
  assert.throws(() => encodeGroupFrame({ ...base, m: [entry('x'.repeat(MEMBER_NAME_MAX_CHARS + 1))] }), GroupFrameError);
  assert.throws(() => encodeGroupFrame({ ...base, m: [entry('a', { a: 'x'.repeat(MEMBER_ADDRESS_MAX_CHARS + 1) })] }), GroupFrameError);
  assert.doesNotThrow(() => encodeGroupFrame({ ...base, m: atLimit }));
});

test('a frame over the size cap is rejected on encode and on decode', () => {
  const g = newGroupId();
  const biggest = { k: 'msg', g, n: 1, t: 'é'.repeat(GROUP_TEXT_MAX_BYTES / 2) };
  assert.ok(encodeGroupFrame(biggest).length > 0);
  assert.throws(() => encodeGroupFrame({ ...biggest, t: `${biggest.t}x` }), (error) => error.code === 'FRAME_INVALID');
  const members = Array.from({ length: GROUP_MAX_MEMBERS }, () => entry('n'.repeat(MEMBER_NAME_MAX_CHARS), { a: 'a'.repeat(MEMBER_ADDRESS_MAX_CHARS) }));
  assert.throws(
    () => encodeGroupFrame({ k: 'members', g, r: 2, p: 'owner-contacts', m: members }),
    (error) => error.code === 'FRAME_TOO_LARGE',
  );
  const oversize = `${GROUP_FRAME_PREFIX}${JSON.stringify({ k: 'msg', g, n: 1, t: 'x'.repeat(GROUP_FRAME_MAX_BYTES) })}`;
  assert.equal(decodeGroupFrame(oversize, knownFor(g)), null);
});

test('unknown policies and bad names are rejected', () => {
  const g = newGroupId();
  assert.throws(() => encodeGroupFrame({ k: 'members', g, r: 2, p: 'anyone', m: [entry()] }), GroupFrameError);
  assert.throws(() => createGroup({ name: '' }), (error) => error.code === 'NAME_INVALID');
  assert.throws(() => createGroup({ name: 'x'.repeat(GROUP_NAME_MAX_CHARS + 1) }), GroupFrameError);
  assert.throws(() => createGroup({ name: 'ok', invitePolicy: 'anyone' }), (error) => error.code === 'POLICY_INVALID');
});

test('createGroup makes an owner-only active group at revision 1', () => {
  const group = createGroup({ name: 'Crew' });
  assert.equal(group.selfId, group.ownerId);
  assert.equal(group.rev, 1);
  assert.equal(group.invitePolicy, 'owner-contacts');
  assert.deepEqual(group.members.map((m) => [m.id, m.status]), [[group.ownerId, 'active']]);
  assert.equal(canPost(group, group.ownerId), true);
});

test('groupFromInvite makes a pending member view with the invitee as self', () => {
  const { invite } = sampleFrames();
  const group = groupFromInvite(invite);
  assert.equal(group.id, invite.g);
  assert.equal(group.ownerId, invite.m[0].i);
  assert.equal(group.selfId, invite.y);
  assert.ok(group.members.every((m) => m.status === 'pending'));
  assert.equal(canPost(group, group.ownerId), false);
  assert.throws(() => groupFromInvite({ k: 'leave', g: invite.g }), GroupFrameError);
});

test('membersFrame mirrors the group and round-trips through applyMembership', () => {
  const owner = createGroup({ name: 'Crew', invitePolicy: 'member-proposals' });
  const bo = entry('Bo', { a: 'bo-addr' });
  const grown = { ...owner, rev: 2, members: [...owner.members, { id: bo.i, name: 'Bo', address: 'bo-addr', status: 'pending' }] };
  const frame = membersFrame(grown);
  const view = { ...groupFromInvite({ k: 'invite', g: owner.id, h: 'Crew', p: 'owner-contacts', r: 1, y: bo.i, m: [{ i: owner.ownerId, d: '' }] }) };
  const { group, changed } = applyMembership(view, frame, owner.ownerId);
  assert.equal(changed, true);
  assert.equal(group.rev, 2);
  assert.equal(group.invitePolicy, 'member-proposals');
  assert.deepEqual(group.members.map((m) => m.id).sort(), [owner.ownerId, bo.i].sort());
  assert.equal(group.removed, false);
});

test('membership from a non-owner or at an old revision is rejected', () => {
  const group = { ...createGroup({ name: 'Crew' }), rev: 3 };
  const frame = { ...membersFrame(group), r: 4 };
  assert.throws(() => applyMembership(group, frame, newGroupId()), (error) => error.code === 'NOT_OWNER');
  for (const r of [3, 2, 1]) {
    assert.throws(() => applyMembership(group, { ...frame, r }, group.ownerId), (error) => error.code === 'STALE_REVISION');
  }
  assert.throws(() => applyMembership(group, { ...frame, g: newGroupId() }, group.ownerId), (error) => error.code === 'FRAME_INVALID');
  assert.throws(() => applyMembership(group, { k: 'leave', g: group.id }, group.ownerId), GroupFrameError);
});

test('being left out of a members frame marks the group removed and stops posting', () => {
  const frame = sampleFrames().members;
  const view = groupFromInvite({ k: 'invite', g: frame.g, h: 'Crew', p: 'owner-contacts', r: 1, y: newGroupId(), m: [entry('Owner')] });
  const owner = { ...view, ownerId: frame.m[0].i };
  const { group } = applyMembership(owner, frame, owner.ownerId);
  assert.equal(group.removed, true);
  const activated = setMemberStatus(group, group.members[0].id, 'active');
  assert.equal(canPost(activated, group.members[0].id), false);
});

test('existing members keep local fields when the owner resends the list', () => {
  const owner = createGroup({ name: 'Crew' });
  const bo = { id: newGroupId(), name: 'Bo', address: null, status: 'active', contactId: 'c1' };
  const group = { ...owner, selfId: bo.id, ownerId: owner.ownerId, members: [...owner.members, bo] };
  const frame = { ...membersFrame({ ...group, rev: 2, members: [{ ...owner.members[0], name: 'Ownr' }, bo] }) };
  const next = applyMembership(group, frame, owner.ownerId).group;
  assert.equal(next.members.find((m) => m.id === bo.id).contactId, 'c1');
  assert.equal(next.members.find((m) => m.id === owner.ownerId).name, 'Ownr');
});

test('only active members of a live group can post', () => {
  const owner = createGroup({ name: 'Crew' });
  const bo = newGroupId();
  const group = { ...owner, members: [...owner.members, { id: bo, name: 'Bo', status: 'pending' }] };
  assert.equal(canPost(group, bo), false);
  assert.equal(canPost(setMemberStatus(group, bo, 'active'), bo), true);
  assert.equal(canPost(group, newGroupId()), false);
  assert.equal(canPost(endGroup(owner), owner.ownerId), false);
  assert.throws(() => setMemberStatus(group, bo, 'gone'), (error) => error.code === 'STATUS_INVALID');
  assert.throws(() => setMemberStatus(group, newGroupId(), 'active'), (error) => error.code === 'NOT_A_MEMBER');
});

test('send counters are monotonic and never reused', () => {
  let group = createGroup({ name: 'Crew' });
  const counters = [];
  for (let i = 0; i < 3; i++) {
    const step = nextSendCounter(group);
    group = step.group;
    counters.push(step.n);
  }
  assert.deepEqual(counters, [1, 2, 3]);
  assert.throws(() => nextSendCounter({ ...group, sent: 2 ** 31 - 1 }), (error) => error.code === 'COUNTER_EXHAUSTED');
});

test('a repeated (member, counter) is dropped; the window keeps the newest entries', () => {
  let group = createGroup({ name: 'Crew' });
  const member = newGroupId();
  let result = acceptMessage(group, member, 5);
  assert.equal(result.fresh, true);
  group = result.group;
  assert.equal(acceptMessage(group, member, 5).fresh, false);
  assert.equal(acceptMessage(group, newGroupId(), 5).fresh, true);
  for (let n = 6; n < 6 + GROUP_DEDUPE_WINDOW + 5; n++) group = acceptMessage(group, member, n).group;
  assert.equal(group.seen[member].length, GROUP_DEDUPE_WINDOW);
  assert.equal(acceptMessage(group, member, 5).fresh, true);
});

test('a group is created with or without a transport, and an invalid transport is refused', () => {
  const plain = createGroup({ name: 'Crew' });
  assert.equal('transport' in plain, false);
  const longest = 'a1'.repeat(GROUP_TRANSPORT_MAX_CHARS / 2);
  assert.equal(createGroup({ name: 'Crew', transport: 'simplex' }).transport, 'simplex');
  assert.equal(createGroup({ name: 'Crew', transport: longest }).transport, longest);
  for (const bad of ['', 'Tox', 'tox-1', 'tox ', `${longest}x`, 7, null, ['tox']]) {
    assert.throws(() => createGroup({ name: 'Crew', transport: bad }), (error) => error.code === 'TRANSPORT_INVALID', String(bad));
  }
  assert.equal(isGroupTransport('tox'), true);
  assert.equal(isGroupTransport('TOX'), false);
});

test('an invite frame carrying a transport key yields a group without one', () => {
  const g = newGroupId();
  const frame = { ...sampleFrames(g).invite, transport: 'tox' };
  const decoded = decodeGroupFrame(`${GROUP_FRAME_PREFIX}${JSON.stringify(frame)}`, []);
  assert.equal(decoded.transport, 'tox');
  assert.equal('transport' in groupFromInvite(decoded), false);
});

test('the worst case of 8 groups of 8 members fits the sealed record', () => {
  const groups = Array.from({ length: GROUPS_MAX }, () => {
    const owner = createGroup({ name: 'g'.repeat(GROUP_NAME_MAX_CHARS), transport: 't'.repeat(GROUP_TRANSPORT_MAX_CHARS) });
    const members = Array.from({ length: GROUP_MAX_MEMBERS }, () => ({
      id: newGroupId(), name: 'n'.repeat(MEMBER_NAME_MAX_CHARS), address: 'a'.repeat(MEMBER_ADDRESS_MAX_CHARS), status: 'active', contactId: crypto.randomUUID(),
    }));
    const seen = Object.fromEntries(members.map((m) => [m.id, Array.from({ length: GROUP_DEDUPE_WINDOW }, (_, i) => 2_000_000_000 + i)]));
    return { ...owner, members, seen, sent: 2_000_000_000 };
  });
  const size = new TextEncoder().encode(JSON.stringify(groups)).length;
  assert.ok(size <= GROUPS_RECORD_BYTES, `${size} > ${GROUPS_RECORD_BYTES}`);
  assert.equal(groupsFitRecord(groups), true);
  assert.equal(groupsFitRecord([...groups, groups[0]]), false);
});

test('a message may carry the sender revision, which must be a valid revision', () => {
  const g = newGroupId();
  assert.throws(() => encodeGroupFrame({ k: 'msg', g, n: 1, r: 0, t: 'x' }), GroupFrameError);
  assert.doesNotThrow(() => encodeGroupFrame({ k: 'msg', g, n: 1, t: 'x' }));
});

test('a link frame needs a member id and an address within the cap', () => {
  const g = newGroupId();
  assert.throws(() => encodeGroupFrame({ k: 'link', g, i: 'short', a: 'x' }), GroupFrameError);
  assert.throws(() => encodeGroupFrame({ k: 'link', g, i: newGroupId(), a: '' }), GroupFrameError);
  assert.throws(() => encodeGroupFrame({ k: 'link', g, i: newGroupId(), a: 'x'.repeat(MEMBER_ADDRESS_MAX_CHARS + 1) }), GroupFrameError);
});

test('members learned from frames are marked introduced, except the owner and the invitee', () => {
  const { invite } = sampleFrames();
  const group = groupFromInvite({ ...invite, m: [...invite.m, { i: invite.y, d: 'Me' }, entry('Cy')] });
  const flags = Object.fromEntries(group.members.map((m) => [m.name, m.introduced]));
  assert.deepEqual(flags, { Owner: false, Bo: true, Me: false, Cy: true });
});
