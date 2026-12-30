import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomFillSync, randomInt } from 'node:crypto';
import {
  CONTAINER_BLOCK_BYTES, CONTAINER_PAYLOAD_BYTES, CONTAINER_SIZES, CONTAINER_SPARE_BLOCKS, CONTAINER_CURSOR_EVERY,
  CONTAINER_CURSOR_BYTES, ContainerError, sealBlock, openBlock, rewriteBlock, encodeCursor, decodeCursor,
  blockPositions, sparePositions, encodeIndex, decodeIndex, upgradeIdentity,
} from '../../lib/phoenician-core/js/lib/container.js';
import {
  VAULT_CHUNK_BYTES, VAULT_BODY_KIND, chunkedBodyBytes, createChunkSealer, createChunkOpener, newChunkedFile,
} from '../../lib/phoenician-core/js/lib/vault.js';
import { fromBase64, toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';

export const CONTAINER_DIR = 'container';
const FILE_MODE = 0o600;
const CREATE_PIECE_BLOCKS = 64;
const ADD_READ_BYTES = 1024 * 1024;
const CHUNK_TAG_BYTES = 16;
const SEALED_CHUNK_BYTES = VAULT_CHUNK_BYTES + CHUNK_TAG_BYTES;
const INDEX_LISTS = ['files', 'quarantine', 'transfers'];
const FILE_ID_RE = /^[0-9a-f]{32}$/;
const STORE_LISTS = ['files', 'quarantine'];
const HASH_RE = /^[0-9a-f]{64}$/;
const SEALED_BODY_KIND = VAULT_BODY_KIND.chunkedV2;
const TRANSFER_BODY_KINDS = [VAULT_BODY_KIND.chunkedV2, VAULT_BODY_KIND.chunked];

export const storedBodyKind = (entry) => entry.b ?? VAULT_BODY_KIND.chunked;

function entryOpener(entry, fileKey) {
  return createChunkOpener({
    fileKey, fileId: new Uint8Array(Buffer.from(entry.id, 'hex')), bodyBytes: entry.n, bodyKind: storedBodyKind(entry),
  });
}

async function openChecked(opener, at, sealed) {
  const plain = await opener.open(at, sealed);
  const { mime, size, dataAt } = opener.head();
  const end = dataAt + size - at * VAULT_CHUNK_BYTES;
  const padded = plain.subarray(Math.max(0, end)).some((byte) => byte !== 0);
  plain.fill(0);
  if (padded) fail('BAD_FILE');
  return mime;
}

async function readExactly(read, position, length) {
  const piece = await read(position, length);
  if (!(piece instanceof Uint8Array) || piece.length !== length) fail('BAD_READ');
  return piece;
}

export const containerPath = (dataDir, slotId) => path.join(dataDir, CONTAINER_DIR, slotId);
export const containerCursorPath = (dataDir, slotId) => `${containerPath(dataDir, slotId)}.cursor`;

const fail = (code) => { throw new ContainerError(code); };
const randomBlocks = (count) => randomFillSync(Buffer.alloc(count * CONTAINER_BLOCK_BYTES));
const yieldToLoop = () => new Promise((resolve) => { setImmediate(resolve); });
const emptyIndex = () => ({
  v: 1, files: [], quarantine: [], transfers: [],
});

function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EISDIR'].includes(error.code)) throw error;
  } finally {
    fs.closeSync(fd);
  }
}

function replaceCursor(file, cursor) {
  const bytes = encodeCursor(cursor);
  const temp = `${file}.tmp`;
  const fd = fs.openSync(temp, 'w', FILE_MODE);
  try {
    fs.writeSync(fd, bytes, 0, bytes.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
  syncDirectory(path.dirname(file));
}

function readCursor(file, blocks) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    fail('BAD_CURSOR');
  }
  if (bytes.length !== CONTAINER_CURSOR_BYTES) fail('BAD_CURSOR');
  const cursor = decodeCursor(new Uint8Array(bytes));
  if (cursor.next >= blocks) fail('BAD_CURSOR');
  return cursor;
}

