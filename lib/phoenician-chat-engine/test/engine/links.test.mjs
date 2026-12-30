import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { GROUP_LINK_ADDRESS } from '../../src/engine/engine.js';
import { encodeGroupFrame } from '../../lib/phoenician-core/js/core/group.js';
import { encodeMessageWire } from '../../lib/phoenician-core/js/core/message.js';
import { COMPACT64 } from '../../lib/phoenician-core/js/lib/wire-text.js';
import { encodeRouteOffer, ROUTE_FRAME_PREFIX } from '../../lib/phoenician-core/js/core/route.js';
import {
  MODES, makeUser, connect, settle,
} from './helpers.mjs';

const UNPRINTABLE = {
  nul: '\u0000',
  bidiOverride: '\u202e',
  nextLine: '\u0085',
  delete: '\u007f',
  nonAscii: 'é',
};

function recordConnects(driver) {
  const links = [];
  const wrapped = Object.freeze({
    ...driver,
    open(context) {
      const connection = driver.open(context);
      const original = connection.connect.bind(connection);
      connection.connect = async (link) => {
        links.push(link);
        return original(link);
      };
      return connection;
    },
  });
  return { driver: wrapped, links };
}

function recordedSimplexLike() {
  const net = MODES['simplex-like']();
  const recorder = recordConnects(net.driver);
  net.driver = recorder.driver;
  return { net, links: recorder.links };
}

const spliced = (link, character) => `${link.slice(0, 20)}${character}${link.slice(20)}`;

test('connect refuses a link with a character outside printable ASCII before the driver sees it', async (t) => {
  const { net, links } = recordedSimplexLike();
  const alice = await makeUser(t, net);
  const bob = await makeUser(t, net);
  const { link } = await alice.engine.createInvitation('Bob');
  for (const character of Object.values(UNPRINTABLE)) {
    await assert.rejects(bob.engine.addContact(spliced(link, character), 'Alice'));
  }
  assert.deepEqual(links, []);
  assert.deepEqual(await bob.engine.contacts(), []);

  const added = await bob.engine.addContact(link, 'Alice');
  await settle(net, [alice.engine, bob.engine]);
  assert.deepEqual(links, [link]);
  assert.equal((await bob.engine.contacts()).find((c) => c.id === added.id).name, 'Alice');
});

test('surrounding whitespace is still trimmed before the check', async (t) => {
  const { net, links } = recordedSimplexLike();
  const alice = await makeUser(t, net);
  const bob = await makeUser(t, net);
  const { link } = await alice.engine.createInvitation('Bob');
  await bob.engine.addContact(` \n${link}\t `, 'Alice');
  assert.deepEqual(links, [link]);
});

function routeNets() {
  const tox = createFakeDriverNetwork({
    id: 'tox', recordBytes: 4096, prefix: 'tox', invite: false,
  });
  const simplex = createFakeDriverNetwork({
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
  });
  const recorder = recordConnects(simplex.driver);
  return {
    tox, simplex, simplexDriver: recorder.driver, links: recorder.links,
  };
}

async function contactsOnTox(t) {
  const nets = routeNets();
  const drivers = [nets.tox.driver, nets.simplexDriver];
  const alice = await makeUser(t, nets.tox, { drivers });
  const bob = await makeUser(t, nets.tox, { drivers });
  const run = async () => {
    for (let round = 0; round < 4; round += 1) {
      await settle(nets.tox, [alice.engine, bob.engine]);
      await settle(nets.simplex, [alice.engine, bob.engine]);
    }
  };
  await run();
  const added = await alice.engine.addFriend(await bob.engine.myToxId('tox'), 'Bob', 'tox');
  await run();
  const request = bob.engine.pendingRequests().find((r) => r.transport === 'tox');
  const accepted = await bob.engine.acceptRequest(request.requester, 'Alice', 'tox');
  await run();
  const pubOf = (address) => address.slice(address.indexOf(':') + 1);
  return {
    nets, alice, bob, run, aId: added.id, bId: accepted.id,
    alicePub: pubOf(await alice.engine.myToxId('tox')), bobPub: pubOf(await bob.engine.myToxId('tox')),
  };
}

async function sealAs(user, contactId, message) {
  const contact = await user.session.store.getContact(contactId);
  const { wire } = await encodeMessageWire({
    contact, message, now: Date.now(), ring: user.session.ring.get(),
  });
  return COMPACT64.encode(wire);
}

