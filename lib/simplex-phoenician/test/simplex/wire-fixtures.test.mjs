import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeHandshakePayload } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/keyExchange.js';
import { createTextJoiner } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/parts.js';
import { COMPACT64 } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/wire-text.js';
import { isKeyText } from '../../src/wire/keyText.js';
import { isHandshakeText } from '../../src/simplex/driver.js';

const WIRE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/wire');
const SCENARIOS = ['handshake', 'chunked-message', 'group', 'image'];

const load = async (name) => JSON.parse(await fs.readFile(path.join(WIRE, `${name}.json`), 'utf8'));
const entries = (transcript) => transcript.steps.flatMap((s) => s.wire);

function joinAsBase64(wire) {
  const joiner = createTextJoiner({ codec: COMPACT64, now: () => 0, timeoutMs: 60_000 });
  return wire.map(({ text }) => joiner.add(text));
}

test('every golden transcript is recorded and its key texts hold 0.7.0 handshakes, which the driver still classifies and core now refuses as older (v5 cut)', async () => {
  for (const name of SCENARIOS) {
    const transcript = await load(name);
    assert.equal(transcript.format, 1);
    assert.equal(transcript.scenario, name);
    const keyTexts = entries(transcript).filter((e) => isKeyText(e.text));
    assert.ok(keyTexts.length >= 2, name);
    for (const { text } of keyTexts) assert.throws(() => decodeHandshakePayload(text), (err) => err.code === 'OLDER_VERSION');
    for (const { text, from, to } of entries(transcript)) {
      assert.equal(isHandshakeText(text), isKeyText(text));
      assert.ok(transcript.users[from] && transcript.users[to]);
    }
  }
});

test('the chunked message crosses in several SimpleX messages and, recorded at 0.7.0 as glyphs, is not base64 wire text', async () => {
  const transcript = await load('chunked-message');
  const wire = transcript.steps.find((s) => s.step === 'chunked message').wire;
  assert.ok(wire.length > 1);
  const joined = joinAsBase64(wire);
  assert.deepEqual(joined.map((r) => r.status), wire.map(() => 'complete'));
  for (const { text } of joined) assert.throws(() => COMPACT64.decode(text), /Not canonical base64/);
});

test('the image crosses as sealed text pieces and the group message reaches both members', async () => {
  const image = (await load('image')).steps.find((s) => s.step === 'pieces').wire;
  assert.ok(image.length >= 2 && image.every((e) => !isKeyText(e.text)));
  const group = await load('group');
  const message = group.steps.find((s) => s.step === 'group message').wire;
  assert.deepEqual(new Set(message.filter((e) => e.from === 'bo').map((e) => e.to)), new Set(['ada', 'cy']));
});
