import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { imagePlaceholder } from '../../terminal/format.js';
import { png } from '../desktop/helpers.mjs';
import {
  terminalBuildsFor, friends, makeUser, attach, befriendAt, quietAll, makeNet, keyOf,
} from './helpers.mjs';

for (const build of terminalBuildsFor('groupIntroduction', 'media')) {
  test(`${build}: an engine warning about a contact is written with that contact's name, never the payload`, async (t) => {
    const {
      net, alice, bob, a, quiet,
    } = await friends(t, build);
    const hostile = 'plain text from another client <script>alert(1)</script>';
    net.inject(await keyOf(bob), await keyOf(alice), hostile);
    await quiet();

    const warnings = a.out.filter((l) => l.startsWith('⚠'));
    assert.deepEqual(warnings, ['⚠ Bob sent something that isn\'t a sealed message (from another app?). Not shown.']);
    assert.ok(!a.out.some((l) => l.includes('script')), 'the hostile text never reaches the screen');
  });

  test(`${build}: a group proposal is written as the command the owner can act on`, async (t) => {
    const net = makeNet(build);
    const ada = await makeUser(t, net, build);
    const bo = await makeUser(t, net, build);
    const a = attach(ada);
    const b = attach(bo);
    const quiet = () => quietAll(net, [a, b], [ada, bo]);
    await befriendAt(net, [a, b], [ada, bo], { aName: 'Bo', bName: 'Ada' });
    const group = await ada.engine.createGroup('Crew', 'member-proposals');
    await ada.engine.inviteToGroup(group.id, (await ada.engine.contacts())[0].id);
    await quiet();
    await bo.engine.acceptGroupInvite(group.id);
    await quiet();

    const byLink = ada.driver.capabilities.groupIntroduction === 'link';
    const proposed = byLink ? 'fake-invite:'.padEnd(44, 'a') : 'fake:'.padEnd(37, 'a');
    await bo.engine.proposeToGroup(group.id, byLink ? { name: 'Cy ‮evil', link: proposed } : { name: 'Cy ‮evil', address: proposed });
    await quiet();

    const line = a.out.find((l) => l.includes('proposes adding'));
    assert.equal(line, `Bo proposes adding Cy �evil to a group you own. ${byLink ? '/connect' : '/add'} ${proposed} Cy �evil, then /group invite once keys are exchanged.`);
  });

  test(`${build}: an image is a placeholder line only; the terminal never fetches or writes it`, async (t) => {
    const {
      net, alice, bob, a, quiet,
    } = await friends(t, build);
    const fetched = [];
    alice.engine.on('imageData', (e) => fetched.push(e));
    const aliceOnBob = (await bob.engine.contacts())[0].id;
    await bob.engine.sendImage(aliceOnBob, png(40 * 1024));
    await quiet();

    assert.ok(a.out.some((l) => /^\[\d\d:\d\d\] Bob: \[image 40 KB, view in the app\]$/.test(l)), a.out.join('\n'));
    assert.equal(fetched.length, 0, 'nothing is fetched');
    if (alice.driver.capabilities.media === 'file') assert.equal(net.wire.filter((w) => w.kind === 'file').length, 0);
    const sources = ['terminal/controller.js', 'terminal/format.js'].map((rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8'));
    for (const src of sources) assert.doesNotMatch(src, /node:fs|fetchImage|writeFile/);
  });

  test(`${build}: a kept image prints one placeholder line in its place among the history lines, once`, async (t) => {
    const {
      alice, bob, a, quiet,
    } = await friends(t, build);
    const aliceOnBob = (await bob.engine.contacts())[0].id;
    await bob.engine.send(aliceOnBob, 'before');
    await quiet();
    await bob.engine.sendImage(aliceOnBob, png(40 * 1024));
    await quiet();
    await bob.engine.send(aliceOnBob, 'after');
    await quiet();
    const bodies = (out) => out.filter((l) => /^\[\d\d:\d\d\] Bob: /.test(l)).map((l) => l.replace(/^\[\d\d:\d\d\] Bob: /, ''));
    const shown = ['before', '[image 40 KB, view in the app]', 'after'];

    a.out.length = 0;
    await a.run('/chat Bob');
    assert.deepEqual(bodies(a.out), shown, 'the live lines, the image once');

    const restarted = attach(alice);
    await restarted.run('/chat Bob');
    assert.deepEqual(bodies(restarted.out), shown, 'from history alone');
  });
}

test('tox-like: a reaction is a short "reacted" line quoting the message, never the frame', async (t) => {
  const {
    bob, a, quiet,
  } = await friends(t, 'tox-like');
  const received = [];
  bob.engine.on('message', (e) => received.push(e));
  await a.run('/chat Bob');
  await a.run('meet at the harbour');
  await quiet();
  const aliceOnBob = (await bob.engine.contacts())[0].id;
  const { target } = received[0];

  await bob.engine.sendReaction(aliceOnBob, 'AAAAAAAAAAAAAAAAAAAAAA', 'sad');
  await bob.engine.sendReaction(aliceOnBob, target, 'heart');
  await quiet();
  await bob.engine.sendReaction(aliceOnBob, target, null);
  await quiet();

  const reactions = a.out.filter((l) => l.includes('reaction') || l.includes('reacted'));
  assert.deepEqual(reactions, [
    '  Bob reacted ♥ to "meet at the harbour"',
    '  Bob took back their reaction to "meet at the harbour"',
  ]);
  assert.ok(!a.out.some((l) => l.includes('r1{')), 'the frame never reaches the screen');
});

test('imagePlaceholder gives the size in words, whatever the peer announced', () => {
  assert.equal(imagePlaceholder(40 * 1024), '[image 40 KB, view in the app]');
  assert.equal(imagePlaceholder(512), '[image 512 B, view in the app]');
  assert.equal(imagePlaceholder('\u001b[2J'), '[image 0 B, view in the app]');
});
