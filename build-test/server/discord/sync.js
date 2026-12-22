"use strict";
/**
 * The Discord integration's scheduler step. The hub's installation runs it every
 * minute once the legacy import is complete (core/scheduler.ts).
 *
 * For every server in the hub's Discord server list, it answers new messages in the
 * pairing, confirmation and feedback channels, using SwapBot's Discord bot (the same
 * bot on every server). Servers of untrusted or disabled subreddits are skipped.
 * Then it adds the queued roles. Work that doesn't fit before `deadlineMs` waits for
 * the next run, and the servers take turns going first so none is always last.
 * Nothing happens until the discordBotToken app setting is set.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.runDiscordSync = runDiscordSync;
const util_1 = require("../core/util");
const confirmations_1 = require("./confirmations");
const pairing_1 = require("./pairing");
const roles_1 = require("./roles");
const servers_1 = require("./servers");
async function runDiscordSync(s, deadlineMs) {
    const summary = { messages: 0, roles: 0 };
    await (0, pairing_1.expirePairingRequests)(s);
    const servers = await (0, servers_1.listDiscordServers)(s.kv);
    const bot = s.discord;
    if (!bot) {
        // Logged on every run: a bot that silently does nothing is very hard to diagnose.
        // Queued roles stay queued until the token is set.
        if (servers.length > 0) {
            s.log.warn('Skipping Discord: the discordBotToken app setting is empty (npx devvit settings set discordBotToken).');
        }
        return summary;
    }
    const first = servers.length > 0 ? Math.floor(s.now() / 60_000) % servers.length : 0;
    for (const server of [...servers.slice(first), ...servers.slice(0, first)]) {
        if (s.now() > deadlineMs) {
            break;
        }
        const config = await s.registry.getConfig(server.sub);
        const problem = config?.enabled === false
            ? `SwapBot is turned off in r/${server.sub}'s settings`
            : !(await s.registry.isTrusted(server.sub))
                ? `r/${server.sub} is not a trusted subreddit`
                : '';
        if (problem) {
            // Logged on every run, like the missing token above.
            s.log.warn(`Skipping r/${server.sub}'s Discord server: ${problem}.`);
            continue;
        }
        // One broken channel (say, the bot lost access to it) must not stop the others.
        const step = async (what, run) => {
            if (s.now() > deadlineMs) {
                return;
            }
            try {
                summary.messages += await run(await bot.userId());
            }
            catch (error) {
                s.log.error(`Discord ${what} channel of r/${server.sub} (server ${server.guildId}): ${(0, util_1.errorMessage)(error)}`);
            }
        };
        if (server.pairingChannel) {
            await step('pairing', (botId) => (0, pairing_1.processPairingChannel)(s, server, bot, botId, deadlineMs));
        }
        if (server.confirmationChannel) {
            await step('confirmation', (botId) => (0, confirmations_1.processConfirmationChannel)(s, server, config, bot, botId, deadlineMs));
        }
        if (server.feedbackChannel) {
            await step('feedback', (botId) => (0, confirmations_1.processFeedbackChannel)(s, server, bot, botId, deadlineMs));
        }
    }
    summary.roles = await (0, roles_1.drainDiscordRoles)(s, deadlineMs);
    if (summary.messages > 0 || summary.roles > 0) {
        s.log.info(`Discord: handled ${summary.messages} messages and ${summary.roles} role updates`);
    }
    return summary;
}
