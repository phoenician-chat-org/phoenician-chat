import { EventEmitter } from 'node:events';
import { safeLine, safeText } from '../js/lib/text.js';
import {
  GROUP_MAX_MEMBERS, GROUPS_MAX, GROUP_TEXT_MAX_BYTES, MEMBER_NAME_MAX_CHARS, GroupFrameError,
  newGroupId, createGroup, groupFromInvite, membersFrame, applyMembership, canPost, nextSendCounter, acceptMessage,
  encodeGroupFrame, decodeGroupFrame, isGroupFrameText, isGroupTransport, INVITE_POLICIES,
} from '../js/core/group.js';

export const INVITE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

const cleanName = (name) => safeLine(name).slice(0, MEMBER_NAME_MAX_CHARS);
const byteLength = (text) => new TextEncoder().encode(text).length;

function publicView(group) {
  const { seen, sent, ...rest } = group;
  return structuredClone(rest);
}

export function createGroupLayer(options) {
  return new GroupLayer(options);
}

class GroupLayer extends EventEmitter {
  #getContacts;
  #sendToContact;
  #store;
  #now;
  #selfName;
  #groups = [];
  #queue = Promise.resolve();
  #syncAsked = new Map();

  constructor({ getContacts, sendToContact, store, now = Date.now, selfName = '' }) {
    super();
    this.#getContacts = getContacts;
    this.#sendToContact = sendToContact;
    this.#store = store;
    this.#now = now;
    this.#selfName = cleanName(selfName);
  }

