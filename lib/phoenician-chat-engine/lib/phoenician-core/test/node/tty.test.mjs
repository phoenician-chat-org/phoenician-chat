// Tests node/tty.js with a fake EventEmitter in place of a terminal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readLineFromStream, readSecretFromTty, bytesEqual, wipe } from '../../node/tty.js';

test('readSecretFromTty switches echo off before writing the prompt, and restores it after', async () => {
  const emitter = new EventEmitter();
  const events = [];
  const stream = {
    on: (...args) => emitter.on(...args),
    removeListener: (...args) => emitter.removeListener(...args),
    setRawMode: (on) => events.push(`raw:${on}`),
    resume: () => events.push('resume'),
    pause: () => events.push('pause'),
    destroy: () => events.push('destroy'),
  };
  const out = { write: (text) => events.push(`write:${text}`) };

  const promise = readSecretFromTty(stream, 'PIN: ', out);
  emitter.emit('data', Buffer.from('1234\r'));
  const result = await promise;

  assert.deepEqual([...result], [...Buffer.from('1234')]);
  assert.deepEqual(events, [
    'raw:true', 'write:PIN: ', 'resume',
    'raw:false', 'pause', 'destroy', 'write:\n',
  ]);
});

function fakeStream() {
  const emitter = new EventEmitter();
  return {
    on: (...args) => emitter.on(...args),
    removeListener: (...args) => emitter.removeListener(...args),
    emit: (...args) => emitter.emit(...args),
  };
}

function toBytes(str) {
  return Buffer.from(str, 'utf8');
}

test('readLineFromStream resolves with the typed bytes on Enter (LF)', async () => {
  const stream = fakeStream();
  const promise = readLineFromStream(stream);
  stream.emit('data', toBytes('1234'));
  stream.emit('data', Buffer.from([0x0a]));

  const result = await promise;
  assert.deepEqual([...result], [...toBytes('1234')]);
});

test('readLineFromStream resolves on CR as well as LF', async () => {
  const stream = fakeStream();
  const promise = readLineFromStream(stream);
  stream.emit('data', toBytes('abcd'));
  stream.emit('data', Buffer.from([0x0d]));

  const result = await promise;
  assert.deepEqual([...result], [...toBytes('abcd')]);
});

test('readLineFromStream handles backspace (0x7f) and delete (0x08)', async () => {
  const stream = fakeStream();
  const promise = readLineFromStream(stream);
  stream.emit('data', toBytes('12345'));
  stream.emit('data', Buffer.from([0x7f, 0x7f])); // backspace twice: "123"
  stream.emit('data', toBytes('99'));
  stream.emit('data', Buffer.from([0x08])); // delete once: "1239"
  stream.emit('data', Buffer.from([0x0a]));

  const result = await promise;
  assert.deepEqual([...result], [...toBytes('1239')]);
});

test('readLineFromStream rejects on Ctrl-C (0x03) and zeroes what was typed so far', async () => {
  const stream = fakeStream();
  const promise = readLineFromStream(stream);
  stream.emit('data', toBytes('secret'));
  stream.emit('data', Buffer.from([0x03]));

  await assert.rejects(promise, /Aborted/);
});

test('readLineFromStream zeroes every data chunk it read once the line ends', async () => {
  const stream = fakeStream();
  const promise = readLineFromStream(stream);
  const partial = toBytes('12');
  const final = Buffer.from('34\r');
  stream.emit('data', partial);
  stream.emit('data', final);

  const result = await promise;
  assert.deepEqual([...result], [...toBytes('1234')]);
  assert.deepEqual([...partial], [0, 0]);
  assert.deepEqual([...final], [0, 0, 0]);
});

test('readLineFromStream zeroes every data chunk it read on Ctrl-C', async () => {
  const stream = fakeStream();
  const promise = readLineFromStream(stream);
  const partial = toBytes('secret');
  const abort = Buffer.from([0x31, 0x03, 0x32]);
  stream.emit('data', partial);
  stream.emit('data', abort);

  await assert.rejects(promise, /Aborted/);
  assert.deepEqual([...partial], new Array(6).fill(0));
  assert.deepEqual([...abort], [0, 0, 0]);
});

test('readLineFromStream accumulates across multiple data events (typed one keystroke at a time)', async () => {
  const stream = fakeStream();
  const promise = readLineFromStream(stream);
  for (const ch of '9182') stream.emit('data', toBytes(ch));
  stream.emit('data', Buffer.from([0x0a]));

  const result = await promise;
  assert.deepEqual([...result], [...toBytes('9182')]);
});

test('readLineFromStream resolves an empty line if Enter is pressed immediately', async () => {
  const stream = fakeStream();
  const promise = readLineFromStream(stream);
  stream.emit('data', Buffer.from([0x0a]));

  const result = await promise;
  assert.equal(result.length, 0);
});

test('bytesEqual compares by content, not reference', () => {
  assert.equal(bytesEqual(toBytes('1234'), toBytes('1234')), true);
  assert.equal(bytesEqual(toBytes('1234'), toBytes('1235')), false);
  assert.equal(bytesEqual(toBytes('1234'), toBytes('12345')), false);
  assert.equal(bytesEqual(toBytes(''), toBytes('')), true);
});

test('wipe zeroes a byte array in place', () => {
  const bytes = toBytes('secret');
  wipe(bytes);
  assert.deepEqual([...bytes], new Array(6).fill(0));
});
