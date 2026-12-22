/**
 * Scheduler entry points.
 *
 * `process-queues` runs every minute in every installation and:
 *  1. publishes this subreddit's config + heartbeat (global awareness),
 *  2. posts announcements from the hub to this subreddit's modmail,
 *  3. on the hub, advances the legacy data import while one is running (main.ts
 *     schedules two more import runs in between, so it runs continuously),
 *  4. once the import is complete (core/readiness.ts):
 *     - runs DM commands routed to this subreddit,
 *     - processes delayed/retried comments,
 *     - refreshes flair + wiki pages queued for this subreddit (by this or other installations),
 *     - on the hub subreddit only, runs the Discord integration (discord/sync.ts) and
 *       regenerates the cross-subreddit overview pages,
 *     - last, works through "refresh everyone's flair" (mod menu) a batch at a time.
 *
 * `poll-inbox` handles the app account's DMs (see core/inbox.ts).
 */

import { WORK_BUDGET_MS } from './constants';
import { keys } from '../db/keys';
import { runDiscordSync } from '../discord/sync';
import { sendAnnouncement } from './announcements';
import { processPendingComment } from './comments';
import { applyFlair } from './flair';
import { isImportRunning, runImportStep } from './importer';
import { executeQueuedCommand, pollInbox } from './inbox';
import { acquireLock, releaseLock } from './locks';
import { drainQueue, exponentialBackoff } from './queues';
import { isReady } from './readiness';
import type { Services } from './services';
import { regenerateOverviewPage } from './wiki';

export interface TickSummary {
  skipped: boolean;
  /** False while the legacy import is incomplete; queues are left untouched until then. */
  ready: boolean;
  importCommands: number;
  /** True on the hub while an import is running. */
  importRunning: boolean;
  pendingComments: number;
  commands: number;
  flairRefreshes: number;
  /** "Refresh everyone's flair" users handled. */
  bulkFlairRefreshes: number;
  /** Announcements from the hub posted to this subreddit's modmail. */
  announcements: number;
  /** Hub only: Discord messages answered and Discord role updates handled. */
  discordMessages: number;
  discordRoles: number;
  overviews: number;
}

const TICK_LOCK_MS = 55_000;
const HOUR_MS = 60 * 60 * 1000;
/** "Refresh everyone's flair" users per run (it only gets the time left after everything else). */
export const BULK_FLAIR_BATCH = 30;

/**
 * Retry policies. swap.py kept retrying comments for a day, so a Reddit or Redis
 * outage delayed trades instead of losing them: pending comments get 12 attempts
 * backing off from 1 minute to 2 hours (about 10 hours in total); flair and wiki
 * refreshes get 8 attempts over about 2 hours.
 */
const PENDING_RETRIES = { maxAttempts: 12, retryDelayMs: exponentialBackoff(2 * HOUR_MS) };
const REFRESH_RETRIES = { maxAttempts: 8, retryDelayMs: exponentialBackoff(HOUR_MS) };

export async function runQueueTick(s: Services): Promise<TickSummary> {
  const summary: TickSummary = {
    skipped: false,
    ready: false,
    importCommands: 0,
    importRunning: false,
    pendingComments: 0,
    commands: 0,
    flairRefreshes: 0,
    bulkFlairRefreshes: 0,
    announcements: 0,
    discordMessages: 0,
    discordRoles: 0,
    overviews: 0,
  };
  const start = s.now();
  const deadlineMs = start + WORK_BUDGET_MS;
  const lockName = `tick:${s.currentSub}`;
  const token = await acquireLock(s.kv, lockName, TICK_LOCK_MS, start);
  if (!token) {
    return { ...summary, skipped: true };
  }
  try {
    const config = await s.loadCurrentConfig();
    await s.registry.publish(config, s.now());
    const drain = (maxItems: number) => ({ maxItems, deadlineMs, now: () => s.now(), log: s.log });
    // Messages to the mods don't depend on the database, so they go out even during the import.
    summary.announcements = await drainQueue(s.kv, keys.announcementQueue(config.subredditName), drain(5), (member) =>
      sendAnnouncement(s, config, member),
    );
    summary.importCommands = await runImportStep(s, deadlineMs);
    summary.importRunning = await isImportRunning(s);
    summary.ready = await isReady(s);
    if (!summary.ready) {
      return summary;
    }
    if (config.enabled) {
      // Commands first: they never run twice (at most once), so give them the freshest budget.
      summary.commands = await drainQueue(
        s.kv,
        keys.commandQueue(config.subredditName),
        { ...drain(10), atMostOnce: true },
        (member) => executeQueuedCommand(s, config, member),
      );
      summary.pendingComments = await drainQueue(
        s.kv,
        keys.pendingComments(config.subredditName),
        { ...drain(25), ...PENDING_RETRIES },
        (id) => processPendingComment(s, config, id),
      );
      // Untrusted subreddits can't use the bot, so their flair and wiki pages are never touched.
      if (await s.registry.isTrusted(config.subredditName)) {
        summary.flairRefreshes = await drainQueue(
          s.kv,
          keys.flairQueue(config.subredditName),
          { ...drain(25), ...REFRESH_RETRIES },
          async (user) => {
            await applyFlair(s, config, user, { updateWikiAndNotify: true });
          },
        );
      }
    }
    if (s.currentSub === s.global.hubSubreddit) {
      // Discord first: people are waiting for those replies.
      const discord = await runDiscordSync(s, deadlineMs);
      summary.discordMessages = discord.messages;
      summary.discordRoles = discord.roles;
      summary.overviews = await drainQueue(s.kv, keys.overviewQueue(), { ...drain(25), ...REFRESH_RETRIES }, (user) =>
        regenerateOverviewPage(s, user),
      );
    }
    // "Refresh everyone's flair" goes last: it can be thousands of users, so it only
    // uses the time left. Flair only: no wiki pages or threshold messages.
    if (config.enabled && (await s.registry.isTrusted(config.subredditName))) {
      summary.bulkFlairRefreshes = await drainQueue(
        s.kv,
        keys.bulkFlairQueue(config.subredditName),
        { ...drain(BULK_FLAIR_BATCH), ...REFRESH_RETRIES },
        async (user) => {
          await applyFlair(s, config, user, { updateWikiAndNotify: false });
        },
      );
    }
  } finally {
    await releaseLock(s.kv, lockName, token);
  }
  return summary;
}

export async function runInboxTick(s: Services): Promise<number> {
  return pollInbox(s, s.now() + WORK_BUDGET_MS);
}

/** onAppInstall / onAppUpgrade: announce this subreddit to the other installations right away. */
export async function publishCurrentConfig(s: Services): Promise<void> {
  await s.registry.publish(await s.loadCurrentConfig(), s.now());
}
