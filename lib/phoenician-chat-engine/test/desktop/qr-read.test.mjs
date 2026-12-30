import test from 'node:test';
import assert from 'node:assert/strict';
import { QR_READ_LIMITS, readQrImage, scanSize } from '../../desktop/renderer/qrRead.js';

test('the read limits have their fixed values', () => {
  assert.deepEqual({ ...QR_READ_LIMITS }, {
    maxInputBytes: 16 * 1024 * 1024, maxSide: 8192, maxPixels: 32_000_000, scanMaxSide: 2560, scanMaxPixels: 4_000_000, timeoutMs: 5000,
  });
});

test('scanSize keeps a phone screenshot and scales a large photo under both scan caps', () => {
  assert.deepEqual(scanSize(1080, 2400), { width: 1080, height: 2400 });
  const big = scanSize(4000, 4000);
  assert.ok(big.width * big.height <= QR_READ_LIMITS.scanMaxPixels);
  assert.ok(Math.max(big.width, big.height) <= QR_READ_LIMITS.scanMaxSide);
  const wide = scanSize(8000, 1000);
  assert.ok(wide.width <= QR_READ_LIMITS.scanMaxSide);
  assert.equal(wide.width / wide.height, 8);
  assert.deepEqual(scanSize(1, 1), { width: 1, height: 1 });
});

function workerFactory() {
  const made = [];
  const makeWorker = () => {
    const worker = {
      posted: [],
      terminated: false,
      onmessage: null,
      onerror: null,
      postMessage(data) { this.posted.push(data); },
      terminate() { this.terminated = true; },
      reply(data) { this.onmessage?.({ data }); },
    };
    made.push(worker);
    return worker;
  };
  return { made, makeWorker };
}

const blobOf = (size) => ({ size, slice() { return this; } });

test('an input over maxInputBytes is refused before any worker is made', async () => {
  const { made, makeWorker } = workerFactory();
  assert.deepEqual(await readQrImage(blobOf(17 * 1024 * 1024), { makeWorker }), { error: 'TOO_LARGE' });
  assert.deepEqual(await readQrImage(null, { makeWorker }), { error: 'FORMAT' });
  assert.equal(made.length, 0);
});

test('the blob goes to one worker, and the worker is terminated after its reply', async () => {
  const { made, makeWorker } = workerFactory();
  const blob = blobOf(1000);
  const reading = readQrImage(blob, { makeWorker });
  assert.equal(made.length, 1);
  assert.deepEqual(made[0].posted, [{ blob }]);
  made[0].reply({ text: 'tox:ABC' });
  assert.deepEqual(await reading, { text: 'tox:ABC' });
  assert.equal(made[0].terminated, true);
});

test('a worker that never answers is terminated at the timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { made, makeWorker } = workerFactory();
  const reading = readQrImage(blobOf(1000), { makeWorker });
  t.mock.timers.tick(QR_READ_LIMITS.timeoutMs - 1);
  assert.equal(made[0].terminated, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await reading, { error: 'TIMEOUT' });
  assert.equal(made[0].terminated, true);
});

test('a reply after the timeout changes nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { made, makeWorker } = workerFactory();
  const reading = readQrImage(blobOf(1000), { makeWorker });
  t.mock.timers.tick(QR_READ_LIMITS.timeoutMs);
  made[0].reply({ text: 'late' });
  assert.deepEqual(await reading, { error: 'TIMEOUT' });
});

test('a worker error, an unknown error and a reply with unprintable text are failures, never text', async () => {
  const { made, makeWorker } = workerFactory();
  const failing = readQrImage(blobOf(1000), { makeWorker });
  made[0].onerror?.({});
  assert.deepEqual(await failing, { error: 'FORMAT' });
  assert.equal(made[0].terminated, true);
  for (const data of [{ error: 'EXPLODED' }, { text: 'a\u0000b' }, { text: 42 }, null, 'tox:ABC']) {
    const reading = readQrImage(blobOf(1000), { makeWorker });
    made.at(-1).reply(data);
    const result = await reading;
    assert.equal(result.text, undefined);
    assert.ok(['FORMAT', 'NOT_FOUND'].includes(result.error));
  }
  for (const error of ['FORMAT', 'TOO_LARGE', 'NOT_FOUND', 'TIMEOUT']) {
    const reading = readQrImage(blobOf(1000), { makeWorker });
    made.at(-1).reply({ error });
    assert.deepEqual(await reading, { error });
  }
});

test('two reads at once make two workers, each answered on its own', async () => {
  const { made, makeWorker } = workerFactory();
  const first = readQrImage(blobOf(10), { makeWorker });
  const second = readQrImage(blobOf(20), { makeWorker });
  assert.equal(made.length, 2);
  made[1].reply({ text: 'second' });
  made[0].reply({ error: 'NOT_FOUND' });
  assert.deepEqual(await first, { error: 'NOT_FOUND' });
  assert.deepEqual(await second, { text: 'second' });
  assert.ok(made.every((w) => w.terminated));
});

test('a worker that cannot be made or posted to is FORMAT, and is terminated', async () => {
  assert.deepEqual(await readQrImage(blobOf(10), { makeWorker: () => { throw new Error('refused'); } }), { error: 'FORMAT' });
  const { made, makeWorker } = workerFactory();
  const failing = () => {
    const worker = makeWorker();
    worker.postMessage = () => { throw new Error('clone failed'); };
    return worker;
  };
  assert.deepEqual(await readQrImage(blobOf(10), { makeWorker: failing }), { error: 'FORMAT' });
  assert.equal(made[0].terminated, true);
});
