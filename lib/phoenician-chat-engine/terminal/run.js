import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { readSecret as readTtySecret, wipe } from '../lib/phoenician-core/node/tty.js';
import { validatePassphraseCredential } from '../lib/phoenician-core/js/lib/strength.js';
import { CREDENTIAL_WORDS, MOVE_NOTICE_WORDS } from '../src/text/credentials.js';
import { scoreTypedPassphrase } from '../src/session/strength.js';
import { openProfiles, defaultDataDir, HALVES } from '../src/session/session.js';
import { RoomUnlockError } from '../src/session/roomProfiles.js';
import { SAVE_FAILED_TEXT, START_FAILED_TEXT, roomUnlockText } from '../src/text/warnings.js';
import {
  readDriverSwitches, writeDriverSwitches, switchedOn, TOR_HALF_NETWORKS,
} from '../src/session/switches.js';
import { buildEngine } from '../src/engine/engine.js';
import {
  checkBrandPolicy, readPolicyOverrides, resolvePolicy, settingRows, writePolicyOverrides,
} from '../src/policy/policy.js';
import { imageMaxBytes, largestImageMaxBytes } from '../src/engine/media.js';
import { parseIdleLockMinutes } from '../src/flags/idleLock.js';
import { brandDrivers, brandNetwork } from '../desktop/brand.js';
import { bundledTorFor, torFlagsAt } from '../desktop/tor.js';
import { TOR_BRIDGE_CHOICES } from '../src/session/torSettings.js';
import { deliveryOf, networkViews } from '../desktop/networkMarks.js';
import { createController } from './controller.js';
import { safeLine } from './format.js';
import {
  CHANGE_LATER_WORDS, HALF_WORDS, deliveryWords, halvesWords, shownSettings,
} from '../desktop/renderer/words.js';

const MAX_PIN_ATTEMPTS = 3;
export const KEEP_WIPE_DELAY_MS = 1000;
export const EXIT = Object.freeze({ OK: 0, ERROR: 1, USAGE: 2, WRONG_CREDENTIAL: 3 });
export const OVERLAY_EVENTS = Object.freeze(['online', 'presence', 'handshake', 'keyChanged', 'message', 'sent', 'receipt']);
export const NO_PROXY = 'This app connects directly; it has no --tor or --proxy.';
export const PROXY_NEEDS_TOR = '--proxy names where Tor listens; use it with --tor.';
export const TOR_FLAGS_NEED_TOR = '--tor-bridge and --tor-forget-state go with --tor.';
export const TOR_BRIDGE_USAGE = `--tor-bridge takes ${TOR_BRIDGE_CHOICES.join(', ')}.`;
export const NO_NETWORK = 'Unlocked. No network is switched on, so there is nothing to connect.';
export const BUILT_IN_TOR_CONNECTING = 'Starting the built-in Tor…';
export const TOR_NOT_STARTED ='The built-in Tor did not start, so nothing connects. Locked; start again to retry.';
export const TOR_STOPPED = 'The built-in Tor stopped, so nothing connects. Locked; start again to retry.';

export function parseTerminalOptions(argv, brand) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'data-dir': { type: 'string' },
      'new-profile': { type: 'boolean', default: false },
      tor: { type: 'boolean', default: false },
      proxy: { type: 'string' },
      'tor-bridge': { type: 'string' },
      'tor-forget-state': { type: 'boolean', default: false },
      'idle-lock': { type: 'string', default: '10' },
      'no-anim': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const idleMinutes = parseIdleLockMinutes(values['idle-lock']);
  const hasProxy = values.proxy !== undefined;
  if (!brand.network && (values.tor || hasProxy)) throw new Error(NO_PROXY);
  if (hasProxy && !values.tor) throw new Error(PROXY_NEEDS_TOR);
  const bridge = values['tor-bridge'];
  if (!brand.network && (bridge !== undefined || values['tor-forget-state'])) throw new Error(NO_PROXY);
  if (!values.tor && (bridge !== undefined || values['tor-forget-state'])) throw new Error(TOR_FLAGS_NEED_TOR);
  if (bridge !== undefined && !TOR_BRIDGE_CHOICES.includes(bridge)) throw new Error(TOR_BRIDGE_USAGE);
  return {
    help: values.help,
    dataDir: values['data-dir'] ?? defaultDataDir(brand.dataDirName),
    newProfile: values['new-profile'],
    noAnim: values['no-anim'],
    half: values.tor ? 'tor' : 'direct',
    torFlags: Object.freeze(hasProxy ? { proxy: values.proxy } : { tor: true }),
    proxyGiven: hasProxy,
    torOverride: Object.freeze({ ...(bridge === undefined ? {} : { bridge }), ...(values['tor-forget-state'] ? { keepState: false } : {}) }),
    idleMs: idleMinutes * 60_000,
  };
}

