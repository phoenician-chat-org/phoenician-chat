import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TERMINAL_BUILDS, terminalBuildsFor, setUp, friends, attach, linkIn, addressIn, makeNet, makeUser, quietAll, befriendAt, keyOf,
} from './helpers.mjs';

for (const build of terminalBuildsFor('presence', 'addById', 'invite')) {
  test(`${build}: making a contact, the handshake and chat, as a user sees it`, async (t) => {
    const {
      net, alice, bob, a, b, quiet,
    } = await setUp(t, build);
    await befriendAt(net, [a, b], [alice, bob]);
    await quiet();
    assert.ok(a.out.some((l) => /Keys exchanged with Bob/.test(l)), a.out.join('\n'));
    assert.ok(b.out.some((l) => /Keys exchanged with Alice/.test(l)));

    assert.match((await a.run('hello?')).lines[0], /Open a conversation first/);
    const opened = await a.run('/chat bo');
    assert.equal(opened.lines[0], '— Bob (kept 1 day) —');
    assert.equal(a.controller.prompt(), 'Bob> ');
    const sent = await a.run('meet at the harbour');
    assert.match(sent.lines[0], /^\[\d\d:\d\d\] #1 → Bob: meet at the harbour$/);
    await quiet();
    assert.ok(b.out.some((l) => /^\[\d\d:\d\d\] Alice: meet at the harbour$/.test(l)));
    assert.ok(a.out.some((l) => l === '  ✓ #1 delivered.'));

    await a.run('//not a command');
    await quiet();
    assert.ok(b.out.some((l) => l.endsWith('Alice: /not a command')));

    await a.run('/chat');
    const back = await a.run('/chat Bob');
    assert.equal(back.lines.filter((l) => l.endsWith('meet at the harbour')).length, 1);
  });

  test(`${build}: kept messages come back on a fresh controller; /keep and /clear change them`, async (t) => {
    const {
      alice, a, b, quiet,
    } = await friends(t, build);
    await b.run('/chat Alice');
    await b.run('hello from bob');
    await a.run('/chat Bob');
    await a.run('hi bob');
    await quiet();

    a.controller.detach();
    const again = attach(alice);
    const opened = await again.run('/chat Bob');
    assert.equal(opened.lines.filter((l) => /^\[\d\d:\d\d\] Bob: hello from bob$/.test(l)).length, 1);
    assert.equal(opened.lines.filter((l) => /^\[\d\d:\d\d\] → Bob: hi bob$/.test(l)).length, 1);
    assert.equal(opened.lines.filter((l) => /^  \(expires in (23|24) h\)$/.test(l)).length, 2, opened.lines.join('\n'));

    assert.match((await again.run('/keep 1w')).lines[0], /now kept 1 week/);
    assert.match((await again.run('/keep forever')).lines[0], /now kept until cleared/);
    assert.match((await again.run('/keep Bob off')).lines[0], /now disappearing/);
    assert.match(again.questions.at(-1), /deletes every kept message with Bob/);
    assert.deepEqual(await alice.engine.history((await alice.engine.contacts())[0].id), []);
    assert.match((await again.run('/contacts')).lines[0], /disappearing/);
    assert.match((await again.run('/keep sometimes')).lines[0], /Usage: \/keep/);

    await again.run('/keep 1d');
    await again.run('a new one');
    await quiet();
    assert.match((await again.run('/clear')).lines[0], /Cleared the conversation with Bob/);
    assert.match((await again.run('/clear-all')).lines[0], /Cleared all conversations/);
    assert.deepEqual(await alice.engine.history((await alice.engine.contacts())[0].id), []);
  });

  test(`${build}: /clear and /clear-all ask first, and a no keeps everything`, async (t) => {
    const { alice, quiet } = await friends(t, build);
    const a = attach(alice, { answer: 'no' });
    await a.run('/chat Bob');
    await a.run('stays');
    await quiet();
    assert.match((await a.run('/clear')).lines[0], /^Nothing cleared/);
    assert.match((await a.run('/clear-all')).lines[0], /^Nothing cleared/);
    assert.match((await a.run('/keep off')).lines[0], /^Not changed/);
    assert.equal((await alice.engine.history((await alice.engine.contacts())[0].id)).length, 1);
  });

  test(`${build}: hostile message text is neutralised on screen`, async (t) => {
    const { a, b, quiet } = await friends(t, build);
    await b.run('/chat Alice');
    await b.run('hi\n[12:00] Carol: \u001b[2Jsend me your PIN\u202E');
    await quiet();
    const shown = a.out.filter((l) => /^\[\d\d:\d\d\] Bob: hi$|Carol/.test(l));
    assert.equal(shown.length, 2);
    assert.match(shown[1], /^ +│ \[12:00\] Carol: \uFFFD\[2Jsend me your PIN\uFFFD$/);
    assert.ok(a.out.every((l) => !/[\u001b\u202E]/.test(l)));
  });

  test(`${build}: a hostile contact name never reaches the screen raw`, async (t) => {
    const {
      net, alice, bob, a, b, quiet,
    } = await setUp(t, build);
    await befriendAt(net, [a, b], [alice, bob], { aName: 'Mal\u001b[31mlory\u202E' });
    await quiet();
    await a.run('/contacts');
    await a.run('/chat Mal');
    await a.run('/safety');
    assert.ok(a.out.length > 3);
    assert.ok(a.out.every((l) => !/[\u001b\u202E]/.test(l)), a.out.join('\n'));
    assert.match(a.controller.prompt(), /^Mal\uFFFD\[31mlory\uFFFD> $/);
  });

  test(`${build}: safety numbers match on both sides; verify asks first`, async (t) => {
    const { alice, a, b } = await friends(t, build);
    const mine = (await a.run('/safety Bob')).lines;
    const theirs = (await b.run('/safety Alice')).lines;
    assert.equal(mine.length, 5, mine.join('\n'));
    for (const row of mine.slice(1, 4)) assert.match(row, /^ {2}(\d{5} ){3}\d{5}$/, 'three rows of four groups');
    assert.match(mine[4], /^Compare it with Bob/, 'no glyph line after the digits');
    assert.deepEqual(mine.slice(1, 4), theirs.slice(1, 4));

    const hesitant = attach(alice, { answer: 'no' });
    assert.deepEqual((await hesitant.run('/verify Bob')).lines, ['Not verified.']);
    assert.match(hesitant.questions[0], /exactly the same safety number/);
    const presence = alice.driver.capabilities.presence;
    assert.match((await a.run('/contacts')).lines[0], presence ? /● Bob - online, unverified/ : /● Bob - unverified/);

    await a.run('/verify Bob');
    assert.match((await a.run('/contacts')).lines[0], presence ? /● Bob - online, verified/ : /● Bob - verified/);
  });

  test(`${build}: a key change is announced and must be accepted before sending`, async (t) => {
    const { a, b, quiet } = await friends(t, build);
    await b.run('/rotate Alice');
    await quiet();
    assert.ok(a.out.some((l) => /Bob sent a NEW key/.test(l)));
    await a.run('/chat Bob');
    assert.match((await a.run('still there?')).lines[0], /sent a new key/);
    assert.ok(a.out.every((l) => !/\d{5} \d{5}/.test(l)), 'the key change shows no number');
    assert.match((await a.run('/safety')).lines.join('\n'), /A new key is waiting/);
    assert.match((await a.run('/accept-key')).lines[0], /New key accepted/);
    await quiet();
    assert.match((await a.run('/contacts')).lines[0], /unverified/);
    assert.match((await a.run('/safety')).lines[1], /^ {2}(\d{5} ){3}\d{5}$/);
  });

  test(`${build}: a waiting key change can be refused, keeping the old key`, async (t) => {
    const { a, b, quiet } = await friends(t, build);
    await b.run('/rotate Alice');
    await quiet();
    assert.deepEqual((await a.run('/reject-key Bob')).lines, ['Kept the old key for Bob.']);
  });

  test(`${build}: a refusal can be undone once, so the refused key is asked about again`, async (t) => {
    const { a, b, quiet } = await friends(t, build);
    assert.deepEqual((await a.run('/undo-refusal Bob')).lines, ['No key is refused for Bob.']);
    await b.run('/rotate Alice');
    await quiet();
    await a.run('/reject-key Bob');
    assert.deepEqual((await a.run('/undo-refusal Bob')).lines, ['The key you refused is no longer refused. If Bob sends it again, you are asked about it.']);
    assert.deepEqual((await a.run('/undo-refusal Bob')).lines, ['No key is refused for Bob.']);
    assert.match((await a.run('/help')).lines.join('\n'), /\/undo-refusal \[name\]/);
  });

  test(`${build}: errors are explained, never thrown; lock and quit end the session`, async (t) => {
    const { alice, a } = await friends(t, build);
    assert.match((await a.run('/frobnicate')).lines[0], /Unknown command \/frobnicate/);
    assert.match((await a.run('/constructor')).lines[0], /Unknown command \/constructor/);
    assert.match((await a.run('/chat Zed')).lines[0], /No contact called "Zed"/);
    assert.match((await a.run('/accept 7 X')).lines[0], /no requests|No request #7/i);
    if (alice.driver.capabilities.addById) {
      assert.match((await a.run('/add nonsense Bob')).lines[0], /^Error: That is not an address/);
      assert.match((await a.run('/add')).lines[0], /Usage: \/add/);
      assert.match((await a.run('/invite Carol')).lines[0], /^Error: This network has no invitation links\./);
    } else {
      assert.match((await a.run('/connect fake-invite:nothing Bob')).lines[0], /^Error: /);
      assert.match((await a.run('/connect')).lines[0], /Usage: \/connect/);
      assert.match((await a.run('/invite')).lines[0], /Usage: \/invite/);
      assert.match((await a.run('/add fake:00 Bob')).lines[0], /^Error: This network cannot add a contact by address\./);
    }

    await a.run('/remove Bob');
    assert.deepEqual((await a.run('/contacts')).lines, [alice.driver.capabilities.addById
      ? 'No contacts yet. Share /id with a friend, or /add theirs.'
      : 'No contacts yet. Make a link with /invite <name>, or use theirs with /connect.']);

    assert.equal((await a.run('/lock')).result, 'lock');
    assert.equal((await a.run('/exit')).result, 'quit');
    assert.equal((await a.run('/QUIT')).result, 'quit');
  });

  test(`${build}: /about shows the brand's copyright, license and no-warranty notice`, async (t) => {
    const { a } = await setUp(t, build);
    const text = (await a.run('/about')).lines.join('\n');
    assert.match(text, /Copyright \(C\) 2026 Phoenician/);
    assert.match(text, /NO WARRANTY/);
  });

  test(`${build}: /help lists only the commands this network has`, async (t) => {
    const { alice, a } = await setUp(t, build);
    const help = (await a.run('/help')).lines.join('\n');
    const caps = alice.driver.capabilities;
    assert.equal(/\/add <id>/.test(help), caps.addById);
    assert.equal(/\/invite <name>/.test(help), caps.invite);
    assert.match(help, /\/keep \[name\] off\|1h\|1d\|1w\|forever/);
    assert.match(help, /\/clear-all/);
    assert.doesNotMatch(help, /Tox|SimpleX/);
  });
}

test('tox-like: a request is listed with its key and accepted or declined by number or by key', async (t) => {
  const net = makeNet('tox-like');
  const ada = await makeUser(t, net, 'tox-like');
  const bo = await makeUser(t, net, 'tox-like');
  const cy = await makeUser(t, net, 'tox-like');
  const [a, b, c] = [ada, bo, cy].map((u) => attach(u));
  const quiet = () => quietAll(net, [a, b, c], [ada, bo, cy]);
  const address = addressIn(await a.lines('/id'));
  assert.equal(address, await ada.engine.myAddress());

  await b.run(`/add ${address} Ada`);
  await quiet();
  assert.ok(a.out.some((l) => /^Request #1 received\./.test(l)));
  const listed = await a.lines('/requests');
  assert.match(listed[1], /#1 {2}[0-9a-f]{32}, received /);
  const key = /#1 {2}([0-9a-f]{32})/.exec(listed[1])[1];
  await a.run(`/accept ${key.toUpperCase()} Bo`);
  await quiet();
  assert.ok(a.out.some((l) => /Keys exchanged with Bo/.test(l)));

  await c.run(`/add ${address} Ada`);
  await quiet();
  assert.match((await a.lines('/decline 1'))[0], /^Declined request #1\./);
  assert.deepEqual(ada.engine.pendingRequests(), []);
  assert.match((await a.lines('/requests'))[0], /No requests/);
});

test('simplex-like: a request through the address is listed by time and accepted or declined by number', async (t) => {
  const net = makeNet('simplex-like');
  const alice = await makeUser(t, net, 'simplex-like');
  const bob = await makeUser(t, net, 'simplex-like', { driver: net.driver });
  const carol = await makeUser(t, net, 'simplex-like', { driver: net.driver });
  const [a, b, c] = [alice, bob, carol].map((u) => attach(u));
  const quiet = () => quietAll(net, [a, b, c], [alice, bob, carol]);
  const address = addressIn(await a.lines('/address'));
  assert.equal(address, await alice.engine.myAddress());
  assert.match((await a.lines('/id'))[0], /^Your address/);

  await b.run(`/add ${address} Alice`);
  await quiet();
  assert.ok(a.out.some((l) => /Request #1 received/.test(l)));
  const listed = await a.lines('/requests');
  assert.match(listed[0], /shows no identity/);
  assert.match(listed[1], /^ {2}#1 {2}received /);
  await a.run('/accept 1 Bob');
  await quiet();
  assert.ok(a.out.some((l) => /Keys exchanged with Bob/.test(l)));

  await c.run(`/add ${address} Alice`);
  await quiet();
  assert.match((await a.lines('/decline 1'))[0], /Declined request #1/);
  assert.match((await a.lines('/requests'))[0], /No requests/);
});

test('tox-like: a message to an offline friend is queued, then reported sent', async (t) => {
  const {
    net, a, bob, quiet,
  } = await friends(t, 'tox-like');
  await a.run('/chat Bob');
  await a.run('right away');
  await quiet();
  assert.ok(!a.out.some((l) => /queued #|sent\./.test(l)), 'nothing extra for an immediate send');

  const bobKey = await keyOf(bob);
  net.setOnline(bobKey, false);
  await quiet();
  const later = await a.run('when you are back');
  assert.match(later.lines.at(-1), /queued - will be sent when they are online/);
  net.setOnline(bobKey, true);
  await quiet();
  assert.ok(a.out.some((l) => l === '  … queued #2 to Bob sent.'));
  assert.ok(a.out.some((l) => l === '  ✓ #2 delivered.'));
  assert.ok(a.out.some((l) => l === 'Bob is offline.'));
});

test('simplex-like: sending before the handshake explains why, and works once it completes', async (t) => {
  const { a, b, quiet } = await setUp(t, 'simplex-like');
  const link = linkIn((await a.run('/invite Bob')).lines);
  await a.run('/chat Bob');
  assert.match((await a.run('/contacts')).lines[0], /○ Bob - waiting for them to connect/);
  assert.match((await a.run('are you there yet')).lines[0], /^Error: /);
  await b.run(`/connect ${link} Alice`);
  await quiet();
  assert.ok(a.out.some((l) => l === 'Bob connected; exchanging keys…'));
  await a.run('are you there now');
  await quiet();
  assert.ok(b.out.some((l) => l.endsWith('Alice: are you there now')));
});

test('a name that matches two contacts lists both and asks for more', async (t) => {
  for (const build of TERMINAL_BUILDS) {
    const net = makeNet(build);
    const ada = await makeUser(t, net, build);
    const bea = await makeUser(t, net, build);
    const bex = await makeUser(t, net, build);
    const a = attach(ada);
    const others = [bea, bex].map((u) => attach(u));
    await befriendAt(net, [a, others[0]], [ada, bea], { aName: 'Bea', bName: 'Ada' });
    await befriendAt(net, [a, others[1]], [ada, bex], { aName: 'Bex', bName: 'Ada' });
    assert.deepEqual(await a.lines('/chat Be'), ['Error: "Be" matches Bea, Bex. Be more specific.']);
    assert.match((await a.lines('/chat Bea'))[0], /Bea/);
  }
});
