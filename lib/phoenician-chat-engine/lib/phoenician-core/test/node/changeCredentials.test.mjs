import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openSession } from '../../node/profiles.js';
import { createProfile, changeCredentials } from '../helpers/fast-profiles.mjs';
import { readSlot, writeSlot } from '../../node/slots.js';
import { encryptVault, decryptVault } from '../../js/lib/crypto.js';

function bytes(str) {
  return new TextEncoder().encode(str);
}

async function withProfile(fn, { duressPin = null } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'phoenician-change-credentials-test-'));
  try {
    const { slotId, store } = await createProfile(dataDir, { normalPin: bytes('1234'), duressPin, name: 'Work' });
    await store.addContact({ id: 'c1', name: 'Bob' });
    await fn({ dataDir, slotId, store });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

const slotFile = (dataDir, slotId) => readFile(path.join(dataDir, 'slots', slotId), 'utf8');

async function unlockOutcome(dataDir, pin) {
  return (await openSession(dataDir, bytes(pin))).outcome;
}

test('changeCredentials rejects a wrong current PIN and leaves the slot file byte-identical', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    const before = await slotFile(dataDir, slotId);
    const result = await changeCredentials(dataDir, {
      slotId, store, currentPin: bytes('0000'), duressPin: bytes('5555'),
    });
    assert.deepEqual(result, { outcome: 'reject' });
    assert.equal(await slotFile(dataDir, slotId), before);
  });
});

test('changeCredentials rejects the duress PIN given as the current PIN, writing nothing', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    const before = await slotFile(dataDir, slotId);
    const result = await changeCredentials(dataDir, {
      slotId, store, currentPin: bytes('9999'), duressPin: null,
    });
    assert.deepEqual(result, { outcome: 'reject' });
    assert.equal(await slotFile(dataDir, slotId), before);
  }, { duressPin: bytes('9999') });
});

test('setting a duress PIN makes it unlock as duress while the normal PIN keeps the contacts', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    const result = await changeCredentials(dataDir, {
      slotId, store, currentPin: bytes('1234'), duressPin: bytes('5555'),
    });
    assert.equal(result.outcome, 'changed');
    assert.equal(await store.getDuressState(), true);
    assert.equal((await store.getContacts()).length, 1);
    assert.equal(await store.getProfileName(), 'Work');

    const normal = await openSession(dataDir, bytes('1234'));
    assert.equal(normal.outcome, 'normal');
    assert.equal((await normal.store.getContacts()).length, 1);
    assert.equal(await unlockOutcome(dataDir, '5555'), 'duress');
  });
});

test('changing only the normal PIN keeps the existing duress PIN working', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    await changeCredentials(dataDir, {
      slotId, store, currentPin: bytes('1234'), normalPin: bytes('4321'), duressPin: undefined,
    });
    assert.equal(await store.getDuressState(), true);
    assert.equal(await unlockOutcome(dataDir, '1234'), 'reject');
    const normal = await openSession(dataDir, bytes('4321'));
    assert.equal(normal.outcome, 'normal');
    assert.equal((await normal.store.getContacts()).length, 1);
    assert.equal(await unlockOutcome(dataDir, '9999'), 'duress');
  }, { duressPin: bytes('9999') });
});

test('removing the duress PIN makes the old one stop unlocking', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    await changeCredentials(dataDir, {
      slotId, store, currentPin: bytes('1234'), duressPin: null,
    });
    assert.equal(await store.getDuressState(), false);
    assert.equal(await unlockOutcome(dataDir, '9999'), 'reject');
    assert.equal(await unlockOutcome(dataDir, '1234'), 'normal');
  }, { duressPin: bytes('9999') });
});

test('a new normal PIN equal to the kept duress PIN is refused with DURESS_COLLISION, writing nothing', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    const before = await slotFile(dataDir, slotId);
    await assert.rejects(
      changeCredentials(dataDir, {
        slotId, store, currentPin: bytes('1234'), normalPin: bytes('9999'), duressPin: undefined,
      }),
      { code: 'DURESS_COLLISION' },
    );
    assert.equal(await slotFile(dataDir, slotId), before);
  }, { duressPin: bytes('9999') });
});

test('a duress PIN colliding with another profile is refused with PROFILE_COLLISION, writing nothing', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    await createProfile(dataDir, { normalPin: bytes('7777'), duressPin: null });
    const before = await slotFile(dataDir, slotId);
    await assert.rejects(
      changeCredentials(dataDir, {
        slotId, store, currentPin: bytes('1234'), duressPin: bytes('7777'),
      }),
      { code: 'PROFILE_COLLISION' },
    );
    assert.equal(await slotFile(dataDir, slotId), before);
  });
});

