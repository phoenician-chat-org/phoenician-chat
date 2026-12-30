import fsp from 'node:fs/promises';
import path from 'node:path';

export function holdSlotFiles(t, dataDir) {
  const slotsRoot = path.resolve(dataDir, 'slots');
  const holds = [];
  const fileOf = (name, args) => path.resolve(String(args[name === 'rename' ? 1 : 0]));
  for (const name of ['readFile', 'rename', 'open', 'readdir']) {
    const real = fsp[name];
    t.mock.method(fsp, name, async function heldCall(...args) {
      const file = fileOf(name, args);
      const hold = holds.find((h) => !h.taken && h.name === name && h.file === file);
      if (!hold) return real.apply(this, args);
      if (hold.skip > 0) {
        hold.skip -= 1;
        return real.apply(this, args);
      }
      hold.taken = true;
      if (hold.fail) {
        hold.arrived();
        hold.done();
        throw Object.assign(new Error(`EIO: held ${name}`), { code: 'EIO' });
      }
      try {
        if (hold.after) {
          const result = await real.apply(this, args);
          hold.arrived();
          await hold.gate;
          return result;
        }
        hold.arrived();
        await hold.gate;
        return await real.apply(this, args);
      } finally {
        hold.done();
      }
    });
  }
  return {
    slotsRoot,
    slotFile: (slotId) => path.join(slotsRoot, slotId),
    hold(name, file, { after = false, fail = false, skip = 0 } = {}) {
      let arrived;
      let open;
      let done;
      const reached = new Promise((resolve) => { arrived = resolve; });
      const gate = new Promise((resolve) => { open = resolve; });
      const finished = new Promise((resolve) => { done = resolve; });
      const entry = {
        name, file: path.resolve(file), after, fail, skip, arrived, gate, done, taken: false,
      };
      holds.push(entry);
      return {
        reached, finished, release: () => open(), cancel: () => { entry.taken = true; },
      };
    },
  };
}

export async function settlesWithin(promise, ms) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  const settled = promise.then(() => true, () => true);
  try {
    return await Promise.race([settled, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function countDecrypts(t) {
  const { subtle } = globalThis.crypto;
  const real = subtle.decrypt;
  let count = 0;
  t.mock.method(subtle, 'decrypt', function countedDecrypt(...args) {
    count += 1;
    return real.apply(subtle, args);
  });
  return {
    get count() { return count; },
    async passed(than) {
      for (let turn = 0; turn < 10_000 && count <= than; turn += 1) await new Promise(setImmediate);
      return count > than;
    },
  };
}

export function holdEncrypt(t) {
  const { subtle } = globalThis.crypto;
  const real = subtle.encrypt;
  let armed = null;
  t.mock.method(subtle, 'encrypt', async function heldEncrypt(...args) {
    const hold = armed;
    if (hold) {
      armed = null;
      hold.arrived();
      await hold.gate;
    }
    return real.apply(subtle, args);
  });
  return {
    next() {
      let arrived;
      let open;
      const reached = new Promise((resolve) => { arrived = resolve; });
      const gate = new Promise((resolve) => { open = resolve; });
      armed = { arrived, gate };
      return { reached, release: () => open() };
    },
  };
}