export function usage(brand, { withAnimations = false } = {}) {
  const proxyLines = brand.network
    ? `  --tor                 use this profile's Tor half; connects only through Tor: the built-in Tor where this
                        package has one, otherwise a Tor at 127.0.0.1:9050 or --proxy
  --proxy IP:PORT       where your own Tor listens (with --tor)
  --tor-bridge KIND     built-in Tor, this run: ${TOR_BRIDGE_CHOICES.join(', ')}
  --tor-forget-state    built-in Tor, this run: empty Tor's own files before it starts
`
    : '';
  return `Usage: ${brand.id} [options]
  --data-dir DIR        profiles directory (default: ${defaultDataDir(brand.dataDirName)})
  --new-profile         create another profile (it gets its own passphrases and identity)
${proxyLines}  --idle-lock MINUTES   lock after this long without input (default 10, 0 = never)
${withAnimations ? '  --no-anim             turn the animations off\n' : ''}
${brand.legalNotice}`;
}

export function overlayFor(overlay, { noAnim, stdout }) {
  return overlay && !noAnim && stdout.isTTY ? overlay : null;
}

export function observeEngine(engine, notify) {
  const nameOf = async (contactId) => safeLine((await engine.contacts()).find((c) => c.id === contactId)?.name ?? '');
  const forward = (type, { contactId = null, localId = null, online = null } = {}) => {
    (async () => notify({ type, contactId, localId, online, name: contactId ? await nameOf(contactId) : '' }))().catch(() => {});
  };
  const listeners = Object.fromEntries(OVERLAY_EVENTS.map((type) => [type, (event) => forward(type, event)]));
  for (const [type, fn] of Object.entries(listeners)) engine.on(type, fn);

  const send = async (contactId, text) => {
    const result = await engine.send(contactId, text);
    forward('send', { contactId, localId: result.localId });
    return result;
  };
  const observed = new Proxy(engine, {
    get(target, property) {
      if (property === 'send') return send;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const detach = () => {
    for (const [type, fn] of Object.entries(listeners)) engine.off(type, fn);
  };
  return { engine: observed, detach };
}

function askLine(input, output, question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output, terminal: false });
    let answer = '';
    rl.once('close', () => resolve(answer));
    rl.question(question, (line) => {
      answer = line;
      rl.close();
    });
  });
}

async function chooseNetworks(io, networks, defaults) {
  const asked = networks.filter((n) => defaults[n.id] !== true);
  if (asked.length === 0) return defaults;
  const chosen = { ...defaults };
  io.info('Networks');
  for (const n of asked) {
    io.info(`  ${safeLine(n.label)}. ${deliveryWords(n.delivery)}`);
    chosen[n.id] = /^\s*y(es)?\s*$/i.test(await io.ask(`  Switch on ${safeLine(n.label)}? [y/N] `));
  }
  io.info(CHANGE_LATER_WORDS);
  return chosen;
}

function terminalIo(io = {}) {
  const errors = io.errors ?? process.stderr;
  return {
    input: io.input ?? process.stdin,
    output: io.output ?? process.stdout,
    readSecret: io.readSecret ?? readTtySecret,
    ask: io.ask ?? ((question) => askLine(io.input ?? process.stdin, errors, question)),
    info: (text) => errors.write(`${text}\n`),
    fail: (text) => errors.write(`Error: ${text}\n`),
  };
}

