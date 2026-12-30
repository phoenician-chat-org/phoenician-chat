import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeMessage } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/core/message.js';
import { decodeHandshakePayload } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/keyExchange.js';
import { isKeyPacket, keyPacketRecord } from '../../src/wire/keyPacket.js';

const WIRE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/wire');
const SCENARIOS = ['handshake', 'chunked-message', 'group', 'reaction', 'image'];

const load = async (name) => JSON.parse(await fs.readFile(path.join(WIRE, `${name}.json`), 'utf8'));
const entries = (transcript) => transcript.steps.flatMap((s) => s.wire);

test('every golden transcript is recorded and its key packets hold 0.6.0 handshake records, which core now refuses as older (v5 cut)', async () => {
  for (const name of SCENARIOS) {
    const transcript = await load(name);
    assert.equal(transcript.format, 1);
    assert.equal(transcript.scenario, name);
    const packets = entries(transcript).filter((e) => e.kind === 'lossless');
    assert.ok(packets.length >= 2, name);
    for (const { base64 } of packets) {
      const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
      assert.ok(isKeyPacket(bytes));
      assert.throws(() => decodeHandshakePayload(keyPacketRecord(bytes)), (err) => err.code === 'OLDER_VERSION');
    }
    for (const { kind, from, to } of entries(transcript)) {
      assert.ok(['lossless', 'message', 'file', 'fileData'].includes(kind));
      assert.ok(transcript.users[from] && transcript.users[to]);
    }
  }
});

test('a recorded 0.6.0 message does not open with the receiver\'s recorded contact under v5', async () => {
  const transcript = await load('reaction');
  const [sent] = transcript.steps.find((s) => s.step === 'message').wire;
  const contact = transcript.users[sent.to].contacts.find((c) => c.name === sent.from);
  await assert.rejects(decodeMessage({ contact, text: sent.text }));
});

test('the chunked message crosses in several Tox messages and the image as a file', async () => {
  const chunks = (await load('chunked-message')).steps.find((s) => s.step === 'chunked message').wire;
  assert.ok(chunks.length > 1 && chunks.every((e) => e.kind === 'message'));
  const image = (await load('image')).steps.find((s) => s.step === 'fetch and file').wire;
  assert.deepEqual(image.map((e) => e.kind).sort(), ['file', 'fileData', 'message']);
});

