/**
 * Domain types shared by the SwapBot server.
 *
 * These mirror the data model of the legacy Python bot (swap.py / server.py)
 * so that imported data keeps working unchanged.
 */

/** Platforms that can record transactions. Discord rows come from the Discord integration (src/server/discord/). */
export type Platform = 'reddit' | 'discord';

export const PLATFORMS: readonly Platform[] = ['reddit', 'discord'];

export function isPlatform(value: string): value is Platform {
  return (PLATFORMS as readonly string[]).includes(value);
}

/** A single confirmed transaction from one user's point of view. */
export interface Transaction {
  /** Lowercased partner username (Discord user ID for the discord platform). */
  partner: string;
  /** Bare post ID (no `t3_` prefix). For Discord rows this is the channel ID. */
  postId: string;
  /**
   * Bare comment ID (no `t1_` prefix) of the invocation comment, the top-level
   * comment ID for AutoModerator threads, the message ID for Discord rows, or ''
   * for some imported legacy rows.
   */
  commentId: string;
  /** Unix timestamp in seconds. 0 means "unknown" (imported legacy data). */
  timestamp: number;
  /** Optional import order, used only to keep legacy rows in their original order. */
  order?: number;
}

/** All of one user's confirmations on one subreddit + platform (server.py's per-user record). */
export interface UserSubRecord {
  legacyCount: number;
  transactions: Transaction[];
}

/** sub -> platform -> record. Mirrors server.py's `/get-summary-from-subs/` payload. */
export type UserSummary = Record<string, Partial<Record<Platform, UserSubRecord>>>;

/** Result of recording a confirmation for a single user (server.py's `/check-comment/`). */
export interface ConfirmationStatus {
  isDuplicate: boolean;
  isRecent: boolean;
}

/** A threshold-keyed map such as `{"0": "template-a", "10": "template-b"}`. Keys are integer strings. */
export type ThresholdMap = Record<string, string>;

/**
 * Normalized per-subreddit configuration (the replacement for Config.py).
 *
 * The source of truth is the subreddit's Devvit install settings (see devvit.json).
 * Every installation also publishes a snapshot of its config to global Redis so that
 * other installations can resolve flair sharing (gets_flair_from / gives_flair_to).
 */
export interface SubConfig {
  /** Lowercase subreddit name; used for all keys and comparisons. */
  subredditName: string;
  /** Subreddit name with Reddit's casing, used in user-facing text. */
  subredditDisplayName: string;
  /** `t5_` ID of the subreddit, needed for modmail notifications. Empty for imported legacy configs. */
  subredditId: string;
  /** True when this snapshot was published by a live installation (false for imported legacy configs). */
  installed: boolean;
  /** Mod-controlled kill switch (the legacy `disabled` flag, inverted). */
  enabled: boolean;
  flairWord: string;
  modFlairWord: string;
  displayModCount: boolean;
  confirmationText: string;
  flairThreshold: number;
  postAgeThresholdDays: number;
  flairTemplates: ThresholdMap;
  modFlairTemplate: string;
  titles: ThresholdMap;
  ageTitles: ThresholdMap;
  /** Lowercased words; a post whose title or flair contains one cannot be used for confirmations. */
  titleBlackList: string[];
  /** Lowercased usernames whose flair the bot never touches (they can still confirm). */
  blackList: string[];
  /**
   * Raw gets_flair_from entries. A leading `*` means "every other subreddit except
   * the ones listed after the `*`" (same semantics as Config.get_gets_flair_from).
   */
  getsFlairFrom: string[];
  /** Regex that invocation comments must match (case-insensitive). Empty disables the check. */
  commentValidator: string;
  boosterCheckCountThreshold: number;
  boosterCheckHoursThreshold: number;
  boosterCheckMaxScore: number;
  /** count -> private message sent to a user when they reach exactly that count. */
  messageThresholds: Record<string, string>;
  /**
   * count -> Discord role ID, added in the subreddit's Discord server (see
   * discord/roles.ts). The server itself is set up by hub moderators.
   */
  discordRoles: ThresholdMap;
  /**
   * Legacy `discord_mod_contact_text`: added after "please DO NOT REPLY to this
   * message" when the bot asks a Discord trade partner to confirm.
   */
  discordModContactText: string;
  /** Extra (legacy) bot usernames that should also count as tagging this bot. Lowercased. */
  botAliases: string[];
  /** Seconds to wait before processing a confirmation reply (lets AutoModerator/spam filters act first). */
  confirmationDelaySeconds: number;
  /** Epoch ms when this snapshot was built. */
  updatedAt: number;
}

/** App-wide settings (devvit.json `settings.global`). */
export interface GlobalSettings {
  /** Lowercase name of the hub subreddit that hosts the cross-subreddit overview wiki pages. */
  hubSubreddit: string;
  /** Lowercased usernames that may run commands on any subreddit and skip modmail notifications. */
  superAdmins: string[];
  /** Two confirmations between the same partners within this many seconds are rejected. */
  recentPartnerWindowSeconds: number;
  /** Lowercased bot usernames that are never treated as a trade partner. */
  ignoredBotUsernames: string[];
  /**
   * Subreddits that may use the bot, in addition to the hub and the list kept in Redis
   * (seeded by the importer, edited from the hub's mod menu). Anyone can install the
   * app, so installations are never trusted on their own.
   */
  trustedSubreddits: string[];
}
