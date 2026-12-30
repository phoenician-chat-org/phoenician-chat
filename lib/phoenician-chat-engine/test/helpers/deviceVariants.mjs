import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDirSync } from '../helpers.mjs';

const SOURCES = Object.freeze({
  deviceKeys: fileURLToPath(new URL('../../src/session/deviceKeys.js', import.meta.url)),
  deadlineKeys: fileURLToPath(new URL('../../src/session/deadlineKeys.js', import.meta.url)),
});
const CORE = pathToFileURL(fileURLToPath(new URL('../../lib/phoenician-core/js/lib/', import.meta.url))).href;
const DEVICE_KEYS = pathToFileURL(SOURCES.deviceKeys).href;
const ROOM_CRYPTO_MODULE = new URL('../../src/session/roomCrypto.js', import.meta.url).href;

export const DEVICE_VARIANTS = Object.freeze({
  unwrapFailureAsDecoy: {
    module: 'deviceKeys',
    rule: 'a failed Keystore decrypt ends the attempt; only a missing alias or a failed tag answers nothing',
    edits: [[
      '      const dataKey = await keystoreValue(bridge, KEY_OPS.unwrap, env instanceof Uint8Array ? env : EMPTY);',
      '      const { value: dataKey } = await askKeystore(bridge, KEY_OPS.unwrap, env instanceof Uint8Array ? env : EMPTY);',
    ]],
  },
  missingKhAsInvalidSlot: {
    module: 'deviceKeys',
    rule: 'a kh call that fails ends the attempt and never fails a slot',
    edits: [[
      '  const hmacKh = async (data) => sized(await keystoreValue(bridge, KEY_OPS.khHmac, data), KEY_BYTES, KEY_OPS.khHmac);',
      '  const hmacKh = async (data) => { const { status, value } = await askKeystore(bridge, KEY_OPS.khHmac, data); return status === KEY_STATUS.ok ? value : new Uint8Array(KEY_BYTES); };',
    ]],
  },
  skippedDecoyDelete: {
    module: 'deviceKeys',
    rule: 'every alias delete is one Keystore call, a decoy when the envelope names no other alias',
    edits: [[
      '      await keystoreValue(bridge, KEY_OPS.deleteHistory, name && name !== except ? ascii(name) : EMPTY);',
      '      if (name && name !== except) await keystoreValue(bridge, KEY_OPS.deleteHistory, ascii(name));',
    ]],
  },
  callOnSecretBit: {
    module: 'deviceKeys',
    rule: 'no Keystore call depends on secret bytes',
    edits: [[
      '    async wrap(aliasName, dataKey) {\n',
      '    async wrap(aliasName, dataKey) {\n      if (dataKey[0] & 1) await keystoreValue(bridge, KEY_OPS.khPresent);\n',
    ]],
  },
  getOrGenerateKh: {
    module: 'deviceKeys',
    rule: 'a device key is made only when nothing on disk uses it',
    edits: [[
      '  if ((!khThere && roomsInUse) || (!bindingThere && bindingInUse)) {',
      '  if (!bindingThere && bindingInUse) {',
    ]],
  },
  keyBeforeMark: {
    module: 'deadlineKeys',
    rule: 'the mark is synced before its key is made',
    edits: [[
      `        current = markMade(current, cls, slot);
        await writeMark(current);
        try {
          await device.make(current.g, cls, slot, effective);
          made++;`,
      `        current = markMade(current, cls, slot);
        try {
          await device.make(current.g, cls, slot, effective);
            made++;
          await writeMark(current);`,
    ]],
  },
  keyBeforeMarkOverwrites: {
    module: 'deadlineKeys',
    rule: 'no name ever gets a second key, also after a stop',
    edits: [[
      `        current = markMade(current, cls, slot);
        await writeMark(current);
        try {
          await device.make(current.g, cls, slot, effective);
          made++;`,
      `        current = markMade(current, cls, slot);
        try {
          await device.make(current.g, cls, slot, effective);
            made++;
          await writeMark(current);`,
    ], [`      if (holds(held, g, cls, slot)) return;
      if (held && held.g === g && !deadlinePassed(held.cls, held.slot, effective)) {
        throw Object.assign(new Error('ring cell in use'), { code: 'EBUSY' });
      }
`, '']],
  },
  removesLiveKeys: {
    module: 'deadlineKeys',
    rule: 'a key the disk still holds after a stop keeps answering',
    edits: [[
      '    const removed = await removeKeys(deadlineKeysToDelete(present, tended, effective));',
      '    const removed = await removeKeys(present);',
    ]],
  },
  absentIsMade: {
    module: 'deadlineKeys',
    rule: 'an absent key at or below the mark is gone, never a fresh key',
    edits: [[
      '    if (found.answer === ANSWER_ABSENT && mark.made[cls] !== null && slot <= mark.made[cls]) return { status: DEADLINE_GONE };',
      '    if (found.answer === ANSWER_ABSENT && mark.made[cls] !== null && slot <= mark.made[cls]) { await device.make(mark.g, cls, slot, effective); const again = await device.key(mark.g, cls, slot); if (again.answer === ANSWER_KEY) return { status: DEADLINE_KEY, key: again.key }; return { status: DEADLINE_GONE }; }',
    ]],
  },
  resetLowersTimeFirst: {
    module: 'deadlineKeys',
    rule: 'a reset moves the time back only once every older key is gone',
    edits: [[
      '    await writeMark({ ...createRingMark(mark.g + 1), seen: mark.seen });',
      '    await writeMark({ ...createRingMark(mark.g + 1), seen: Math.floor(now()) });',
    ]],
  },
  resetIgnoresFailedDelete: {
    module: 'deadlineKeys',
    rule: 'a key that a reset could not delete keeps the time where it is',
    edits: [[
      '      return removed === old.length && (await olderKeys()).length === 0;',
      '      return true;',
    ]],
  },
  resetTrustsDeleteCount: {
    module: 'deadlineKeys',
    rule: 'a reset lists the keys again before it moves the time back',
    edits: [[
      '      return removed === old.length && (await olderKeys()).length === 0;',
      '      return removed === old.length;',
    ]],
  },
});

const loaded = new Map();

export async function variantModule(name) {
  if (loaded.has(name)) return loaded.get(name);
  const { module, edits } = DEVICE_VARIANTS[name];
  let source = fs.readFileSync(SOURCES[module], 'utf8').replace(/\r\n/g, '\n');
  for (const [find, replace] of edits) {
    if (!source.includes(find)) throw new Error(`variant ${name} no longer matches the ${module} source`);
    source = source.replace(find, replace);
  }
  source = source.replaceAll("'../../lib/phoenician-core/js/lib/", `'${CORE}`).replaceAll("'./deviceKeys.js'", `'${DEVICE_KEYS}'`)
    .replaceAll("'./roomCrypto.js'", `'${ROOM_CRYPTO_MODULE}'`);
  const dir = tempDirSync('device-variant-');
  const file = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(file, source);
  const mod = await import(pathToFileURL(file).href);
  fs.rmSync(dir, { recursive: true, force: true });
  loaded.set(name, mod);
  return mod;
}
