export const CREDENTIAL_WORDS = Object.freeze({
  native: Object.freeze({
    field: 'PIN',
    confirm: 'Confirm PIN',
    chooseNote: 'Choose a PIN. It protects your contacts and keys on this device; there is no way to recover it.',
    different: 'Choose a different PIN.',
    incorrect: 'Incorrect PIN.',
    tooShort: (min) => `The PIN must be at least ${min} characters.`,
    mismatch: 'The PINs do not match.',
    enterTitle: 'Enter your PIN',
    enterNote: 'Enter this profile\'s PIN to delete it.',
    plural: 'PINs',
    torStart: 'Start Tor (or Orbot).',
    duressNotice: "A Wipe PIN opens the app like your Login PIN, but first deletes this profile's data from the app. Someone examining the device may be able to tell if a Wipe PIN is used.",
    duressAsk: 'Do you want to set a Wipe PIN?',
    duressButton: 'Wipe PIN',
    duressName: 'Wipe PIN',
    duressSettings: 'Wipe PIN Settings',
    changeButton: 'Change PINs',
    normalHeading: 'Login PIN',
    normalButton: 'Change Login PIN',
    currentField: 'Current PIN',
    confirmCurrentTitle: 'Confirm your current PIN',
    newField: 'New PIN',
    duressField: 'New Wipe PIN',
    duressSet: 'Set a new Wipe PIN',
    duressRemove: 'Remove the Wipe PIN',
    duressRemoveNote: 'Removing has no effect if no Wipe PIN is set.',
    duressRemoveConfirm: 'Remove the Wipe PIN?',
    updated: 'PINs updated.',
    changing: 'Changing your PINs…',
    alreadyChanging: 'Your PINs are already being changed.',
    keepTitle: 'Wipe PIN',
    keepText: "If you set a Wipe PIN, enter it again to keep it. Until you do, it won't wipe anything. Otherwise, skip.",
    lostText: "Your Wipe PIN wasn't kept and doesn't wipe anything now. Set it again, or remove it.",
  }),
  typed: Object.freeze({
    field: 'Passphrase',
    confirm: 'Confirm passphrase',
    chooseNote: 'Choose a passphrase. It protects your contacts and keys on this device; there is no way to recover it. Use a long passphrase that is hard to guess.',
    different: 'Choose a different passphrase.',
    incorrect: 'Incorrect passphrase.',
    tooShort: (min) => `The passphrase must be at least ${min} characters.`,
    mismatch: 'The passphrases do not match.',
    enterTitle: 'Enter your passphrase',
    enterNote: 'Enter this profile\'s passphrase to delete it.',
    plural: 'passphrases',
    torStart: 'Start Tor.',
    duressNotice: "A Wipe Passphrase opens the app like your Login Passphrase, but first deletes this profile's data from the app. Someone examining the device may be able to tell if a Wipe Passphrase is used.",
    duressAsk: 'Do you want to set a Wipe Passphrase?',
    duressButton: 'Wipe Passphrase',
    duressName: 'Wipe Passphrase',
    duressSettings: 'Wipe Passphrase Settings',
    changeButton: 'Change Passphrase',
    normalHeading: 'Login Passphrase',
    normalButton: 'Change Login Passphrase',
    currentField: 'Current passphrase',
    confirmCurrentTitle: 'Confirm your current passphrase',
    newField: 'New passphrase',
    duressField: 'New Wipe Passphrase',
    duressSet: 'Set a new Wipe Passphrase',
    duressRemove: 'Remove the Wipe Passphrase',
    duressRemoveNote: 'Removing has no effect if no Wipe Passphrase is set.',
    duressRemoveConfirm: 'Remove the Wipe Passphrase?',
    updated: 'Passphrases updated.',
    changing: 'Changing your passphrases…',
    alreadyChanging: 'Your passphrases are already being changed.',
    keepTitle: 'Wipe Passphrase',
    keepText: "If you set a Wipe Passphrase, enter it again to keep it. Until you do, it won't wipe anything. Otherwise, skip.",
    lostText: "Your Wipe Passphrase wasn't kept and doesn't wipe anything now. Set it again, or remove it.",
  }),
});

const counted = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const CELL_FILE_LINES = Object.freeze({
  media: 'The kept images, whose file had the wrong size',
  vault: 'The Vault files, whose file had the wrong size',
});

export const CREDENTIAL_CHANGE_NOTE = 'Keep the app open until it finishes.';

export const MOVE_NOTICE_WORDS = Object.freeze({
  title: 'Not everything moved',
  intro: "This profile moved to the new storage format. These didn't fit and were left out:",
  ok: 'OK',
  lines(left) {
    const named = left.contacts.filter((name) => name !== '');
    return [
      left.contacts.length > 0 && `${counted(left.contacts.length, 'contact', 'contacts')}${named.length ? `: ${named.join(', ')}` : ''}`,
      left.identities > 0 && `${counted(left.identities, 'network identity', 'network identities')}, made new`,
      left.images > 0 && counted(left.images, 'kept image', 'kept images'),
      left.vaultFiles > 0 && counted(left.vaultFiles, 'Vault file', 'Vault files'),
      left.groups > 0 && counted(left.groups, 'group', 'groups'),
      left.devices > 0 && counted(left.devices, 'linked device', 'linked devices'),
      left.name && 'The profile name',
      ...left.cellFiles.map((dir) => CELL_FILE_LINES[dir]),
    ].filter(Boolean);
  },
});

export const PROFILE_FILE_UNREADABLE = "Device couldn't save settings. Nothing was changed.";
export const SCREEN_LOCK_PENDING = 'Open each profile once to finish the last screen-lock change first.';

export function credentialWords(credentials) {
  return credentials === 'native' ? CREDENTIAL_WORDS.native : CREDENTIAL_WORDS.typed;
}
