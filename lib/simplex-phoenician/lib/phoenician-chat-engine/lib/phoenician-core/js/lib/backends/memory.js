export function createMemoryBackend({ supportsWipeByRemoval = true } = {}) {
  const data = new Map();
  return {
    supportsWipeByRemoval,
    async get(key) {
      return data.has(key) ? data.get(key) : undefined;
    },
    async set(key, value) {
      data.set(key, value);
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
    },
    async setMany(entries) {
      for (const [key, value] of Object.entries(entries)) data.set(key, value);
    },
  };
}
