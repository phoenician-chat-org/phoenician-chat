export const VAULT_PARTITION = 'phoenician-vault';

export const CSP_DIRECTIVES = Object.freeze([
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
]);

export const CONTENT_SECURITY_POLICY = CSP_DIRECTIVES.join('; ');

export function isVaultMode(brand) {
  return brand?.vaultMode === true;
}

export function windowSessionFor(brand, electronSession) {
  if (!isVaultMode(brand)) return electronSession.defaultSession;
  return electronSession.fromPartition(VAULT_PARTITION, { cache: false });
}
