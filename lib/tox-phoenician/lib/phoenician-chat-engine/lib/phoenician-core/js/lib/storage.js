import { createStore, newContactId, AUTO_LOCK_MINUTES_OPTIONS, DEFAULT_AUTO_LOCK_MINUTES } from './store.js';
import { createLocalStorageBackend } from './backends/localStorage.js';
import { createHostBackend } from './backends/host.js';

export { newContactId, AUTO_LOCK_MINUTES_OPTIONS, DEFAULT_AUTO_LOCK_MINUTES };

const store = createStore();
store.setBackend(
  typeof window !== 'undefined' && window.phoenicianHost
    ? createHostBackend(window.phoenicianHost)
    : createLocalStorageBackend(),
);

export const {
  setVaultKey, clearVaultKey,
  getContacts, getContact, migrateContactsToVault, advanceStoredChains,
  addContact, updateContact, deleteContact, checkAndRecordReplay,
  getSecurityConfig, saveSecurityConfig, changePins,
  getProfileName, saveProfileName,
  getDuressState, saveDuressState,
  getAutoLockMinutes, saveAutoLockMinutes,
  isOnboarded, setOnboarded,
  getSeparatorPreference, saveSeparatorPreference,
  panicWipe, nuclearWipe, factoryReset, rebirth,
  importBackupContacts, exportEncryptedBackup, importEncryptedBackup,
} = store;
