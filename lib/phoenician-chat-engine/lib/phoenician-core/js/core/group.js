import { toBase64 } from '../lib/bytes.js';
import { MAX_MESSAGE_BYTES } from '../lib/envelope.js';

export const GROUP_MAX_MEMBERS = 8;
export const GROUPS_MAX = 8;
export const GROUPS_RECORD_BYTES = 131072;
export const GROUP_DEDUPE_WINDOW = 64;
export const GROUP_FRAME_PREFIX = 'g1';
export const GROUP_FRAME_MAX_BYTES = MAX_MESSAGE_BYTES;
export const GROUP_NAME_MAX_CHARS = 48;
export const MEMBER_NAME_MAX_CHARS = 40;
export const MEMBER_ADDRESS_MAX_CHARS = 512;
export const GROUP_TEXT_MAX_BYTES = 3800;
export const GROUP_TRANSPORT_MAX_CHARS = 16;
export const INVITE_POLICIES = Object.freeze(['owner-contacts', 'member-proposals']);
export const FRAME_KINDS = Object.freeze(['invite', 'accept', 'propose', 'members', 'msg', 'leave', 'sync', 'link']);

const ID_BYTES = 16;
const MAX_COUNTER = 2 ** 31 - 1;
const ID_PATTERN = /^[A-Za-z0-9+/]{22}==$/;
const MEMBER_STATUSES = Object.freeze(['pending', 'active']);

export class GroupFrameError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'GroupFrameError';
    this.code = code;
  }
}

export function newGroupId() {
  return toBase64(crypto.getRandomValues(new Uint8Array(ID_BYTES)));
}

