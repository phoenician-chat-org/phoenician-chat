const KEY_PATHS = {
  'phoenician.contacts': ['contacts'],
  'phoenician.security': ['security'],
  'phoenician.onboarded': ['meta', 'onboarded'],
  'phoenician.separator': ['meta', 'separator'],
  'phoenician.profile': ['profile'],
  'phoenician.duress': ['duress'],
  'phoenician.historyKey': ['historyKey'],
};

function pathFor(key) {
  const segments = KEY_PATHS[key];
  if (!segments) throw new Error(`host backend: unknown key ${JSON.stringify(key)}`);
  return segments;
}

function getAtPath(doc, segments) {
  let node = doc;
  for (const segment of segments) {
    if (node == null) return undefined;
    node = node[segment];
  }
  return node;
}

function setAtPath(doc, segments, value) {
  const [head, ...rest] = segments;
  if (rest.length === 0) return { ...doc, [head]: value };
  return { ...doc, [head]: setAtPath(doc[head] ?? {}, rest, value) };
}

function removeAtPath(doc, segments) {
  const [head, ...rest] = segments;
  if (rest.length === 0) {
    const { [head]: _removed, ...remainder } = doc;
    return remainder;
  }
  if (doc[head] == null) return doc;
  return { ...doc, [head]: removeAtPath(doc[head], rest) };
}

export function applyEntries(doc, entries) {
  let next = doc;
  for (const [key, value] of Object.entries(entries)) next = setAtPath(next, pathFor(key), value);
  return next;
}

export function createHostBackend(host, { slotId } = {}) {
  let cachedSlot = null;
  async function currentSlot() {
    // read again on every call: another writer, also in this process, may have written (REFINEMENTS.md §13)
    const slots = await host.listSlots();

    if (cachedSlot) {
      const fresh = slots.find((s) => s.id === cachedSlot.id);
      if (fresh) {
        cachedSlot = fresh;
        return cachedSlot;
      }
    }

    if (slotId) {
      const found = slots.find((s) => s.id === slotId);
      if (!found) throw new Error(`profile ${slotId} not found`);
      cachedSlot = found;
      return cachedSlot;
    }

    cachedSlot = slots.length > 0 ? slots[0] : await host.createSlot({});
    return cachedSlot;
  }

  async function mutate(mutator) {
    const slot = await currentSlot();
    const nextDoc = mutator(slot.doc);
    const written = await host.writeSlot(slot.id, nextDoc);
    cachedSlot = { id: slot.id, doc: written };
    return cachedSlot;
  }

  return {
    // no supportsWipeByRemoval here, on purpose (REFINEMENTS.md §13)
    async get(key) {
      const slot = await currentSlot();
      return getAtPath(slot.doc, pathFor(key));
    },
    async set(key, value) {
      await mutate((doc) => setAtPath(doc, pathFor(key), value));
    },
    async remove(keys) {
      await mutate((doc) => {
        let next = doc;
        for (const key of Array.isArray(keys) ? keys : [keys]) next = removeAtPath(next, pathFor(key));
        return next;
      });
    },
    async setMany(entries) {
      await mutate((doc) => applyEntries(doc, entries));
    },
  };
}
