import { createSealIdentity, encodeDeviceCard } from '../../lib/phoenician-core/js/lib/seal.js';
import { kem1024PublicKey } from '../../lib/phoenician-core/js/lib/kem.js';
import { fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';

export async function makeDevice(purpose = ['phoenician-view', '{PHV_FILE}'], label = 'PHV_FILE') {
  const identity = await createSealIdentity();
  const offer = { publicKey: identity.publicKey, kemPublicKey: kem1024PublicKey(fromBase64(identity.kemSeed)) };
  return { identity, purpose, card: encodeDeviceCard({ offer, label, purpose }) };
}
