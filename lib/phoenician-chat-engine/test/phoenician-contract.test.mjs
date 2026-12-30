import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const P = '../lib/phoenician-core/';

const USED = {
  'js/core/message.js': [
    'encodeMessageWire', 'decodeMessageWire', 'openSentMessageWire', 'keyLifeEnd', 'MessageError', 'encodeMessage',
    'openKeptMessageWire',
  ],
  'js/core/contact.js': [
    'createContactRecord', 'regenerateContactIdentity', 'applyHandshakePayload', 'shareHandshakeRecords',
    'shareHandshakePayload', 'isHandshakeComplete', 'contactSafetyNumber',
    'isPendingSeed', 'seedPendingContact', 'PENDING_SEED_SEEDED', 'PENDING_SEED_OVERDUE',
    'shareHandshakeTexts', 'mintContactIdentity', 'needsContactIdentity', 'upgradeLegacyContact', 'isLegacyContact',
    'PEER_CONFIRMATION', 'handshakeState', 'HANDSHAKE_STATES',
  ],
  'js/lib/keyExchange.js': ['decodeHandshakePayload', 'encodeHandshakeJson', 'encodeOfferRecord', 'HandshakeError'],
  'js/core/security.js': ['deriveUnlockVaultKey', 'securityToPersist'],
  'js/lib/crypto.js': ['encryptVault', 'decryptVault', 'sealHistoryEntry', 'openHistoryEntry', 'MESSAGE_OVERHEAD_BYTES', 'rawFromPublicJwkV6'],
  'js/lib/phoenician.js': ['decodeGlyphs'],
  'js/lib/wire-text.js': ['COMPACT64', 'CHUNK_MARK'],
  'js/lib/envelope.js': [
    'bucketLength', 'paddingStep', 'PAYLOAD_HEADER_BYTES', 'MESSAGE_LIFETIMES', 'NO_LIFETIME', 'lifetimeClass', 'MAX_WIRE_BYTES',
  ],
  'js/lib/ring.js': ['createRing', 'tendRing', 'isRing', 'RING_ID_BYTES'],
  'js/lib/sealedRing.js': ['sealRing', 'openSealedRing', 'readSealedRing', 'sealedRingLive', 'SEALED_RING_BYTES'],
  'js/lib/chain.js': [
    'CHAIN_SPECS', 'CLASSES', 'chainsStranded', 'slotAt', 'HELD_DEAD', 'HELD_ENTRY_BYTES', 'HELD_LEGACY',
    'HELD_SEALED', 'MESSAGE_KEY_DEAD', 'MESSAGE_KEY_UNVERIFIED', 'SEALED_CHAIN_VERSION', 'seedSealedChain',
    'advanceSealedChain', 'expireSealedChain', 'sealedMessageKey', 'sealedSendKey', 'seedSealedClassChains',
    'advanceSealedClassChains', 'convertLegacyChain', 'convertLegacyClassChains', 'seedClassChains', 'rebindSealedChain',
    'rebindSealedClassChains', 'isSealedChain', 'pendingSeedOverdue', 'heldTableSlots', 'tombstoneSealedChain',
    'CHAIN_FORMAT', 'ChainFormatError', 'chainsAreSealed', 'assertChainMode', 'chainMode', 'unsealChain', 'unsealClassChains',
    'keyDeletionTime',
  ],
  'js/lib/room.js': [
    'ROOM_BLOCK_BYTES', 'ROOM_BLOCK_PAYLOAD_BYTES', 'ROOM_CELL_BLOCKS', 'ROOM_CELL_COUNT', 'ROOM_CELL_ENTRY_BYTES',
    'ROOM_CELL_STATE', 'ROOM_CURSOR_CELL_BYTES', 'ROOM_CURSOR_EVERY', 'ROOM_CURSOR_FIELDS_BYTES', 'ROOM_DIRECTION',
    'ROOM_DRAW_LABELS', 'ROOM_HEAD_BODY_BYTES', 'ROOM_HEAD_COVERED_BYTES', 'ROOM_HEAD_PLAIN_BYTES',
    'ROOM_HEAD_SLOT_BYTES', 'ROOM_KDF_TABLE', 'ROOM_MODE', 'ROOM_PART', 'ROOM_PAYLOAD_BYTES', 'ROOM_PHASE',
    'ROOM_RECORD_BYTES', 'ROOM_RECORD_TABLES', 'ROOM_SPARE_BLOCKS', 'ROOM_STATE_BLOCKS', 'ROOM_STATE_BYTES',
    'ROOM_STATE_SECTIONS', 'ROOM_VERSION', 'RoomError', 'blockPosition', 'cellBlockIndex', 'cellKeyForBlock',
    'cellKeyForStep', 'checkHeadSlot', 'commitRecords', 'countingCell', 'ctSelect', 'currentHeadSlot',
    'currentStageSlot', 'cursorCellFields', 'cursorCheckInput', 'cursorWriteTarget', 'decodeCellKeyTable',
    'decodePayload', 'decodeRecordTable', 'decodeRoomContent', 'decodeRoomState', 'deviceCursorCheck',
    'deviceHeadTag', 'drawCellKeys', 'drawDeviceInput', 'drawIndexedValue', 'drawSeed', 'drawValue', 'duressKeysOf',
    'duressS', 'encodeCellKeyTable', 'encodeCursorCell', 'encodeHeadSlot', 'encodePayload', 'encodeRecordTable',
    'encodeRoomContent', 'encodeRoomState', 'headCoveredBytes', 'headPlain', 'headTagInput', 'historyAliasName',
    'linuxCursorCheck', 'linuxHeadBody', 'linuxHeadPlain', 'linuxHeadTag', 'linuxSalt', 'moveCellKeys',
    'nextCellKeys', 'openCellBlock', 'openHeadBody', 'openRecord', 'openStageBlock', 'openStateBlock',
    'oweCellFields', 'parseCursorCell', 'parseHeadSlot', 'passCursorWrites', 'passOwed', 'passPhases',
    'passPositions', 'pinKeys', 'recordNonce', 'recordTableBytes', 'regionLayout', 'roomKey', 'roomPinTaken',
    'roomStateCapacity', 'saltDeviceInput', 'scanRooms', 'sealCellBlock', 'sealFillerBlock', 'sealHeadBody',
    'sealRecord', 'sealStageBlock', 'sealStateBlock', 'sparePositions', 'splitHeadPlain', 'stateBlockIndex',
    'stepIndex', 'trialOpenRecords',
  ],
  'js/lib/deadline.js': [
    'DEADLINE_EXPIRED', 'DEADLINE_GONE', 'DEADLINE_KEY', 'DEADLINE_KEY_BYTES', 'DEADLINE_NOT_NOW', 'RING_MARK_BYTES',
    'RING_MARK_VERSION', 'RING_NOT_READY', 'RingNotReadyError', 'askDeadlineKey', 'createDeadlineKeyCache',
    'createRingMark', 'deadlineAlias', 'deadlineKeysToDelete', 'deadlinePassed', 'decodeRingMark', 'effectiveTime',
    'encodeRingMark', 'isRingMark', 'markMade', 'parseDeadlineAlias', 'ringResetDue', 'startRingMark',
    'tendDeadlineKeys',
  ],
  'js/lib/inbox.js': [
    'INBOX_BYTES', 'INBOX_KEEP', 'INBOX_LOST', 'INBOX_OPENED', 'arrivalExpired', 'arrivalTrialOrder', 'createInbox',
    'inboxAdd', 'inboxRetry', 'inboxShare', 'openedTooLate',
  ],
  'js/lib/bytes.js': ['toBase64', 'fromBase64', 'concatBytes', 'toHex', 'fromHex', 'utf8Bytes', 'utf8Text', 'equalBytes'],
  'js/lib/blake2b.js': ['blake2b512'],
  'js/lib/store.js': ['createStore', 'MAX_CONTACTS', 'CONTACTS_RECORD_BYTES', 'ContactsFullError'],
  'js/lib/text.js': ['safeText', 'safeLine'],
  'js/lib/dom.js': ['el', 'clear'],
  'js/lib/pin.js': ['MIN_PIN_LENGTH'],
  'js/lib/kdf.js': ['DEFAULT_KDF', 'deriveCredential', 'stretchSecret'],
  'js/lib/strength.js': ['validatePassphraseCredential', 'MIN_PASSPHRASE_LENGTH', 'MIN_PASSPHRASE_SCORE'],
  'js/lib/backends/host.js': ['createHostBackend'],
  'node/profiles.js': ['openDataDir', 'scanProfiles', 'createProfile', 'listProfileIds', 'changeCredentials', 'deleteProfile'],
  'node/slots.js': ['readSlot', 'writeSlot', 'listSlots', 'createSlot'],
  'node/groups.js': ['createGroupLayer'],
  'node/tokenize.js': ['tokenize'],
  'node/tty.js': ['readSecret', 'wipe', 'bytesEqual'],
  'js/lib/parts.js': ['splitTextRun', 'createTextJoiner'],
  'js/core/group.js': ['GROUPS_RECORD_BYTES', 'groupsFitRecord', 'decodeGroupFrame', 'isGroupFrameText', 'GroupFrameError'],
  'js/core/reaction.js': ['GESTURES', 'encodeReaction', 'isReactionFrame', 'decodeReaction', 'reactionTarget'],
  'js/core/route.js': ['encodeRouteOffer', 'decodeRouteOffer', 'isRouteFrame', 'ROUTE_TRANSPORTS'],
  'js/core/mirror.js': [
    'MIRROR_VERSION', 'MIRROR_REMOVED_MAX', 'MIRROR_LIST_MAX_BYTES', 'MIRROR_FRAME_PREFIX', 'encodeMirrorFrame', 'decodeMirrorFrame',
    'isMirrorFrame', 'sealManifestList', 'openManifestList', 'manifestDigest', 'MIRROR_ANSWER_CODES', 'MIRROR_DEVICE_KINDS',
  ],
  'js/core/media.js': [
    'MEDIA_MAX_BYTES', 'MEDIA_TEXT_MAX_BYTES', 'MEDIA_TEXT_PIECE_BYTES', 'MEDIA_TEXT_PIECE_BYTES_FOR', 'MEDIA_FRAME_PREFIX', 'MediaError', 'newMediaId', 'readImageHeader',
    'sealMedia', 'openMedia', 'encodeAnnounce', 'decodeAnnounce', 'encodeFetch', 'decodeFetch', 'encodePiece', 'encodeExport', 'decodeExport', 'encodeExportRequest', 'decodeExportRequest',
    'decodePiece', 'splitIntoPieces', 'createPieceCollector', 'mediaFrameKind', 'generateMediaKey', 'MEDIA_KEY_BYTES',
    'MEDIA_MIME_TYPES',
  ],
  'js/lib/seal.js': [
    'parseDeviceCard', 'deviceFingerprint', 'SealError', 'MAX_DEVICE_CARD_CHARS', 'sealIdentityOffer', 'parseSealRecipient', 'encodeDeviceCard',
  ],
  'js/lib/vault.js': [
    'maskKey', 'openVaultFile', 'readVaultHeader', 'sealVaultFile', 'sealVaultFileFor', 'VaultError', 'VAULT_FILE_MAX_BYTES', 'VAULT_NONCE_BYTES',
    'VAULT_CHUNK_BYTES', 'chunkedBodyBytes', 'createChunkSealer', 'createChunkOpener', 'newChunkedFile',
    'VAULT_MIME_TYPES', 'VAULT_SLOT_KIND', 'VAULT_BODY_KIND', 'VAULT_CHUNKED_MEMORY_MAX_BYTES', 'VAULT_DEVICE_FILE_MAX_BYTES',
    'openVaultFileWith', 'chunkedVaultHeader', 'openChunkedHeader', 'openChunkedHeaderWith', 'deadlineMaskKey', 'remaskKey',
  ],
  'js/lib/releaseSignature.js': [
    'parseReleaseKeys', 'releaseSignatureMessage', 'verifyReleaseSignature',
    'formatReleaseSignature', 'releaseKeyId', 'RELEASE_SIGNATURE_SUFFIX', 'RELEASE_SIGNATURE_CONTEXT',
  ],
  'js/lib/vendor/noblesig.js': ['slh_dsa_sha2_128s'],
  'js/lib/container.js': [
    'CONTAINER_BLOCK_BYTES', 'CONTAINER_PAYLOAD_BYTES', 'CONTAINER_SIZES', 'CONTAINER_SPARE_BLOCKS', 'CONTAINER_CURSOR_EVERY',
    'CONTAINER_CURSOR_BYTES', 'ContainerError', 'newContainerRecord', 'sealContainerRecord', 'openContainerRecord',
    'sealBlock', 'openBlock', 'rewriteBlock', 'encodeCursor', 'decodeCursor', 'blockPositions', 'sparePositions',
    'encodeIndex', 'decodeIndex', 'upgradeIdentity',
  ],
};