function termsLines(brand, running) {
  const on = new Set(running.map((d) => d.id));
  return networkViews(brand).filter((n) => n.terms && on.has(n.id)).flatMap((n) => [n.terms.text, `${n.terms.link}: ${n.terms.address}`]);
}

function halfLines(brand, half) {
  return [halvesWords(networkViews(brand).map((n) => n.label)), `${HALF_WORDS[half].label}: ${HALF_WORDS[half].hint}`];
}

export async function promptNewPassphrase(io, { scorePassphrase = scoreTypedPassphrase } = {}) {
  const decoder = new TextDecoder();
  for (;;) {
    const passphrase = await io.readSecret('New passphrase: ');
    const confirm = await io.readSecret('Confirm passphrase: ');
    let result;
    try {
      result = await validatePassphraseCredential({
        pass: decoder.decode(passphrase), confirm: decoder.decode(confirm), scoreFn: scorePassphrase,
      });
    } catch (err) {
      wipe(passphrase);
      throw err;
    } finally {
      wipe(confirm);
    }
    if (!result.ok) {
      wipe(passphrase);
      io.fail(result.message);
      continue;
    }
    return { normalPin: passphrase, duressPin: null };
  }
}

async function createProfile(profiles, io, { dataDir, switches, intro = [] }) {
  for (const line of intro) io.info(line);
  io.info('Choose a passphrase for this profile. It protects your contacts and keys.');
  const { normalPin, duressPin } = await promptNewPassphrase(io);
  try {
    let session;
    try {
      session = await profiles.create({ normalPin, duressPin });
    } catch (err) {
      if (!(err instanceof RoomUnlockError)) throw err;
      io.fail(roomUnlockText(err.code));
      return null;
    }
    await writeDriverSwitches(dataDir, switches).catch(async (err) => {
      await session.lock();
      throw err;
    });
    return session;
  } finally {
    wipe(normalPin);
    if (duressPin) wipe(duressPin);
  }
}

export async function unlockByPin(profiles, io) {
  for (let attempt = 1; attempt <= MAX_PIN_ATTEMPTS; attempt += 1) {
    const pin = await io.readSecret('Passphrase: ');
    let result;
    try {
      result = await profiles.unlock(pin);
    } catch (err) {
      if (!(err instanceof RoomUnlockError)) throw err;
      io.fail(roomUnlockText(err.code));
      attempt -= 1;
      continue;
    } finally {
      wipe(pin);
    }
    // only reject vs not: never branch on normal vs duress (docs/DESIGN.md "Terminal")
    if (result.outcome !== 'reject') return result.session;
    io.fail(CREDENTIAL_WORDS.typed.incorrect);
  }
  return null;
}

export async function askKeepWipePin(session, io, { delayMs = KEEP_WIPE_DELAY_MS } = {}) {
  if (!session.keepDuressAsked) return;
  const words = CREDENTIAL_WORDS.typed;
  io.info(words.keepText);
  for (;;) {
    const pin = await io.readSecret(`${words.keepTitle} (empty to skip): `);
    let kept = false;
    try {
      if (pin.length === 0) {
        session.skipDuress();
        return;
      }
      kept = await session.keepDuress({ pin });
    } finally {
      wipe(pin);
    }
    if (kept) return;
    await new Promise((resolve) => { setTimeout(resolve, delayMs); });
    io.fail(words.incorrect);
  }
}

export function showNotMoved(session, io) {
  const left = session.notMoved;
  if (!left) return;
  io.info(MOVE_NOTICE_WORDS.intro);
  for (const line of MOVE_NOTICE_WORDS.lines({ ...left, contacts: left.contacts.map((name) => safeLine(name)) })) io.info(`  ${line}`);
  session.notMoved = null;
}

export function terminalCapabilities(running) {
  if (running.length <= 1) return running[0]?.capabilities ?? {};
  const union = {};
  for (const driver of running) {
    for (const [name, value] of Object.entries(driver.capabilities)) {
      if (typeof value === 'boolean') union[name] = union[name] === true || value;
      else if (!Object.hasOwn(union, name)) union[name] = value;
    }
  }
  return Object.freeze(union);
}