function shapeOf(fileBytes, testBlocks) {
  if (testBlocks !== null) {
    if (fileBytes !== (testBlocks + CONTAINER_SPARE_BLOCKS) * CONTAINER_BLOCK_BYTES) fail('BAD_SIZE');
    return { blocks: testBlocks, bytes: CONTAINER_SIZES[0] };
  }
  if (!CONTAINER_SIZES.includes(fileBytes)) fail('BAD_SIZE');
  return { blocks: fileBytes / CONTAINER_BLOCK_BYTES - CONTAINER_SPARE_BLOCKS, bytes: fileBytes };
}

export async function createContainer(dataDir, slotId, bytes, { blocks = null } = {}) {
  if (!CONTAINER_SIZES.includes(bytes)) fail('BAD_SIZE');
  const positions = (blocks ?? bytes / CONTAINER_BLOCK_BYTES - CONTAINER_SPARE_BLOCKS) + CONTAINER_SPARE_BLOCKS;
  const file = containerPath(dataDir, slotId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp`;
  try {
    const fd = fs.openSync(temp, 'w', FILE_MODE);
    try {
      for (let at = 0; at < positions; at += CREATE_PIECE_BLOCKS) {
        const piece = randomBlocks(Math.min(CREATE_PIECE_BLOCKS, positions - at));
        fs.writeSync(fd, piece, 0, piece.length, at * CONTAINER_BLOCK_BYTES);
        await yieldToLoop();
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    replaceCursor(containerCursorPath(dataDir, slotId), { direction: 'up', next: 0 });
    fs.renameSync(temp, file);
    syncDirectory(path.dirname(file));
  } catch (error) {
    removeContainer(dataDir, slotId);
    throw error;
  }
}

export function removeContainer(dataDir, slotId) {
  const file = containerPath(dataDir, slotId);
  const cursor = containerCursorPath(dataDir, slotId);
  for (const gone of [file, `${file}.tmp`, cursor, `${cursor}.tmp`]) fs.rmSync(gone, { force: true });
}

function namedBlocks(index) {
  return INDEX_LISTS.flatMap((list) => index[list].flatMap((entry) => (Array.isArray(entry.blocks) ? entry.blocks : [])));
}

function pickAtRandom(free, count) {
  const pool = [...free];
  for (let i = 0; i < count; i += 1) {
    const j = i + randomInt(pool.length - i);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, count);
}

function openStore({
  blocks, fileBytes, readBlock, writeBlock, syncData, positionOf,
}, { record, saveRecord, now }) {
  let held = record;
  let index = null;
  let pages = [];

  async function payloadOf(block, code) {
    if (!Number.isInteger(block) || block < 0 || block >= blocks) fail(code);
    return await openBlock(held.root, block, readBlock(positionOf(block))) ?? fail(code);
  }

  async function load() {
    if (index) return;
    if (held.head === null) {
      index = emptyIndex();
      return;
    }
    const at = [held.head];
    const payloads = [];
    for (;;) {
      payloads.push(await payloadOf(at.at(-1), 'BAD_INDEX'));
      try {
        index = decodeIndex(payloads, at);
        pages = at;
        return;
      } catch (error) {
        if (error.code !== 'INDEX_MORE') throw error;
        at.push(error.next);
      }
    }
  }

  function freeBlocks(...documents) {
    const used = new Set(pages);
    for (const document of documents) for (const block of namedBlocks(document)) used.add(block);
    const free = [];
    for (let block = 0; block < blocks; block += 1) if (!used.has(block)) free.push(block);
    return free;
  }

  function scrub(list) {
    for (const block of list) writeBlock(positionOf(block), randomBlocks(1));
    if (list.length > 0) syncData();
  }

  async function commit(next) {
    const named = namedBlocks(next);
    if (new Set(named).size !== named.length || !named.every((block) => Number.isInteger(block) && block >= 0 && block < blocks)) fail('BAD_INDEX');
    const count = encodeIndex(next).length;
    const free = freeBlocks(index, next);
    if (count > free.length) fail('CONTAINER_FULL');
    const at = pickAtRandom(free, count);
    const payloads = encodeIndex(next, at);
    for (const [i, block] of at.entries()) writeBlock(positionOf(block), await sealBlock(held.root, block, payloads[i]));
    syncData();
    const saved = { ...held, head: at[0] };
    await saveRecord(saved);
    held = saved;
    const kept = new Set(named);
    const dropped = [...pages, ...namedBlocks(index).filter((block) => !kept.has(block))];
    pages = at;
    index = structuredClone(next);
    scrub(dropped);
  }

  function fileOf(id) {
    return index.files.find((file) => file.id === id) ?? fail('NO_SUCH_FILE');
  }

  function transferOf(id) {
    return index.transfers.find((entry) => entry.id === id) ?? fail('NO_SUCH_FILE');
  }

  async function bodyBytes(entry, offset, length, cache) {
    const out = new Uint8Array(length);
    for (let done = 0; done < length;) {
      const at = offset + done;
      const block = entry.blocks[Math.floor(at / CONTAINER_PAYLOAD_BYTES)];
      if (cache.block !== block) Object.assign(cache, { block, payload: await payloadOf(block, 'CORRUPT') });
      const within = at % CONTAINER_PAYLOAD_BYTES;
      const take = Math.min(CONTAINER_PAYLOAD_BYTES - within, length - done);
      out.set(cache.payload.subarray(within, within + take), done);
      done += take;
    }
    return out;
  }

  async function writeBody(into, fields, produce) {
    const need = Math.ceil(fields.n / CONTAINER_PAYLOAD_BYTES);
    const free = freeBlocks(index);
    if (need > free.length) fail('CONTAINER_FULL');
    const entry = Object.assign(fields, { h: '0'.repeat(64), at: now(), blocks: pickAtRandom(free, need) });
    if (need + encodeIndex({ ...index, [into]: [...index[into], entry] }).length > free.length) fail('CONTAINER_FULL');
    const hash = createHash('sha256');
    const payload = new Uint8Array(CONTAINER_PAYLOAD_BYTES);
    let filled = 0;
    let written = 0;
    let fed = 0;
    const flush = async () => {
      const block = entry.blocks[written];
      if (block === undefined) fail('BAD_READ');
      writeBlock(positionOf(block), await sealBlock(held.root, block, payload.subarray(0, filled)));
      written += 1;
      filled = 0;
    };
    const feed = async (sealed) => {
      hash.update(sealed);
      fed += sealed.length;
      for (let done = 0; done < sealed.length;) {
        const take = Math.min(CONTAINER_PAYLOAD_BYTES - filled, sealed.length - done);
        payload.set(sealed.subarray(done, done + take), filled);
        filled += take;
        done += take;
        if (filled === CONTAINER_PAYLOAD_BYTES) await flush();
      }
    };
    try {
      await produce(feed);
      if (filled > 0) await flush();
      if (fed !== entry.n) fail('BAD_READ');
      syncData();
      entry.h = hash.digest('hex');
      await commit({ ...index, [into]: [...index[into], entry] });
    } catch (error) {
      scrub(entry.blocks.slice(0, written));
      throw error;
    } finally {
      payload.fill(0);
    }
    return entry.id;
  }

  return {
    size: async () => fileBytes,
    async free() {
      await load();
      return Math.max(0, freeBlocks(index).length - pages.length - 1) * CONTAINER_PAYLOAD_BYTES;
    },
    async list() {
      await load();
      return index.files.map(({
        id, mime, n, title, at,
      }) => ({
        id, mime, bytes: n, title, at,
      }));
    },
    async add({
      mime, title = '', size, read, into = 'files',
    } = {}) {
      await load();
      if (typeof read !== 'function' || typeof title !== 'string' || !STORE_LISTS.includes(into)) fail('BAD_FILE');
      let body;
      try {
        body = chunkedBodyBytes({ mime, size });
      } catch {
        fail('BAD_FILE');
      }
      const { fileKey, fileId } = newChunkedFile();
      const sealer = createChunkSealer({
        fileKey, fileId, mime, size,
      });
      try {
        return await writeBody(into, {
          id: Buffer.from(fileId).toString('hex'), mime, n: body, k: toBase64(fileKey), b: SEALED_BODY_KIND, title,
        }, async (feed) => {
          for (let position = 0; position < size; position += ADD_READ_BYTES) {
            const length = Math.min(ADD_READ_BYTES, size - position);
            await feed(await sealer.next(await readExactly(read, position, length)));
          }
          await feed(await sealer.end());
        });
      } finally {
        fileKey.fill(0);
      }
    },
    async addSealed({
      id, key, n, bodyKind, read, title = '', into = 'quarantine',
    } = {}) {
      await load();
      if (typeof read !== 'function' || typeof title !== 'string' || !STORE_LISTS.includes(into)) fail('BAD_FILE');
      if (typeof id !== 'string' || !FILE_ID_RE.test(id) || !(key instanceof Uint8Array) || !Number.isSafeInteger(n) || n < 1) fail('BAD_FILE');
      if (!TRANSFER_BODY_KINDS.includes(bodyKind)) fail('BAD_FILE');
      if (STORE_LISTS.some((list) => index[list].some((entry) => entry.id === id))) fail('EXISTS');
      const entry = {
        id, mime: null, n, k: toBase64(key), b: bodyKind, title,
      };
      const opener = entryOpener(entry, key);
      return writeBody(into, entry, async (feed) => {
        for (let at = 0; at * SEALED_CHUNK_BYTES < n; at += 1) {
          const sealed = await readExactly(read, at * SEALED_CHUNK_BYTES, Math.min(SEALED_CHUNK_BYTES, n - at * SEALED_CHUNK_BYTES));
          entry.mime = await openChecked(opener, at, sealed);
          await feed(sealed);
        }
      });
    },
    async beginTransfer({
      id, h, n, from,
    } = {}) {
      await load();
      if (typeof id !== 'string' || !FILE_ID_RE.test(id) || typeof h !== 'string' || !HASH_RE.test(h)) fail('BAD_FILE');
      if (!Number.isSafeInteger(n) || n < 1 || typeof from !== 'string') fail('BAD_FILE');
      if (STORE_LISTS.some((list) => index[list].some((entry) => entry.id === id))) fail('EXISTS');
      const known = index.transfers.find((entry) => entry.id === id);
      if (known) {
        if (known.h !== h || known.n !== n || known.from !== from) fail('MISMATCH');
        return { got: known.got };
      }
      const need = Math.ceil(n / CONTAINER_PAYLOAD_BYTES);
      const free = freeBlocks(index);
      if (need > free.length) fail('CONTAINER_FULL');
      const entry = {
        id, h, n, from, blocks: pickAtRandom(free, need), got: 0,
      };
      const next = { ...index, transfers: [...index.transfers, entry] };
      if (need + encodeIndex(next).length > free.length) fail('CONTAINER_FULL');
      await commit(next);
      return { got: 0 };
    },
    async writeTransfer(id, at, payload) {
      await load();
      const entry = transferOf(id);
      const block = entry.blocks[at];
      const expected = Math.min(CONTAINER_PAYLOAD_BYTES, entry.n - at * CONTAINER_PAYLOAD_BYTES);
      if (block === undefined || !(payload instanceof Uint8Array) || payload.length !== expected) fail('BAD_RANGE');
      writeBlock(positionOf(block), await sealBlock(held.root, block, payload));
    },
    async saveTransfer(id, got) {
      await load();
      const entry = transferOf(id);
      if (!Number.isSafeInteger(got) || got < 0 || got > entry.n || (got !== entry.n && got % CONTAINER_PAYLOAD_BYTES !== 0)) fail('BAD_RANGE');
      if (got === entry.got) return;
      syncData();
      await commit({ ...index, transfers: index.transfers.map((other) => (other === entry ? { ...entry, got } : other)) });
    },
    async finishTransfer(id, {
      key, title = '', mime: expected = null, into = 'files',
    } = {}) {
      await load();
      const entry = transferOf(id);
      const others = index.transfers.filter((other) => other !== entry);
      syncData();
      let admitted;
      try {
        if (!(key instanceof Uint8Array) || typeof title !== 'string' || !STORE_LISTS.includes(into)) fail('BAD_FILE');
        const hash = createHash('sha256');
        const cache = {};
        let mime = null;
        let opener = null;
        let bodyKind = null;
        for (let at = 0; at * SEALED_CHUNK_BYTES < entry.n; at += 1) {
          const sealed = await bodyBytes(entry, at * SEALED_CHUNK_BYTES, Math.min(SEALED_CHUNK_BYTES, entry.n - at * SEALED_CHUNK_BYTES), cache);
          hash.update(sealed);
          if (at === 0) {
            for (const kind of TRANSFER_BODY_KINDS) {
              const candidate = entryOpener({ ...entry, b: kind }, key);
              mime = await openChecked(candidate, at, sealed).catch(() => null);
              if (mime !== null) {
                opener = candidate;
                bodyKind = kind;
                break;
              }
            }
          } else if (mime !== null) {
            mime = await openChecked(opener, at, sealed).catch(() => null);
          }
        }
        if (hash.digest('hex') !== entry.h || mime === null) fail('BAD_FILE');
        if (expected !== null && (mime !== expected || chunkedBodyBytes({ mime, size: opener.head().size }) !== entry.n)) fail('BAD_FILE');
        admitted = {
          id: entry.id, mime, n: entry.n, k: toBase64(key), b: bodyKind, title, h: entry.h, at: 0, blocks: entry.blocks,
        };
      } catch (error) {
        await commit({ ...index, transfers: others });
        throw error;
      }
      await commit({ ...index, transfers: others, [into]: [...index[into], admitted] });
      return entry.id;
    },
    async dropTransfer(id) {
      await load();
      if (!index.transfers.some((entry) => entry.id === id)) return;
      await commit({ ...index, transfers: index.transfers.filter((entry) => entry.id !== id) });
    },
    async body(id, { from = 0, to = null } = {}) {
      await load();
      const entry = fileOf(id);
      const end = to ?? entry.n;
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(end) || from < 0 || end < from || end > entry.n) fail('BAD_RANGE');
      return bodyBytes(entry, from, end - from, {});
    },
    identity: async () => structuredClone(held.identity),
    openingIdentities: async () => [held.identity, held.priorIdentity].filter(Boolean).map((identity) => structuredClone(identity)),
    async upgradeIdentity() {
      const next = await upgradeIdentity(held);
      await saveRecord(next);
      held = next;
      return next.identity.version;
    },
    async read(id, { from = 0, to = null } = {}) {
      await load();
      const entry = fileOf(id);
      if (!FILE_ID_RE.test(entry.id)) fail('CORRUPT');
      const opener = entryOpener(entry, fromBase64(entry.k));
      const cache = {};
      const chunk = (at) => bodyBytes(entry, at * SEALED_CHUNK_BYTES, Math.min(SEALED_CHUNK_BYTES, entry.n - at * SEALED_CHUNK_BYTES), cache);
      const first = await opener.open(0, await chunk(0));
      const { size, dataAt } = opener.head();
      const end = to ?? size;
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(end) || from < 0 || end < from || end > size) fail('BAD_RANGE');
      const out = new Uint8Array(end - from);
      for (let at = Math.floor((dataAt + from) / VAULT_CHUNK_BYTES); at * VAULT_CHUNK_BYTES < dataAt + end; at += 1) {
        const plain = at === 0 ? first : await opener.open(at, await chunk(at));
        const start = at * VAULT_CHUNK_BYTES;
        const low = Math.max(dataAt + from, start);
        const high = Math.min(dataAt + end, start + plain.length);
        if (high > low) out.set(plain.subarray(low - start, high - start), low - dataAt - from);
      }
      return out;
    },
    async remove(id) {
      await load();
      const entry = fileOf(id);
      await commit({ ...index, files: index.files.filter((file) => file !== entry) });
    },
    async index() {
      await load();
      return structuredClone(index);
    },
    async saveIndex(change) {
      await load();
      const draft = structuredClone(index);
      await commit(await change(draft) ?? draft);
    },
  };
}

export async function openContainer(dataDir, slotId, { blocks: testBlocks = null } = {}) {
  let fd;
  try {
    fd = fs.openSync(containerPath(dataDir, slotId), 'r+');
  } catch (error) {
    if (error.code === 'ENOENT') fail('NO_CONTAINER');
    throw error;
  }
  const cursorFile = containerCursorPath(dataDir, slotId);
  let cursor;
  let shape;
  let fileBytes;
  try {
    fileBytes = fs.fstatSync(fd).size;
    shape = shapeOf(fileBytes, testBlocks);
    cursor = readCursor(cursorFile, shape.blocks);
  } catch (error) {
    fs.closeSync(fd);
    if (error instanceof ContainerError && shape) error.bytes = shape.bytes;
    throw error;
  }
  const { blocks, bytes } = shape;
  let open = true;

  function readBlock(position) {
    const block = Buffer.alloc(CONTAINER_BLOCK_BYTES);
    if (fs.readSync(fd, block, 0, CONTAINER_BLOCK_BYTES, position * CONTAINER_BLOCK_BYTES) !== CONTAINER_BLOCK_BYTES) fail('BAD_SIZE');
    return block;
  }
  const writeBlock = (position, block) => fs.writeSync(fd, block, 0, CONTAINER_BLOCK_BYTES, position * CONTAINER_BLOCK_BYTES);
  const syncData = () => fs.fdatasyncSync(fd);
  const positionOf = (block) => blockPositions(blocks, cursor, block)[0];

  async function pass(root) {
    const { direction } = cursor;
    const up = direction === 'up';
    const moved = { direction, next: blocks };
    const flipped = { direction: up ? 'down' : 'up', next: 0 };
    while (cursor.direction === direction) {
      const end = Math.min(blocks, cursor.next + CONTAINER_CURSOR_EVERY);
      const interval = [];
      for (let step = cursor.next; step < end; step += 1) interval.push(up ? blocks - 1 - step : step);
      const read = interval.map((block) => readBlock(positionOf(block)));
      // identical work on both branches (duress): docs/DESIGN.md "Container"
      const rewritten = await Promise.all(interval.map((block, i) => rewriteBlock(root, block, read[i])));
      for (const [i, block] of interval.entries()) writeBlock(blockPositions(blocks, moved, block)[0], rewritten[i]);
      syncData();
      const reached = end < blocks ? { direction, next: end } : flipped;
      replaceCursor(cursorFile, reached);
      cursor = reached;
    }
    for (const position of sparePositions(blocks, cursor)) writeBlock(position, randomBlocks(1));
    syncData();
  }

  return {
    blocks,
    bytes,
    get cursor() { return { ...cursor }; },
    async rewrite(root) {
      const stoppedBefore = cursor.next !== 0;
      await pass(root);
      // not removable: a stopped pass needs one more full pass (docs/DESIGN.md, "Container")
      if (stoppedBefore) await pass(root);
    },
    store: (binding) => openStore({
      blocks, fileBytes, readBlock, writeBlock, syncData, positionOf,
    }, binding),
    close() {
      if (open) fs.closeSync(fd);
      open = false;
    },
  };
}