test('the change is one write: seq advances by one and the extra fields are sealed under the new key in it', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    const { seq } = await readSlot(dataDir, slotId);
    let committed = false;
    const result = await changeCredentials(dataDir, {
      slotId,
      store,
      currentPin: bytes('1234'),
      normalPin: bytes('4321'),
      duressPin: bytes('5555'),
      sealExtras: async (vaultKey) => ({ fields: { extra: await encryptVault(vaultKey, 'app record') }, commit: () => { committed = true; } }),
    });
    const doc = await readSlot(dataDir, slotId);
    assert.equal(doc.seq, seq + 1);
    assert.equal(await decryptVault(result.vaultKey, doc.extra), 'app record');
    assert.equal(committed, true);
  });
});

test('commit never runs when the change is rejected or sealExtras throws, and nothing is written', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    const before = await slotFile(dataDir, slotId);
    let committed = false;
    const commitSpy = async () => ({ fields: {}, commit: () => { committed = true; } });

    await changeCredentials(dataDir, {
      slotId, store, currentPin: bytes('0000'), duressPin: null, sealExtras: commitSpy,
    });
    await assert.rejects(changeCredentials(dataDir, {
      slotId,
      store,
      currentPin: bytes('1234'),
      duressPin: null,
      sealExtras: async () => { throw new Error('keystore refused'); },
    }), /keystore refused/);

    assert.equal(committed, false);
    assert.equal(await slotFile(dataDir, slotId), before);
    assert.equal(await unlockOutcome(dataDir, '1234'), 'normal');
  });
});

test('a throwing commit still reports the change, which has been written', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    const result = await changeCredentials(dataDir, {
      slotId,
      store,
      currentPin: bytes('1234'),
      normalPin: bytes('4321'),
      duressPin: undefined,
      sealExtras: async () => ({ fields: {}, commit: () => { throw new Error('delete failed'); } }),
    });
    assert.equal(result.outcome, 'changed');
    assert.equal(await unlockOutcome(dataDir, '4321'), 'normal');
  });
});

function recordingSlotIo(dataDir) {
  const calls = [];
  return {
    calls,
    slotIo: {
      readSlot: async (id) => { calls.push(['readSlot', id]); return readSlot(dataDir, id); },
      writeSlot: async (id, doc) => { calls.push(['writeSlot', id, Object.keys(doc).sort()]); return writeSlot(dataDir, id, doc); },
    },
  };
}

test('slotIo: an accepted change makes exactly one readSlot and one writeSlot call, with the slot id and the document only', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    const { calls, slotIo } = recordingSlotIo(dataDir);
    const received = [];
    const spying = {
      readSlot: (...args) => { received.push(args); return slotIo.readSlot(...args); },
      writeSlot: (...args) => { received.push(args); return slotIo.writeSlot(...args); },
    };
    const result = await changeCredentials(dataDir, {
      slotId, store, currentPin: bytes('1234'), normalPin: bytes('4321'), duressPin: bytes('5555'), slotIo: spying,
    });
    assert.equal(result.outcome, 'changed');
    assert.deepEqual(calls.map(([name, id]) => [name, id]), [['readSlot', slotId], ['writeSlot', slotId]]);
    assert.deepEqual(received[0], [slotId]);
    assert.equal(received[1].length, 2);
    assert.equal(received[1][0], slotId);
    const SLOT_FIELDS = ['contacts', 'duress', 'historyKey', 'meta', 'profile', 'security', 'seq', 'v'];
    assert.deepEqual(calls[1][2].filter((field) => !SLOT_FIELDS.includes(field)), []);
    assert.ok(calls[1][2].includes('security') && calls[1][2].includes('contacts') && calls[1][2].includes('historyKey'));
    assert.deepEqual(Object.keys(received[1][1].security).sort(), ['duressHash', 'kdf', 'normalHash', 'salt', 'vaultSalt']);
    assert.equal(await unlockOutcome(dataDir, '4321'), 'normal');
    assert.equal(await unlockOutcome(dataDir, '5555'), 'duress');
  });
});

test('slotIo: a change rejected for its current credential makes one readSlot call and no writeSlot call', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    for (const currentPin of ['0000', '9999']) {
      const { calls, slotIo } = recordingSlotIo(dataDir);
      const before = await slotFile(dataDir, slotId);
      const result = await changeCredentials(dataDir, { slotId, store, currentPin: bytes(currentPin), duressPin: null, slotIo });
      assert.deepEqual(result, { outcome: 'reject' });
      assert.deepEqual(calls, [['readSlot', slotId]]);
      assert.equal(await slotFile(dataDir, slotId), before);
    }
  }, { duressPin: bytes('9999') });
});