test('every core export the engine imports exists', async () => {
  for (const [file, names] of Object.entries(USED)) {
    const mod = await import(P + file);
    for (const name of names) assert.notEqual(mod[name], undefined, `${file}: ${name}`);
  }
});

test('core vendors the zxcvbn file the engine scores typed passphrases with', () => {
  assert.ok(fs.existsSync(new URL(`${P}js/lib/vendor/zxcvbn.js`, import.meta.url)));
});

test('core vendors the jsQR file the desktop QR reader decodes with', () => {
  assert.ok(fs.existsSync(new URL(`${P}js/lib/vendor/jsQR.js`, import.meta.url)));
});

test('core constants have the values the engine was built against', async () => {
  const { COMPACT64, CHUNK_MARK } = await import(`${P}js/lib/wire-text.js`);
  const { MAX_WIRE_BYTES } = await import(`${P}js/lib/envelope.js`);
  const { MESSAGE_OVERHEAD_BYTES } = await import(`${P}js/lib/crypto.js`);
  const { GROUPS_RECORD_BYTES, GROUP_MAX_MEMBERS } = await import(`${P}js/core/group.js`);
  const { GESTURES } = await import(`${P}js/core/reaction.js`);
  const {
    MEDIA_MAX_BYTES, MEDIA_TEXT_MAX_BYTES, MEDIA_TEXT_PIECE_BYTES, MEDIA_TEXT_PIECE_BYTES_FOR, MEDIA_FRAME_PREFIX,
  } = await import(`${P}js/core/media.js`);
  assert.equal(COMPACT64.name, 'base64');
  assert.equal(CHUNK_MARK, '=');
  assert.equal(MAX_WIRE_BYTES, 4635);
  assert.equal(COMPACT64.charsForBytes(MAX_WIRE_BYTES), 6180);
  assert.equal(MEDIA_TEXT_PIECE_BYTES, 2048);
  assert.equal(MEDIA_TEXT_PIECE_BYTES_FOR.simplex, 3000);
  assert.equal(MESSAGE_OVERHEAD_BYTES, 28);
  assert.equal(GROUPS_RECORD_BYTES, 131072);
  assert.equal(GROUP_MAX_MEMBERS, 8);
  const container = await import(`${P}js/lib/container.js`);
  assert.deepEqual([...container.CONTAINER_SIZES], [2 ** 30, 2 ** 32, 2 ** 34]);
  assert.equal(container.CONTAINER_BLOCK_BYTES, 65536);
  assert.equal(container.CONTAINER_PAYLOAD_BYTES, 65504);
  assert.equal(container.CONTAINER_SPARE_BLOCKS, 256);
  assert.equal(container.CONTAINER_CURSOR_EVERY, 256);
  assert.equal(container.CONTAINER_CURSOR_BYTES, 16);
  assert.deepEqual(GESTURES, ['heart', 'laugh', 'surprise', 'sad', 'thanks', 'thumbs-up']);
  assert.equal(MEDIA_MAX_BYTES.tox, 262144);
  assert.equal(MEDIA_TEXT_MAX_BYTES.simplex, 65536);
  assert.equal(MEDIA_FRAME_PREFIX, 'm1');
  const { MAX_CONTACTS, CONTACTS_RECORD_BYTES, ContactsFullError } = await import(`${P}js/lib/store.js`);
  assert.equal(MAX_CONTACTS, 64);
  assert.equal(CONTACTS_RECORD_BYTES, 17 * 65536);
  assert.equal(new ContactsFullError().code, 'CONTACTS_FULL');
});

