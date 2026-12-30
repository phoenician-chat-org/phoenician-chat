import { createHash } from 'node:crypto';

export const SECTOR = 512;

export class FakeIoError extends Error {
  constructor(code, message, kind) {
    super(message ?? code);
    this.code = code;
    this.kind = kind;
  }
}

export class Stop extends Error {
  constructor(at) {
    super(`stop at op ${at}`);
    this.at = at;
  }
}

function seededChooser(seed) {
  let counter = 0;
  return () => createHash('sha256').update(`${seed}:${counter++}`).digest().readUInt32BE(0) / 2 ** 32;
}

function emptyTree() {
  const inodes = new Map();
  inodes.set(1, { type: 'dir', entries: new Map() });
  return { inodes, nextIno: 2 };
}

function cloneTree(tree) {
  const inodes = new Map();
  for (const [ino, node] of tree.inodes) {
    inodes.set(ino, { ...node, data: node.data ? new Uint8Array(node.data) : undefined, entries: node.entries ? new Map(node.entries) : undefined });
  }
  return { inodes, nextIno: tree.nextIno };
}

const splitPath = (p) => p.split('/').filter(Boolean);

export class FakeDisk {
  constructor() {
    this.durable = emptyTree();
    this.cache = emptyTree();
    this.pending = [];
    this.control = null;
    this.opCount = 0;
    this.trace = [];
    this.boot = 0;
    this.free = Number.MAX_SAFE_INTEGER;
    this.readOnly = false;
  }

  step(op, path) {
    const at = this.opCount++;
    this.trace.push({ at, op, path });
    const control = this.control;
    if (control?.stopAt === at) throw new Stop(at);
    const fails = Array.isArray(control?.failAt) ? control.failAt.includes(at) : control?.failAt === at;
    if (fails) throw new FakeIoError('EIO', `injected failure at op ${at} (${op} ${path})`, op);
  }

  resolve(tree, path) {
    let ino = 1;
    for (const part of splitPath(path)) {
      const node = tree.inodes.get(ino);
      if (!node || node.type !== 'dir') return null;
      const next = node.entries.get(part);
      if (next == null) return null;
      ino = next;
    }
    return ino;
  }

  parentOf(path) {
    const parts = splitPath(path);
    const name = parts.pop();
    return { dirIno: this.resolve(this.cache, parts.join('/')), name };
  }

  node(path) {
    const ino = this.resolve(this.cache, path);
    if (ino == null) throw new FakeIoError('ENOENT', path);
    return { ino, node: this.cache.inodes.get(ino) };
  }

