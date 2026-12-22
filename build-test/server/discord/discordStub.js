"use strict";
/**
 * Discord integration stubs.
 *
 * The legacy bot assigned Discord roles when a user's score crossed a configured
 * threshold (Discord/assign_role.py) and linked Discord transactions from wiki
 * pages using the Discord server ID. Discord is out of scope for this migration,
 * so these functions are intentionally inert.
 *
 * The data model is already Discord-ready: platform=discord transaction hashes and
 * the alias:* pairing hashes (see db/keys.ts) are read by every count, summary and
 * recency check, so Discord confirmations start counting as soon as the external
 * Discord bot writes them. After writing a Discord confirmation it should ZADD the
 * reddit username to `swapbot:v1:q:flair:<sub>` for every affected subreddit so
 * the app refreshes their flair and wiki pages.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.getDiscordServerConfig = getDiscordServerConfig;
exports.assignDiscordRoleForScore = assignDiscordRoleForScore;
const thresholds_1 = require("../core/thresholds");
/** Discord server linked to a subreddit (legacy Discord/config/<sub>.json). Stub: none. */
async function getDiscordServerConfig(_sub) {
    return undefined;
}
/**
 * swap.py update_single_user_flair()'s Discord block: if the user has a paired
 * Discord account and the subreddit maps their score to a role, assign it.
 * Stub: only logs what would happen.
 */
async function assignDiscordRoleForScore(s, config, redditUsername, count) {
    const roleId = (0, thresholds_1.pickThreshold)(config.discordRoles, count);
    if (!roleId) {
        return;
    }
    const server = await getDiscordServerConfig(config.subredditName);
    if (!server) {
        return;
    }
    const aliases = await s.db.getAliases('reddit', redditUsername);
    if (!aliases.discord) {
        return;
    }
    s.log.info(`[discord stub] would assign role ${roleId} on server ${server.serverId} to Discord user ${aliases.discord} (u/${redditUsername}, r/${config.subredditName}, score ${count})`);
}
