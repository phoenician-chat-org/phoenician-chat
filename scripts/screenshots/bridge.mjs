export const INVOKE_BINDING = '__phoenicianInvoke';
export const EVENT_HOOK = '__phoenicianEvent';

function bytesToBase64(bytes) {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function base64ToBytes(text) {
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(text, 'base64'));
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function encodeBytes(value) {
  if (value instanceof Uint8Array) return { $bytes: bytesToBase64(value) };
  if (Array.isArray(value)) return value.map(encodeBytes);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodeBytes(v)]));
  return value;
}

export function decodeBytes(value) {
  if (Array.isArray(value)) return value.map(decodeBytes);
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$bytes' && typeof value.$bytes === 'string') return base64ToBytes(value.$bytes);
    return Object.fromEntries(keys.map((k) => [k, decodeBytes(value[k])]));
  }
  return value;
}

export function bridgeInitScript(bridgeName, preloadSource) {
  return `(() => {
${bytesToBase64}
${base64ToBytes}
${encodeBytes}
${decodeBytes}
const listeners = [];
window.${EVENT_HOOK} = (payload) => { for (const listener of listeners) listener({}, decodeBytes(payload)); };
const electron = {
  contextBridge: { exposeInMainWorld: (name, api) => { window[name] = Object.freeze(api); } },
  ipcRenderer: {
    invoke: async (channel, arg) => decodeBytes(await window.${INVOKE_BINDING}(channel, encodeBytes(arg))),
    on: (channel, listener) => { if (channel === 'app:event') listeners.push(listener); },
  },
};
const require = (name) => {
  if (name !== 'electron') throw new Error('the preload cannot require ' + name);
  return electron;
};
const process = { argv: [${JSON.stringify(`--phoenician-bridge=${bridgeName}`)}] };
${preloadSource}
})();`;
}