test('a peer route offer whose link has an unprintable character never reaches the driver', async (t) => {
  const {
    nets, alice, bob, run, aId, bId, alicePub, bobPub,
  } = await contactsOnTox(t);
  const offered = 'simplex-invite:00112233445566778899aabbccddeeff';
  const nulFrame = `${ROUTE_FRAME_PREFIX}${JSON.stringify({ t: 'simplex', a: spliced(offered, UNPRINTABLE.nul) })}`;
  nets.tox.inject(alicePub, bobPub, await sealAs(alice, aId, nulFrame));
  await run();
  assert.equal((await bob.engine.contacts()).find((c) => c.id === bId).routeOffer, null);

  for (const character of [UNPRINTABLE.bidiOverride, UNPRINTABLE.nextLine, UNPRINTABLE.nonAscii]) {
    nets.tox.inject(alicePub, bobPub, await sealAs(alice, aId, encodeRouteOffer({ transport: 'simplex', address: spliced(offered, character) })));
    await run();
    assert.deepEqual((await bob.engine.contacts()).find((c) => c.id === bId).routeOffer, { transport: 'simplex' });
    await assert.rejects(bob.engine.acceptRouteOffer(bId));
    await bob.engine.declineRouteOffer(bId);
    await run();
  }
  assert.deepEqual(nets.links, []);
});

async function linkModeTrio(t, { invitePolicy } = {}) {
  const { net, links } = recordedSimplexLike();
  const [ada, bo, cy] = [await makeUser(t, net), await makeUser(t, net), await makeUser(t, net)];
  const users = [ada, bo, cy];
  const run = () => settle(net, users.map((u) => u.engine));
  await connect(net, ada, bo, 'invitation', { aName: 'Bo', bName: 'Ada' });
  await connect(net, ada, cy, 'invitation', { aName: 'Cy', bName: 'Ada' });
  const contactNamed = async (user, name) => (await user.engine.contacts()).find((c) => c.name === name);
  const group = await ada.engine.createGroup('Crew', invitePolicy);
  for (const [user, name] of [[bo, 'Bo'], [cy, 'Cy']]) {
    await ada.engine.inviteToGroup(group.id, (await contactNamed(ada, name)).id);
    await run();
    await user.engine.acceptGroupInvite(group.id);
    await run();
  }
  return {
    net, links, ada, bo, cy, users, run, groupId: group.id, contactNamed,
  };
}

test('a group introduction whose link has an unprintable character never reaches the driver', async (t) => {
  const crew = await linkModeTrio(t);
  const dee = await makeUser(t, crew.net);
  await connect(crew.net, crew.ada, dee, 'invitation', { aName: 'Dee', bName: 'Ada' });
  crew.users.push(dee);
  await crew.ada.engine.inviteToGroup(crew.groupId, (await crew.contactNamed(crew.ada, 'Dee')).id);
  await crew.run();
  const adaForDee = await crew.contactNamed(dee, 'Ada');
  await dee.engine.send(adaForDee.id, encodeGroupFrame({ k: 'accept', g: crew.groupId, a: GROUP_LINK_ADDRESS }));
  await crew.run();
  const before = crew.links.length;
  const boId = (await crew.ada.engine.groups())[0].members.find((m) => m.name === 'Bo').id;
  const { link } = await dee.engine.createInvitation('Bo');
  for (const character of Object.values(UNPRINTABLE)) {
    await dee.engine.send(adaForDee.id, encodeGroupFrame({
      k: 'link', g: crew.groupId, i: boId, a: spliced(link, character),
    }));
    await crew.run();
  }
  assert.deepEqual(crew.links.slice(before), []);
  assert.deepEqual((await crew.bo.engine.contacts()).map((c) => c.name).sort(), ['Ada', 'Cy']);

  await dee.engine.send(adaForDee.id, encodeGroupFrame({
    k: 'link', g: crew.groupId, i: boId, a: link,
  }));
  await crew.run();
  assert.deepEqual(crew.links.slice(before), [link]);
});

test('proposing a member by a link with an unprintable character is refused', async (t) => {
  const crew = await linkModeTrio(t, { invitePolicy: 'member-proposals' });
  const dee = await makeUser(t, crew.net);
  const { link } = await dee.engine.createInvitation('Crew');
  const before = crew.links.length;
  for (const character of Object.values(UNPRINTABLE)) {
    await assert.rejects(crew.bo.engine.proposeToGroup(crew.groupId, { name: 'Dee', link: spliced(link, character) }));
  }
  await crew.run();
  assert.equal(crew.ada.events.groupProposal.length, 0);
  await crew.bo.engine.proposeToGroup(crew.groupId, { name: 'Dee', link });
  await crew.run();
  assert.equal(crew.ada.events.groupProposal.length, 1);
  assert.deepEqual(crew.links.slice(before), []);
});

test('a link of every printable ASCII character passes the filter', async (t) => {
  const { net, links } = recordedSimplexLike();
  const bob = await makeUser(t, net);
  let printable = '';
  for (let code = 0x21; code <= 0x7e; code += 1) printable += String.fromCharCode(code);
  await assert.rejects(bob.engine.addContact(printable, 'Nobody'));
  assert.deepEqual(links, [printable]);
});