test('the mirror frames of a send to an own device have the shape the engine sends and reads', async () => {
  const {
    encodeMirrorFrame, decodeMirrorFrame, MIRROR_ANSWER_CODES, MIRROR_DEVICE_KINDS,
  } = await import(`${P}js/core/mirror.js`);
  assert.deepEqual([...MIRROR_ANSWER_CODES], ['ok', 'type', 'size', 'unsupported']);
  assert.deepEqual([...MIRROR_DEVICE_KINDS], ['vault', 'messenger']);
  const id = 'ab'.repeat(16);
  for (const code of MIRROR_ANSWER_CODES) {
    for (const kind of MIRROR_DEVICE_KINDS) {
      const answer = {
        k: 'answer', id, code, kind,
      };
      assert.deepEqual(decodeMirrorFrame(encodeMirrorFrame(answer)), answer);
    }
  }
  const add = {
    k: 'add', id, h: 'cd'.repeat(32), n: 4096, mime: 'image/png', key: `${'A'.repeat(43)}=`, o: 1,
  };
  assert.deepEqual(decodeMirrorFrame(encodeMirrorFrame(add)), add);
});

test('the store offers the methods the engine and session call', async () => {
  const { createStore } = await import(`${P}js/lib/store.js`);
  const store = createStore();
  for (const name of [
    'setBackend', 'setVaultKey', 'clearVaultKey', 'getContacts', 'getContact', 'addContact', 'updateContact',
    'deleteContact', 'checkAndRecordReplay', 'migrateContactsToVault', 'panicWipe', 'advanceStoredChains', 'getHistoryKey',
    'hasRoomForContact',
  ]) assert.equal(typeof store[name], 'function', name);
});

