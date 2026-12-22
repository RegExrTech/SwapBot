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

import type { Services } from '../core/services';
import { errorMessage } from '../core/util';
import { processConfirmationChannel, processFeedbackChannel } from './confirmations';
import { expirePairingRequests, processPairingChannel } from './pairing';
import { drainDiscordRoles } from './roles';
import { listDiscordServers } from './servers';

export interface DiscordSyncSummary {
  /** Discord messages answered or recorded. */
  messages: number;
  /** Role updates handled. */
  roles: number;
}

export async function runDiscordSync(s: Services, deadlineMs: number): Promise<DiscordSyncSummary> {
  const summary: DiscordSyncSummary = { messages: 0, roles: 0 };
  await expirePairingRequests(s);
  const servers = await listDiscordServers(s.kv);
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
    const problem =
      config?.enabled === false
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
    const step = async (what: string, run: (botId: string) => Promise<number>) => {
      if (s.now() > deadlineMs) {
        return;
      }
      try {
        summary.messages += await run(await bot.userId());
      } catch (error) {
        s.log.error(`Discord ${what} channel of r/${server.sub} (server ${server.guildId}): ${errorMessage(error)}`);
      }
    };
    if (server.pairingChannel) {
      await step('pairing', (botId) => processPairingChannel(s, server, bot, botId, deadlineMs));
    }
    if (server.confirmationChannel) {
      await step('confirmation', (botId) => processConfirmationChannel(s, server, config, bot, botId, deadlineMs));
    }
    if (server.feedbackChannel) {
      await step('feedback', (botId) => processFeedbackChannel(s, server, bot, botId, deadlineMs));
    }
  }
  summary.roles = await drainDiscordRoles(s, deadlineMs);
  if (summary.messages > 0 || summary.roles > 0) {
    s.log.info(`Discord: handled ${summary.messages} messages and ${summary.roles} role updates`);
  }
  return summary;
}