test('slotIo: a hook that transforms the document on write and reverses it on read round-trips a credential change', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    const wrap = (text) => Buffer.from(text, 'utf8').toString('base64');
    const unwrap = (text) => Buffer.from(text, 'base64').toString('utf8');
    const slotIo = {
      readSlot: async (id) => {
        const { note, ...doc } = await readSlot(dataDir, id);
        return note === undefined ? doc : { ...doc, note: unwrap(note) };
      },
      writeSlot: async (id, doc) => writeSlot(dataDir, id, { ...doc, note: wrap(doc.note) }),
    };
    const first = await changeCredentials(dataDir, {
      slotId, store, currentPin: bytes('1234'), normalPin: bytes('2345'), slotIo, sealExtras: async () => ({ fields: { note: 'app record' } }),
    });
    assert.equal(first.outcome, 'changed');
    assert.equal((await readSlot(dataDir, slotId)).note, wrap('app record'));
    assert.equal((await slotIo.readSlot(slotId)).note, 'app record');

    let noteSeenByCore;
    const second = await changeCredentials(dataDir, {
      slotId,
      store,
      currentPin: bytes('2345'),
      normalPin: bytes('3456'),
      slotIo: { ...slotIo, writeSlot: (id, doc) => { noteSeenByCore = doc.note; return slotIo.writeSlot(id, doc); } },
    });
    assert.equal(second.outcome, 'changed');
    assert.equal(noteSeenByCore, 'app record');
    assert.equal((await readSlot(dataDir, slotId)).note, wrap('app record'));
    assert.equal(await unlockOutcome(dataDir, '1234'), 'reject');
    assert.equal(await unlockOutcome(dataDir, '3456'), 'normal');
    assert.equal((await store.getContacts()).length, 1);
  });
});

test('slotIo: a failing writeSlot rejects the change and the store keeps the old key', async () => {
  await withProfile(async ({ dataDir, slotId, store }) => {
    const before = await slotFile(dataDir, slotId);
    const slotIo = { readSlot: (id) => readSlot(dataDir, id), writeSlot: async () => { throw new Error('storage refused'); } };
    await assert.rejects(changeCredentials(dataDir, { slotId, store, currentPin: bytes('1234'), normalPin: bytes('4321'), slotIo }), /storage refused/);
    assert.equal(await slotFile(dataDir, slotId), before);
    assert.equal((await store.getContacts()).length, 1);
    assert.equal(await unlockOutcome(dataDir, '1234'), 'normal');
  });
});

async function withDuressSession(fn) {
  await withProfile(async ({ dataDir, slotId }) => {
    const session = await openSession(dataDir, bytes('9999'));
    assert.equal(session.outcome, 'duress');
    await fn({ dataDir, slotId, store: session.store });
  }, { duressPin: bytes('9999') });
}

test('in a session the duress PIN opened, that PIN is accepted as the current PIN, and afterwards only the new PIN opens the profile', async () => {
  await withDuressSession(async ({ dataDir, slotId, store }) => {
    const result = await changeCredentials(dataDir, {
      slotId, store, currentPin: bytes('9999'), normalPin: bytes('4321'), duressPin: undefined,
    });
    assert.equal(result.outcome, 'changed');
    assert.equal(await unlockOutcome(dataDir, '4321'), 'normal');
    assert.equal(await unlockOutcome(dataDir, '9999'), 'reject');
    assert.equal(await unlockOutcome(dataDir, '1234'), 'reject');
  });
});

test('in a session the duress PIN opened, every kind of change is accepted with that PIN as the current one', async () => {
  const changes = [
    { duressPin: undefined },
    { duressPin: null },
    { duressPin: bytes('5555') },
    { normalPin: bytes('4321'), duressPin: bytes('5555') },
  ];
  for (const change of changes) {
    await withProfile(async ({ dataDir, slotId, store }) => {
      assert.equal((await changeCredentials(dataDir, { slotId, store, currentPin: bytes('1234'), ...change })).outcome, 'changed');
    }, { duressPin: bytes('9999') });
    await withDuressSession(async ({ dataDir, slotId, store }) => {
      assert.equal((await changeCredentials(dataDir, { slotId, store, currentPin: bytes('9999'), ...change })).outcome, 'changed');
      const session = await openSession(dataDir, change.normalPin ?? bytes('9999'));
      assert.equal(session.outcome, 'normal');
      assert.deepEqual(await session.store.getContacts(), []);
    });
  }
});

test('in a session the duress PIN opened, a current PIN that did not open it is rejected, writing nothing', async () => {
  await withDuressSession(async ({ dataDir, slotId, store }) => {
    for (const currentPin of ['1234', '0000']) {
      const before = await slotFile(dataDir, slotId);
      const result = await changeCredentials(dataDir, {
        slotId, store, currentPin: bytes(currentPin), normalPin: bytes('4321'), duressPin: undefined,
      });
      assert.deepEqual(result, { outcome: 'reject' });
      assert.equal(await slotFile(dataDir, slotId), before);
    }
  });
});
