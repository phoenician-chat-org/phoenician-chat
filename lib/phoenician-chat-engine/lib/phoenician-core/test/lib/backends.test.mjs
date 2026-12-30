// Contract tests for the storage-backend interface (get/set/remove/setMany)
// that js/lib/store.js is built on. Run once per backend so any future
// backend (e.g. a filesystem one for a desktop port, or chrome.storage.local
// for the extension) is held to the same contract without duplicating the
// test bodies, and so a change to one backend that silently breaks the
// contract is caught here rather than downstream in store.js's own tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupDom } from '../helpers/setup-dom.mjs';
import { createMemoryBackend } from '../../js/lib/backends/memory.js';
import { createLocalStorageBackend } from '../../js/lib/backends/localStorage.js';

function runBackendContract(name, makeBackend) {
  test(`${name} backend: get() returns undefined for a missing key`, async () => {
    const backend = makeBackend();
    assert.equal(await backend.get('nope'), undefined);
  });

  test(`${name} backend: set()/get() round-trips structured values`, async () => {
    const backend = makeBackend();
    await backend.set('str', 'hello');
    await backend.set('num', 42);
    await backend.set('bool', true);
    await backend.set('arr', [1, 'two', { three: 3 }]);
    await backend.set('obj', { a: 1, b: [2, 3], c: null });

    assert.equal(await backend.get('str'), 'hello');
    assert.equal(await backend.get('num'), 42);
    assert.equal(await backend.get('bool'), true);
    assert.deepEqual(await backend.get('arr'), [1, 'two', { three: 3 }]);
    assert.deepEqual(await backend.get('obj'), { a: 1, b: [2, 3], c: null });
  });

  test(`${name} backend: set() overwrites a previous value`, async () => {
    const backend = makeBackend();
    await backend.set('key', 'first');
    await backend.set('key', 'second');
    assert.equal(await backend.get('key'), 'second');
  });

  test(`${name} backend: remove() with a single key deletes it`, async () => {
    const backend = makeBackend();
    await backend.set('key', 'value');
    await backend.remove('key');
    assert.equal(await backend.get('key'), undefined);
  });

  test(`${name} backend: remove() with an array deletes all listed keys and leaves others`, async () => {
    const backend = makeBackend();
    await backend.set('a', 1);
    await backend.set('b', 2);
    await backend.set('c', 3);
    await backend.remove(['a', 'c']);
    assert.equal(await backend.get('a'), undefined);
    assert.equal(await backend.get('b'), 2);
    assert.equal(await backend.get('c'), undefined);
  });

  test(`${name} backend: remove() of a missing key is a no-op, not an error`, async () => {
    const backend = makeBackend();
    await assert.doesNotReject(backend.remove('nope'));
  });

  test(`${name} backend: setMany() sets every entry and leaves untouched keys alone`, async () => {
    const backend = makeBackend();
    await backend.set('untouched', 'still here');
    await backend.setMany({ a: 1, b: 'two', c: [3] });

    assert.equal(await backend.get('a'), 1);
    assert.equal(await backend.get('b'), 'two');
    assert.deepEqual(await backend.get('c'), [3]);
    assert.equal(await backend.get('untouched'), 'still here');
  });

  test(`${name} backend: setMany() overwrites existing keys among the entries`, async () => {
    const backend = makeBackend();
    await backend.set('a', 'old');
    await backend.setMany({ a: 'new', b: 'fresh' });
    assert.equal(await backend.get('a'), 'new');
    assert.equal(await backend.get('b'), 'fresh');
  });
}

setupDom();

runBackendContract('memory', () => createMemoryBackend());
runBackendContract('localStorage', () => {
  localStorage.clear();
  return createLocalStorageBackend();
});

// --- localStorage-specific: corrupt-value handling ---------------------------
// Not part of the shared contract above - it's about localStorage's storage
// model specifically (arbitrary strings that may not be valid JSON). A
// structured backend like chrome.storage.local, or a future filesystem
// backend that always round-trips its own writes, has no equivalent failure
// mode, so this isn't something every backend needs to be held to.
test('localStorage backend: get() treats a non-JSON stored value as missing, not an error', async () => {
  localStorage.clear();
  localStorage.setItem('bad', 'not json');
  const backend = createLocalStorageBackend();
  assert.equal(await backend.get('bad'), undefined);
});