  #applyCreate(tree, op) {
    if (!tree.inodes.has(op.dirIno)) tree.inodes.set(op.dirIno, { type: 'dir', entries: new Map() });
    if (!tree.inodes.has(op.ino)) {
      tree.inodes.set(op.ino, op.type === 'dir' ? { type: 'dir', entries: new Map() } : { type: 'file', data: new Uint8Array(0) });
      tree.nextIno = Math.max(tree.nextIno, op.ino + 1);
    }
    tree.inodes.get(op.dirIno).entries.set(op.name, op.ino);
  }

  #applyUnlink(tree, op) {
    tree.inodes.get(op.dirIno)?.entries.delete(op.name);
  }

  #applyRename(tree, op) {
    if (!tree.inodes.has(op.toDir)) tree.inodes.set(op.toDir, { type: 'dir', entries: new Map() });
    tree.inodes.get(op.fromDir)?.entries.delete(op.fromName);
    tree.inodes.get(op.toDir).entries.set(op.toName, op.ino);
  }

  #applyWrite(tree, op, sectors = null) {
    let node = tree.inodes.get(op.ino);
    if (!node) {
      node = { type: 'file', data: new Uint8Array(0) };
      tree.inodes.set(op.ino, node);
      tree.nextIno = Math.max(tree.nextIno, op.ino + 1);
    }
    const end = op.offset + op.bytes.length;
    if (node.data.length < end) {
      const grown = new Uint8Array(end);
      grown.set(node.data);
      node.data = grown;
    }
    if (sectors == null) {
      node.data.set(op.bytes, op.offset);
      return;
    }
    for (const s of sectors) {
      const lo = Math.max(op.offset, s * SECTOR);
      const hi = Math.min(end, (s + 1) * SECTOR);
      node.data.set(op.bytes.subarray(lo - op.offset, hi - op.offset), lo);
    }
  }

  #apply(tree, op, sectors = null) {
    if (op.t === 'write') this.#applyWrite(tree, op, sectors);
    else if (op.t === 'create') this.#applyCreate(tree, op);
    else if (op.t === 'unlink') this.#applyUnlink(tree, op);
    else if (op.t === 'rename') this.#applyRename(tree, op);
  }

  exists(path) {
    return this.resolve(this.cache, path) != null;
  }

  list(path) {
    const { node } = this.node(path);
    if (node.type !== 'dir') throw new FakeIoError('ENOTDIR', path);
    return [...node.entries.keys()].sort();
  }

  stat(path) {
    const { node } = this.node(path);
    return { type: node.type, size: node.data?.length ?? 0 };
  }

  read(path, offset = 0, length = null) {
    const { node } = this.node(path);
    const end = length == null ? node.data.length : offset + length;
    if (end > node.data.length) throw new FakeIoError('EIO', `short read ${path}`);
    return new Uint8Array(node.data.subarray(offset, end));
  }

  mkdir(path) {
    this.step('mkdir', path);
    if (this.readOnly) throw new FakeIoError('EROFS', path);
    if (this.exists(path)) throw new FakeIoError('EEXIST', path);
    const { dirIno, name } = this.parentOf(path);
    if (dirIno == null) throw new FakeIoError('ENOENT', path);
    const op = { t: 'create', dirIno, name, ino: this.cache.nextIno++, type: 'dir' };
    this.#applyCreate(this.cache, op);
    this.pending.push(op);
  }

  create(path, { exclusive = true } = {}) {
    this.step('create', path);
    if (this.readOnly) throw new FakeIoError('EROFS', path);
    if (this.exists(path)) {
      if (exclusive) throw new FakeIoError('EEXIST', path);
      return;
    }
    const { dirIno, name } = this.parentOf(path);
    if (dirIno == null) throw new FakeIoError('ENOENT', path);
    const op = { t: 'create', dirIno, name, ino: this.cache.nextIno++, type: 'file' };
    this.#applyCreate(this.cache, op);
    this.pending.push(op);
  }

  open(path, { write = true } = {}) {
    this.step('open', path);
    const { node } = this.node(path);
    if (node.type !== 'file') throw new FakeIoError('EISDIR', path);
    if (write && this.readOnly) throw new FakeIoError('EROFS', path);
  }

  write(path, offset, bytes) {
    this.step('write', path);
    const { ino } = this.node(path);
    const op = { t: 'write', ino, offset, bytes: new Uint8Array(bytes) };
    this.#applyWrite(this.cache, op);
    this.pending.push(op);
  }

  fdatasync(path) {
    const ino = this.resolve(this.cache, path);
    this.step('sync', path);
    if (ino == null) throw new FakeIoError('ENOENT', path);
    const keep = [];
    for (const op of this.pending) {
      if (op.t === 'write' && op.ino === ino) this.#apply(this.durable, op);
      else keep.push(op);
    }
    this.pending = keep;
  }

  dirsync(path) {
    const ino = this.resolve(this.cache, path);
    this.step('syncDir', path);
    if (ino == null) throw new FakeIoError('ENOENT', path);
    const touches = (op) => ((op.t === 'create' || op.t === 'unlink') ? op.dirIno === ino
      : op.t === 'rename' ? (op.fromDir === ino || op.toDir === ino) : false);
    const keep = [];
    for (const op of this.pending) {
      if (touches(op)) this.#apply(this.durable, op);
      else keep.push(op);
    }
    this.pending = keep;
  }

  unlink(path, op = 'unlink') {
    this.step(op, path);
    const { dirIno, name } = this.parentOf(path);
    if (dirIno == null || !this.cache.inodes.get(dirIno).entries.has(name)) throw new FakeIoError('ENOENT', path);
    const entry = { t: 'unlink', dirIno, name };
    this.#applyUnlink(this.cache, entry);
    this.pending.push(entry);
  }

  rmdir(path) {
    if (this.list(path).length) throw new FakeIoError('ENOTEMPTY', path);
    this.unlink(path, 'rmdir');
  }

  link(from, to) {
    this.step('link', `${from} -> ${to}`);
    const ino = this.resolve(this.cache, from);
    if (ino == null) throw new FakeIoError('ENOENT', from);
    if (this.exists(to)) throw new FakeIoError('EEXIST', to);
    const { dirIno, name } = this.parentOf(to);
    if (dirIno == null) throw new FakeIoError('ENOENT', to);
    const op = { t: 'create', dirIno, name, ino, type: 'file' };
    this.#applyCreate(this.cache, op);
    this.pending.push(op);
  }

  rename(from, to) {
    this.step('rename', `${from} -> ${to}`);
    const a = this.parentOf(from);
    const b = this.parentOf(to);
    const ino = this.resolve(this.cache, from);
    if (ino == null || b.dirIno == null) throw new FakeIoError('ENOENT', from);
    const op = { t: 'rename', fromDir: a.dirIno, fromName: a.name, toDir: b.dirIno, toName: b.name, ino };
    this.#applyRename(this.cache, op);
    this.pending.push(op);
  }

  crash(mode = 'lost', seed = 0) {
    const choose = seededChooser(`${mode}:${seed}`);
    const meta = this.pending.filter((op) => op.t !== 'write');
    const keepMeta = mode === 'lost' ? 0 : mode === 'landed' ? meta.length : Math.floor(choose() * (meta.length + 1));
    let metaSeen = 0;
    for (const op of this.pending) {
      if (op.t !== 'write') {
        if (metaSeen++ < keepMeta) this.#apply(this.durable, op);
        continue;
      }
      if (mode === 'lost') continue;
      if (mode === 'landed') {
        this.#apply(this.durable, op);
        continue;
      }
      const first = Math.floor(op.offset / SECTOR);
      const last = Math.floor((op.offset + op.bytes.length - 1) / SECTOR);
      const r = choose();
      if (r < 1 / 3) continue;
      if (r < 2 / 3 || last === first) {
        this.#apply(this.durable, op);
        continue;
      }
      const sectors = [];
      for (let s = first; s <= last; s++) if (choose() < 0.5) sectors.push(s);
      this.#apply(this.durable, op, sectors);
    }
    this.pending = [];
    this.cache = cloneTree(this.durable);
    this.boot += 1;
  }

  clone() {
    const copy = new FakeDisk();
    copy.durable = cloneTree(this.durable);
    copy.cache = cloneTree(this.cache);
    copy.pending = this.pending.map((op) => ({ ...op, bytes: op.bytes ? new Uint8Array(op.bytes) : undefined }));
    copy.boot = this.boot;
    copy.free = this.free;
    copy.readOnly = this.readOnly;
    return copy;
  }

  bootId() {
    return new Uint8Array(createHash('sha256').update(`boot ${this.boot}`).digest().subarray(0, 16));
  }

  listing(tree = this.cache) {
    const out = [];
    const walk = (ino, prefix) => {
      for (const [name, child] of [...tree.inodes.get(ino).entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
        const c = tree.inodes.get(child);
        const p = prefix ? `${prefix}/${name}` : name;
        out.push({ path: p, type: c.type, size: c.data?.length ?? 0 });
        if (c.type === 'dir') walk(child, p);
      }
    };
    walk(1, '');
    return out;
  }
}

