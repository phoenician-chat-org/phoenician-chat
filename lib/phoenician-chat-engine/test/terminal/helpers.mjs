import { createController } from '../../terminal/controller.js';
import { makeUser as makeEngineUser, settle } from '../engine/helpers.mjs';
import { BUILDS, buildDriver, buildsFor } from '../desktop/renderer-helpers.mjs';

export { settle };

export const TERMINAL_BUILDS = Object.keys(BUILDS);

export function terminalBuildsFor(...capabilities) {
  return buildsFor(...capabilities).map(([build]) => build);
}

export const ABOUT = `Test Phoenician
Copyright (C) 2026 Phoenician
GPL-3.0-or-later. It comes with ABSOLUTELY NO WARRANTY.`;

export function makeNet(build) {
  return BUILDS[build].makeNet();
}

export async function makeUser(t, net, build, options = {}) {
  const driver = options.driver ?? buildDriver(net, build);
  const user = await makeEngineUser(t, net, { drivers: [driver], ...options, driver: undefined });
  return Object.assign(user, { driver, build });
}

export function attach(user, { answer = 'yes', now, ...controllerOptions } = {}) {
  const out = [];
  const questions = [];
  const controller = createController({
    engine: user.engine,
    capabilities: user.driver.capabilities,
    write: (line) => out.push(line),
    confirm: async (q) => { questions.push(q); return answer; },
    about: ABOUT,
    ...(now ? { now } : {}),
    ...controllerOptions,
  });
  const run = async (line) => {
    const before = out.length;
    const result = await controller.handleLine(line);
    return { result, lines: out.slice(before) };
  };
  const lines = async (line) => (await run(line)).lines;
  return {
    controller, out, questions, run, lines,
  };
}

export const linkIn = (lines) => lines.find((l) => /^ {2}fake-invite:/.test(l)).trim();
export const keyOf = async (user) => (await user.engine.myAddress()).slice('fake:'.length);

export const addressIn = (lines) => lines.find((l) => /^ {2}fake:/.test(l)).trim();

export async function befriendAt(net, ends, users, { aName = 'Bob', bName = 'Alice' } = {}) {
  const [a, b] = ends;
  const quiet = () => quietAll(net, ends, users);
  if (users[0].driver.capabilities.addById) {
    const address = addressIn(await b.lines('/id'));
    await a.run(`/add ${address} ${aName}`);
    await quiet();
    await b.run(`/accept 1 ${bName}`);
  } else {
    const link = linkIn(await a.lines(`/invite ${aName}`));
    await b.run(`/connect ${link} ${bName}`);
  }
  await quiet();
}

export async function quietAll(net, ends, users) {
  for (let i = 0; i < 2; i += 1) await settle(net, users.map((u) => u.engine));
  for (const end of ends) await end.controller.flush();
}

export async function setUp(t, build, options = {}) {
  const net = makeNet(build);
  const alice = await makeUser(t, net, build);
  const bob = await makeUser(t, net, build);
  const a = attach(alice, options);
  const b = attach(bob, options);
  const quiet = () => quietAll(net, [a, b], [alice, bob]);
  return {
    net, alice, bob, a, b, quiet,
  };
}

export async function friends(t, build, options = {}) {
  const env = await setUp(t, build, options);
  await befriendAt(env.net, [env.a, env.b], [env.alice, env.bob]);
  return env;
}
