/**
 * Redis sorted-set work queues.
 *
 * Cross-subreddit work (flair/wiki updates for sister subs, the hub overview page,
 * DM commands) is never executed directly: it is queued for the installation that
 * owns the target subreddit, which drains its queues on every scheduler tick.
 * This keeps every Reddit write inside the subreddit whose installation makes it.
 */

import { keys } from '../db/keys';
import type { KV } from '../db/kv';
import type { Logger } from './services';
import { errorMessage } from './util';

/** Default retry policy: after this many failures an item is dropped (and logged). */
const MAX_ATTEMPTS = 5;
/** Default delay before a failed item is retried. */
const RETRY_DELAY_MS = 5 * 60 * 1000;

/** Exponential backoff: 1, 2, 4, ... minutes, capped. */
export function exponentialBackoff(capMs: number): (attempt: number) => number {
  return (attempt) => Math.min(capMs, 60_000 * 2 ** Math.max(0, attempt - 1));
}

export async function enqueueFlairRefresh(
  kv: KV,
  sub: string,
  usernames: readonly string[],
  nowMs: number,
): Promise<void> {
  if (usernames.length === 0) {
    return;
  }
  await kv.zAdd(
    keys.flairQueue(sub.toLowerCase()),
    ...usernames.map((username) => ({ member: username.toLowerCase(), score: nowMs })),
  );
}

export async function enqueueOverviewRefresh(
  kv: KV,
  usernames: readonly string[],
  nowMs: number,
): Promise<void> {
  if (usernames.length === 0) {
    return;
  }
  await kv.zAdd(
    keys.overviewQueue(),
    ...usernames.map((username) => ({ member: username.toLowerCase(), score: nowMs })),
  );
}

/** Schedules a comment to be (re)processed by the scheduler at `dueMs`. */
export async function enqueuePendingComment(
  kv: KV,
  sub: string,
  commentId: string,
  dueMs: number,
): Promise<void> {
  await kv.zAdd(keys.pendingComments(sub.toLowerCase()), { member: commentId, score: dueMs });
}

/** A DM command routed to the installation of the subreddit it targets. */
export interface QueuedCommand {
  messageId: string;
  author: string;
  subject: string;
  body: string;
  sub: string;
}

export async function enqueueCommand(kv: KV, command: QueuedCommand, nowMs: number): Promise<void> {
  await kv.zAdd(keys.commandQueue(command.sub), { member: JSON.stringify(command), score: nowMs });
}

/** Queues "refresh everyone's flair" for `usernames` on `sub` (see keys.bulkFlairQueue). */
export async function enqueueBulkFlairRefresh(
  kv: KV,
  sub: string,
  usernames: readonly string[],
  nowMs: number,
): Promise<void> {
  // In slices, so a big subreddit never makes one oversized Redis request.
  for (let start = 0; start < usernames.length; start += 1000) {
    await kv.zAdd(
      keys.bulkFlairQueue(sub.toLowerCase()),
      ...usernames.slice(start, start + 1000).map((username) => ({ member: username.toLowerCase(), score: nowMs })),
    );
  }
}

/** A message from the hub (core/announcements.ts) for one subreddit's mod team. */
export interface Announcement {
  subject: string;
  body: string;
  /** Who sent it and when (epoch ms); also keeps identical messages sent twice apart. */
  by: string;
  at: number;
}

export async function enqueueAnnouncement(kv: KV, sub: string, announcement: Announcement, nowMs: number): Promise<void> {
  await kv.zAdd(keys.announcementQueue(sub.toLowerCase()), { member: JSON.stringify(announcement), score: nowMs });
}

export interface DrainOptions {
  /** Maximum number of items to take this run. */
  maxItems: number;
  /** Stop starting new items after this epoch-ms deadline. */
  deadlineMs: number;
  now: () => number;
  log: Logger;
  /**
   * Remove each item before handling it and never retry it. For work that must not
   * run twice (e.g. DM commands such as $batch).
   */
  atMostOnce?: boolean;
  /** Failures allowed before an item is dropped (default 5). */
  maxAttempts?: number;
  /** Delay before retry number `attempt` (default 5 minutes). */
  retryDelayMs?: (attempt: number) => number;
}

/**
 * Processes due items (score <= now) oldest-first. Scores are "not before" times:
 * producers enqueue with `now` (or a future time to delay work) and failed items
 * are pushed back by RETRY_DELAY_MS, up to MAX_ATTEMPTS. An item is removed only if
 * it was not re-queued while being processed (its score is unchanged), so
 * concurrent producers never lose work.
 */
export async function drainQueue(
  kv: KV,
  queueKey: string,
  options: DrainOptions,
  handler: (member: string) => Promise<void>,
): Promise<number> {
  const items = await kv.zRange(queueKey, 0, options.now(), {
    by: 'score',
    limit: { offset: 0, count: options.maxItems },
  });
  let processed = 0;
  for (const { member, score } of items.slice(0, options.maxItems)) {
    if (options.now() > options.deadlineMs) {
      break;
    }
    if (options.atMostOnce) {
      // Only the worker that actually removes the item may run it.
      if ((await kv.zRem(queueKey, [member])) === 0) {
        continue;
      }
      try {
        await handler(member);
        processed += 1;
      } catch (error) {
        options.log.error(`${queueKey} item ${member} failed and will not be retried: ${errorMessage(error)}`);
      }
      continue;
    }
    try {
      await handler(member);
      processed += 1;
      if ((await kv.zScore(queueKey, member)) === score) {
        await kv.zRem(queueKey, [member]);
      }
      await kv.hDel(keys.queueAttempts(queueKey), [member]);
    } catch (error) {
      const attemptsKey = keys.queueAttempts(queueKey);
      const attempts = Number.parseInt((await kv.hGet(attemptsKey, member)) ?? '0', 10) + 1;
      if (attempts >= (options.maxAttempts ?? MAX_ATTEMPTS)) {
        options.log.error(`Dropping ${queueKey} item ${member} after ${attempts} failures: ${errorMessage(error)}`);
        await kv.zRem(queueKey, [member]);
        await kv.hDel(attemptsKey, [member]);
      } else {
        const delayMs = options.retryDelayMs?.(attempts) ?? RETRY_DELAY_MS;
        options.log.warn(
          `Retrying ${queueKey} item ${member} in ${Math.round(delayMs / 1000)}s (attempt ${attempts}): ${errorMessage(error)}`,
        );
        await kv.hSet(attemptsKey, { [member]: String(attempts) });
        await kv.zAdd(queueKey, { member, score: options.now() + delayMs });
      }
    }
  }
  return processed;
}
