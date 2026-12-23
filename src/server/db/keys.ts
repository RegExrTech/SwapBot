/**
 * Redis key schema (global keyspace shared by every installation).
 *
 * This file is the contract between the Devvit app and scripts/import_legacy_db.py.
 * Keep DEVELOPING.md in sync.
 *
 * Conventions:
 *  - `<sub>` is a lowercase subreddit name, `<user>` a lowercase username
 *    (Discord user ID for the discord platform), `<platform>` is reddit|discord.
 *  - Post/comment IDs are stored WITHOUT their `t3_`/`t1_` prefixes, matching
 *    the legacy JSON database.
 */

import type { Platform } from '../core/types';

/**
 * Every key starts with this. Changing it starts a new, empty database: Devvit can't
 * list or delete keys in bulk, so the old keys are simply never read again (those
 * with an expiry disappear on their own). `swapbot:v1` held the pre-launch test
 * data. scripts/import_legacy_db.py must use the same prefix.
 */
export const KEY_PREFIX = 'swapbot:v2';

export const keys = {
  /**
   * HASH of one user's transactions on one subreddit + platform.
   * field: `<postId>|<commentId>|<partner>` (an optional `|<n>` suffix keeps exact
   *        duplicates found in legacy data distinct)
   * value: JSON `{"t": <unix seconds>, "i"?: <legacy import order>}`
   */
  transactions: (sub: string, platform: Platform, user: string) =>
    `${KEY_PREFIX}:tx:${sub}:${platform}:${user}`,

  /** STRING integer: legacy confirmations (`legacy_count` in the old database). */
  legacyCount: (sub: string, platform: Platform, user: string) =>
    `${KEY_PREFIX}:legacy:${sub}:${platform}:${user}`,

  /** HASH index of the subreddits a user has data in. field: `<sub>`, value: `1`. */
  userSubs: (platform: Platform, user: string) => `${KEY_PREFIX}:usersubs:${platform}:${user}`,

  /** HASH index of the users that have data in a subreddit. field: `<user>`, value: `1`. */
  subUsers: (sub: string, platform: Platform) => `${KEY_PREFIX}:subusers:${sub}:${platform}`,

  /**
   * HASH index used by `$remove` to find who recorded a transaction.
   * field: `<user>`, value: `<partner>`.
   */
  transactionIndex: (sub: string, platform: Platform, postId: string, commentId: string) =>
    `${KEY_PREFIX}:txidx:${sub}:${platform}:${postId}:${commentId}`,

  /**
   * HASH of cross-platform account pairings (written by the Discord pairing flow,
   * discord/pairing.ts, and by the legacy import).
   * `alias:reddit:<redditUser>` -> {discord: <discordUserId>}
   * `alias:discord:<discordUserId>` -> {reddit: <redditUser>}
   */
  alias: (platform: Platform, user: string) => `${KEY_PREFIX}:alias:${platform}:${user}`,

  /** STRING JSON snapshot of a subreddit's SubConfig. */
  config: (sub: string) => `${KEY_PREFIX}:config:${sub}`,

  /** ZSET of every known subreddit. member: `<sub>`, score: last heartbeat (epoch ms, 0 = legacy import). */
  subRegistry: () => `${KEY_PREFIX}:subs`,

  /**
   * HASH of trusted subreddits: only these (plus the hub and the `trustedSubreddits`
   * app setting) may use the bot and count for `*` flair sharing. Seeded by the
   * importer from the legacy config/ directory and edited by hub moderators from the
   * mod menu. field: `<sub>`, value: `1` (import) or JSON `{"by": <user>, "at": <iso>}`.
   */
  trustedSubs: () => `${KEY_PREFIX}:trusted`,

  /**
   * HASH of DM command admins: who may run $commands by DM for which subreddit.
   * Seeded by the importer from each legacy config's `admins` list and edited by hub
   * moderators from the mod menu. field: `<user>|<sub>`, value: `1` (import) or JSON
   * `{"by": <user>, "at": <iso>}`.
   */
  dmAdmins: () => `${KEY_PREFIX}:dmadmins`,

  /** STRING set once the legacy data is imported. Until then the bot only queues work. */
  importComplete: () => `${KEY_PREFIX}:meta:import-complete`,

  /** STRING JSON progress of the in-app legacy import (core/importer.ts). */
  importState: () => `${KEY_PREFIX}:meta:import-state`,

  /**
   * ZSET of usernames whose flair + wiki page on `<sub>` must be recalculated.
   * Drained by `<sub>`'s own installation. score: enqueue time (epoch ms).
   */
  flairQueue: (sub: string) => `${KEY_PREFIX}:q:flair:${sub}`,

  /** ZSET of usernames whose hub overview page must be regenerated (drained by the hub installation). */
  overviewQueue: () => `${KEY_PREFIX}:q:overview`,

  /** ZSET of comment IDs (`t1_...`) whose processing was delayed. score: due time (epoch ms). */
  pendingComments: (sub: string) => `${KEY_PREFIX}:q:pending:${sub}`,

  /** ZSET of JSON-encoded DM commands routed to `<sub>`'s installation. score: enqueue time. */
  commandQueue: (sub: string) => `${KEY_PREFIX}:q:cmd:${sub}`,

  /**
   * ZSET of usernames whose flair "refresh everyone's flair" (mod menu) recalculates
   * on `<sub>`: flair only, a batch per scheduler run, after all other work. score:
   * enqueue time.
   */
  bulkFlairQueue: (sub: string) => `${KEY_PREFIX}:q:flair-all:${sub}`,

  /** ZSET of JSON announcements from the hub for `<sub>`'s installation to post to its modmail. */
  announcementQueue: (sub: string) => `${KEY_PREFIX}:q:announce:${sub}`,

  /** HASH of failed-attempt counters for a queue. field: member, value: attempts. */
  queueAttempts: (queueKey: string) => `${queueKey}:attempts`,

  /** STRING status of an invocation comment: tracked | rejected | confirmed. Expires. */
  invocation: (commentId: string) => `${KEY_PREFIX}:inv:${commentId}`,

  /** HASH of tracked (open) invocations on a post. field: invocation comment ID, value: tagged partner. */
  postInvocations: (postId: string) => `${KEY_PREFIX}:postinv:${postId}`,

  /** STRING marker for a DM that has already been handled. Expires. */
  processedMessage: (messageId: string) => `${KEY_PREFIX}:msg:${messageId}`,

  /** STRING lock token. Always written with an expiration. */
  lock: (name: string) => `${KEY_PREFIX}:lock:${name}`,

  /** STRING JSON array of lowercase moderator names. Expires. */
  modList: (sub: string) => `${KEY_PREFIX}:mods:${sub}`,

  /** STRING JSON array of the subreddit's user flair template IDs. Expires. */
  flairTemplates: (sub: string) => `${KEY_PREFIX}:flairtemplates:${sub}`,

  /** STRING marker: the subreddit's mods were messaged about a flair problem. Expires after a day. */
  flairProblemNotice: (sub: string) => `${KEY_PREFIX}:flairproblem:${sub}`,

  /** STRING marker: the super admins were told about this installation. Expires after an hour. */
  installNotice: (sub: string) => `${KEY_PREFIX}:installnotice:${sub}`,

  /** STRING account creation time (epoch ms). Never changes, so never expires. */
  userCreated: (user: string) => `${KEY_PREFIX}:usercreated:${user}`,

  /** STRING marker so a message_thresholds DM is only sent once per user, subreddit and count. */
  thresholdMessage: (sub: string, user: string, count: number) =>
    `${KEY_PREFIX}:thresholdmsg:${sub}:${user}:${count}`,

  // ------------------------------------------------ Discord (src/server/discord/)

  /**
   * HASH of the Discord servers linked to subreddits, edited by hub moderators (and
   * seeded by the legacy import). field: `<sub>`, value: JSON DiscordServer, which
   * holds no bot token (the token is in the discordBotToken app setting).
   */
  discordServers: () => `${KEY_PREFIX}:discord:servers`,

  /** ZSET of Discord role updates for the hub to make. member: `<sub>|<discordUserId>`, score: not-before ms. */
  discordRoleQueue: () => `${KEY_PREFIX}:q:discord-roles`,

  /** HASH of pending Discord <-> Reddit pairing requests. field: `<discordUserId>`, value: JSON PairingRequest. */
  discordPairingRequests: () => `${KEY_PREFIX}:discord:pairing`,

  /** STRING counter of the pairing requests by `discord:<id>` or for `reddit:<user>` today. Expires. */
  discordPairingCount: (who: string) => `${KEY_PREFIX}:discord:pairing-count:${who}`,

  /**
   * STRING marker for a Discord message the bot has dealt with (`done`), or the
   * outcome of a recorded trade the bot hasn't announced yet. Expires.
   */
  discordHandled: (messageId: string) => `${KEY_PREFIX}:discord:done:${messageId}`,
};
