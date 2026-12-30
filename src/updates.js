export const RELEASE_KEY_FILE = 'keys/release-key.pub';
export const RELEASE_PUBLIC_KEY = 'untrusted comment: minisign public key 7DF6B159EE310326\nRWQmAzHuWbH2faw7PVuFtc5P7HpU4fSCQcYAFIn9BrLbtNay5rj7sCUR\n';
export const RELEASE_SLH_KEY_FILE = 'keys/release-slh-dsa.pub';
export const RELEASE_SLH_KEYS = 'slh-dsa-sha2-128s 1dd7396e991b0783 4Jb3EQjismpe2v0Qh4Lnia6JebugAQT8Mt++IqvwY0A=\nslh-dsa-sha2-128s a30bd1c11bacbf16 xGuS5D5+Io41/43C4GEUyYRtSPaYdNwZBJIraMR5cRk=\n';
export const UPDATE_SITE = 'https://phoenician.chat';
export const UPDATE_APP = 'phoenician-chat-app';

export const PHOENICIAN_UPDATES = Object.freeze({
  release: `${UPDATE_SITE}/downloads/${UPDATE_APP}/latest.json`,
  rc: `${UPDATE_SITE}/downloads/rc/${UPDATE_APP}/latest.json`,
  publicKey: RELEASE_PUBLIC_KEY,
  releaseKeys: RELEASE_SLH_KEYS,
});