export function terminalImageMaxBytes(running) {
  return largestImageMaxBytes(running);
}

function unlockedLine(capabilities) {
  if (capabilities.addById) return 'Unlocked. Type /help for commands; /id shows your ID.';
  if (capabilities.invite) return 'Unlocked. Type /help for commands; /invite <name> makes a link for a new contact.';
  return 'Unlocked. Type /help for commands.';
}

export async function chat(engine, idleMs, overlay, {
  input = process.stdin, output = process.stdout, capabilities = {}, about = '', helpNote = '', imageMaxBytes: maxImageBytes = null,
  transportImageMaxBytes = {}, networks = [], driverSwitches = null, startedOn = {}, policy = {}, settings = null, fixedNetworks = null,
  half = null, onSessionEnd = null, onShown = null, cut = null,
} = {}) {
  const rl = readline.createInterface({
    input, output, terminal: true, historySize: 0,
  });

  const write = (line) => {
    if (cut?.aborted) return;
    readline.clearLine(output, 0);
    readline.cursorTo(output, 0);
    output.write(`${line}\n`);
    rl.prompt(true);
  };
  let closed = false;
  rl.once('close', () => { closed = true; });
  const confirm = (question) => new Promise((resolve) => {
    if (closed) {
      resolve('no');
      return;
    }
    const onClose = () => resolve('no');
    rl.once('close', onClose);
    rl.question(question, (answer) => { rl.off('close', onClose); resolve(answer); });
  });
  const observer = overlay ? observeEngine(engine, (event) => overlay.event(event)) : null;
  const controller = createController({
    engine: observer?.engine ?? engine, capabilities, write, confirm, about, helpNote, imageMaxBytes: maxImageBytes, transportImageMaxBytes, networks, driverSwitches, startedOn, policy, settings, fixedNetworks, half,
  });
  overlay?.attach({ rl, stdout: output });

  let ended = null;
  let leave;
  const leaving = new Promise((resolve) => { leave = resolve; });
  const end = (why) => {
    ended ??= why;
    leave();
    rl.close();
  };
  let idle;
  const resetIdle = () => {
    clearTimeout(idle);
    if (idleMs > 0) idle = setTimeout(() => { write('Idle - locking.'); end('lock'); }, idleMs);
  };
  rl.on('SIGINT', () => end('quit'));
  const endCut = () => {
    observer?.detach();
    end('cut');
  };
  cut?.addEventListener('abort', endCut);
  const stopWatchingSession = onSessionEnd?.(() => {
    write(SAVE_FAILED_TEXT);
    end('lock');
  });

  write(unlockedLine(capabilities));
  resetIdle();
  rl.setPrompt(controller.prompt());
  rl.prompt();
  let startFailure = null;
  const started = Promise.resolve(onShown?.()).catch((err) => {
    if (ended) return;
    startFailure = err;
    end('quit');
  });
  try {
    for await (const line of rl) {
      resetIdle();
      if (!controller.leaves(line)) await Promise.race([started, leaving]);
      if (ended) break;
      const result = await controller.handleLine(line);
      if (result) {
        end(result);
        break;
      }
      if (ended !== null) break;
      rl.setPrompt(controller.prompt());
      rl.prompt();
    }
  } finally {
    clearTimeout(idle);
    cut?.removeEventListener('abort', endCut);
    stopWatchingSession?.();
    overlay?.detach();
    observer?.detach();
    controller.detach();
    rl.close();
  }
  if (startFailure) throw startFailure;
  return ended ?? 'quit';
}

function startFailedError(err) {
  return Object.assign(new Error(START_FAILED_TEXT), { fatal: err?.fatal === true });
}

function connectingLine({ mode, proxy }) {
  if (mode === 'direct') return 'Connecting…';
  return `Connecting via Tor (${safeLine(String(proxy ?? ''))})…`;
}

function unreachableLine({ proxy }, builtIn) {
  const where = safeLine(String(proxy ?? ''));
  return builtIn
    ? `Warning: the built-in Tor did not start (nothing answers at ${where}), so this can't connect.`
    : `Warning: nothing answers at ${where}, so this can't connect. Start Tor first.`;
}