const isId = (value) => typeof value === 'string' && ID_PATTERN.test(value);
const isRevision = (value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX_COUNTER;
const isCounter = isRevision;
const byteLength = (text) => new TextEncoder().encode(text).length;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const TRANSPORT_PATTERN = new RegExp(`^[a-z0-9]{1,${GROUP_TRANSPORT_MAX_CHARS}}$`);

export const isGroupTransport = (value) => typeof value === 'string' && TRANSPORT_PATTERN.test(value);

function validMember(entry) {
  return isPlainObject(entry)
    && isId(entry.i)
    && typeof entry.d === 'string' && entry.d.length <= MEMBER_NAME_MAX_CHARS
    && (entry.a === undefined || (typeof entry.a === 'string' && entry.a.length <= MEMBER_ADDRESS_MAX_CHARS));
}

function validMembers(list, { exactly } = {}) {
  if (!Array.isArray(list) || list.length < 1 || list.length > GROUP_MAX_MEMBERS) return false;
  if (exactly !== undefined && list.length !== exactly) return false;
  if (!list.every(validMember)) return false;
  return new Set(list.map((entry) => entry.i)).size === list.length;
}

const validName = (value) => typeof value === 'string' && value.length >= 1 && value.length <= GROUP_NAME_MAX_CHARS;
const validPolicy = (value) => INVITE_POLICIES.includes(value);

const SHAPES = {
  invite: (f) => validName(f.h) && validPolicy(f.p) && isRevision(f.r) && isId(f.y) && validMembers(f.m),
  accept: (f) => typeof f.a === 'string' && f.a.length >= 1 && f.a.length <= MEMBER_ADDRESS_MAX_CHARS,
  propose: (f) => validMembers(f.m, { exactly: 1 }),
  members: (f) => isRevision(f.r) && validPolicy(f.p) && validMembers(f.m),
  msg: (f) => (f.r === undefined || isRevision(f.r)) && isCounter(f.n) && typeof f.t === 'string' && f.t.length > 0 && byteLength(f.t) <= GROUP_TEXT_MAX_BYTES,
  leave: () => true,
  sync: (f) => isRevision(f.r),
  link: (f) => isId(f.i) && typeof f.a === 'string' && f.a.length >= 1 && f.a.length <= MEMBER_ADDRESS_MAX_CHARS,
};

function validFrame(frame) {
  return isPlainObject(frame)
    && FRAME_KINDS.includes(frame.k)
    && isId(frame.g)
    && SHAPES[frame.k](frame);
}

export function isGroupFrameText(plaintext) {
  return typeof plaintext === 'string' && plaintext.startsWith(GROUP_FRAME_PREFIX);
}

export function encodeGroupFrame(frame) {
  if (!validFrame(frame)) throw new GroupFrameError('FRAME_INVALID');
  const text = GROUP_FRAME_PREFIX + JSON.stringify(frame);
  if (byteLength(text) > GROUP_FRAME_MAX_BYTES) throw new GroupFrameError('FRAME_TOO_LARGE');
  return text;
}

export function decodeGroupFrame(plaintext, groups = []) {
  if (!isGroupFrameText(plaintext) || byteLength(plaintext) > GROUP_FRAME_MAX_BYTES) return null;
  let frame;
  try {
    frame = JSON.parse(plaintext.slice(GROUP_FRAME_PREFIX.length));
  } catch {
    return null;
  }
  if (!validFrame(frame)) return null;
  if (frame.k !== 'invite' && !groups.some((group) => group.id === frame.g)) return null;
  return frame;
}

export function createGroup({
  name, ownerId = newGroupId(), invitePolicy = 'owner-contacts', id = newGroupId(), transport,
}) {
  if (!validName(name)) throw new GroupFrameError('NAME_INVALID');
  if (!validPolicy(invitePolicy)) throw new GroupFrameError('POLICY_INVALID');
  if (transport !== undefined && !isGroupTransport(transport)) throw new GroupFrameError('TRANSPORT_INVALID');
  return {
    ...(transport === undefined ? {} : { transport }),
    id,
    name,
    ownerId,
    selfId: ownerId,
    invitePolicy,
    rev: 1,
    ended: false,
    removed: false,
    sent: 0,
    seen: {},
    members: [{ id: ownerId, name: '', status: 'active' }],
  };
}

export function groupFromInvite(frame) {
  if (!validFrame(frame) || frame.k !== 'invite') throw new GroupFrameError('FRAME_INVALID');
  return {
    id: frame.g,
    name: frame.h,
    ownerId: frame.m[0].i,
    selfId: frame.y,
    invitePolicy: frame.p,
    rev: frame.r,
    ended: false,
    removed: false,
    sent: 0,
    seen: {},
    members: frame.m.map((entry, index) => ({
      id: entry.i, name: entry.d, address: entry.a ?? null, status: 'pending', introduced: index > 0 && entry.i !== frame.y,
    })),
  };
}

export function membersFrame(group) {
  return {
    k: 'members',
    g: group.id,
    r: group.rev,
    p: group.invitePolicy,
    m: group.members.map((member) => ({ i: member.id, d: member.name, ...(member.address ? { a: member.address } : {}) })),
  };
}

export function applyMembership(group, frame, fromMemberId) {
  if (!validFrame(frame) || frame.k !== 'members' || frame.g !== group.id) throw new GroupFrameError('FRAME_INVALID');
  if (fromMemberId !== group.ownerId) throw new GroupFrameError('NOT_OWNER');
  if (frame.r <= group.rev) throw new GroupFrameError('STALE_REVISION');
  const known = new Map(group.members.map((member) => [member.id, member]));
  const members = frame.m.map((entry) => {
    const existing = known.get(entry.i);
    return existing
      ? { ...existing, name: entry.d, address: entry.a ?? existing.address ?? null }
      : { id: entry.i, name: entry.d, address: entry.a ?? null, status: 'pending', introduced: entry.i !== group.ownerId };
  });
  const removed = !members.some((member) => member.id === group.selfId);
  return {
    group: { ...group, rev: frame.r, invitePolicy: frame.p, members, removed },
    changed: true,
  };
}

export function setMemberStatus(group, memberId, status) {
  if (!MEMBER_STATUSES.includes(status)) throw new GroupFrameError('STATUS_INVALID');
  if (!group.members.some((member) => member.id === memberId)) throw new GroupFrameError('NOT_A_MEMBER');
  return {
    ...group,
    members: group.members.map((member) => (member.id === memberId ? { ...member, status } : member)),
  };
}

export function canPost(group, memberId) {
  if (group.ended || group.removed) return false;
  return group.members.some((member) => member.id === memberId && member.status === 'active');
}

export function nextSendCounter(group) {
  if (group.sent >= MAX_COUNTER) throw new GroupFrameError('COUNTER_EXHAUSTED');
  return { group: { ...group, sent: group.sent + 1 }, n: group.sent + 1 };
}

export function acceptMessage(group, memberId, n) {
  const recent = group.seen[memberId] ?? [];
  if (recent.includes(n)) return { group, fresh: false };
  const next = [...recent, n].slice(-GROUP_DEDUPE_WINDOW);
  return { group: { ...group, seen: { ...group.seen, [memberId]: next } }, fresh: true };
}

export function endGroup(group) {
  return { ...group, ended: true };
}

export function groupsFitRecord(groups) {
  return groups.length <= GROUPS_MAX && byteLength(JSON.stringify(groups)) <= GROUPS_RECORD_BYTES;
}
