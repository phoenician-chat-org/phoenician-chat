import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openChunkedHeader } from '../../lib/phoenician-core/js/lib/vault.js';
import { fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';

const OLD_FILES = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../lib/phoenician-core/test/fixtures/phv1-sha256.json', import.meta.url)), 'utf8'));

export async function oldChunkedBody() {
  const { fileId, fileKey, bodyKind } = await openChunkedHeader({
    historyKey: fromBase64(OLD_FILES.historyKey), header: fromBase64(OLD_FILES.chunkedHeader),
  });
  return {
    id: Buffer.from(fileId).toString('hex'),
    fileId,
    fileKey,
    bodyKind,
    body: fromBase64(OLD_FILES.chunkedBody),
    mime: 'application/pdf',
    bytes: fromBase64(OLD_FILES.pdf),
  };
}
