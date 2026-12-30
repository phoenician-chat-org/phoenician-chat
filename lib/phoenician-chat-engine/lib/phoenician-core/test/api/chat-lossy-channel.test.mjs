import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContact, loadContact } from '../../js/api/chat.js';
import { assertRecordsCanTalk, clockAt, DAY, HOUR, MINUTE } from '../helpers/api-people.mjs';

function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) / 2 ** 24;
  };
}

function lossyChannel(random) {
  const onTheWay = [];
  const copiesDelivered = () => {
    if (random() < 0.3) return 0;
    return random() < 0.25 ? 2 : 1;
  };
  return {
    send(to, text) {
      for (let copies = copiesDelivered(); copies > 0; copies -= 1) onTheWay.push({ to, text });
    },
    async deliverAll() {
      while (onTheWay.length > 0) {
        const [{ to, text }] = onTheWay.splice(Math.floor(random() * onTheWay.length), 1);
        await to.receive(text);
      }
    },
  };
}

class Program {
  constructor(channel) {
    this.channel = channel;
    this.saved = null;
    this.save = async (record) => { this.saved = JSON.stringify(record); };
  }

  async start() {
    const options = { save: this.save };
    this.contact = this.saved === null ? await createContact(options) : await loadContact(JSON.parse(this.saved), options);
  }

  async sendKeys() {
    for (const text of await this.contact.handshakeTexts({ maxChars: 1200 })) this.channel.send(this.peer, text);
  }

  async receive(text) {
    const { reply } = await this.contact.receiveHandshake(text);
    if (reply) await this.sendKeys();
  }

  async tick() {
    if ((await this.contact.info()).handshakeOwed) await this.sendKeys();
  }
}

for (const seed of [1, 2, 7]) {
  test(`two programs exchange keys over a channel that loses, repeats and reorders, seed ${seed}`, async (t) => {
    clockAt(t);
    const channel = lossyChannel(seededRandom(seed));
    const [alice, bob] = [new Program(channel), new Program(channel)];
    alice.peer = bob;
    bob.peer = alice;
    const infos = () => Promise.all([alice, bob].map(({ contact }) => contact.info()));
    const until = async (condition, delay = MINUTE) => {
      for (let round = 0; round < 200; round += 1) {
        if (condition(...await infos())) return;
        await alice.tick();
        await bob.tick();
        await channel.deliverAll();
        t.mock.timers.setTime(Date.now() + delay);
      }
      assert.fail('the programs did not get there in 200 rounds');
    };
    const bothComplete = (a, b) => a.state === 'complete' && b.state === 'complete';
    const nothingOwed = (a, b) => !a.handshakeOwed && !b.handshakeOwed;

    await alice.start();
    await bob.start();
    await until((a, b) => a.state !== 'new' || b.state !== 'new');
    await alice.start();
    await bob.start();
    await until(bothComplete);
    await until(nothingOwed, HOUR);
    const { digits } = await alice.contact.safetyNumber();
    assert.equal(await bob.contact.markVerified(digits), true);
    assert.equal(await alice.contact.markVerified((await bob.contact.safetyNumber()).digits), true);

    for (let day = 0; day < 6; day += 1) {
      t.mock.timers.setTime(Date.now() + DAY);
      await Promise.all([alice.contact.dropOldKeys(), bob.start()]);
    }
    assert.deepEqual((await infos()).map(({ verified }) => verified), [true, true]);
    await assertRecordsCanTalk(JSON.parse(alice.saved), JSON.parse(bob.saved));

    bob.saved = null;
    await bob.start();
    await until((a) => a.keyChange !== null);
    await alice.start();
    await alice.contact.answerKeyChange((await alice.contact.info()).keyChange, 'accept');
    await until(bothComplete);
    await until(nothingOwed, HOUR);
    assert.equal((await alice.contact.info()).verified, false);
    assert.equal((await alice.contact.safetyNumber()).digits, (await bob.contact.safetyNumber()).digits);
    await assertRecordsCanTalk(JSON.parse(alice.saved), JSON.parse(bob.saved));
  });
}
