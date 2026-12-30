import test from 'node:test';
import assert from 'node:assert/strict';
import {
  terminalBuildsFor, makeNet, makeUser, attach, befriendAt, quietAll,
} from './helpers.mjs';

async function duo(t, build, answer = 'yes') {
  const net = makeNet(build);
  const ada = await makeUser(t, net, build);
  const bo = await makeUser(t, net, build);
  const a = attach(ada, { answer });
  const b = attach(bo);
  const quiet = () => quietAll(net, [a, b], [ada, bo]);
  await befriendAt(net, [attach(ada), b], [ada, bo], { aName: 'Bo', bName: 'Ada' });
  await quiet();
  return {
    net, ada, bo, a, b, quiet,
  };
}

async function joined(t, build) {
  const crew = await duo(t, build);
  await crew.a.lines('/group new Crew');
  await crew.a.lines('/group invite Crew Bo');
  await crew.quiet();
  await crew.b.lines('/group accept Crew');
  await crew.quiet();
  return crew;
}

for (const build of terminalBuildsFor()) {
  test(`${build}: a group can be made, joined and talked in from the terminal`, async (t) => {
    const { a, b, quiet } = await duo(t, build);
    assert.match((await a.lines('/groups'))[0], /No groups/);
    assert.match((await a.lines('/group new Crew'))[0], /Created the group "Crew"/);
    assert.match((await a.lines('/group invite Crew Bo'))[0], /Invited Bo to Crew/);
    await quiet();
    assert.ok(b.out.some((l) => /invited to the group "Crew"/.test(l)));
    assert.match((await b.lines('/group accept Crew'))[0], /Joined Crew/);
    await quiet();
    const sent = await a.lines('/g Crew hello team');
    assert.match(sent[0], /→ Crew: hello team/);
    await quiet();
    assert.ok(b.out.some((l) => /Crew\/Ada: hello team/.test(l)));
    assert.ok((await b.lines('/group members Crew')).some((l) => /Ada - owner/.test(l)));
    assert.match((await a.lines('/groups'))[0], /Crew - 2 members, you own it/);
  });

  test(`${build}: group frames never print a "delivered" line, but the user's own 1:1 messages do`, async (t) => {
    const { a, quiet } = await joined(t, build);
    await a.lines('/g Crew ping');
    await quiet();
    assert.equal(a.out.some((l) => /delivered/.test(l)), false);
    await a.lines('/chat Bo');
    await a.lines('hello');
    await quiet();
    assert.ok(a.out.some((l) => /✓ #\d+ delivered/.test(l)));
  });

  test(`${build}: inviting asks first and a "no" invites nobody`, async (t) => {
    const { ada, a } = await duo(t, build, 'no');
    await a.lines('/group new Crew');
    assert.deepEqual(await a.lines('/group invite Crew Bo'), ['Not invited.']);
    assert.equal((await ada.engine.groups())[0].members.length, 1);
  });

  test(`${build}: removing, leaving and bad input are reported plainly`, async (t) => {
    const { a, b, quiet } = await joined(t, build);
    assert.match((await a.lines('/group remove Crew Nobody'))[0], /No member called "Nobody"/);
    assert.match((await a.lines('/group remove Crew Bo'))[0], /Removed Bo from Crew/);
    await quiet();
    assert.ok(b.out.some((l) => /The group ended \(removed\)/.test(l)));
    assert.match((await a.lines('/group leave Crew'))[0], /Left Crew/);
    assert.match((await a.lines('/g Crew hi'))[0], /No group called "Crew"/);
    assert.match((await a.lines('/group'))[0], /Usage: \/group/);
    assert.match((await a.lines('/group toString'))[0], /Usage: \/group/);
    assert.match((await a.lines('/g'))[0], /Usage: \/g/);
    assert.match((await a.lines('/group invite'))[0], /Which group/);
  });

  test(`${build}: group errors are worded for people`, async (t) => {
    const { a } = await duo(t, build);
    assert.deepEqual(await a.lines(`/group new ${'x'.repeat(60)}`), ['Error: A group name is 1 to 48 characters.']);
  });

  test(`${build}: declining an invitation forgets it`, async (t) => {
    const { a, b, quiet } = await duo(t, build);
    await a.lines('/group new Crew');
    await a.lines('/group invite Crew Bo');
    await quiet();
    assert.match((await b.lines('/group decline Crew'))[0], /Declined Crew/);
    assert.match((await b.lines('/groups'))[0], /No groups/);
  });

  test(`${build}: peer text in a group message is printed only as safe text`, async (t) => {
    const { a, b, quiet } = await joined(t, build);
    await b.lines('/g Crew a\u001b[2J‮b');
    await quiet();
    const line = a.out.find((l) => /Crew\/Bo:/.test(l));
    assert.doesNotMatch(line, /[\u001b‮]/);
  });

  test(`${build}: a name that matches two groups lists both without control characters`, async (t) => {
    const { a, b, quiet } = await duo(t, build);
    await a.lines('/group new Crew\u001b[2J');
    await a.lines('/group invite Crew\u001b[2J Bo');
    await a.lines('/group new Crab');
    await a.lines('/group invite Crab Bo');
    await quiet();

    const answer = await b.lines('/group accept Cr');
    assert.equal(answer.length, 1);
    assert.match(answer[0], /^Error: "Cr" matches .*\. Be more specific\.$/);
    assert.match(answer[0], /Crab/);
    assert.match(answer[0], /Crew/);
    assert.doesNotMatch(answer[0], /[\u001b‮]/);
    assert.match((await b.lines('/group accept Zed'))[0], /No group called "Zed"/);
  });
}