export function fakeRoomFiles(disk) {
  return {
    async openFile(path, options) {
      disk.open(path, options);
      return { path };
    },
    async createFile(path, { exclusive = true } = {}) {
      disk.create(path, { exclusive });
      return { path };
    },
    async read(h, offset, length) {
      return disk.read(h.path, offset, length);
    },
    async write(h, offset, bytes) {
      disk.write(h.path, offset, bytes);
    },
    async sync(h) {
      disk.fdatasync(h.path);
    },
    async close() {},
    async syncDir(path) {
      disk.dirsync(path);
    },
    async mkdir(path) {
      disk.mkdir(path);
    },
    async rename(from, to) {
      disk.rename(from, to);
    },
    async link(from, to) {
      disk.link(from, to);
    },
    async unlink(path) {
      disk.unlink(path);
    },
    async rmdir(path) {
      disk.rmdir(path);
    },
    async list(path) {
      return disk.list(path);
    },
    async exists(path) {
      return disk.exists(path);
    },
    async stat(path) {
      return disk.stat(path);
    },
    async testWritableDir(path) {
      if (disk.stat(path).type !== 'dir') throw new FakeIoError('ENOTDIR', path);
      if (disk.readOnly) throw new FakeIoError('EROFS', path);
    },
    async freeBytes() {
      return disk.free;
    },
  };
}
