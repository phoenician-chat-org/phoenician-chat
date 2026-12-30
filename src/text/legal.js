export const SOURCE_ADDRESS = 'https://phoenician.chat/apps/phoenician/';
export const SECURITY_ADDRESS = 'https://phoenician.chat/security/';
export const REPORT_ADDRESS = 'bug-reports@phoenician.chat';

export const DESCRIPTION = 'Phoenician is a private messenger for the Tox and SimpleX networks in one app. '
  + 'Every message is sealed with a post-quantum hybrid key exchange (ML-KEM-1024 with ECDH P-384) on top of '
  + 'the network\'s own encryption, and travels over Tor by default. No account or phone number needed.';

const TERMS_PARTS = Object.freeze([
  'Open source under AGPL-3.0-only, with no warranty. The ',
  Object.freeze({ text: 'license', license: true }),
  ' ships with the app, and the ',
  Object.freeze({ text: 'source', address: SOURCE_ADDRESS }),
  ' is published with each release.',
]);

export const TERMS = TERMS_PARTS.map((part) => part.text ?? part).join('');

const CONTACT_PARTS = Object.freeze([
  'Read about the ',
  Object.freeze({ text: 'security model', address: SECURITY_ADDRESS }),
  ', or ',
  Object.freeze({ text: 'report a problem', report: REPORT_ADDRESS }),
  '.',
]);

const NAME_AND_COPYRIGHT = Object.freeze([
  'Phoenician: Private Messenger',
  'Copyright (C) 2026 Phoenician Chat LLC',
]);

export const ABOUT_WINDOW = Object.freeze([...NAME_AND_COPYRIGHT, DESCRIPTION, TERMS_PARTS, CONTACT_PARTS]);

export const ABOUT_LINES = Object.freeze([
  ...NAME_AND_COPYRIGHT,
  DESCRIPTION,
  TERMS,
  `Source: ${SOURCE_ADDRESS}`,
  `Security model: ${SECURITY_ADDRESS}`,
  `Report a problem: ${REPORT_ADDRESS}`,
]);

export const ABOUT = ABOUT_LINES.join('\n');
