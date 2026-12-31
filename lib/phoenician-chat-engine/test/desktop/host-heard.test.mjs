import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODES, modesFor, makeHost, quiet, befriend,
} from './helpers.mjs';

async function user(t, net, pin) {
  const h = await makeHost(t, net);
  await h.value('profile:create', { pin, confirm: pin });
  return h;
}

async function pair(t, makeNet) {
  const net = makeNet();
  const ada = await user(t, net, 'ada-pin-12');
  const bo = await user(t, net, 'bo-pin-123');
  const { aId: boId, bId: adaId } = await befriend(net, ada, bo, 'request', { aName: 'Bo', bName: 'Ada' });
  return {
    net, ada, bo, boId, adaId, settled: () => quiet(net, ada, bo),
  };
}

const heardOf = async (h) => (await h.value('chat:overview')).contacts.map((c) => c.heard);

for (const [mode, makeNet] of Object.entries(MODES)) {
  test(`${mode}: a contact is heard once a message arrives on a network without presence, and a lock drops it`, async (t) => {
    const {
      net, ada, bo, adaId, settled,
    } = await pair(t, makeNet);
    assert.deepEqual(await heardOf(ada), [undefined]);
    await bo.value('chat:send', { contactId: adaId, text: 'hello' });
    await settled();
    assert.deepEqual(await heardOf(ada), [net.driver.capabilities.presence ? undefined : true]);
    assert.deepEqual(await heardOf(bo), [undefined], 'sending is not hearing');
    await ada.value('session:lock');
    assert.equal(await ada.value('profile:unlock', { pin: 'ada-pin-12' }), true);
    await settled();
    assert.deepEqual(await heardOf(ada), [undefined]);
  });
}

for (const [mode, makeNet] of modesFor('groupIntroduction')) {
  test(`${mode}: a group message marks its sender as heard in that group and nobody else`, async (t) => {
    const {
      ada, bo, boId, settled,
    } = await pair(t, makeNet);
    const { id: groupId } = await ada.value('group:create', { name: 'Crew' });
    await ada.value('group:invite', { groupId, contactId: boId });
    await settled();
    await bo.value('group:accept', { groupId });
    await settled();
    const heardMembers = async () => (await ada.value('chat:overview')).groups[0].members.filter((m) => m.heard).map((m) => m.name);
    assert.deepEqual(await heardMembers(), []);
    await bo.value('group:send', { groupId, text: 'hello group' });
    await settled();
    assert.deepEqual(await heardMembers(), ['Bo']);
  });
}
