/**
 * Redis client used by the app.
 *
 * Devvit's default Redis is namespaced per installation (per subreddit). SwapBot
 * needs one shared database, so it uses the app-wide `redis.global` scope ("global
 * redis enables apps to persist and access state across subreddit installations"
 * in @devvit/redis). Global Redis is not enabled for apps by default: Reddit has to
 * turn it on for this app, and until then every Redis call fails (typically with
 * FAILED_PRECONDITION), so the bot does nothing.
 *
 * To try the bot on a single test subreddit without global Redis, set
 * USE_GLOBAL_REDIS to false. Each installation then has its own database, which is
 * fine for one subreddit but not for several: flair sharing, the hub overview and
 * DM routing need every installation to see the same data, and each installation
 * would answer every DM.
 */

import { redis } from '@devvit/web/server';

import type { KV } from '../db/kv';
import { errorMessage } from '../core/util';

export const USE_GLOBAL_REDIS = true;

export function createKV(): KV {
  // Typed assignments: a signature change in Devvit's Redis client fails `npm run check`.
  const client: KV = USE_GLOBAL_REDIS ? redis.global : redis;
  return client;
}

/** The error's message, plus a hint when it looks like global Redis is not enabled. */
export function describeError(error: unknown): string {
  const message = errorMessage(error);
  if (USE_GLOBAL_REDIS && /FAILED_PRECONDITION|global/i.test(message)) {
    return `${message} (Global Redis is probably not enabled for this app. Ask Reddit to enable it, or set USE_GLOBAL_REDIS = false in src/server/devvit/kv.ts to test on a single subreddit.)`;
  }
  return message;
}