  #run(task) {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => {});
    return result;
  }

  #warn(code, detail = {}) {
    this.emit('warning', { code, ...detail });
  }

  async #save() {
    await this.#store.save(structuredClone(this.#groups));
  }

  #find(groupId) {
    const group = this.#groups.find((entry) => entry.id === groupId);
    if (!group) throw new GroupFrameError('NO_SUCH_GROUP');
    return group;
  }

  #replace(group) {
    const index = this.#groups.findIndex((entry) => entry.id === group.id);
    if (index === -1) this.#groups.push(group);
    else this.#groups[index] = group;
    return group;
  }

  #drop(groupId, reason) {
    this.#groups = this.#groups.filter((entry) => entry.id !== groupId);
    this.#syncAsked.delete(groupId);
    this.emit('groupEnded', { groupId, reason });
  }

  #self(group) {
    return group.members.find((member) => member.id === group.selfId);
  }

  #isOwner(group) {
    return group.selfId === group.ownerId;
  }

  #memberOfContact(group, contactId) {
    return group.members.find((member) => member.contactId === contactId);
  }

  #activeOthers(group) {
    return group.members.filter((member) => member.status === 'active' && member.id !== group.selfId);
  }

  #activeMembers(group) {
    return { ...group, members: group.members.filter((member) => member.status === 'active') };
  }

  async #sendFrame(contactId, frame) {
    return this.#sendToContact(contactId, encodeGroupFrame(frame));
  }

  async #fanOut(group, frame, { extraContactIds = [] } = {}) {
    const targets = this.#activeOthers(group).filter((member) => member.contactId);
    const contactIds = new Set([...targets.map((member) => member.contactId), ...extraContactIds]);
    const sent = [];
    const failed = [];
    for (const contactId of contactIds) {
      const member = group.members.find((entry) => entry.contactId === contactId);
      try {
        const result = await this.#sendFrame(contactId, frame);
        sent.push({ memberId: member?.id ?? null, contactId, result });
      } catch {
        failed.push({ memberId: member?.id ?? null, contactId });
        this.#warn('SEND_FAILED', { groupId: group.id, memberId: member?.id ?? null });
      }
    }
    return { sent, failed };
  }

  async #broadcastMembers(group, extraContactIds = []) {
    return this.#fanOut(group, membersFrame(this.#activeMembers(group)), { extraContactIds });
  }

  #emitGroup(group, extra = {}) {
    this.emit('group', { group: publicView(group), ...extra });
  }

  start() {
    return this.#run(async () => {
      this.#groups = (await this.#store.load()) ?? [];
      await this.#expirePending();
    });
  }

  async #expirePending() {
    const cutoff = this.#now() - INVITE_LIFETIME_MS;
    const expired = this.#groups.filter((group) => this.#self(group)?.status === 'pending' && group.invitedAt <= cutoff);
    for (const group of expired) this.#drop(group.id, 'invitation-expired');
    if (expired.length > 0) await this.#save();
  }

  groups() {
    return this.#groups.map(publicView);
  }

  createGroup({ name, invitePolicy, transport } = {}) {
    return this.#run(async () => {
      if (this.#groups.length >= GROUPS_MAX) throw new GroupFrameError('GROUPS_FULL');
      const group = createGroup({ name, invitePolicy, transport });
      group.members[0].name = this.#selfName;
      this.#replace(group);
      await this.#save();
      this.#emitGroup(group);
      return publicView(group);
    });
  }

  setGroupTransport(groupId, transport) {
    return this.#run(async () => {
      if (!isGroupTransport(transport)) throw new GroupFrameError('TRANSPORT_INVALID');
      const group = this.#find(groupId);
      if (group.transport === transport) return publicView(group);
      if (group.transport !== undefined) throw new GroupFrameError('TRANSPORT_SET');
      const next = this.#replace({ ...group, transport });
      await this.#save();
      this.#emitGroup(next);
      return publicView(next);
    });
  }

  invite(groupId, contactId) {
    return this.#run(async () => {
      const group = this.#find(groupId);
      if (group.ended || group.removed) throw new GroupFrameError('GROUP_ENDED');
      if (!this.#isOwner(group)) throw new GroupFrameError('NOT_OWNER');
      if (this.#memberOfContact(group, contactId)) throw new GroupFrameError('ALREADY_MEMBER');
      if (group.members.length >= GROUP_MAX_MEMBERS) throw new GroupFrameError('GROUP_FULL');
      const contact = (await this.#getContacts()).find((entry) => entry.id === contactId);
      if (!contact) throw new GroupFrameError('NO_CONTACT');
      const invitee = {
        id: newGroupId(), name: cleanName(contact.name), address: null, status: 'pending', contactId, introduced: false,
      };
      const listed = [
        ...group.members.filter((member) => member.status === 'active'),
        invitee,
      ];
      await this.#sendFrame(contactId, {
        k: 'invite',
        g: group.id,
        h: group.name,
        p: group.invitePolicy,
        r: group.rev,
        y: invitee.id,
        m: listed.map((member) => ({ i: member.id, d: member.name, ...(member.address ? { a: member.address } : {}) })),
      });
      const next = { ...group, members: [...group.members, invitee] };
      this.#replace(next);
      await this.#save();
      this.#emitGroup(next);
      return publicView(next);
    });
  }

  acceptInvite(groupId, { address, links = {} } = {}) {
    return this.#run(async () => {
      const group = this.#find(groupId);
      const self = this.#self(group);
      if (self.status !== 'pending') throw new GroupFrameError('NOT_INVITED');
      if (typeof address !== 'string' || address.length === 0) throw new GroupFrameError('ADDRESS_REQUIRED');
      const owner = group.members.find((member) => member.id === group.ownerId);
      await this.#sendFrame(owner.contactId, { k: 'accept', g: group.id, a: address });
      for (const [memberId, link] of Object.entries(links)) {
        const target = group.members.find((member) => member.id === memberId);
        if (!target || target.id === group.ownerId || target.id === group.selfId) continue;
        await this.#sendFrame(owner.contactId, { k: 'link', g: group.id, i: memberId, a: link });
      }
      const next = {
        ...group,
        members: group.members.map((member) => (member.id === group.selfId ? { ...member, status: 'active' } : member)),
      };
      next.members = next.members.map((member) => (member.status === 'pending' ? { ...member, status: 'active' } : member));
      this.#replace(next);
      await this.#save();
      for (const member of next.members) {
        if (member.id === next.selfId || member.id === next.ownerId) continue;
        this.emit('introduce', {
          groupId: next.id, memberId: member.id, name: member.name, address: member.address, initiate: false,
        });
      }
      this.#emitGroup(next);
      return publicView(next);
    });
  }

  declineInvite(groupId) {
    return this.#run(async () => {
      const group = this.#find(groupId);
      if (this.#self(group).status !== 'pending') throw new GroupFrameError('NOT_INVITED');
      const owner = group.members.find((member) => member.id === group.ownerId);
      try {
        await this.#sendFrame(owner.contactId, { k: 'leave', g: group.id });
      } catch {
        this.#warn('SEND_FAILED', { groupId });
      }
      this.#drop(groupId, 'declined');
      await this.#save();
    });
  }

  bindMember(groupId, memberId, contactId) {
    return this.#run(async () => {
      const group = this.#find(groupId);
      const member = group.members.find((entry) => entry.id === memberId);
      if (!member) throw new GroupFrameError('NOT_A_MEMBER');
      if (this.#memberOfContact(group, contactId)) throw new GroupFrameError('CONTACT_ALREADY_BOUND');
      const next = { ...group, members: group.members.map((entry) => (entry.id === memberId ? { ...entry, contactId } : entry)) };
      this.#replace(next);
      await this.#save();
      this.#emitGroup(next);
    });
  }

  send(groupId, text) {
    return this.#run(async () => {
      const group = this.#find(groupId);
      if (typeof text !== 'string' || text.length === 0) throw new GroupFrameError('NOTHING_TO_SEND');
      if (byteLength(text) > GROUP_TEXT_MAX_BYTES) throw new GroupFrameError('TEXT_TOO_LONG');
      if (!canPost(group, group.selfId)) throw new GroupFrameError('CANNOT_POST');
      const { group: counted, n } = nextSendCounter(group);
      this.#replace(counted);
      await this.#save();
      const unreachable = this.#activeOthers(counted).filter((member) => !member.contactId).map((member) => member.id);
      const { sent, failed } = await this.#fanOut(counted, { k: 'msg', g: counted.id, n, r: counted.rev, t: text });
      return { n, sent, failed, unreachable };
    });
  }

  leave(groupId) {
    return this.#run(async () => {
      const group = this.#find(groupId);
      const { failed } = await this.#fanOut(group, { k: 'leave', g: group.id });
      this.#drop(groupId, 'left');
      await this.#save();
      return { failed };
    });
  }

  remove(groupId, memberId) {
    return this.#run(async () => {
      const group = this.#find(groupId);
      if (!this.#isOwner(group)) throw new GroupFrameError('NOT_OWNER');
      const member = group.members.find((entry) => entry.id === memberId);
      if (!member || memberId === group.selfId) throw new GroupFrameError('NOT_A_MEMBER');
      const next = await this.#withoutMember(group, member);
      await this.#broadcastMembers(next, member.contactId ? [member.contactId] : []);
      this.#emitGroup(next);
      return publicView(next);
    });
  }

  async #withoutMember(group, member) {
    const { [member.id]: _gone, ...seen } = group.seen;
    const next = { ...group, rev: group.rev + 1, seen, members: group.members.filter((entry) => entry.id !== member.id) };
    this.#replace(next);
    await this.#save();
    return next;
  }

  setInvitePolicy(groupId, invitePolicy) {
    return this.#run(async () => {
      const group = this.#find(groupId);
      if (!this.#isOwner(group)) throw new GroupFrameError('NOT_OWNER');
      if (!INVITE_POLICIES.includes(invitePolicy)) throw new GroupFrameError('POLICY_INVALID');
      const next = { ...group, rev: group.rev + 1, invitePolicy };
      this.#replace(next);
      await this.#save();
      await this.#broadcastMembers(next);
      this.#emitGroup(next);
      return publicView(next);
    });
  }

  propose(groupId, { name, address }) {
    return this.#run(async () => {
      const group = this.#find(groupId);
      if (this.#isOwner(group)) throw new GroupFrameError('IS_OWNER');
      if (group.invitePolicy !== 'member-proposals') throw new GroupFrameError('POLICY');
      if (!canPost(group, group.selfId)) throw new GroupFrameError('CANNOT_POST');
      const owner = group.members.find((member) => member.id === group.ownerId);
      await this.#sendFrame(owner.contactId, { k: 'propose', g: group.id, m: [{ i: newGroupId(), d: cleanName(name), a: address }] });
    });
  }

  forgetContact(contactId) {
    return this.#run(async () => {
      for (const group of [...this.#groups]) {
        const member = this.#memberOfContact(group, contactId);
        if (!member) continue;
        this.#warn('MEMBER_DROPPED', { groupId: group.id, memberId: member.id });
        if (member.id === group.ownerId) {
          this.#drop(group.id, 'owner-contact-removed');
        } else if (this.#isOwner(group)) {
          const next = await this.#withoutMember(group, member);
          await this.#broadcastMembers(next);
          this.#emitGroup(next);
        } else {
          const next = { ...group, members: group.members.filter((entry) => entry.id !== member.id) };
          this.#replace(next);
          this.#emitGroup(next);
        }
      }
      await this.#save();
    });
  }

  receive(contactId, plaintext) {
    if (!isGroupFrameText(plaintext)) return Promise.resolve({ handled: false });
    return this.#run(async () => {
      const frame = decodeGroupFrame(plaintext, this.#groups);
      if (!frame) {
        this.#warn('FRAME_INVALID', { contactId });
        return { handled: true };
      }
      try {
        await this.#dispatch(contactId, frame);
      } catch {
        this.#warn('FRAME_FAILED', { contactId, groupId: frame.g });
      }
      return { handled: true };
    });
  }

  async #dispatch(contactId, frame) {
    if (frame.k === 'invite') return this.#onInvite(contactId, frame);
    const group = this.#groups.find((entry) => entry.id === frame.g);
    const sender = this.#memberOfContact(group, contactId);
    if (!sender) return this.#warn('UNKNOWN_SENDER', { contactId, groupId: group.id });
    const handlers = {
      accept: this.#onAccept, propose: this.#onPropose, members: this.#onMembers,
      msg: this.#onMessage, leave: this.#onLeave, sync: this.#onSync, link: this.#onLink,
    };
    return handlers[frame.k].call(this, group, sender, frame);
  }

  async #onInvite(contactId, frame) {
    if (this.#groups.some((entry) => entry.id === frame.g)) return this.#warn('INVITE_DUPLICATE', { groupId: frame.g });
    if (this.#groups.length >= GROUPS_MAX) return this.#warn('GROUPS_FULL', { groupId: frame.g });
    if (!frame.m.some((entry) => entry.i === frame.y)) return this.#warn('FRAME_INVALID', { contactId });
    const fresh = groupFromInvite(frame);
    const group = {
      ...fresh,
      invitedAt: this.#now(),
      members: fresh.members.map((member) => ({
        ...member,
        name: member.id === fresh.selfId ? this.#selfName : cleanName(member.name),
        ...(member.id === fresh.ownerId ? { contactId } : {}),
      })),
    };
    this.#replace(group);
    await this.#save();
    this.#emitGroup(group, { invitation: true });
  }

  async #onAccept(group, sender, frame) {
    if (!this.#isOwner(group) || sender.status !== 'pending') return this.#warn('ACCEPT_UNEXPECTED', { groupId: group.id });
    const accepted = { ...sender, status: 'active', address: frame.a };
    const next = {
      ...group, rev: group.rev + 1, members: group.members.map((member) => (member.id === sender.id ? accepted : member)),
    };
    this.#replace(next);
    await this.#save();
    await this.#broadcastMembers(next);
    this.#emitGroup(next);
  }

  async #onPropose(group, sender, frame) {
    if (!this.#isOwner(group) || group.invitePolicy !== 'member-proposals' || sender.status !== 'active') {
      return this.#warn('PROPOSAL_REFUSED', { groupId: group.id });
    }
    const [proposed] = frame.m;
    this.emit('proposal', {
      groupId: group.id, fromMemberId: sender.id, name: cleanName(proposed.d), address: proposed.a ?? null,
    });
  }

  async #onMembers(group, sender, frame) {
    const cleaned = { ...frame, m: frame.m.map((entry) => ({ ...entry, d: cleanName(entry.d) })) };
    let result;
    try {
      result = applyMembership(group, cleaned, sender.id);
    } catch (error) {
      if (error.code === 'STALE_REVISION') return;
      return this.#warn(error.code ?? 'MEMBERS_REFUSED', { groupId: group.id });
    }
    if (result.group.removed) {
      this.#drop(group.id, 'removed');
      await this.#save();
      return;
    }
    const known = new Set(group.members.map((member) => member.id));
    const wasActive = this.#self(group).status === 'active';
    const next = {
      ...result.group,
      members: result.group.members.map((member) => (known.has(member.id) || member.status === 'active' ? member : { ...member, status: 'active' })),
    };
    this.#replace(next);
    this.#syncAsked.delete(group.id);
    await this.#save();
    for (const member of next.members) {
      if (known.has(member.id) || member.id === next.selfId) continue;
      this.emit('introduce', {
        groupId: next.id, memberId: member.id, name: member.name, address: member.address, initiate: wasActive,
      });
    }
    this.#emitGroup(next);
  }

  async #onMessage(group, sender, frame) {
    if (group.ended || group.removed || sender.status !== 'active' || sender.id === group.selfId) {
      return this.#warn('MESSAGE_REFUSED', { groupId: group.id, memberId: sender.id });
    }
    const { group: seen, fresh } = acceptMessage(group, sender.id, frame.n);
    if (!fresh) return;
    this.#replace(seen);
    await this.#save();
    this.emit('groupMessage', {
      groupId: group.id,
      memberId: sender.id,
      contactId: sender.contactId,
      name: sender.name,
      introduced: sender.introduced === true,
      text: safeText(frame.t),
      n: frame.n,
    });
    await this.#askSyncIfBehind(seen, frame);
  }

  async #askSyncIfBehind(group, frame) {
    if (frame.r === undefined || frame.r <= group.rev || this.#isOwner(group)) return;
    if ((this.#syncAsked.get(group.id) ?? 0) >= frame.r) return;
    const owner = group.members.find((member) => member.id === group.ownerId);
    if (!owner?.contactId) return;
    this.#syncAsked.set(group.id, frame.r);
    try {
      await this.#sendFrame(owner.contactId, { k: 'sync', g: group.id, r: group.rev });
    } catch {
      this.#syncAsked.delete(group.id);
      this.#warn('SEND_FAILED', { groupId: group.id });
    }
  }

  async #onLeave(group, sender) {
    if (sender.id === group.ownerId) {
      this.#drop(group.id, 'owner-left');
      await this.#save();
      return;
    }
    if (this.#isOwner(group)) {
      const next = await this.#withoutMember(group, sender);
      await this.#broadcastMembers(next);
      this.#emitGroup(next);
      return;
    }
    const next = { ...group, members: group.members.filter((member) => member.id !== sender.id) };
    this.#replace(next);
    await this.#save();
    this.#emitGroup(next);
  }

  async #onSync(group, sender, frame) {
    if (!this.#isOwner(group) || sender.status !== 'active') return;
    if (frame.r < group.rev) await this.#sendFrame(sender.contactId, membersFrame(this.#activeMembers(group)));
  }

  async #onLink(group, sender, frame) {
    if (this.#isOwner(group)) {
      const target = group.members.find((member) => member.id === frame.i);
      if (!target?.contactId || target.status !== 'active' || target.id === sender.id) {
        return this.#warn('LINK_REFUSED', { groupId: group.id });
      }
      await this.#sendFrame(target.contactId, { k: 'link', g: group.id, i: sender.id, a: frame.a });
      return;
    }
    if (sender.id !== group.ownerId) return this.#warn('LINK_REFUSED', { groupId: group.id });
    const origin = group.members.find((member) => member.id === frame.i);
    if (!origin) return this.#warn('LINK_REFUSED', { groupId: group.id });
    this.emit('introduce', { groupId: group.id, memberId: origin.id, name: origin.name, address: frame.a, initiate: true });
  }
}