test('both handshake carriers apply through applyHandshakePayload', async () => {
  const { createContactRecord, shareHandshakeRecords, shareHandshakePayload, applyHandshakePayload } = await import(`${P}js/core/contact.js`);
  const alice = await createContactRecord('Alice', 0);
  const bob = await createContactRecord('Bob', 0);
  const { offer } = await shareHandshakeRecords(alice);
  assert.ok(offer instanceof Uint8Array);
  const fromRecord = await applyHandshakePayload(bob, offer);
  assert.equal(typeof fromRecord.patch, 'object');
  const text = await shareHandshakePayload(alice);
  assert.equal(typeof text, 'string');
  const fromText = await applyHandshakePayload(bob, text);
  assert.equal(typeof fromText.patch, 'object');
});

test('a sealed message round trips between two contacts', async () => {
  const { pairContacts } = await import(`${P}test/helpers/handshake.mjs`);
  const { encodeMessageWire, decodeMessageWire } = await import(`${P}js/core/message.js`);
  const { COMPACT64 } = await import(`${P}js/lib/wire-text.js`);
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  const { wire } = await encodeMessageWire({ contact: alice, message: 'hi' });
  const { plaintext } = await decodeMessageWire({ contact: bob, wire: COMPACT64.decode(COMPACT64.encode(wire)) });
  assert.equal(plaintext, 'hi');
});

