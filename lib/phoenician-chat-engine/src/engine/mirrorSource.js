import { createHash } from 'node:crypto';
import { MIRROR_VERSION, encodeMirrorFrame } from '../../lib/phoenician-core/js/core/mirror.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import {
  VAULT_CHUNK_BYTES, chunkedBodyBytes, createChunkSealer, newChunkedFile,
} from '../../lib/phoenician-core/js/lib/vault.js';

export async function sealSourceFile({
  mime, bytes, title, exportable,
}) {
  const size = bytes.length;
  const { fileKey, fileId } = newChunkedFile();
  try {
    const sealer = createChunkSealer({
      fileKey, fileId, mime, size,
    });
    const parts = [];
    for (let at = 0; at < size; at += VAULT_CHUNK_BYTES) {
      parts.push(await sealer.next(bytes.subarray(at, Math.min(size, at + VAULT_CHUNK_BYTES))));
    }
    parts.push(await sealer.end());
    const body = Buffer.concat(parts.filter((part) => part.length > 0));
    const id = Buffer.from(fileId).toString('hex');
    return {
      id,
      body: new Uint8Array(body),
      hello: encodeMirrorFrame({ k: 'hello', v: MIRROR_VERSION, role: 'source' }),
      add: encodeMirrorFrame({
        k: 'add',
        id,
        h: createHash('sha256').update(body).digest('hex'),
        n: chunkedBodyBytes({ mime, size }),
        mime,
        key: toBase64(fileKey),
        ...(typeof title === 'string' && title.length > 0 ? { title } : {}),
        ...(exportable === true ? { o: 1 } : {}),
      }),
    };
  } finally {
    fileKey.fill(0);
  }
}
