import { tokenize } from '../lib/phoenician-core/node/tokenize.js';
import { groupErrorText } from '../src/engine/engine.js';
import { expiryText } from '../src/text/expiry.js';
import {
  safeLine, messageLines, messageWarningText, engineWarningText, groupWarningText, contactRow, helpText,
  reactionLine, imagePlaceholder, networkSuffix,
} from './format.js';
import {
  FALLBACK_PENDING_WORDS, keysChangedAgainWords, NEXT_START_WORDS, NEXT_UNLOCK_WORDS, OFFER_DIRECT_WORDS, OFFER_RELAY_WORDS, deliveryWords, directOfferShown, fallbackAsked,
  offerDirectWords, offerRelayWords,
  outgoingOfferWords, routeOfferWords, routePolicyChoices, safetyNumberRows, settingWords, switchWords, verificationProminent, withdrawOfferWords,
} from '../desktop/renderer/words.js';

const NO_SETTINGS = 'This app has no settings to change.';
const NO_DIRECT_OFFER = 'Offering a direct route is off in this app.';

const TRANSCRIPT_LIMIT = 200;
const REPLAY_ON_SWITCH = 20;
const QUOTED_TARGETS_LIMIT = 500;
const RETENTION_WORDS = {
  off: 'disappearing', '1h': 'kept 1 hour', '1d': 'kept 1 day', '1w': 'kept 1 week', forever: 'kept until cleared',
};
const REFUSED = Object.freeze({
  addById: 'This network cannot add a contact by address.',
  invite: 'This network has no invitation links.',
  address: 'This network has no long-term address.',
  history: 'This network keeps no messages.',
  retention: 'This network keeps no messages.',
});
const NO_CAPABILITIES = Object.freeze({});
const NOT_RUNNING = 'That contact\'s network is not running.';
const ONE_NETWORK = 'This app has one network.';
const GROUP_NEW_USAGE = 'Usage: /group new <network> <name>';
const SWITCH_VALUES = Object.freeze({ on: true, off: false });

class UserError extends Error {}

const folded = (name) => safeLine(String(name)).toLowerCase();

export function requestRef(view) {
  const entry = Object.entries(view ?? {}).find(([name, value]) => name !== 'receivedAt' && name !== 'transport'
    && (typeof value === 'string' || Number.isSafeInteger(value)));
  return entry ? entry[1] : null;
}

