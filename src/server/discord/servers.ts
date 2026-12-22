/**
 * The Discord servers linked to subreddits.
 *
 * Moderators of the hub subreddit manage the list with the "SwapBot: Discord
 * servers" menu item (main.ts): the form shows the current list, one subreddit per
 * line, and saving it replaces the list. It lives on the hub because the server
 * decides where the bot hands out roles; if each subreddit chose its own, it could
 * point the bot at another community's server. The legacy import seeds the list from
 * Discord/config/<sub>.json.
 *
 * Line format. Only `server` is required; leaving out a channel turns that feature off.
 *
 *   r/knife_swap server=<id> confirmations=<channel> feedback=<channel> pairing=<channel>
 *                log=<channel> verified-role=<role> bst=<channel>,<channel>
 *
 * Bot tokens are never stored here. SwapBot uses the same Discord bot on every
 * server; its token is the secret discordBotToken app setting.
 */

import { keys } from '../db/keys';
import type { KV } from '../db/kv';
import type { Services } from '../core/services';
import { normalizeSubreddit } from '../core/text';

export interface DiscordServer {
  /** Lowercase name of the subreddit the server belongs to; its trades are recorded there. */
  sub: string;
  guildId: string;
  confirmationChannel: string;
  feedbackChannel: string;
  pairingChannel: string;
  logChannel: string;
  /** Role given to users who link their Reddit account. */
  verifiedRoleId: string;
  /** Buy/sell/trade channels, where the listings that Discord trades refer to are posted. */
  bstChannels: string[];
}

type IdField = Exclude<keyof DiscordServer, 'sub' | 'bstChannels'>;

/** Line keys of the fields that hold one ID, in display order. */
const ID_KEYS: ReadonlyArray<[string, IdField]> = [
  ['server', 'guildId'],
  ['confirmations', 'confirmationChannel'],
  ['feedback', 'feedbackChannel'],
  ['pairing', 'pairingChannel'],
  ['log', 'logChannel'],
  ['verified-role', 'verifiedRoleId'],
];
const KNOWN_KEYS = [...ID_KEYS.map(([key]) => key), 'bst'].join(', ');

const SNOWFLAKE = /^\d{17,20}$/;
const SUBREDDIT_NAME = /^[a-z0-9_]{2,21}$/;

function emptyServer(sub: string): DiscordServer {
  return {
    sub,
    guildId: '',
    confirmationChannel: '',
    feedbackChannel: '',
    pairingChannel: '',
    logChannel: '',
    verifiedRoleId: '',
    bstChannels: [],
  };
}

/** The stored JSON (everything but `sub`, which is the hash field). */
function serialize(server: DiscordServer): string {
  const { sub: _sub, ...stored } = server;
  return JSON.stringify(stored);
}

function deserialize(sub: string, raw: string): DiscordServer | undefined {
  try {
    const stored = JSON.parse(raw) as Partial<Record<keyof DiscordServer, unknown>>;
    const server = emptyServer(sub);
    for (const [, field] of ID_KEYS) {
      const value = stored[field];
      server[field] = typeof value === 'string' ? value : '';
    }
    server.bstChannels = Array.isArray(stored.bstChannels) ? stored.bstChannels.map(String) : [];
    return server.guildId ? server : undefined;
  } catch {
    return undefined;
  }
}

/** Every linked server, sorted by subreddit. */
export async function listDiscordServers(kv: KV): Promise<DiscordServer[]> {
  const raw = await kv.hGetAll(keys.discordServers());
  return Object.entries(raw)
    .map(([sub, value]) => deserialize(sub, value))
    .filter((server): server is DiscordServer => server !== undefined)
    .sort((a, b) => a.sub.localeCompare(b.sub));
}

export async function getDiscordServer(kv: KV, sub: string): Promise<DiscordServer | undefined> {
  const raw = await kv.hGet(keys.discordServers(), sub.toLowerCase());
  return raw ? deserialize(sub.toLowerCase(), raw) : undefined;
}

function formatServer(server: DiscordServer): string {
  const parts = [`r/${server.sub}`];
  for (const [key, field] of ID_KEYS) {
    if (server[field]) {
      parts.push(`${key}=${server[field]}`);
    }
  }
  if (server.bstChannels.length > 0) {
    parts.push(`bst=${server.bstChannels.join(',')}`);
  }
  return parts.join(' ');
}

