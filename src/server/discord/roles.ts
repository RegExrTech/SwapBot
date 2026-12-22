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

import { keys } from '../db/keys';
import { drainQueue, exponentialBackoff } from '../core/queues';
import { resolveGivesFlairTo } from '../core/registry';
import type { Services } from '../core/services';
import { pickThreshold } from '../core/thresholds';
import type { SubConfig } from '../core/types';
import { unique } from '../core/util';
import { getDiscordServer, listDiscordServers } from './servers';

const HOUR_MS = 60 * 60 * 1000;
/** Discord outages delay roles instead of losing them: 6 attempts over about 2 hours. */
const ROLE_RETRIES = { maxAttempts: 6, retryDelayMs: exponentialBackoff(HOUR_MS) };

/** Queues role updates for each of `discordUserIds` on each of `subs`. */
export async function queueDiscordRoles(
  s: Services,
  subs: readonly string[],
  discordUserIds: readonly string[],
): Promise<void> {
  const members = subs.flatMap((sub) => discordUserIds.map((id) => ({ member: `${sub}|${id}`, score: s.now() })));
  if (members.length > 0) {
    await s.kv.zAdd(keys.discordRoleQueue(), ...members);
  }
}

/**
 * Subreddits with a Discord server whose roles a trade made on `sub` can change:
 * `sub` itself and every enabled, trusted subreddit that counts trades made on
 * `sub` (the legacy gives_flair_to). Unlike flair sharing, this includes Discord
 * communities whose subreddit doesn't run the app.
 */
export async function discordRoleTargets(s: Services, sub: string): Promise<string[]> {
  const serverSubs = (await listDiscordServers(s.kv)).map((server) => server.sub);
  if (serverSubs.length === 0) {
    return [];
  }
  const [configs, trusted] = await Promise.all([s.registry.getConfigs(serverSubs), s.registry.trustedSubs()]);
  const enabled = [...configs.values()].filter((config) => config.enabled);
  return unique([sub, ...resolveGivesFlairTo(sub, enabled, trusted)]).filter((target) => serverSubs.includes(target));
}

/** Called whenever flair is recalculated (core/flair.ts): the user's score on `config` may have changed. */
export async function queueRolesAfterFlair(s: Services, config: SubConfig, redditUser: string): Promise<void> {
  if (Object.keys(config.discordRoles).length === 0) {
    return;
  }
  const discordUserId = (await s.db.getAliases('reddit', redditUser)).discord;
  if (discordUserId && (await getDiscordServer(s.kv, config.subredditName))) {
    await queueDiscordRoles(s, [config.subredditName], [discordUserId]);
  }
}

/** Adds the queued roles (hub installation only). Returns how many queue items were handled. */
export async function drainDiscordRoles(s: Services, deadlineMs: number): Promise<number> {
  return drainQueue(
    s.kv,
    keys.discordRoleQueue(),
    { maxItems: 50, deadlineMs, now: () => s.now(), log: s.log, ...ROLE_RETRIES },
    (member) => updateRole(s, member),
  );
}

async function updateRole(s: Services, member: string): Promise<void> {
  const [sub = '', discordUserId = ''] = member.split('|');
  const [server, config] = await Promise.all([getDiscordServer(s.kv, sub), s.registry.getConfig(sub)]);
  const bot = s.discord;
  if (!server || !bot || !config?.enabled || !(await s.registry.isTrusted(sub))) {
    return;
  }
  const subs = [sub, ...(await s.registry.resolveGetsFlairFrom(config))];
  const count = await s.db.getCount(discordUserId, subs, 'discord');
  const roleId = pickThreshold(config.discordRoles, count);
  if (!roleId) {
    return;
  }
  if (await bot.addRole(server.guildId, discordUserId, roleId)) {
    s.log.info(`Discord user ${discordUserId} has ${count} on r/${sub}: added role ${roleId}`);
  } else {
    s.log.info(`Discord user ${discordUserId} is not in r/${sub}'s Discord server, so no role was added`);
  }
}