test('a ring passes through the handshake and the message functions', async () => {
  const { pairContactsAt } = await import(`${P}test/helpers/handshake.mjs`);
  const { encodeMessageWire, decodeMessageWire, MessageError } = await import(`${P}js/core/message.js`);
  const { createRing, tendRing } = await import(`${P}js/lib/ring.js`);
  const now = Date.now();
  const rings = [createRing(), createRing()].map((ring) => tendRing(ring, Math.floor(now / 1000)).ring);
  const [alice, bob] = await pairContactsAt(now, 'Alice', 'Bob', { rings });
  const { wire } = await encodeMessageWire({ contact: alice, message: 'hi', now, ring: rings[0] });
  assert.equal((await decodeMessageWire({ contact: bob, wire, now, ring: rings[1] })).plaintext, 'hi');
  await assert.rejects(encodeMessageWire({ contact: alice, message: 'hi', now, ring: createRing() }), (err) => err instanceof MessageError && err.code === 'KEYS_UNAVAILABLE');
});

test('a v6 handshake goes one item per text and reports the peer confirmation', async () => {
  const {
    createContactRecord, shareHandshakeTexts, applyHandshakePayload, PEER_CONFIRMATION, isHandshakeComplete,
  } = await import(`${P}js/core/contact.js`);
  let alice = await createContactRecord('Alice', 0);
  let bob = await createContactRecord('Bob', 0);
  const first = await shareHandshakeTexts(alice);
  assert.equal(first.ciphertext, null);
  bob = { ...bob, ...(await applyHandshakePayload(bob, first.offer)).patch };
  const answer = await shareHandshakeTexts(bob);
  for (const text of [answer.offer, answer.ciphertext]) assert.ok(text.length < 4096);
  alice = { ...alice, ...(await applyHandshakePayload(alice, answer.offer)).patch };
  alice = { ...alice, ...(await applyHandshakePayload(alice, answer.ciphertext)).patch };
  const last = await shareHandshakeTexts(alice);
  bob = { ...bob, ...(await applyHandshakePayload(bob, last.ciphertext)).patch };
  assert.ok(isHandshakeComplete(alice) && isHandshakeComplete(bob));
  const again = await applyHandshakePayload(alice, (await shareHandshakeTexts(bob)).ciphertext);
  assert.deepEqual(again, { patch: {}, keyChange: null, confirmation: PEER_CONFIRMATION.CONFIRMED });
});

test('a v1 container identity upgrades to v2 beside it', async () => {
  const { newContainerRecord, upgradeIdentity } = await import(`${P}js/lib/container.js`);
  const record = await newContainerRecord({ bytes: 2 ** 30 });
  assert.equal(record.identity.version, 2);
  assert.equal(record.priorIdentity, null);
  assert.deepEqual(await upgradeIdentity(record), record);
});