export function createController({
  engine, capabilities = {}, write, confirm = async () => 'no', now = () => Date.now(), about = '', helpNote = '',
  imageMaxBytes = null, transportImageMaxBytes = {}, networks = [], driverSwitches = null, startedOn = {},
  policy = {}, settings = null, fixedNetworks = null, half = null,
}) {
  const prominent = verificationProminent(policy);
  const writeSafetyRows = (digits) => { for (const row of safetyNumberRows(digits)) write(`  ${row.join(' ')}`); };
  let current = null;
  let preferred = null;
  const labelled = networks.length > 1;
  const transcripts = new Map();
  const liveIds = new Map();
  const loaded = new Set();
  const queued = new Set();
  const sentByUser = new Set();
  const quotedTargets = new Map();
  let printing = Promise.resolve();

  const emit = (fn) => {
    printing = printing.then(fn).catch((err) => write(`Error: ${safeLine(err.message)}`));
    return printing;
  };

  const need = (name, caps = capabilities) => {
    if (!caps[name]) throw new UserError(REFUSED[name]);
  };

  const transports = () => (typeof engine.transports === 'function' ? engine.transports() : []);

  function capsOfTransport(transport) {
    const known = new Map(transports().map((t) => [t.id, t.capabilities]));
    if (known.size <= 1 && (transport === undefined || known.has(transport))) return capabilities;
    return known.get(transport) ?? NO_CAPABILITIES;
  }

  const runningNetworks = () => transports().filter((t) => t.running !== false);

  const groupNetworkChosen = () => labelled && runningNetworks().length > 1;

  function onRunningNetwork(transport) {
    const known = transports();
    if (known.length === 0 || transport === undefined) return true;
    return known.some((t) => t.id === transport && t.running !== false);
  }

  function driverWith(capability) {
    const known = transports();
    return known.length > 1 ? known.find((t) => t.capabilities[capability])?.id : undefined;
  }

  const labelOf = (transport) => (labelled && typeof transport === 'string'
    ? networks.find((n) => n.id === transport)?.label ?? transport
    : null);

  const routeLabel = (contact, route) => (Array.isArray(contact?.routes) && contact.routes.length > 1 ? labelOf(route) : null);

  async function settingsShown() {
    const rows = settings ? (await settings.read()).filter((r) => settingWords(r.key) !== null) : [];
    if (rows.length === 0) throw new UserError(NO_SETTINGS);
    return rows;
  }

  function choicesOf(row) {
    return settingWords(row.key).values.filter(([v]) => row.values.includes(v));
  }

  function needNetworks() {
    if (!labelled) throw new UserError(ONE_NETWORK);
  }

  function networkNamed(name) {
    const want = folded(name);
    const found = networks.filter((n) => n.id === want || folded(n.label) === want);
    if (!want || found.length !== 1) throw new UserError(`No network called "${safeLine(name)}". See /networks.`);
    return found[0];
  }

  function newContactNetwork(capability) {
    const known = transports();
    const chosen = known.find((t) => t.id === preferred);
    if (!chosen) return driverWith(capability);
    if (!chosen.capabilities[capability]) throw new UserError(REFUSED[capability]);
    return chosen.id;
  }

  function addressOnlyDriver() {
    const known = transports();
    return known.length > 1 ? known.find((t) => t.capabilities.address && !t.capabilities.addById)?.id : undefined;
  }

  const groupCapabilities = (group) => (typeof group?.transport === 'string' ? capsOfTransport(group.transport) : capabilities);

  const contactOf = async (contactId) => (await engine.contacts()).find((c) => c.id === contactId) ?? null;

  const networkOf = (transport) => networks.find((n) => n.id === transport) ?? { id: transport, label: transport, delivery: '' };

  function relayRouteFor(contact) {
    if (contact.routeOffer || contact.outgoingRouteOffer) return undefined;
    const held = new Set([contact.transport, ...(Array.isArray(contact.routes) ? contact.routes : [])]);
    return transports().find((t) => t.running !== false && t.capabilities.storeAndForward && t.capabilities.invite && !held.has(t.id))?.id;
  }

  function directRouteFor(contact) {
    if (!directOfferShown(policy) || contact.routeOffer || contact.outgoingRouteOffer) return undefined;
    if (!transports().find((t) => t.id === contact.transport)?.capabilities.storeAndForward) return undefined;
    const held = new Set([contact.transport, ...(Array.isArray(contact.routes) ? contact.routes : [])]);
    return transports().find((t) => t.running !== false && !t.capabilities.storeAndForward && !t.capabilities.invite && t.capabilities.addById
      && !held.has(t.id))?.id;
  }

  function outgoingOfferOf(contact) {
    const offered = contact?.outgoingRouteOffer?.transport;
    if (typeof offered !== 'string') return null;
    return outgoingOfferWords({ name: safeLine(contact.name), label: safeLine(networkOf(offered).label) });
  }

  function shownRouteOffer(contact) {
    const offered = contact?.routeOffer?.transport;
    if (typeof offered !== 'string' || contact.handshake !== 'complete' || contact.keyChangePending) return null;
    const lane = transports().find((t) => t.id === offered && t.running !== false);
    if (!lane) return null;
    const { label, delivery } = networkOf(offered);
    return routeOfferWords({
      name: safeLine(contact.name), label: safeLine(label), delivery, byAddress: !lane.capabilities.invite && !!lane.capabilities.addById, half,
    });
  }

  function routeChoiceNamed(word) {
    const want = folded(word);
    if (want === 'auto') return 'auto';
    const found = networks.filter((n) => n.id === want || folded(n.label) === want);
    return found.length === 1 ? found[0].id : null;
  }

  function routeChoicesOf(contact) {
    if (!Array.isArray(contact?.routes) || contact.routes.length < 2) return [];
    return routePolicyChoices(contact.routes.map((id) => {
      const { label, delivery } = networkOf(id);
      return { id, label: safeLine(label), delivery };
    }));
  }

  async function routeOfferOf(args) {
    const { id, name } = await resolve(args.join(' '));
    const words = shownRouteOffer(await contactOf(id));
    if (!words) throw new UserError(`${safeLine(name)} has no route offer waiting.`);
    return { id, name, words };
  }

  const imageCapOf = (transport) => (Object.hasOwn(transportImageMaxBytes, transport ?? '') ? transportImageMaxBytes[transport] : imageMaxBytes);

  const record = (contactId, lines) => {
    const list = transcripts.get(contactId) ?? [];
    list.push(...lines);
    if (list.length > TRANSCRIPT_LIMIT) list.splice(0, list.length - TRANSCRIPT_LIMIT);
    transcripts.set(contactId, list);
  };

  const noteTarget = (target, text) => {
    if (typeof target !== 'string') return;
    quotedTargets.delete(target);
    quotedTargets.set(target, text);
    if (quotedTargets.size > QUOTED_TARGETS_LIMIT) quotedTargets.delete(quotedTargets.keys().next().value);
  };

  const liveImageId = (id) => `image ${id}`;
  const noteLive = (contactId, historyId) => {
    if (historyId == null) return;
    const ids = liveIds.get(contactId) ?? new Set();
    ids.add(historyId);
    liveIds.set(contactId, ids);
  };

  const forgetShown = (contactId) => {
    transcripts.delete(contactId);
    liveIds.delete(contactId);
    loaded.delete(contactId);
  };

  async function loadHistory(contactId, name, { force = false, caps = capabilities } = {}) {
    if (!caps.history) return;
    if (loaded.has(contactId) && !force) return;
    loaded.add(contactId);
    const seen = force ? new Set() : (liveIds.get(contactId) ?? new Set());
    const lines = [];
    const kept = await engine.history(contactId);
    const contact = await contactOf(contactId);
    for (const line of kept) if (!line.r && !line.image) noteTarget(line.target, line.text);
    for (const line of kept) {
      if (seen.has(line.id)) continue;
      if (line.r) {
        const shown = quotedTargets.has(line.r.target)
          ? reactionLine(name, line.r.gesture, quotedTargets.get(line.r.target), { self: line.kind === 'out' })
          : null;
        if (shown) lines.push(shown);
        continue;
      }
      if (line.image) {
        if (seen.has(liveImageId(line.image.id))) continue;
        lines.push(...messageLines(line.at, name, imagePlaceholder(line.image.bytes), { outgoing: line.kind === 'out', route: routeLabel(contact, line.route) }));
        continue;
      }
      lines.push(...messageLines(line.at, name, line.text, { outgoing: line.kind === 'out', route: routeLabel(contact, line.route) }));
      for (const w of line.warnings) lines.push(`  ⚠ ${messageWarningText(w)}`);
      if (line.status === 'unsent') lines.push('  (not sent)');
      const expiry = expiryText(line.expiresAt, now());
      if (expiry) lines.push(`  (${expiry})`);
    }
    const list = [...lines, ...(force ? [] : (transcripts.get(contactId) ?? []))];
    transcripts.set(contactId, list.slice(-TRANSCRIPT_LIMIT));
    if (force) liveIds.delete(contactId);
  }

  const nameOf = async (contactId) => (await engine.contacts()).find((c) => c.id === contactId)?.name ?? 'A removed contact';

  async function resolve(name) {
    if (!name) {
      if (current) return current;
      throw new UserError('Which contact? Give a name, or open a conversation with /chat <name>.');
    }
    const contacts = await engine.contacts();
    const want = folded(name);
    const exact = contacts.filter((c) => folded(c.name) === want);
    const matches = exact.length ? exact : contacts.filter((c) => folded(c.name).startsWith(want));
    if (matches.length === 1) return { id: matches[0].id, name: matches[0].name, transport: matches[0].transport };
    if (matches.length === 0) throw new UserError(`No contact called "${safeLine(name)}". See /contacts.`);
    throw new UserError(`"${safeLine(name)}" matches ${matches.map((c) => safeLine(c.name)).join(', ')}. Be more specific.`);
  }

  function request(arg) {
    const requests = engine.pendingRequests();
    const n = Number(arg);
    if (Number.isInteger(n) && n >= 1 && n <= requests.length) {
      const { transport } = requests[n - 1];
      return { n, ref: requestRef(requests[n - 1]), transport: typeof transport === 'string' ? transport : undefined };
    }
    if (requests.length === 0) throw new UserError('There are no requests.');
    if (typeof arg === 'string' && !/^\d+$/.test(arg)) return { n: null, ref: arg };
    throw new UserError(`No request #${safeLine(arg ?? '')}. See /requests.`);
  }

  async function resolveGroup(name) {
    if (!name) throw new UserError('Which group? See /groups.');
    const groups = await engine.groups();
    const want = folded(name);
    const exact = groups.filter((g) => folded(g.name) === want);
    const matches = exact.length ? exact : groups.filter((g) => folded(g.name).startsWith(want));
    if (matches.length === 1) return matches[0];
    if (matches.length === 0) throw new UserError(`No group called "${safeLine(name)}". See /groups.`);
    throw new UserError(`"${safeLine(name)}" matches ${matches.map((g) => safeLine(g.name)).join(', ')}. Be more specific.`);
  }

  async function yes(question) {
    return /^y(es)?$/i.test(String(await confirm(`${question} (yes/no) `)).trim());
  }

  const lostWords = capabilities.storeAndForward
    ? '○ Lost the connection to the network; retrying. Messages wait on the network meanwhile.'
    : '○ Lost the connection to the network; retrying.';

  const listeners = {
    online: ({ online }) => emit(() => write(online ? '● Connected to the network.' : lostWords)),
    request: () => emit(() => {
      const n = engine.pendingRequests().length;
      write(`Request #${n} received. See /requests; accept with /accept ${n} <name>, or /decline ${n}.`);
    }),
    presence: ({ contactId, online }) => emit(async () => write(`${safeLine(await nameOf(contactId))} is ${online ? 'online' : 'offline'}.`)),
    connected: ({ contactId }) => emit(async () => write(`${safeLine(await nameOf(contactId))} connected; exchanging keys…`)),
    handshake: ({ contactId }) => emit(async () => {
      const name = safeLine(await nameOf(contactId));
      write(`🔒 Keys exchanged with ${name}; you can chat now. Compare safety numbers (/safety ${name}) to be sure no one has replaced the keys between you.`);
    }),
    keyChanged: ({ contactId }) => emit(async () => {
      const name = safeLine(await nameOf(contactId));
      if ((await contactOf(contactId))?.keysKeepChanging) {
        write(`⚠ ${keysChangedAgainWords(name)} Make a new key (/rotate ${name}), and ask ${name} by voice or in person to accept it.`);
        return;
      }
      write(`⚠ ${name} sent a NEW key. Until you decide, nothing can be sent to them.`);
      write(`  Ask ${name} by voice or in person whether they made a new key, then /accept-key ${name} or /reject-key ${name}. After you accept, compare the new safety number (/safety ${name}).`);
    }),
    routeOffered: ({ contactId }) => emit(async () => {
      const contact = await contactOf(contactId);
      const words = shownRouteOffer(contact);
      if (!words) return;
      const name = safeLine(contact.name);
      for (const line of words) write(line);
      write(`  Accept with /accept-route ${name}, or /decline-route ${name}.`);
    }),
    routeAdded: ({ contactId, transport }) => emit(async () => {
      const contact = await contactOf(contactId);
      if (contact) write(`${safeLine(networkOf(transport).label)} route added for ${safeLine(contact.name)}.`);
    }),
    message: ({
      contactId, text, warnings, receivedAt, historyId, target, route,
    }) => emit(async () => {
      noteTarget(target, text);
      const contact = await contactOf(contactId);
      const lines = messageLines(receivedAt, contact?.name ?? 'A removed contact', text, { route: routeLabel(contact, route) });
      for (const w of warnings) lines.push(`  ⚠ ${messageWarningText(w)}`);
      record(contactId, lines);
      noteLive(contactId, historyId);
      for (const line of lines) write(line);
    }),
    reaction: ({
      contactId, target, gesture, self,
    }) => emit(async () => {
      if (!quotedTargets.has(target)) return;
      const line = reactionLine(await nameOf(contactId), gesture, quotedTargets.get(target), { self });
      if (!line) return;
      record(contactId, [line]);
      write(line);
    }),
    imageAnnounced: ({ contactId, id, bytes }) => emit(async () => {
      noteLive(contactId, liveImageId(id));
      const lines = messageLines(now(), await nameOf(contactId), imagePlaceholder(bytes));
      record(contactId, lines);
      for (const line of lines) write(line);
    }),
    sent: ({ contactId, localId, route }) => {
      if (!queued.delete(localId)) return undefined;
      return emit(async () => {
        const contact = await contactOf(contactId);
        write(`  … queued #${localId} to ${safeLine(contact?.name ?? 'A removed contact')}${networkSuffix(routeLabel(contact, route))} sent.`);
      });
    },
    receipt: ({ localId }) => {
      if (!sentByUser.delete(localId)) return undefined;
      return emit(() => write(`  ✓ #${localId} delivered.`));
    },
    warning: (warning) => emit(async () => {
      const contact = warning.contactId ? await contactOf(warning.contactId) : null;
      const name = warning.contactId ? contact?.name ?? 'A removed contact' : warning.memberName;
      const cap = imageCapOf(contact?.transport);
      write(`⚠ ${warning.group ? groupWarningText(warning, name) : engineWarningText(warning, name, { imageMaxBytes: cap })}`);
    }),
    group: ({ group, invitation }) => emit(() => {
      if (!invitation) return;
      write(`You are invited to the group "${safeLine(group.name)}". Join with /group accept ${safeLine(group.name)}, or /group decline ${safeLine(group.name)}.`);
      write('  If you join, its members learn each other\'s names and are offered a connection.');
    }),
    groupMessage: ({
      groupId, name, introduced, text, receivedAt,
    }) => emit(async () => {
      const group = (await engine.groups()).find((g) => g.id === groupId);
      for (const line of messageLines(receivedAt, `${group?.name ?? 'group'}/${name}${introduced ? ' (introduced, not verified)' : ''}`, text)) write(line);
    }),
    groupEnded: ({ reason }) => emit(() => write(`The group ended (${safeLine(reason ?? '')}).`)),
    groupReceipt: () => undefined,
    groupProposal: ({
      groupId, fromName, name, address,
    }) => emit(async () => {
      const group = (await engine.groups()).find((g) => g.id === groupId);
      const how = groupCapabilities(group).groupIntroduction === 'link' ? '/connect' : '/add';
      write(`${safeLine(fromName ?? '')} proposes adding ${safeLine(name)} to a group you own. ${how} ${safeLine(address ?? '')} ${safeLine(name)}, then /group invite once keys are exchanged.`);
    }),
  };
  for (const [event, fn] of Object.entries(listeners)) engine.on(event, fn);

  const commands = {
    help: () => write(helpText(capabilities, helpNote, {
      address: addressOnlyDriver() !== undefined, networks: labelled, settings: settings !== null, directOffer: directOfferShown(policy),
      groupNetwork: groupNetworkChosen(),
    })),
    about: () => write(about),

    id: async () => {
      if (!capabilities.addById) {
        need('address');
        return commands.address();
      }
      write('Your ID (give it to friends; anyone with it can send you a request):');
      return write(`  ${safeLine(await engine.myAddress(driverWith('addById')))}`);
    },

    address: async () => {
      const own = addressOnlyDriver();
      if (capabilities.addById && own === undefined) return commands.id();
      need('address');
      write('Your address (anyone with it can send you a contact request, which you can decline):');
      return write(`  ${safeLine(await engine.myAddress(own))}`);
    },

    add: async ([address, ...name]) => {
      need('addById');
      if (!address || name.length === 0) throw new UserError('Usage: /add <id> <name>');
      const contact = await engine.addFriend(address, name.join(' '), newContactNetwork('addById'));
      write(`Added ${safeLine(contact.name)}. A request is on its way; you can chat once they accept and keys are exchanged.`);
    },

    invite: async (name) => {
      need('invite');
      if (name.length === 0) throw new UserError('Usage: /invite <name>');
      const { contact, link } = await engine.createInvitation(name.join(' '), newContactNetwork('invite'));
      write(`One-time link for ${safeLine(contact.name)} (it works once; send it to them privately):`);
      write(`  ${safeLine(link)}`);
    },

    connect: async ([link, ...name]) => {
      need('invite');
      if (!link || name.length === 0) throw new UserError('Usage: /connect <link> <name>');
      const contact = await engine.addContact(link, name.join(' '), newContactNetwork('invite'));
      write(`Connecting to ${safeLine(contact.name)}.`);
    },

    requests: () => {
      const requests = engine.pendingRequests();
      if (requests.length === 0) return write('No requests.');
      write(capabilities.addById
        ? 'Requests (check with the sender that this is them):'
        : 'Requests (this network shows no identity: check with the sender before accepting):');
      requests.forEach((r, i) => {
        const ref = requestRef(r);
        const shown = typeof ref === 'string' ? `${safeLine(ref)}, ` : '';
        write(`  #${i + 1}${networkSuffix(labelOf(r.transport))}  ${shown}received ${new Date(r.receivedAt).toLocaleString()}`);
      });
      return undefined;
    },

    accept: async ([n, ...name]) => {
      if (!n || name.length === 0) throw new UserError('Usage: /accept <#> <name>');
      const chosen = request(n);
      const contact = await engine.acceptRequest(chosen.ref, name.join(' '), chosen.transport);
      write(`Accepted. ${safeLine(contact.name)} is now a contact; exchanging keys…`);
    },

    decline: async ([n]) => {
      const chosen = request(n);
      await engine.declineRequest(chosen.ref, chosen.transport);
      write(chosen.n === null ? 'Declined the request.' : `Declined request #${chosen.n}.`);
    },

    contacts: async () => {
      const contacts = await engine.contacts();
      if (contacts.length === 0) {
        const how = [capabilities.addById ? 'share /id with a friend, or /add theirs' : null,
          capabilities.invite ? 'make a link with /invite <name>, or use theirs with /connect' : null].filter(Boolean);
        return write(how.length ? `No contacts yet. ${how.join('; ').replace(/^./, (c) => c.toUpperCase())}.` : 'No contacts yet.');
      }
      for (const c of contacts) write(contactRow(c, { current: c.id === current?.id, offNetwork: !onRunningNetwork(c.transport), network: labelOf(c.transport), prominent }));
      return undefined;
    },

    chat: async (args) => {
      if (args.length === 0) {
        current = null;
        return write('Left the conversation.');
      }
      current = await resolve(args.join(' '));
      const contact = (await engine.contacts()).find((c) => c.id === current.id);
      const caps = capsOfTransport(contact.transport);
      await loadHistory(current.id, current.name, { caps });
      write(`— ${safeLine(current.name)}${networkSuffix(labelOf(contact.transport))} (${RETENTION_WORDS[contact.retention] ?? safeLine(String(contact.retention))}) —`);
      for (const line of (transcripts.get(current.id) ?? []).slice(-REPLAY_ON_SWITCH)) write(line);
      if (!onRunningNetwork(contact.transport)) {
        write(`(${NOT_RUNNING} Nothing can be sent or received until it is.)`);
      } else if (contact.handshake !== 'complete') {
        write(caps.presence
          ? '(Waiting for the key exchange; messages will be sent once it completes and they are online.)'
          : '(Waiting for the key exchange; messages will be sent once it completes.)');
      } else if (prominent) {
        if (!contact.keyChangePending) {
          const { digits } = await engine.safetyNumber(contact.id);
          write(`Safety number with ${safeLine(current.name)}:`);
          writeSafetyRows(digits);
        }
        if (!contact.verified) write(`(Not verified yet - see /safety ${safeLine(current.name)}.)`);
      }
      const waiting = outgoingOfferOf(contact);
      if (waiting) write(`${waiting} Withdraw it with /withdraw-route ${safeLine(current.name)}.`);
      return undefined;
    },

    safety: async (args) => {
      const { id, name } = await resolve(args.join(' '));
      const { digits } = await engine.safetyNumber(id);
      write(`Safety number with ${safeLine(name)}:`);
      writeSafetyRows(digits);
      write(`Compare it with ${safeLine(name)} in person or by voice. If it matches, /verify ${safeLine(name)}.`);
    },

    verify: async (args) => {
      const { id, name } = await resolve(args.join(' '));
      if (!await yes(`Did ${safeLine(name)} read you exactly the same safety number?`)) return write('Not verified.');
      await engine.verify(id);
      return write(`${safeLine(name)} is verified.`);
    },

    'accept-key': async (args) => {
      const { id, name } = await resolve(args.join(' '));
      const change = (await contactOf(id))?.keyChangeId;
      if (!change) throw new UserError(`${safeLine(name)} has no new key waiting.`);
      if (!await yes(`Accept ${safeLine(name)}'s new key? Only do this if they confirm they made a new key.`)) return write('Kept the old key for now.');
      await engine.acceptKeyChange(id, change);
      forgetShown(id);
      return write(`New key accepted. ${safeLine(name)} is unverified: once the keys are exchanged, compare /safety ${safeLine(name)}.`);
    },

    'offer-relay': async (args) => {
      needNetworks();
      const { id, name } = await resolve(args.join(' '));
      const contact = await contactOf(id);
      if (contact?.handshake !== 'complete' || contact.keyChangePending) throw new UserError('Finish the handshake with this contact before offering another route.');
      const transport = relayRouteFor(contact);
      if (!transport) throw new UserError(`${safeLine(name)} cannot be offered a relay route now.`);
      const label = safeLine(networkOf(transport).label);
      if (!await yes(`${OFFER_RELAY_WORDS} to ${safeLine(name)}? ${offerRelayWords({ name: safeLine(name), label })}`)) return write('Not offered.');
      await engine.offerRoute(id, transport);
      return write(`Offered ${safeLine(name)} a ${label} route.`);
    },

    'offer-direct': async (args) => {
      needNetworks();
      if (!directOfferShown(policy)) throw new UserError(NO_DIRECT_OFFER);
      const { id, name } = await resolve(args.join(' '));
      const contact = await contactOf(id);
      if (contact?.handshake !== 'complete' || contact.keyChangePending) throw new UserError('Finish the handshake with this contact before offering another route.');
      const transport = directRouteFor(contact);
      if (!transport) throw new UserError(`${safeLine(name)} cannot be offered a direct route now.`);
      const label = safeLine(networkOf(transport).label);
      if (!await yes(`${OFFER_DIRECT_WORDS} to ${safeLine(name)}? ${offerDirectWords({ name: safeLine(name), label, half })}`)) return write('Not offered.');
      const updated = await engine.offerRoute(id, transport);
      return write(outgoingOfferOf(updated) ?? `Offered ${safeLine(name)} a ${label} route.`);
    },

    'withdraw-route': async (args) => {
      const { id, name } = await resolve(args.join(' '));
      const contact = await contactOf(id);
      const offered = contact?.outgoingRouteOffer?.transport;
      if (typeof offered !== 'string') throw new UserError(`You have no route offer out to ${safeLine(name)}.`);
      const label = safeLine(networkOf(offered).label);
      const caps = transports().find((t) => t.id === offered)?.capabilities;
      const byAddress = !!caps && !caps.invite && !!caps.addById;
      if (!await yes(`Withdraw the ${label} route offer to ${safeLine(name)}? ${withdrawOfferWords({ name: safeLine(name), label, byAddress })}`)) {
        return write('Not withdrawn.');
      }
      await engine.withdrawRouteOffer(id);
      return write(`Withdrew the ${label} route offer to ${safeLine(name)}.`);
    },

    'accept-route': async (args) => {
      const { id, name, words } = await routeOfferOf(args);
      for (const line of words) write(line);
      if (!await yes('Accept this route?')) return write('Not accepted yet.');
      await engine.acceptRouteOffer(id);
      return write(`Accepted the route ${safeLine(name)} offered.`);
    },

    'decline-route': async (args) => {
      const { id, name } = await routeOfferOf(args);
      await engine.declineRouteOffer(id);
      return write(`Declined the route ${safeLine(name)} offered.`);
    },

    route: async (args) => {
      needNetworks();
      const chosen = args.length > 0 ? routeChoiceNamed(args.at(-1)) : null;
      const { id, name } = await resolve((chosen ? args.slice(0, -1) : args).join(' '));
      const choices = routeChoicesOf(await contactOf(id));
      if (choices.length === 0) throw new UserError(`${safeLine(name)} has one route.`);
      const wordsOf = (policy) => choices.find(([v]) => v === policy)?.[1];
      if (!chosen) {
        const current = await contactOf(id);
        write(`Messages to ${safeLine(name)}: ${wordsOf(current.routePolicy) ?? safeLine(String(current.routePolicy))}.`);
        if (current.fallbackPending === true) write(`${FALLBACK_PENDING_WORDS} Confirm with /route ${safeLine(name)} auto.`);
        const width = Math.max(...choices.map(([v]) => v.length));
        for (const [v, shown] of choices) write(`  /route ${safeLine(name)} ${v.padEnd(width)}  ${shown}`);
        return undefined;
      }
      if (!wordsOf(chosen)) throw new UserError(`${safeLine(name)} has no such route. See /route ${safeLine(name)}.`);
      if (chosen === 'auto' && fallbackAsked(policy)) {
        if (!await yes(`Messages to ${safeLine(name)}: ${wordsOf('auto')}?`)) return write('Not changed.');
        const agreed = await engine.setRoutePolicy(id, chosen, { consent: true });
        return write(`Messages to ${safeLine(name)}: ${wordsOf(agreed.routePolicy)}.`);
      }
      const updated = await engine.setRoutePolicy(id, chosen);
      return write(`Messages to ${safeLine(name)}: ${wordsOf(updated.routePolicy)}.`);
    },

    'reject-key': async (args) => {
      const { id, name } = await resolve(args.join(' '));
      await engine.rejectKeyChange(id);
      write(`Kept the old key for ${safeLine(name)}.`);
    },

    'undo-refusal': async (args) => {
      const { id, name } = await resolve(args.join(' '));
      const contact = (await engine.contacts()).find((c) => c.id === id);
      if (!contact?.keyRefused) return write(`No key is refused for ${safeLine(name)}.`);
      await engine.undoRefusal(id);
      write(`The key you refused is no longer refused. If ${safeLine(name)} sends it again, you are asked about it.`);
    },

    rotate: async (args) => {
      const { id, name } = await resolve(args.join(' '));
      if (!await yes(`Make a new key for ${safeLine(name)}? Messages wait until they have your new key; they may be asked to accept it.`)) return write('Not changed.');
      await engine.rotateKey(id);
      forgetShown(id);
      return write(`New key made and sent to ${safeLine(name)}.`);
    },

    remove: async (args) => {
      if (args.length === 0) throw new UserError('Usage: /remove <name>');
      const { id, name } = await resolve(args.join(' '));
      if (!await yes(`Delete ${safeLine(name)} and their keys?`)) return write('Not removed.');
      await engine.removeContact(id);
      forgetShown(id);
      if (current?.id === id) current = null;
      return write(`Removed ${safeLine(name)}.`);
    },

    clear: async (args) => {
      need('history');
      const { id, name, transport } = await resolve(args.join(' '));
      need('history', capsOfTransport(transport));
      if (!await yes(`Delete the kept messages with ${safeLine(name)} from this device?`)) return write('Nothing cleared.');
      await engine.clearHistory(id);
      transcripts.delete(id);
      liveIds.delete(id);
      return write(`Cleared the conversation with ${safeLine(name)}.`);
    },

    'clear-all': async () => {
      need('history');
      if (!await yes('Delete every kept message, in every conversation, from this device?')) return write('Nothing cleared.');
      await engine.clearAllHistory();
      transcripts.clear();
      liveIds.clear();
      return write('Cleared all conversations.');
    },

    keep: async (args) => {
      need('retention');
      const value = args.at(-1)?.toLowerCase();
      if (!value || !Object.hasOwn(RETENTION_WORDS, value)) throw new UserError('Usage: /keep [name] off|1h|1d|1w|forever');
      const { id, name, transport } = await resolve(args.slice(0, -1).join(' '));
      const caps = capsOfTransport(transport);
      need('retention', caps);
      const before = (await engine.contacts()).find((c) => c.id === id)?.retention;
      const order = Object.keys(RETENTION_WORDS);
      if (order.indexOf(value) < order.indexOf(before)) {
        const what = value === 'off' ? 'every kept message' : 'kept messages older than that';
        if (!await yes(`This deletes ${what} with ${safeLine(name)} now. Go ahead?`)) return write('Not changed.');
      }
      await engine.setRetention(id, value);
      await loadHistory(id, name, { force: true, caps });
      return write(`Messages with ${safeLine(name)} are now ${RETENTION_WORDS[value]}.`);
    },

    networks: async () => {
      if (fixedNetworks) return write(fixedNetworks);
      needNetworks();
      const saved = driverSwitches ? await driverSwitches.read() : startedOn;
      const lanes = new Map(transports().map((t) => [t.id, t.running !== false]));
      write(`Networks on this device. ${NEXT_UNLOCK_WORDS}`);
      for (const n of networks) {
        const status = switchWords({ on: saved[n.id] === true, startedOn: startedOn[n.id] === true, running: lanes.get(n.id) === true });
        write(`  ${safeLine(n.label)} (${n.id}) - ${status}${preferred === n.id ? ' New contacts go here.' : ''}`);
        write(`    ${deliveryWords(n.delivery)}`);
      }
      write('Switch one with /network <name> on|off; choose the network for new contacts with /use <name>.');
    },

    settings: async () => {
      const rows = await settingsShown();
      write(`Settings on this device. ${NEXT_START_WORDS}`);
      for (const row of rows) {
        const words = settingWords(row.key);
        const [, word, shown] = words.values.find(([v]) => v === row.value) ?? [];
        write(`  ${words.name} ${word} - ${words.label}: ${shown}`);
        write(`    choices: ${choicesOf(row).map(([, w]) => w).join('|')}`);
      }
      write('Change one with /set <setting> <choice>.');
    },

    set: async ([name, choice, ...rest]) => {
      const rows = await settingsShown();
      if (!name || !choice || rest.length > 0) throw new UserError('Usage: /set <setting> <choice>. See /settings.');
      const row = rows.find((r) => settingWords(r.key).name === name.toLowerCase());
      if (!row) throw new UserError(`No setting called "${safeLine(name)}". See /settings.`);
      const words = settingWords(row.key);
      const picked = choicesOf(row).find(([, w]) => w === choice.toLowerCase());
      if (!picked) throw new UserError(`Usage: /set ${words.name} ${choicesOf(row).map(([, w]) => w).join('|')}`);
      await settings.write({ [row.key]: picked[0] });
      write(`${words.label}: ${picked[2]}. ${NEXT_START_WORDS}`);
    },

    network: async ([name, value, ...rest]) => {
      if (fixedNetworks) throw new UserError(fixedNetworks);
      needNetworks();
      const word = value?.toLowerCase() ?? '';
      if (!name || rest.length > 0 || !Object.hasOwn(SWITCH_VALUES, word)) throw new UserError('Usage: /network <name> on|off');
      if (!driverSwitches) throw new UserError(ONE_NETWORK);
      const chosen = networkNamed(name);
      await driverSwitches.write({ ...(await driverSwitches.read()), [chosen.id]: SWITCH_VALUES[word] });
      write(`${safeLine(chosen.label)} is switched ${word} on this device. ${NEXT_UNLOCK_WORDS}`);
      if (SWITCH_VALUES[word] && chosen.terms) {
        write(chosen.terms.text);
        write(`${chosen.terms.link}: ${chosen.terms.address}`);
      }
    },

    use: async (args) => {
      needNetworks();
      const chosen = networkNamed(args.join(' '));
      if (!transports().some((t) => t.id === chosen.id && t.running !== false)) throw new UserError(`${safeLine(chosen.label)} is not running. See /networks.`);
      preferred = chosen.id;
      write(`/add, /invite and /connect now use ${safeLine(chosen.label)}.`);
    },
  };

  const groupCommands = {
    new: async (args) => {
      if (!groupNetworkChosen()) {
        if (args.length === 0) throw new UserError('Usage: /group new <name>');
        const group = await engine.createGroup(args.join(' '));
        return write(`Created the group "${safeLine(group.name)}". Invite contacts with /group invite ${safeLine(group.name)} <contact>.`);
      }
      const [networkName, ...name] = args;
      if (name.length === 0) throw new UserError(GROUP_NEW_USAGE);
      const chosen = networkNamed(networkName);
      if (!runningNetworks().some((t) => t.id === chosen.id)) throw new UserError(`${safeLine(chosen.label)} is not running. See /networks.`);
      const group = await engine.createGroup(name.join(' '), undefined, chosen.id);
      return write(`Created the ${safeLine(chosen.label)} group "${safeLine(group.name)}". Invite contacts with /group invite ${safeLine(group.name)} <contact>.`);
    },
    invite: async ([groupName, ...contactName]) => {
      const group = await resolveGroup(groupName);
      const { id, name } = await resolve(contactName.join(' '));
      if (!await yes(`Everyone in ${safeLine(group.name)} will learn each other's names and be offered a connection. Invite ${safeLine(name)}?`)) {
        return write('Not invited.');
      }
      await engine.inviteToGroup(group.id, id);
      return write(`Invited ${safeLine(name)} to ${safeLine(group.name)}.`);
    },
    accept: async (args) => {
      const group = await resolveGroup(args.join(' '));
      await engine.acceptGroupInvite(group.id);
      write(`Joined ${safeLine(group.name)}. You will be connected to its members.`);
    },
    decline: async (args) => {
      const group = await resolveGroup(args.join(' '));
      await engine.declineGroupInvite(group.id);
      write(`Declined ${safeLine(group.name)}.`);
    },
    leave: async (args) => {
      const group = await resolveGroup(args.join(' '));
      const warning = group.isOwner ? 'You own it, so leaving ends it for everyone.' : 'You stop receiving its messages.';
      if (!await yes(`Leave ${safeLine(group.name)}? ${warning}`)) return write('Not left.');
      await engine.leaveGroup(group.id);
      return write(`Left ${safeLine(group.name)}.`);
    },
    remove: async ([groupName, ...memberName]) => {
      const group = await resolveGroup(groupName);
      const member = group.members.find((m) => folded(m.name) === folded(memberName.join(' ')));
      if (!member) throw new UserError(`No member called "${safeLine(memberName.join(' '))}" in ${safeLine(group.name)}.`);
      await engine.removeFromGroup(group.id, member.id);
      write(`Removed ${safeLine(member.name)} from ${safeLine(group.name)}.`);
    },
    members: async (args) => {
      const group = await resolveGroup(args.join(' '));
      for (const m of group.members) {
        const tags = [m.self ? 'you' : null, m.owner ? 'owner' : null, m.status === 'pending' ? 'invited' : null,
          !m.paired ? 'connecting' : null, m.introduced ? 'introduced, not verified' : null].filter(Boolean);
        write(`  ${safeLine(m.name)}${tags.length ? ` - ${tags.join(', ')}` : ''}`);
      }
    },
  };

  const asGroupError = (fn) => async (args) => {
    try {
      return await fn(args);
    } catch (err) {
      if (err instanceof UserError) throw err;
      throw new UserError(groupErrorText(err));
    }
  };

  Object.assign(commands, {
    groups: async () => {
      const groups = await engine.groups();
      if (groups.length === 0) return write(`No groups. Make one with /group new ${groupNetworkChosen() ? '<network> ' : ''}<name>.`);
      for (const g of groups) write(`  ${safeLine(g.name)} - ${g.invitation ? 'invitation' : `${g.members.length} members`}${g.isOwner ? ', you own it' : ''}`);
      return undefined;
    },
    group: asGroupError(async ([sub, ...rest]) => {
      const run = Object.hasOwn(groupCommands, sub?.toLowerCase() ?? '') ? groupCommands[sub.toLowerCase()] : null;
      if (!run) throw new UserError('Usage: /group new|invite|accept|decline|leave|remove|members ... (see /help)');
      await run(rest);
    }),
    g: asGroupError(async ([groupName, ...text]) => {
      if (!groupName || text.length === 0) throw new UserError('Usage: /g <group> <text>');
      const group = await resolveGroup(groupName);
      const result = await engine.sendGroup(group.id, text.join(' '));
      for (const line of messageLines(now(), group.name, text.join(' '), { outgoing: true })) write(line);
      if (result.failed || result.unreachable) write(`  (not sent to ${result.failed + result.unreachable} member(s): still connecting, or unreachable)`);
    }),
  });

  const LEAVING = ['lock', 'quit'];
  const aliases = { list: 'contacts', exit: 'quit', '?': 'help', h: 'help' };

  async function send(text) {
    if (!current) throw new UserError('Open a conversation first: /chat <name>  (or /help).');
    const shown = labelled ? await contactOf(current.id) : null;
    const {
      localId, status, historyId, target, route,
    } = await engine.send(current.id, text);
    noteTarget(target, text);
    sentByUser.add(localId);
    const lines = messageLines(now(), current.name, text, { outgoing: true, tag: `#${localId} `, route: routeLabel(shown, route) });
    if (status === 'queued') {
      queued.add(localId);
      lines.push(capsOfTransport(current.transport).presence
        ? '  (queued - will be sent when they are online and keys are exchanged)'
        : '  (queued - will be sent once they are connected and keys are exchanged)');
    }
    record(current.id, lines);
    noteLive(current.id, historyId);
    for (const line of lines) write(line);
  }

  return {
    get current() { return current; },

    prompt() {
      return current ? `${safeLine(current.name)}> ` : '> ';
    },

    leaves(line) {
      const typed = line.trim();
      const name = typed.startsWith('/') ? typed.slice(1).split(/\s/)[0].toLowerCase() : '';
      return LEAVING.includes(aliases[name] ?? name);
    },

    async handleLine(line) {
      await printing;
      const trimmed = line.trim();
      if (!trimmed) return undefined;
      try {
        if (!trimmed.startsWith('/')) {
          await send(line);
          return undefined;
        }
        if (trimmed.startsWith('//')) {
          await send(trimmed.slice(1));
          return undefined;
        }
        const [rawName, ...args] = tokenize(trimmed.slice(1));
        const name = aliases[rawName?.toLowerCase()] ?? rawName?.toLowerCase();
        if (LEAVING.includes(name)) return name;
        const command = Object.hasOwn(commands, name ?? '') ? commands[name] : null;
        if (!command) throw new UserError(`Unknown command /${safeLine(rawName ?? '')}. Type /help.`);
        await command(args);
      } catch (err) {
        write(`Error: ${safeLine(err.message)}`);
      }
      return undefined;
    },

    flush: () => printing,

    detach() {
      for (const [event, fn] of Object.entries(listeners)) engine.off(event, fn);
      transcripts.clear();
      liveIds.clear();
      loaded.clear();
      queued.clear();
      sentByUser.clear();
      quotedTargets.clear();
      current = null;
    },
  };
}
