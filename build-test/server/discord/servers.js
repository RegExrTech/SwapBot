"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.listDiscordServers = listDiscordServers;
exports.getDiscordServer = getDiscordServer;
exports.discordServersText = discordServersText;
exports.describeDiscordServers = describeDiscordServers;
exports.replaceDiscordServers = replaceDiscordServers;
const keys_1 = require("../db/keys");
const text_1 = require("../core/text");
/** Line keys of the fields that hold one ID, in display order. */
const ID_KEYS = [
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
function emptyServer(sub) {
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
function serialize(server) {
    const { sub: _sub, ...stored } = server;
    return JSON.stringify(stored);
}
function deserialize(sub, raw) {
    try {
        const stored = JSON.parse(raw);
        const server = emptyServer(sub);
        for (const [, field] of ID_KEYS) {
            const value = stored[field];
            server[field] = typeof value === 'string' ? value : '';
        }
        server.bstChannels = Array.isArray(stored.bstChannels) ? stored.bstChannels.map(String) : [];
        return server.guildId ? server : undefined;
    }
    catch {
        return undefined;
    }
}
/** Every linked server, sorted by subreddit. */
async function listDiscordServers(kv) {
    const raw = await kv.hGetAll(keys_1.keys.discordServers());
    return Object.entries(raw)
        .map(([sub, value]) => deserialize(sub, value))
        .filter((server) => server !== undefined)
        .sort((a, b) => a.sub.localeCompare(b.sub));
}
async function getDiscordServer(kv, sub) {
    const raw = await kv.hGet(keys_1.keys.discordServers(), sub.toLowerCase());
    return raw ? deserialize(sub.toLowerCase(), raw) : undefined;
}
function formatServer(server) {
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
async function discordServersText(s) {
    return (await listDiscordServers(s.kv)).map(formatServer).join('\n');
}
/** Problems that stop servers in the list from working, for the menu form's description. */
async function describeDiscordServers(s) {
    const notes = [];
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
function parseServers(raw) {
    const servers = [];
    const errors = [];
    for (const line of raw.split('\n')) {
        const [first, ...settings] = line.trim().split(/\s+/).filter((token) => token.length > 0);
        if (!first) {
            continue;
        }
        const sub = (0, text_1.normalizeSubreddit)(first);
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
            }
            else if (ids.length === 0 || ids.some((id) => !SNOWFLAKE.test(id))) {
                errors.push(`r/${sub}: "${setting}" does not hold a Discord ID.`);
            }
            else if (field) {
                server[field] = value;
            }
            else {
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
async function replaceDiscordServers(s, raw, by) {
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
        await s.kv.hSet(keys_1.keys.discordServers(), Object.fromEntries(changed.map((server) => [server.sub, serialize(server)])));
    }
    if (removed.length > 0) {
        await s.kv.hDel(keys_1.keys.discordServers(), removed);
    }
    const list = (subs) => [...subs].sort().map((sub) => `r/${sub}`).join(', ');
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
