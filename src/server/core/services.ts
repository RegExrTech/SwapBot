/**
 * Ports (interfaces) between the business logic and the Devvit platform.
 *
 * The core logic only talks to Reddit through `RedditPort` and to Redis through
 * `KV`, using plain data objects. src/server/devvit/ implements these on top of
 * `@devvit/web/server`; tests implement them in memory.
 */

import type { KV } from '../db/kv';
import type { SwapDb } from '../db/swapDb';
import type { Registry } from './registry';
import type { GlobalSettings, SubConfig } from './types';

/** A comment as the business logic needs it. IDs keep their `t1_`/`t3_` prefixes. */
export interface CommentInfo {
  id: string;
  /** `t1_...` for replies, `t3_...` for top-level comments. */
  parentId: string;
  postId: string;
  /** Username without `u/`; '[deleted]' for deleted accounts. */
  authorName: string;
  body: string;
  createdAtMs: number;
  /** Removed by a moderator or AutoModerator. */
  removed: boolean;
  /** Removed as spam (e.g. by Reddit's spam filter). */
  spam: boolean;
  subredditName: string;
}

export interface PostInfo {
  id: string;
  title: string;
  /** Username without `u/`; '[deleted]' when the post was deleted. */
  authorName: string;
  createdAtMs: number;
  /** Removed by a moderator, AutoModerator or Reddit. */
  removed: boolean;
  spam: boolean;
  archived: boolean;
  /** Deleted by its author. */
  deleted: boolean;
  flairText: string;
  subredditName: string;
}

/** `not_found` also covers suspended accounts: Devvit reports both as a missing user. */
export type UserLookup =
  | { status: 'ok'; createdAtMs?: number }
  | { status: 'not_found' }
  | { status: 'error'; error: string };

export interface InboxMessage {
  /** Fullname, e.g. `t4_...` for private messages or `t1_...` for comment replies/mentions. */
  id: string;
  /** Sender username (lowercase); '' for messages sent by a subreddit or by Reddit. */
  author: string;
  /** Always '' on Devvit: its PrivateMessage model does not expose the subject line. */
  subject: string;
  body: string;
  /** True for user-to-user private messages (the only kind the bot acts on). */
  isPrivateMessage: boolean;
  markRead(): Promise<void>;
}

export interface SetFlairInput {
  subredditName: string;
  username: string;
  text: string;
  flairTemplateId?: string;
  cssClass?: string;
}

export interface WikiPageSettings {
  listed: boolean;
  permLevel: 0 | 1 | 2;
}

export interface RedditPort {
  /** Username of the app account (the bot). */
  getAppUsername(): Promise<string>;
  /** Username of the human who triggered a menu action or form, if any. */
  getCurrentUsername(): Promise<string | undefined>;
  getComment(id: string): Promise<CommentInfo | undefined>;
  getPost(id: string): Promise<PostInfo | undefined>;
  lookupUser(username: string): Promise<UserLookup>;
  /** Replies (as the app account) to a post or comment and optionally locks the reply. */
  reply(parentId: string, text: string, options: { lock: boolean }): Promise<void>;
  setUserFlair(input: SetFlairInput): Promise<void>;
  /** IDs of the subreddit's user flair templates. */
  getUserFlairTemplateIds(subredditName: string): Promise<string[]>;
  /** A user's flair text on the subreddit ('' if they have none). */
  getUserFlairText(subredditName: string, username: string): Promise<string>;
  getModerators(subredditName: string): Promise<string[]>;
  /** Wiki page markdown, or undefined if the page does not exist. Throws on other errors. */
  getWikiPage(subredditName: string, page: string): Promise<string | undefined>;
  createWikiPage(
    subredditName: string,
    page: string,
    content: string,
    settings: WikiPageSettings,
  ): Promise<void>;
  updateWikiPage(subredditName: string, page: string, content: string): Promise<void>;
  sendPrivateMessage(input: { to: string; subject: string; text: string }): Promise<void>;
  /** Sends a message to the subreddit's mod team (modmail). */
  sendModNotification(input: {
    subredditName: string;
    subredditId: string;
    subject: string;
    body: string;
  }): Promise<void>;
  /** Unread inbox items of the app account, oldest first, at most `limit`. */
  getUnreadMessages(limit: number): Promise<InboxMessage[]>;
}

