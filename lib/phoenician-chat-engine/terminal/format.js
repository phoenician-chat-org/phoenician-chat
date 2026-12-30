import { safeText, safeLine } from '../lib/phoenician-core/js/lib/text.js';

export { safeText, safeLine };
export { messageWarningText, engineWarningText, groupWarningText } from '../src/text/warnings.js';

export function clock(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function messageLines(at, name, text, { outgoing = false, tag = '', route = null } = {}) {
  const who = `${outgoing ? `→ ${safeLine(name)}` : safeLine(name)}${networkSuffix(route)}`;
  const head = `[${clock(at)}] ${tag}${who}: `;
  const [first, ...rest] = safeText(text).split('\n');
  const pad = `${' '.repeat(Math.max(0, [...head].length - 2))}│ `;
  return [head + first, ...rest.map((line) => pad + line)];
}

export function imagePlaceholder(bytes) {
  const size = Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0;
  return `[image ${size < 1024 ? `${size} B` : `${Math.round(size / 1024)} KB`}, view in the app]`;
}

export const GESTURE_MARKS = Object.freeze({
  heart: '♥', laugh: 'ha', surprise: '!', sad: ':(', thanks: 'thanks', 'thumbs-up': '+1',
});

const REACTION_QUOTE_CHARS = 40;

export function reactionLine(name, gesture, quoted, { self = false } = {}) {
  const line = safeLine(quoted);
  const quote = [...line].length > REACTION_QUOTE_CHARS ? `${[...line].slice(0, REACTION_QUOTE_CHARS).join('')}…` : line;
  const who = self ? 'You' : safeLine(name);
  if (gesture === null) return `  ${who} took back ${self ? 'your' : 'their'} reaction to "${quote}"`;
  if (!Object.hasOwn(GESTURE_MARKS, gesture)) return null;
  return `  ${who} reacted ${GESTURE_MARKS[gesture]} to "${quote}"`;
}

function keyState(c, prominent) {
  if (c.keysKeepChanging) return 'KEYS CHANGING - /rotate';
  if (c.keyChangePending) return 'NEW KEY - /accept-key or /reject-key';
  if (c.handshake !== 'complete') return 'waiting for handshake';
  if (c.verified) return 'verified';
  return prominent ? 'unverified' : 'keys exchanged';
}

export function networkSuffix(label) {
  return typeof label === 'string' && label ? ` [${safeLine(label)}]` : '';
}

export function contactRow(c, {
  current = false, offNetwork = false, network = null, prominent = true,
} = {}) {
  const presence = typeof c.online === 'boolean';
  const state = presence
    ? [c.online ? 'online' : 'offline', keyState(c, prominent)]
    : [c.connected ? keyState(c, prominent) : 'waiting for them to connect'];
  if (c.queued) state.push(`${c.queued} queued`);
  if (c.retention === 'off') state.push('disappearing');
  if (offNetwork) state.push('its network is not running');
  return `${current ? '*' : ' '} ${(presence ? c.online : c.ready) ? '●' : '○'} ${safeLine(c.name)}${networkSuffix(network)} - ${state.join(', ')}`;
}

const STORAGE_NOTE = `Contacts, keys and kept messages are written to disk only encrypted under your
passphrase; kept messages stay sealed as they were sent, for each conversation's /keep.`;

export function helpText(capabilities = {}, note = '', {
  address = false, networks = false, settings = false, directOffer = false, groupNetwork = false,
} = {}) {
  const lines = ['Commands (names may be abbreviated; quote names with spaces):'];
  const add = (...more) => lines.push(...more);
  if (capabilities.addById) {
    add(
      '  /id                          show your ID, to give to friends',
      '  /add <id> <name>             send a request and add them as a contact',
    );
  }
  if (capabilities.address && (!capabilities.addById || address)) {
    add('  /address                     show your long-term address (anyone with it can ask to connect)');
  }
  if (capabilities.invite) {
    add(
      '  /invite <name>               make a one-time link for one new contact',
      '  /connect <link> <name>       use someone\'s one-time link',
    );
  }
  add(
    '  /requests                    list incoming requests',
    '  /accept <#> <name>           accept request number # under the given name',
    '  /decline <#>                 decline a request',
    '  /contacts                    list contacts',
    '  /chat <name>                 talk to <name>; plain lines are sent to them',
    '  /chat                        leave the current conversation',
    '  /safety [name]               show the safety number to compare out of band',
    '  /verify [name]               mark the contact verified after comparing',
    '  /accept-key [name]           accept a contact\'s new key (then /safety)',
    '  /reject-key [name]           keep their old key',
    '  /undo-refusal [name]         be asked again about a key you refused',
    '  /rotate [name]               make a new key for this contact',
    '  /remove <name>               delete a contact',
  );
  if (capabilities.retention) {
    add(
      '  /keep [name] off|1h|1d|1w|forever',
      '                               how long this conversation is kept on this device',
      '                               (off = disappearing: never written; default 1d)',
    );
  }
  if (capabilities.history) {
    add(
      '  /clear [name]                delete this conversation\'s kept messages',
      '  /clear-all                   delete every kept message',
    );
  }
  if (networks) {
    add(
      '  /networks                    list this app\'s networks and which are on',
      '  /network <name> on|off       switch a network on or off (from the next unlock)',
      '  /use <name>                  the network /add, /invite and /connect use',
      '  /offer-relay [name]          offer a contact a second route through a relay',
      ...(directOffer ? ['  /offer-direct [name]         offer a relay contact a direct route'] : []),
      '  /withdraw-route [name]       withdraw a direct route offer still waiting for an answer',
      '  /accept-route [name]         accept the route a contact offered',
      '  /decline-route [name]        decline it',
      '  /route [name] [network|auto] the route messages take, for a contact with two',
    );
  }
  if (settings) {
    add(
      '  /settings                    list the settings you can change',
      '  /set <setting> <choice>      change one (from the next start)',
    );
  }
  add(
    '  /groups                      list groups',
    groupNetwork
      ? '  /group new <network> <name>  make a group on one network (up to 8 members; you own it)'
      : '  /group new <name>            make a group (up to 8 members; you own it)',
    '  /group invite <group> <contact>   invite a contact you have keys with',
    '  /group accept|decline <group>     answer an invitation',
    '  /group members|leave <group>      see who is in it, or leave',
    '  /group remove <group> <member>    (owner) take a member out',
    '  /g <group> <text>            send a message to a group',
    '  /lock                        lock (go offline) and ask for the passphrase again',
    '  /about                       copyright, license and warranty notice',
    '  /quit                        exit (Ctrl-D also works)',
    STORAGE_NOTE,
  );
  if (note) add(note);
  return lines.join('\n');
}
