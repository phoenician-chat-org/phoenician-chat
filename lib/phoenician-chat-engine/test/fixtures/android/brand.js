import { createFakeDriverNetwork } from '../../../src/driver/fake.js';

export function fixtureBrand({ net = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096 }), created = [], network, updates } = {}) {
  return Object.freeze({
    productName: 'Fixture Phoenician',
    carrier: 'the fixture network',
    bridgeName: 'fixturePhoenician',
    drivers: [{
      id: net.driver.id,
      create: (options) => {
        created.push(options);
        return net.driver;
      },
    }],
    ...(network ? { network } : {}),
    ...(updates ? { updates } : {}),
  });
}

export const FIXTURE_BRAND = fixtureBrand();