export interface Logger {
  info(message: string, ...details: unknown[]): void;
  warn(message: string, ...details: unknown[]): void;
  error(message: string, ...details: unknown[]): void;
}

/** Outbound HTTP (only used by the legacy importer; needs `permissions.http` in devvit.json). */
export interface HttpPort {
  /**
   * Reads bytes `start` to `end` (inclusive, like an HTTP Range header) of the file at
   * `url`. Fewer bytes come back at the end of the file. Also returns the file's size.
   */
  getRange(url: string, start: number, end: number): Promise<{ bytes: Uint8Array; totalBytes: number }>;
}

/** A Discord message, as the Discord integration needs it (see src/server/discord/). */
export interface DiscordMessage {
  id: string;
  channelId: string;
  authorId: string;
  /** The author's Discord username. */
  authorName: string;
  /**
   * True for ordinary messages and replies written by people. False for messages
   * from bots (SwapBot included) and webhooks, and for system messages such as pins.
   */
  fromUser: boolean;
  content: string;
  /** Mentioned users, in order. */
  mentions: Array<{ id: string; username: string }>;
  mentionRoleIds: string[];
  /** For replies: the ID of the message this one replies to. */
  replyToId?: string;
  /**
   * For replies: the message this one replies to, if it still exists. Like Discord,
   * this copy never includes its own `referencedMessage`.
   */
  referencedMessage?: DiscordMessage;
  /** Description of the first embed ('' if none). The bot's replies are embeds. */
  embedDescription: string;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  fields?: Array<{ name: string; value: string }>;
}

/** A message the bot posts: text and/or an embed, optionally as a reply. */
export interface DiscordOutgoingMessage {
  content?: string;
  embed?: DiscordEmbed;
  replyTo?: string;
}

/** SwapBot's Discord bot. The same bot (and token) is used on every Discord server. */
export interface DiscordBot {
  /** The bot's own user ID. */
  userId(): Promise<string>;
  /** The newest messages in a channel (at most 100), oldest first. */
  recentMessages(channelId: string): Promise<DiscordMessage[]>;
  /** One message, or undefined if it doesn't exist (or the bot can't see it). */
  getMessage(channelId: string, messageId: string): Promise<DiscordMessage | undefined>;
  /** The parent of a channel: the channel a thread belongs to, or a channel's category. */
  parentChannelId(channelId: string): Promise<string | undefined>;
  send(channelId: string, message: DiscordOutgoingMessage): Promise<void>;
  deleteMessage(channelId: string, messageId: string): Promise<void>;
  /** Adds a role to a member. Returns false if they aren't a member of the server. */
  addRole(guildId: string, userId: string, roleId: string): Promise<boolean>;
}

/** Everything a request handler needs. Built once per request by src/server/devvit/services.ts. */
export interface Services {
  reddit: RedditPort;
  kv: KV;
  db: SwapDb;
  registry: Registry;
  http: HttpPort;
  /** The Discord bot, or undefined while the discordBotToken app setting is empty. */
  discord: DiscordBot | undefined;
  global: GlobalSettings;
  /** Lowercase name of the subreddit this installation runs on. */
  currentSub: string;
  /** Lowercase username of the app account. */
  appUsername: string;
  /** Epoch milliseconds. Injected so tests can control time. */
  now(): number;
  log: Logger;
  /** The current installation's config, read from its Devvit settings. */
  loadCurrentConfig(): Promise<SubConfig>;
}

export const consoleLogger: Logger = {
  info: (message, ...details) => console.log(`[swapbot] ${message}`, ...details),
  warn: (message, ...details) => console.warn(`[swapbot] ${message}`, ...details),
  error: (message, ...details) => console.error(`[swapbot] ${message}`, ...details),
};
