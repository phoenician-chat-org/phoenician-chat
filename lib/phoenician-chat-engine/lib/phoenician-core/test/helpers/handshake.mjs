import { createContactRecord, applyHandshakePayload, shareHandshakePayload } from '../../js/core/contact.js';

export async function transferHandshake(from, to) {
  const { patch } = await applyHandshakePayload(to, await shareHandshakePayload(from));
  Object.assign(to, patch);
  return patch;
}

export async function completeHandshake(a, b) {
  await transferHandshake(a, b);
  await transferHandshake(b, a);
  await transferHandshake(a, b);
  return [a, b];
}

export async function pairContactsAt(now, nameA = 'Alice', nameB = 'Bob', { rings = [null, null] } = {}) {
  const a = await createContactRecord(nameB);
  const b = await createContactRecord(nameA);
  for (const [from, to, ring] of [[a, b, rings[1]], [b, a, rings[0]], [a, b, rings[1]]]) {
    const { patch } = await applyHandshakePayload(to, await shareHandshakePayload(from), { now, ring });
    Object.assign(to, patch);
  }
  return [a, b];
}

export async function pairContacts(nameA, nameB) {
  return completeHandshake(await createContactRecord(nameB), await createContactRecord(nameA));
}