/** The current list, one server per line, to pre-fill the menu form. */
export async function discordServersText(s: Services): Promise<string> {
  return (await listDiscordServers(s.kv)).map(formatServer).join('\n');
}

/** Problems that stop servers in the list from working, for the menu form's description. */
export async function describeDiscordServers(s: Services): Promise<string> {
  const notes: string[] = [];
  const servers = await listDiscordServers(s.kv);
  if (servers.length > 0 && !s.discord) {
    notes.push('There is no Discord bot token yet: set it with npx devvit settings set discordBotToken.');
  }
  for (const server of servers) {
    if (!(await s.registry.isTrusted(server.sub))) {
      notes.push(`r/${server.sub} is not a trusted subreddit, so its server is ignored.`);
    }
    if ((await s.registry.getConfig(server.sub))?.enabled === false) {
      notes.push(`SwapBot is turned off in r/${server.sub}'s settings, so its server is ignored.`);
    }
    if (server.confirmationChannel && server.bstChannels.length === 0) {
      notes.push(`r/${server.sub} has a confirmations channel but no bst channels.`);
    }
  }
  return notes.join(' ');
}

/** Parses the menu form's text: one server per line (see the format at the top). */
function parseServers(raw: string): { servers: DiscordServer[]; errors: string[] } {
  const servers: DiscordServer[] = [];
  const errors: string[] = [];
  for (const line of raw.split('\n')) {
    const [first, ...settings] = line.trim().split(/\s+/).filter((token) => token.length > 0);
    if (!first) {
      continue;
    }
    const sub = normalizeSubreddit(first);
    if (!SUBREDDIT_NAME.test(sub)) {
      errors.push(`"${first}" is not a valid subreddit name.`);
      continue;
    }
    if (servers.some((server) => server.sub === sub)) {
      errors.push(`r/${sub} is listed twice.`);
      continue;
    }
    const server = emptyServer(sub);
    for (const setting of settings) {
      const [key = '', value = ''] = setting.split('=', 2);
      const ids = key === 'bst' ? value.split(',').filter((id) => id.length > 0) : [value];
      const field = ID_KEYS.find(([name]) => name === key)?.[1];
      if (!field && key !== 'bst') {
        errors.push(`r/${sub}: "${key}" is not one of ${KNOWN_KEYS}.`);
      } else if (ids.length === 0 || ids.some((id) => !SNOWFLAKE.test(id))) {
        errors.push(`r/${sub}: "${setting}" does not hold a Discord ID.`);
      } else if (field) {
        server[field] = value;
      } else {
        server.bstChannels = ids;
      }
    }
    if (!server.guildId) {
      errors.push(`r/${sub}: server=<Discord server ID> is missing.`);
    }
    servers.push(server);
  }
  return { servers, errors };
}

/**
 * Replaces the list with the servers in `raw` (the menu form's text). Returns a
 * message for the moderator describing what changed.
 */
export async function replaceDiscordServers(s: Services, raw: string, by: string): Promise<string> {
  const { servers, errors } = parseServers(raw);
  if (errors.length > 0) {
    return `${errors.slice(0, 3).join(' ')} Nothing was changed.`;
  }
  const current = new Map((await listDiscordServers(s.kv)).map((server) => [server.sub, formatServer(server)]));
  const changed = servers.filter((server) => current.get(server.sub) !== formatServer(server));
  const removed = [...current.keys()].filter((sub) => !servers.some((server) => server.sub === sub));
  if (changed.length === 0 && removed.length === 0) {
    return 'No changes.';
  }
  if (changed.length > 0) {
    await s.kv.hSet(keys.discordServers(), Object.fromEntries(changed.map((server) => [server.sub, serialize(server)])));
  }
  if (removed.length > 0) {
    await s.kv.hDel(keys.discordServers(), removed);
  }
  const list = (subs: readonly string[]) => [...subs].sort().map((sub) => `r/${sub}`).join(', ');
  const added = changed.filter((server) => !current.has(server.sub)).map((server) => server.sub);
  const updated = changed.filter((server) => current.has(server.sub)).map((server) => server.sub);
  const summary = [
    added.length > 0 ? `Added ${list(added)}.` : '',
    updated.length > 0 ? `Updated ${list(updated)}.` : '',
    removed.length > 0 ? `Removed ${list(removed)}.` : '',
  ].filter((part) => part.length > 0);
  s.log.info(`u/${by} updated the Discord servers. ${summary.join(' ')}`);
  return summary.join(' ');
}
