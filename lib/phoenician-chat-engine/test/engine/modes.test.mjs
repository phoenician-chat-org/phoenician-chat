import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import {
  MODES, DRIVER_DEPENDENT, DEFAULT_MODE, modesFor,
} from './helpers.mjs';
import { BUILDS, buildsFor } from '../desktop/renderer-helpers.mjs';
import { TERMINAL_BUILDS, terminalBuildsFor } from '../terminal/helpers.mjs';

const networkValue = (makeNet, name) => {
  const net = makeNet();
  return name === 'recordBytes' ? net.driver.recordBytes : net.driver.capabilities[name];
};

const buildValue = (build, name) => ({ ...build.makeNet().driver.capabilities, ...build.capabilities })[name];

test('modesFor a driver-dependent capability runs both fake networks', () => {
  assert.deepEqual(modesFor('media').map(([mode]) => mode), Object.keys(MODES));
  assert.deepEqual(modesFor('media'), Object.entries(MODES));
});

test('modesFor no capability runs only the simplex-like network', () => {
  assert.equal(DEFAULT_MODE, 'simplex-like');
  assert.deepEqual(modesFor(), [['simplex-like', MODES['simplex-like']]]);
});

test('modesFor and buildsFor throw on a name that is not driver-dependent', () => {
  assert.throws(() => modesFor('nope'), /nope/);
  assert.throws(() => modesFor('media', 'nope'), /nope/);
  assert.throws(() => buildsFor('nope'), /nope/);
  assert.throws(() => terminalBuildsFor('nope'), /nope/);
});

test('buildsFor and terminalBuildsFor follow the same rule over the renderer builds', () => {
  assert.deepEqual(buildsFor('presence'), Object.entries(BUILDS));
  assert.deepEqual(buildsFor(), [['simplex-like', BUILDS['simplex-like']]]);
  assert.deepEqual(terminalBuildsFor('reactions'), TERMINAL_BUILDS);
  assert.deepEqual(terminalBuildsFor(), ['simplex-like']);
});

test('every DRIVER_DEPENDENT name differs between the two fake networks or the two builds', () => {
  const [[, toxNet], [, simplexNet]] = Object.entries(MODES);
  const [toxBuild, simplexBuild] = Object.values(BUILDS);
  for (const name of DRIVER_DEPENDENT) {
    const differsInNetworks = !isDeepStrictEqual(networkValue(toxNet, name), networkValue(simplexNet, name));
    const differsInBuilds = !isDeepStrictEqual(buildValue(toxBuild, name), buildValue(simplexBuild, name));
    assert.ok(differsInNetworks || differsInBuilds, name);
  }
});
