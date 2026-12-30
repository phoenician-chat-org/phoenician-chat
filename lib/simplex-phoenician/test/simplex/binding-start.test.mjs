import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createNativeSimplex } from '../../src/simplex/binding.js';
import { createSimplexDriver } from '../../src/simplex/driver.js';

const PROXY = { proxyHost: '127.0.0.1', proxyPort: 9050 };
const PROXY_ADDRESS = '127.0.0.1:9050';
const STOPPED = JSON.stringify({ result: { type: 'chatStopped' } });
const refusal = (type) => JSON.stringify({ error: { type: 'error', errorType: { type } } });
const reply = (result) => JSON.stringify({ result });

const scratch = path.join(process.cwd(), 'build', 'test-tmp');
after(() => fs.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

async function dbPrefix() {
  await fs.mkdir(scratch, { recursive: true });
  const dir = await fs.mkdtemp(path.join(scratch, 'start-'));
  return `/${path.relative(path.parse(dir).root, dir).split(path.sep).join('/')}/p`;
}

function fakeAddon({
  hasUser = false, result = '{"type":"ok"}', stopped = STOPPED, openRejects = null,
  startRecvThrows = false, refuse = null, replies = {}, keepsProxy = true, stopReply = STOPPED, closeRejects = false, closeLeaves = '',
} = {}) {
  const calls = [];
  const seen = new Map();
  let user = hasUser;
  let networkConfig = { socksMode: 'always', smpProxyMode: 'unknown', smpProxyFallback: 'allow' };
  let startedWith = null;
  let filesFolder = null;
  let startedInFolder = null;
  const answer = (command) => {
    const verb = command.split(' ', 1)[0] === '/_create' ? '/_create user' : command.split(' ', 1)[0];
    const nth = seen.get(verb) ?? 0;
    seen.set(verb, nth + 1);
    if (refuse && refuse[0] === verb && (refuse[1] ?? 0) === nth) return refusal('refused');
    switch (verb) {
      case '/u':
        return user ? reply({ type: 'activeUser', user: { userId: 1 } }) : refusal('noActiveUser');
      case '/_create user':
        user = true;
        return reply({ type: 'activeUser', user: { userId: 1 } });
      case '/network':
        return reply({ type: 'networkConfig', networkConfig });
      case '/_network': {
        const wanted = JSON.parse(command.slice('/_network '.length));
        networkConfig = keepsProxy ? wanted : { ...wanted, socksProxy: undefined };
        return reply({ type: 'cmdOk' });
      }
      case '/_files_folder':
        filesFolder = command.slice('/_files_folder '.length);
        return reply({ type: 'cmdOk' });
      case '/_start':
        startedInFolder = filesFolder;
        startedWith = { ...networkConfig };
        return reply({ type: 'chatStarted' });
      case '/_stop':
        return stopReply;
      default:
        return replies[verb] ?? refusal('unexpectedCommand');
    }
  };
  return {
    calls,
    get startedWith() { return startedWith; },
    get startedInFolder() { return startedInFolder; },
    init() { calls.push('init'); },
    async open() {
      calls.push('open');
      if (openRejects) throw Object.assign(new Error('open failed'), { code: openRejects });
      return { handle: {}, result, stopped };
    },
    async sendCmd(_handle, command) {
      const verb = command.startsWith('/_create user') ? '/_create user' : command.split(' ', 1)[0];
      calls.push(verb);
      return answer(command);
    },
    startRecv() {
      calls.push('startRecv');
      if (startRecvThrows) throw new Error('no receive thread');
    },
    async close() {
      calls.push('close');
      if (closeRejects) throw new Error('close rejected');
      return closeLeaves;
    },
  };
}

async function failedStart(flaws, { fresh = false, network = PROXY } = {}) {
  const addon = fakeAddon(flaws);
  const sx = createNativeSimplex({
    dbPrefix: await dbPrefix(), dbKey: randomBytes(32), fresh, network, addon,
  });
  let error = null;
  await sx.start().catch((err) => { error = err; });
  assert.ok(error, 'the start was rejected');
  assert.equal(sx.running, false);
  return { addon, sx, error };
}

const endsStoppedAndClosed = (calls) => assert.deepEqual(calls.slice(-2), ['/_stop', 'close']);
const neverStarted = (calls) => assert.equal(calls.includes('/_start'), false);

test('a good start configures a stopped controller and starts it with the proxy applied', async () => {
  const addon = fakeAddon();
  const sx = createNativeSimplex({
    dbPrefix: await dbPrefix(), dbKey: randomBytes(32), network: PROXY, addon,
  });
  await sx.start();
  assert.equal(sx.running, true);
  assert.deepEqual(addon.calls, ['open', 'startRecv', '/u', '/_create user', '/_files_folder', '/network', '/_network', '/network', '/_start']);
  assert.equal(addon.startedWith.socksProxy, PROXY_ADDRESS);
  assert.equal(addon.startedInFolder, '/proc/self');
  await sx.stop();
  endsStoppedAndClosed(addon.calls);
});

test('an existing profile and a fresh one start with the same files folder', async () => {
  for (const [hasUser, fresh] of [[true, false], [false, true]]) {
    const addon = fakeAddon({ hasUser });
    const sx = createNativeSimplex({ dbPrefix: await dbPrefix(), dbKey: randomBytes(32), fresh, addon });
    await sx.start();
    await sx.stop();
    assert.equal(addon.startedInFolder, '/proc/self');
    assert.equal(addon.calls.filter((c) => c === '/_files_folder').length, 1);
  }
});

test('a given addon is not initialised by the binding', async () => {
  const addon = fakeAddon();
  const sx = createNativeSimplex({ dbPrefix: await dbPrefix(), dbKey: randomBytes(32), addon });
  await sx.start();
  await sx.stop();
  assert.equal(addon.calls.includes('init'), false);
});

const FAILURE_POINTS = [
  ['the receive thread does not start', { startRecvThrows: true }, undefined],
  ['the user lookup is refused', { refuse: ['/u'] }, 'refused'],
  ['the user is not created', { refuse: ['/_create user'] }, 'refused'],
  ['the files folder is not taken', { refuse: ['/_files_folder'] }, 'refused'],
  ['the network settings are not read', { refuse: ['/network', 0] }, 'refused'],
  ['the network settings are not taken', { refuse: ['/_network'] }, 'refused'],
  ['the network settings are not read back', { refuse: ['/network', 1] }, 'refused'],
  ['the proxy read back is not the one given', { keepsProxy: false }, 'proxyNotApplied'],
];

for (const [name, flaws, code] of FAILURE_POINTS) {
  test(`a start fails closed when ${name}`, async () => {
    const { addon, sx, error } = await failedStart(flaws);
    assert.equal(error.code, code);
    assert.equal(error.fatal, undefined);
    neverStarted(addon.calls);
    endsStoppedAndClosed(addon.calls);
    await assert.rejects(sx.address());
    await sx.stop();
    assert.equal(addon.calls.filter((c) => c === 'close').length, 1);
  });
}

test('a refused start is stopped and closed, and was sent only after the proxy was read back', async () => {
  const { addon, error } = await failedStart({ refuse: ['/_start'] });
  assert.equal(error.code, 'refused');
  assert.equal(error.fatal, undefined);
  assert.deepEqual(addon.calls.slice(-5), ['/_network', '/network', '/_start', '/_stop', 'close']);
});

test('an open result that cannot be read closes without a controller to stop', async () => {
  const { addon, error } = await failedStart({ result: 'not json', stopped: '' });
  assert.equal(error.code, 'badJson');
  assert.deepEqual(addon.calls, ['open', 'close']);
});

test('a failed migration with no controller closes and reports the migration', async () => {
  const { addon, error } = await failedStart({ result: '{"type":"errorNotADatabase"}', stopped: '' });
  assert.equal(error.code, 'notADatabase');
  assert.equal(error.fatal, undefined);
  assert.deepEqual(addon.calls, ['open', 'close']);
});

test('a failed migration with a controller stops it and closes', async () => {
  const { addon, error } = await failedStart({ result: '{"type":"errorMigration"}' });
  assert.equal(error.code, 'errorMigration');
  assert.equal(error.fatal, undefined);
  assert.deepEqual(addon.calls, ['open', '/_stop', 'close']);
});

test('a failed migration whose close fails reports the close and keeps the migration as its cause', async () => {
  const { error } = await failedStart({ result: '{"type":"errorNotADatabase"}', stopped: '', closeLeaves: 'busy' });
  assert.equal(error.code, 'closeFailed');
  assert.equal(error.fatal, undefined);
  assert.equal(error.cause.code, 'notADatabase');
});

for (const [name, stopped] of [['is not a stop', reply({ type: 'cmdOk' })], ['cannot be read', 'not json'], ['is missing', null]]) {
  test(`an open whose stop reply ${name} is fatal, and the controller is stopped and closed`, async () => {
    const { addon, error } = await failedStart({ stopped });
    assert.equal(error.code, 'controllerNotStopped');
    assert.equal(error.fatal, true);
    assert.deepEqual(addon.calls, ['open', '/_stop', 'close']);
  });
}

test('a migration reported ok without a stopped controller is fatal', async () => {
  const { addon, error } = await failedStart({ stopped: '' });
  assert.equal(error.code, 'controllerNotStopped');
  assert.equal(error.fatal, true);
  neverStarted(addon.calls);
  assert.equal(addon.calls.at(-1), 'close');
});

test('an open rejected because the controller did not stop is fatal and sends nothing more', async () => {
  const { addon, error } = await failedStart({ openRejects: 'controllerNotStopped' });
  assert.equal(error.code, 'controllerNotStopped');
  assert.equal(error.fatal, true);
  assert.deepEqual(addon.calls, ['open']);
});

test('an open rejected for another reason is not fatal', async () => {
  const { addon, error } = await failedStart({ openRejects: 'noResponse' });
  assert.equal(error.code, 'noResponse');
  assert.equal(error.fatal, undefined);
  assert.deepEqual(addon.calls, ['open']);
});

const CLOSE_FLAWS = [
  ['close rejects', { closeRejects: true }, 'closeFailed', undefined],
  ['close returns text', { closeLeaves: 'database is locked' }, 'closeFailed', undefined],
  ['the stop is not confirmed', { stopReply: refusal('refused') }, 'controllerNotStopped', true],
  ['the stop is not confirmed and close rejects', { stopReply: 'not json', closeRejects: true }, 'controllerNotStopped', true],
];

for (const [name, flaws, code, fatal] of CLOSE_FLAWS) {
  test(`a failed start reports it when ${name}, with the start error as its cause`, async () => {
    const { addon, error } = await failedStart({ keepsProxy: false, ...flaws });
    assert.equal(error.code, code);
    assert.equal(error.fatal, fatal);
    assert.equal(error.cause.code, 'proxyNotApplied');
    neverStarted(addon.calls);
    endsStoppedAndClosed(addon.calls);
  });

  test(`stop() reports it when ${name}`, async () => {
    const addon = fakeAddon(flaws);
    const sx = createNativeSimplex({
      dbPrefix: await dbPrefix(), dbKey: randomBytes(32), network: PROXY, addon,
    });
    await sx.start();
    await assert.rejects(sx.stop(), (err) => err.code === code && err.fatal === fatal);
    assert.equal(sx.running, false);
    endsStoppedAndClosed(addon.calls);
  });
}

test('a fresh start and an existing one send the same commands in the same order, apart from creating the user', async () => {
  const lists = [];
  for (const fresh of [true, false]) {
    const addon = fakeAddon({ hasUser: !fresh });
    const sx = createNativeSimplex({
      dbPrefix: await dbPrefix(), dbKey: randomBytes(32), fresh, network: PROXY, addon,
    });
    await sx.start();
    await sx.stop();
    lists.push(addon.calls);
  }
  const [freshCalls, existingCalls] = lists;
  assert.equal(freshCalls.includes('/_create user'), true);
  assert.equal(existingCalls.includes('/_create user'), false);
  assert.deepEqual(freshCalls.filter((c) => c !== '/_create user'), existingCalls);
  for (const calls of lists) assert.deepEqual(calls.slice(0, 2), ['open', 'startRecv']);
});

test('the driver passes a fatal start error on unchanged and stays stopped', async () => {
  const addon = fakeAddon({ stopped: 'not json' });
  const driver = createSimplexDriver({
    createSimplex: (options) => createNativeSimplex({ ...options, dbPrefix: prefix, addon }),
    network: PROXY,
  });
  const prefix = await dbPrefix();
  const conn = driver.open({
    identity: await driver.mintIdentity(), fresh: true, dataDir: path.dirname(prefix), slotId: '0123456789abcdef', half: 'tor',
  });
  await assert.rejects(conn.start(), (err) => err.code === 'controllerNotStopped' && err.fatal === true);
  await conn.stop();
  assert.deepEqual(addon.calls, ['open', '/_stop', 'close']);
});

const agentRefusal = (agentError) => JSON.stringify({ error: { type: 'errorAgent', agentError } });

async function refusedInvitation(agentError) {
  const addon = fakeAddon({ replies: { '/_connect': agentRefusal(agentError) } });
  const sx = createNativeSimplex({ dbPrefix: await dbPrefix(), dbKey: randomBytes(32), network: PROXY, addon });
  await sx.start();
  const error = await sx.createInvitation().then(() => null, (err) => err);
  await sx.stop();
  return error;
}

test('a relay that cannot be reached is refused as BROKER with the broker reason', async () => {
  const error = await refusedInvitation({ type: 'BROKER', brokerAddress: 'smp://relay.example', brokerErr: { type: 'NETWORK' } });
  assert.equal(error.code, 'BROKER');
  assert.equal(error.reason, 'NETWORK');
  assert.equal(error.message.includes('relay.example'), false);
});

test('a broker reason that is not a plain word is left out', async () => {
  const error = await refusedInvitation({ type: 'BROKER', brokerErr: { type: 'NET WORK\nforged' } });
  assert.equal(error.code, 'BROKER');
  assert.equal(error.reason, undefined);
});

test('an agent refusal other than BROKER carries no reason', async () => {
  const error = await refusedInvitation({ type: 'CMD', cmdErr: 'PROHIBITED' });
  assert.equal(error.code, 'CMD');
  assert.equal(error.reason, undefined);
});
