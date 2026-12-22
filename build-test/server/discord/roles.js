"use strict";
/**
 * Discord roles by score (the legacy assign_role() and get_discord_role()).
 *
 * Whenever a user's score may have changed on a subreddit that has a Discord
 * server, their Discord account is queued for that subreddit. The hub's
 * installation then adds the role for the highest `discordRoles` threshold they
 * reached. The score is the one their flair shows there, and it includes a linked
 * Reddit account. Like the legacy bot, roles are only ever added: lower tiers stay,
 * and unlinking an account removes nothing.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.queueDiscordRoles = queueDiscordRoles;
exports.discordRoleTargets = discordRoleTargets;
exports.queueRolesAfterFlair = queueRolesAfterFlair;
exports.drainDiscordRoles = drainDiscordRoles;
const keys_1 = require("../db/keys");
const queues_1 = require("../core/queues");
const registry_1 = require("../core/registry");
const thresholds_1 = require("../core/thresholds");
const util_1 = require("../core/util");
const servers_1 = require("./servers");
const HOUR_MS = 60 * 60 * 1000;
/** Discord outages delay roles instead of losing them: 6 attempts over about 2 hours. */
const ROLE_RETRIES = { maxAttempts: 6, retryDelayMs: (0, queues_1.exponentialBackoff)(HOUR_MS) };
/** Queues role updates for each of `discordUserIds` on each of `subs`. */
async function queueDiscordRoles(s, subs, discordUserIds) {
    const members = subs.flatMap((sub) => discordUserIds.map((id) => ({ member: `${sub}|${id}`, score: s.now() })));
    if (members.length > 0) {
        await s.kv.zAdd(keys_1.keys.discordRoleQueue(), ...members);
    }
}
/**
 * Subreddits with a Discord server whose roles a trade made on `sub` can change:
 * `sub` itself and every enabled, trusted subreddit that counts trades made on
 * `sub` (the legacy gives_flair_to). Unlike flair sharing, this includes Discord
 * communities whose subreddit doesn't run the app.
 */
async function discordRoleTargets(s, sub) {
    const serverSubs = (await (0, servers_1.listDiscordServers)(s.kv)).map((server) => server.sub);
    if (serverSubs.length === 0) {
        return [];
    }
    const [configs, trusted] = await Promise.all([s.registry.getConfigs(serverSubs), s.registry.trustedSubs()]);
    const enabled = [...configs.values()].filter((config) => config.enabled);
    return (0, util_1.unique)([sub, ...(0, registry_1.resolveGivesFlairTo)(sub, enabled, trusted)]).filter((target) => serverSubs.includes(target));
}
/** Called whenever flair is recalculated (core/flair.ts): the user's score on `config` may have changed. */
async function queueRolesAfterFlair(s, config, redditUser) {
    if (Object.keys(config.discordRoles).length === 0) {
        return;
    }
    const discordUserId = (await s.db.getAliases('reddit', redditUser)).discord;
    if (discordUserId && (await (0, servers_1.getDiscordServer)(s.kv, config.subredditName))) {
        await queueDiscordRoles(s, [config.subredditName], [discordUserId]);
    }
}
/** Adds the queued roles (hub installation only). Returns how many queue items were handled. */
async function drainDiscordRoles(s, deadlineMs) {
    return (0, queues_1.drainQueue)(s.kv, keys_1.keys.discordRoleQueue(), { maxItems: 50, deadlineMs, now: () => s.now(), log: s.log, ...ROLE_RETRIES }, (member) => updateRole(s, member));
}
async function updateRole(s, member) {
    const [sub = '', discordUserId = ''] = member.split('|');
    const [server, config] = await Promise.all([(0, servers_1.getDiscordServer)(s.kv, sub), s.registry.getConfig(sub)]);
    const bot = s.discord;
    if (!server || !bot || !config?.enabled || !(await s.registry.isTrusted(sub))) {
        return;
    }
    const subs = [sub, ...(await s.registry.resolveGetsFlairFrom(config))];
    const count = await s.db.getCount(discordUserId, subs, 'discord');
    const roleId = (0, thresholds_1.pickThreshold)(config.discordRoles, count);
    if (!roleId) {
        return;
    }
    if (await bot.addRole(server.guildId, discordUserId, roleId)) {
        s.log.info(`Discord user ${discordUserId} has ${count} on r/${sub}: added role ${roleId}`);
    }
    else {
        s.log.info(`Discord user ${discordUserId} is not in r/${sub}'s Discord server, so no role was added`);
    }
}
