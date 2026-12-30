import { readFileSync } from 'node:fs';
import { verifyMinisign } from '../../lib/phoenician-chat-engine/src/updates/minisign.js';

const fixture = (name) => readFileSync(new URL(`../../lib/phoenician-chat-engine/test/fixtures/updates/${name}`, import.meta.url));

const { trustedComment } = verifyMinisign(
  fixture('latest.json'),
  fixture('latest.json.minisig').toString('utf8'),
  fixture('fixture.pub').toString('utf8'),
);

process.stdout.write(JSON.stringify({ trustedComment, electron: process.versions.electron ?? null }));
