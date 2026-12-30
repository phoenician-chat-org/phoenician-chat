export function createLocalStorageBackend() {
  return {
    supportsWipeByRemoval: true,
    async get(key) {
      const raw = localStorage.getItem(key);
      if (raw === null) return undefined;
      try {
        return JSON.parse(raw);
      } catch {
        return undefined;
      }
    },
    async set(key, value) {
      localStorage.setItem(key, JSON.stringify(value));
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) localStorage.removeItem(k);
    },
    async setMany(entries) {
      for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, JSON.stringify(value));
    },
  };
}
