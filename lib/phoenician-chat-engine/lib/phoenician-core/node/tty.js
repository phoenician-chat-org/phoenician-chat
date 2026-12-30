import fs from 'node:fs';
import tty from 'node:tty';
import readline from 'node:readline';

const TTY_PATH = process.platform === 'win32' ? 'CON' : '/dev/tty';

const CTRL_C = 0x03;
const BACKSPACE = 0x7f;
const DELETE = 0x08;
const CR = 0x0d;
const LF = 0x0a;

export function readLineFromStream(stream) {
  return new Promise((resolve, reject) => {
    const bytes = [];

    function finish(settle, value) {
      bytes.fill(0);
      bytes.length = 0;
      settle(value);
    }

    stream.on('data', function onData(chunk) {
      try {
        for (const byte of chunk) {
          if (byte === CTRL_C) {
            stream.removeListener('data', onData);
            finish(reject, new Error('Aborted.'));
            return;
          }
          if (byte === CR || byte === LF) {
            stream.removeListener('data', onData);
            finish(resolve, Uint8Array.from(bytes));
            return;
          }
          if (byte === BACKSPACE || byte === DELETE) {
            if (bytes.length > 0) bytes[bytes.length - 1] = 0;
            bytes.pop();
            continue;
          }
          bytes.push(byte);
        }
      } finally {
        chunk.fill(0);
      }
    });
  });
}

function openControllingTty() {
  let fd;
  try {
    fd = fs.openSync(TTY_PATH, 'r+');
  } catch {
    return null;
  }
  const stream = new tty.ReadStream(fd);
  if (!stream.isTTY) {
    stream.destroy();
    return null;
  }
  return stream;
}

export async function readSecret(promptText) {
  const stream = openControllingTty();
  if (!stream) {
    throw new Error(
      'No interactive terminal available - refusing to read a credential from a non-terminal source.',
    );
  }
  return readSecretFromTty(stream, promptText, process.stderr);
}

export async function readSecretFromTty(stream, promptText, out) {
  try {
    // echo goes off before the prompt, or early typing shows (REFINEMENTS.md §13)
    stream.setRawMode(true);
    out.write(promptText);
    stream.resume();
    return await readLineFromStream(stream);
  } finally {
    stream.setRawMode(false);
    stream.pause();
    stream.destroy();
    out.write('\n');
  }
}

export async function confirmOnTty(promptText) {
  const stream = openControllingTty();
  if (!stream) return null;

  const rl = readline.createInterface({ input: stream, output: process.stderr, terminal: true });
  try {
    return await new Promise((resolve) => rl.question(promptText, resolve));
  } finally {
    rl.close();
    stream.destroy();
  }
}

export function wipe(bytes) {
  bytes.fill(0);
}

export function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}
