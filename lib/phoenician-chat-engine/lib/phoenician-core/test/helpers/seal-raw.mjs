import { CHAIN_SPECS, advanceClassChains, messageKeyFor } from '../../js/lib/chain.js';
import { importMessageKey, sealMessage } from '../../js/lib/crypto.js';

export async function sealRawPayload(contact, payloadBytes, cls, now = Date.now()) {
  const { chains } = await advanceClassChains(contact.fsSend, Math.floor(now / 1000));
  const keyBytes = await messageKeyFor(chains[cls], chains[cls].epoch, CHAIN_SPECS[cls]);
  return sealMessage(await importMessageKey(keyBytes, 'encrypt'), payloadBytes);
}