const DIRECT_HALF = Object.freeze({ status: Object.freeze({ mode: 'direct', proxy: null }), probe: async () => true });

function torHalfNetwork(brand, torFlags) {
  const { status, probe } = brandNetwork(brand, torFlags);
  return { status: Object.freeze({ mode: 'tor', proxy: status.proxy }), probe };
}

export async function runTerminal({
  brand, argv, overlay = null, io: given = {}, kdf, bundledTor = bundledTorFor, rooms,
}) {
  const io = terminalIo(given);
  const usageText = () => usage(brand, { withAnimations: Boolean(overlay) });
  let options;
  let network;
  let bundled = null;
  let torFlags;
  try {
    options = parseTerminalOptions(argv, brand);
    if (!options.help && options.half === 'tor') {
      bundled = await bundledTor(brand, { dataDir: options.dataDir, proxyGiven: options.proxyGiven, override: options.torOverride });
      torFlags = bundled.flags ?? options.torFlags;
    }
    if (!options.help) network = options.half === 'tor' ? torHalfNetwork(brand, torFlags) : DIRECT_HALF;
  } catch (err) {
    io.fail(safeLine(err.message));
    io.info(usageText());
    return EXIT.USAGE;
  }
  if (options.help) {
    io.info(usageText());
    return EXIT.OK;
  }
  const torHalf = options.half === 'tor';
  const tor = bundled?.tor ?? null;
  let drivers;
  let networks;
  try {
    checkBrandPolicy(brand);
    drivers = brandDrivers(brand, { dataDir: options.dataDir, network: torHalf ? torFlags : {} });
    networks = drivers.length > 1 ? networkViews(brand).map(({ id, label, terms }) => ({
      id, label, delivery: deliveryOf(drivers.find((d) => d.id === id)), ...(terms ? { terms } : {}),
    })) : [];
  } catch (err) {
    io.fail(safeLine(err.message));
    return EXIT.ERROR;
  }
  const twoHalves = Boolean(brand.network);
  const profiles = await openProfiles(options.dataDir, {
    drivers, halves: twoHalves ? HALVES : ['direct'], kdf, ...(rooms === undefined ? {} : { rooms }),
  });
  let firstRun;
  let switches;
  let policy;
  try {
    firstRun = (await profiles.listProfileIds()).length === 0;
    switches = await readDriverSwitches(options.dataDir, brand);
    policy = resolvePolicy(brand, await readPolicyOverrides(options.dataDir, brand));
    if (firstRun && networks.length > 1) switches = await chooseNetworks(io, networks, switches);
  } catch (err) {
    await profiles.close();
    throw err;
  }
  const torLaneAt = (port) => {
    try {
      const flags = torFlagsAt(port);
      return { drivers: brandDrivers(brand, { dataDir: options.dataDir, network: flags }), network: torHalfNetwork(brand, flags) };
    } catch {
      return null;
    }
  };
  const activeOverlay = overlayFor(overlay, { noAnim: options.noAnim, stdout: io.output });
  const lanesFor = (started) => {
    const running = torHalf ? [...drivers] : switchedOn(drivers, started);
    const built = running.length > 0 ? running : [drivers[0]];
    return {
      running,
      chatOptions: {
        input: io.input,
        output: io.output,
        capabilities: terminalCapabilities(built),
        about: brand.legalNotice ?? '',
        helpNote: brand.helpNote ?? '',
        imageMaxBytes: terminalImageMaxBytes(built),
        transportImageMaxBytes: Object.fromEntries(built.map((d) => [d.id, imageMaxBytes(d)])),
        networks,
        startedOn: started,
        driverSwitches: {
          read: () => readDriverSwitches(options.dataDir, brand),
          write: (next) => writeDriverSwitches(options.dataDir, next),
        },
        policy,
        fixedNetworks: torHalf ? TOR_HALF_NETWORKS : null,
        settings: shownSettings(brand.userSettings).length === 0 ? null : {
          read: async () => settingRows(brand, policy, await readPolicyOverrides(options.dataDir, brand)),
          write: async (next) => writePolicyOverrides(options.dataDir, { ...(await readPolicyOverrides(options.dataDir, brand)), ...next }, brand),
        },
      },
    };
  };

  try {
    let creating = options.newProfile || firstRun;
    for (;;) {
      const { running, chatOptions } = lanesFor(switches);
      const session = creating
        ? await createProfile(profiles, io, {
          dataDir: options.dataDir, switches, intro: [...(twoHalves ? halfLines(brand, options.half) : []), ...termsLines(brand, running)],
        })
        : await unlockByPin(profiles, io);
      creating = false;
      if (!session) return EXIT.WRONG_CREDENTIAL;
      await askKeepWipePin(session, io);
      showNotMoved(session, io);
      if (running.length === 0) {
        io.info(NO_NETWORK);
        await session.lock();
        return EXIT.OK;
      }

      let engine;
      let starting = null;
      let outcome = 'quit';
      let engineStop = null;
      const stopEngine = () => {
        engineStop ??= engine ? engine.stop().then(() => null, (err) => err) : null;
        return engineStop;
      };
      const torGone = new AbortController();
      // not awaited: the engine must stop dialling a dead tor's port at once
      tor?.onExit(() => {
        torGone.abort();
        stopEngine();
      });
      try {
        io.info(tor ? BUILT_IN_TOR_CONNECTING : connectingLine(network.status));
        // same call for normal and duress: only the half decides (duress)
        const torStarted = tor ? await tor.start().then(() => true, () => false) : true;
        const torLane = torStarted && tor ? torLaneAt(tor.status().port) : null;
        if (!torStarted || (tor && torLane === null)) {
          io.info(TOR_NOT_STARTED);
          return EXIT.ERROR;
        }
        if (torGone.signal.aborted) {
          io.info(TOR_STOPPED);
          return EXIT.ERROR;
        }
        const lane = torLane ?? { drivers: running, network };
        engine = buildEngine({
          session: session.forHalf(options.half),
          drivers: lane.drivers,
          switchedOff: drivers.filter((d) => !running.includes(d)),
          groupInvitePolicy: brand.groupInvitePolicy,
          retentionDefault: policy.retentionDefault,
          routePolicyDefault: policy.routePolicyDefault,
          acceptSimplexOffer: policy.acceptSimplexOffer,
          firstFallback: policy.firstFallback,
          mintLater: true,
          cut: torGone.signal,
        });
        if (torGone.signal.aborted) stopEngine();
        const reachable = torGone.signal.aborted || lane.network.status.mode === 'direct' || await lane.network.probe().catch(() => false);
        if (!reachable && !torGone.signal.aborted) io.info(unreachableLine(lane.network.status, tor !== null));
        const startShown = () => {
          starting = engine.start().then(() => engine.mintUpgraded(), (err) => { throw startFailedError(err); });
          return starting;
        };
        outcome = torGone.signal.aborted ? 'cut' : await chat(engine, options.idleMs, activeOverlay, {
          ...chatOptions, half: options.half, onSessionEnd: session.onSaveFailed, onShown: startShown, cut: torGone.signal,
        });
      } finally {
        if (outcome === 'cut') io.info(TOR_STOPPED);
        const stopError = await stopEngine();
        const startError = await starting?.then(() => null, (err) => err);
        tor?.onExit(null);
        if (stopError) io.fail(`while saving: ${safeLine(stopError.message)}`);
        await tor?.stop();
        await session.lock();
        const fatal = [stopError, startError].find((err) => err?.fatal === true);
        if (fatal) throw fatal;
      }
      if (outcome === 'cut') return EXIT.ERROR;
      if (outcome !== 'lock') return EXIT.OK;
      io.info('Locked.');
      switches = await readDriverSwitches(options.dataDir, brand);
    }
  } finally {
    await profiles.close();
  }
}

export function exitWith(promise) {
  promise.then((code) => {
    process.exitCode = code;
  }, (err) => {
    process.stderr.write(`Error: ${safeLine(err.message)}\n`);
    process.exitCode = EXIT.ERROR;
    if (err?.fatal === true) process.exit(EXIT.ERROR);
  });
}
