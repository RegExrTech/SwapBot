/**
 * In-memory fakes of the platform ports, used to exercise the bot end to end
 * without the Devvit runtime: a Redis-like KV, a fake Reddit, Discord servers with
 * SwapBot's bot in them, and a web server for the legacy importer's file.
 */

import { parseGlobalSettings, parseSubConfig } from '../core/config';
import type { SettingsValues } from '../core/config';
import { Registry } from '../core/registry';
import type {
  CommentInfo,
  DiscordBot,
  DiscordMessage,
  DiscordOutgoingMessage,
  InboxMessage,
  Logger,
  PostInfo,
  RedditPort,
  Services,
  SetFlairInput,
  UserLookup,
  WikiPageSettings,
} from '../core/services';
import type { KV, KVRangeOptions, KVSetOptions, KVSortedSetMember } from '../db/kv';
import { keys } from '../db/keys';
import { SwapDb } from '../db/swapDb';
import { createHttpPort } from '../devvit/http';
import type { Fetch } from '../devvit/http';

// ------------------------------------------------------------------ clock

export class FakeClock {
  constructor(public ms: number = Date.UTC(2026, 0, 15, 12, 0, 0)) {}
  now = (): number => this.ms;
  advance(ms: number): void {
    this.ms += ms;
  }
}

// --------------------------------------------------------------------- KV

export class MemoryKV implements KV {
  readonly strings = new Map<string, string>();
  readonly hashes = new Map<string, Map<string, string>>();
  readonly zsets = new Map<string, Map<string, number>>();
  private readonly expirations = new Map<string, number>();

  constructor(private readonly now: () => number) {}

  private purge(key: string): void {
    const at = this.expirations.get(key);
    if (at !== undefined && at <= this.now()) {
      this.deleteKey(key);
    }
  }

  private deleteKey(key: string): void {
    this.strings.delete(key);
    this.hashes.delete(key);
    this.zsets.delete(key);
    this.expirations.delete(key);
  }

  private exists(key: string): boolean {
    this.purge(key);
    return this.strings.has(key) || this.hashes.has(key) || this.zsets.has(key);
  }

  async get(key: string): Promise<string | undefined> {
    this.purge(key);
    return this.strings.get(key);
  }

  async set(key: string, value: string, options?: KVSetOptions): Promise<unknown> {
    if (options?.nx && this.exists(key)) {
      return null;
    }
    this.strings.set(key, value);
    if (options?.expiration) {
      this.expirations.set(key, options.expiration.getTime());
    } else {
      this.expirations.delete(key);
    }
    return 'OK';
  }

  async del(...keys: string[]): Promise<unknown> {
    keys.forEach((key) => this.deleteKey(key));
    return undefined;
  }

  async expire(key: string, seconds: number): Promise<unknown> {
    if (this.exists(key)) {
      this.expirations.set(key, this.now() + seconds * 1000);
    }
    return undefined;
  }

  async incrBy(key: string, value: number): Promise<number> {
    this.purge(key);
    const next = Number.parseInt(this.strings.get(key) ?? '0', 10) + value;
    this.strings.set(key, String(next));
    return next;
  }

  async mGet(keys: string[]): Promise<Array<string | null>> {
    return Promise.all(keys.map(async (key) => (await this.get(key)) ?? null));
  }

  private hash(key: string, create: boolean): Map<string, string> | undefined {
    this.purge(key);
    let hash = this.hashes.get(key);
    if (!hash && create) {
      hash = new Map();
      this.hashes.set(key, hash);
    }
    return hash;
  }

  async hGet(key: string, field: string): Promise<string | undefined> {
    return this.hash(key, false)?.get(field);
  }

  async hSet(key: string, fieldValues: Record<string, string>): Promise<number> {
    const hash = this.hash(key, true) as Map<string, string>;
    let added = 0;
    for (const [field, value] of Object.entries(fieldValues)) {
      if (!hash.has(field)) {
        added += 1;
      }
      hash.set(field, value);
    }
    return added;
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    return Object.fromEntries(this.hash(key, false) ?? []);
  }

  async hDel(key: string, fields: string[]): Promise<number> {
    const hash = this.hash(key, false);
    if (!hash) {
      return 0;
    }
    let removed = 0;
    for (const field of fields) {
      if (hash.delete(field)) {
        removed += 1;
      }
    }
    if (hash.size === 0) {
      this.deleteKey(key);
    }
    return removed;
  }

  async hKeys(key: string): Promise<string[]> {
    return [...(this.hash(key, false)?.keys() ?? [])];
  }

  async hLen(key: string): Promise<number> {
    return this.hash(key, false)?.size ?? 0;
  }

  private zset(key: string, create: boolean): Map<string, number> | undefined {
    this.purge(key);
    let zset = this.zsets.get(key);
    if (!zset && create) {
      zset = new Map();
      this.zsets.set(key, zset);
    }
    return zset;
  }

  async zAdd(key: string, ...members: KVSortedSetMember[]): Promise<number> {
    const zset = this.zset(key, true) as Map<string, number>;
    let added = 0;
    for (const { member, score } of members) {
      if (!zset.has(member)) {
        added += 1;
      }
      zset.set(member, score);
    }
    return added;
  }

  async zRange(
    key: string,
    start: number | string,
    stop: number | string,
    options?: KVRangeOptions,
  ): Promise<KVSortedSetMember[]> {
    const sorted = [...(this.zset(key, false) ?? [])]
      .map(([member, score]) => ({ member, score }))
      .sort((a, b) => a.score - b.score || a.member.localeCompare(b.member));
    if (options?.reverse) {
      sorted.reverse();
    }
    let result: KVSortedSetMember[];
    if (options?.by === 'score') {
      const min = Number(start);
      const max = Number(stop);
      result = sorted.filter((item) => item.score >= min && item.score <= max);
      if (options.limit) {
        result = result.slice(options.limit.offset, options.limit.offset + options.limit.count);
      }
    } else {
      const length = sorted.length;
      let from = Number(start);
      let to = Number(stop);
      if (from < 0) {
        from = Math.max(0, length + from);
      }
      if (to < 0) {
        to = length + to;
      }
      result = sorted.slice(from, to + 1);
    }
    return result;
  }

  async zRem(key: string, members: string[]): Promise<number> {
    const zset = this.zset(key, false);
    if (!zset) {
      return 0;
    }
    let removed = 0;
    for (const member of members) {
      if (zset.delete(member)) {
        removed += 1;
      }
    }
    if (zset.size === 0) {
      this.deleteKey(key);
    }
    return removed;
  }

  async zScore(key: string, member: string): Promise<number | undefined> {
    return this.zset(key, false)?.get(member);
  }

  async zCard(key: string): Promise<number> {
    return this.zset(key, false)?.size ?? 0;
  }
}

// ----------------------------------------------------------------- Reddit

export interface FakeUser {
  createdAtMs: number;
  suspended?: boolean;
}

export interface SentMessage {
  to: string;
  subject: string;
  text: string;
}

export interface ModNotification {
  subredditName: string;
  subject: string;
  body: string;
}

export class FakeReddit implements RedditPort {
  readonly comments = new Map<string, CommentInfo>();
  readonly posts = new Map<string, PostInfo>();
  readonly users = new Map<string, FakeUser>();
  readonly moderators = new Map<string, string[]>();
  readonly replies: Array<{ id: string; parentId: string; text: string; locked: boolean }> = [];
  readonly flairs = new Map<string, SetFlairInput>();
  readonly wiki = new Map<string, string>();
  readonly wikiSettings = new Map<string, WikiPageSettings>();
  readonly sentMessages: SentMessage[] = [];
  readonly modNotifications: ModNotification[] = [];
  readonly inbox: Array<{ id: string; author: string; subject: string; body: string; read: boolean }> = [];
  /** Subreddit -> its user flair template IDs. */
  readonly userFlairTemplates = new Map<string, string[]>();
  /** Makes setUserFlair fail with this error, like Reddit refusing the request. */
  flairError: string | undefined;
  /** Makes setUserFlair change nothing without an error, as Reddit does for some requests. */
  ignoreFlairUpdates = false;
  currentUsername: string | undefined;
  private nextId = 1;

  constructor(
    private readonly clock: FakeClock,
    readonly appUsername = 'swapbot-app',
  ) {}

  private id(prefix: string): string {
    return `${prefix}${(this.nextId++).toString(36).padStart(4, '0')}`;
  }

  addUser(username: string, ageDays = 400, suspended = false): void {
    this.users.set(username.toLowerCase(), {
      createdAtMs: this.clock.now() - ageDays * 24 * 60 * 60 * 1000,
      suspended,
    });
  }

  addPost(input: Partial<PostInfo> & { authorName: string; subredditName: string }): PostInfo {
    const post: PostInfo = {
      id: this.id('t3_p'),
      title: 'Selling some things',
      createdAtMs: this.clock.now(),
      removed: false,
      spam: false,
      archived: false,
      deleted: false,
      flairText: '',
      ...input,
    };
    this.posts.set(post.id, post);
    return post;
  }

  addComment(input: Partial<CommentInfo> & { authorName: string; parentId: string; postId: string; body: string }): CommentInfo {
    const post = this.posts.get(input.postId);
    const comment: CommentInfo = {
      id: this.id('t1_c'),
      createdAtMs: this.clock.now(),
      removed: false,
      spam: false,
      subredditName: post?.subredditName ?? '',
      ...input,
    };
    this.comments.set(comment.id, comment);
    return comment;
  }

  repliesTo(parentId: string): string[] {
    return this.replies.filter((reply) => reply.parentId === parentId).map((reply) => reply.text);
  }

  async getAppUsername(): Promise<string> {
    return this.appUsername;
  }

  async getCurrentUsername(): Promise<string | undefined> {
    return this.currentUsername;
  }

  async getComment(id: string): Promise<CommentInfo | undefined> {
    const comment = this.comments.get(id);
    return comment ? { ...comment } : undefined;
  }

  async getPost(id: string): Promise<PostInfo | undefined> {
    const post = this.posts.get(id);
    return post ? { ...post } : undefined;
  }

  async lookupUser(username: string): Promise<UserLookup> {
    const user = this.users.get(username.toLowerCase());
    // Like Devvit's getUserByUsername(), suspended accounts look like missing ones.
    if (!user || user.suspended) {
      return { status: 'not_found' };
    }
    return { status: 'ok', createdAtMs: user.createdAtMs };
  }

  async reply(parentId: string, text: string, options: { lock: boolean }): Promise<void> {
    const parent = this.comments.get(parentId) ?? this.posts.get(parentId);
    const postId = parent && 'postId' in parent ? parent.postId : parentId;
    const reply = this.addComment({ authorName: this.appUsername, parentId, postId, body: text });
    this.replies.push({ id: reply.id, parentId, text, locked: options.lock });
  }

  async setUserFlair(input: SetFlairInput): Promise<void> {
    if (this.flairError) {
      throw new Error(this.flairError);
    }
    // Like Reddit, a template the subreddit doesn't have is quietly ignored.
    const unknownTemplate =
      input.flairTemplateId !== undefined &&
      !(this.userFlairTemplates.get(input.subredditName) ?? []).includes(input.flairTemplateId);
    if (this.ignoreFlairUpdates || unknownTemplate) {
      return;
    }
    this.flairs.set(`${input.subredditName}:${input.username}`, input);
  }

  async getUserFlairTemplateIds(subredditName: string): Promise<string[]> {
    return [...(this.userFlairTemplates.get(subredditName) ?? [])];
  }

  async getUserFlairText(subredditName: string, username: string): Promise<string> {
    return this.flairs.get(`${subredditName}:${username}`)?.text ?? '';
  }

  async getModerators(subredditName: string): Promise<string[]> {
    return this.moderators.get(subredditName) ?? [];
  }

  async getWikiPage(subredditName: string, page: string): Promise<string | undefined> {
    return this.wiki.get(`${subredditName}/${page}`);
  }

  async createWikiPage(subredditName: string, page: string, content: string, settings: WikiPageSettings): Promise<void> {
    this.wiki.set(`${subredditName}/${page}`, content);
    this.wikiSettings.set(`${subredditName}/${page}`, settings);
  }

  async updateWikiPage(subredditName: string, page: string, content: string): Promise<void> {
    this.wiki.set(`${subredditName}/${page}`, content);
  }

  async sendPrivateMessage(input: SentMessage): Promise<void> {
    this.sentMessages.push(input);
  }

  async sendModNotification(input: { subredditName: string; subredditId: string; subject: string; body: string }): Promise<void> {
    this.modNotifications.push({ subredditName: input.subredditName, subject: input.subject, body: input.body });
  }

  receiveDm(author: string, subject: string, body: string): string {
    const id = this.id('t4_m');
    this.inbox.push({ id, author: author.toLowerCase(), subject, body, read: false });
    return id;
  }

  async getUnreadMessages(limit: number): Promise<InboxMessage[]> {
    return this.inbox
      .filter((message) => !message.read)
      .slice(0, limit)
      .map((message) => ({
        id: message.id,
        author: message.author,
        // Devvit's PrivateMessage has no subject.
        subject: '',
        body: message.body,
        isPrivateMessage: message.id.startsWith('t4_'),
        markRead: async () => {
          message.read = true;
        },
      }));
  }
}

// --------------------------------------------------------------- Discord

/** What the bot posted, and the ID the message got. */
export interface FakeDiscordSent {
  channelId: string;
  message: DiscordOutgoingMessage;
  id: string;
}

/**
 * Discord servers with SwapBot's bot (`bot`) in them; like the real integration, the
 * same bot is used on every server. Messages are kept per channel, oldest first;
 * like Discord, a message comes back with the message it replies to, one level deep.
 */
export class FakeDiscord {
  readonly channels = new Map<string, DiscordMessage[]>();
  /** Thread channel -> the channel it belongs to. */
  readonly parents = new Map<string, string>();
  /** Server -> member user IDs. Adding a role to anyone else fails like a 404. */
  readonly members = new Map<string, Set<string>>();
  readonly roles: Array<{ guildId: string; userId: string; roleId: string }> = [];
  readonly sent: FakeDiscordSent[] = [];
  readonly deleted: string[] = [];
  readonly usernames = new Map<string, string>();
  /** Channels whose messages can't be read (the bot lost access, say). */
  readonly brokenChannels = new Set<string>();
  /** How many of the next messages the bot sends fail (Discord being down, say). */
  failSends = 0;
  readonly bot: DiscordBot;
  private nextId = 1;

  constructor(
    private readonly clock: FakeClock,
    botUserId = '910000000000000001',
  ) {
    this.bot = new FakeDiscordBot(this, botUserId);
  }

  /** A new snowflake: the current (fake) time since Discord's 2015 epoch, then a counter. */
  newId(): string {
    return String(((BigInt(this.clock.now()) - 1_420_070_400_000n) << 22n) + BigInt(this.nextId++));
  }

  /** A server the bot is in, with its members. */
  addServer(guildId: string, members: readonly string[] = []): void {
    this.members.set(guildId, new Set(members));
  }

  /**
   * Posts a message as a user (or, with `notFromUser`, as another bot or a system
   * message). `mentions` are user IDs, `replyTo` a message ID in the same channel.
   */
  post(
    channelId: string,
    input: {
      author: string;
      content: string;
      mentions?: string[];
      mentionRoleIds?: string[];
      replyTo?: string;
      notFromUser?: boolean;
    },
  ): DiscordMessage {
    return this.store(channelId, {
      authorId: input.author,
      fromUser: !input.notFromUser,
      content: input.content,
      mentions: input.mentions ?? [],
      mentionRoleIds: input.mentionRoleIds ?? [],
      replyTo: input.replyTo,
      embedDescription: '',
    });
  }

  store(
    channelId: string,
    input: {
      authorId: string;
      fromUser: boolean;
      content: string;
      mentions: readonly string[];
      mentionRoleIds: readonly string[];
      replyTo: string | undefined;
      embedDescription: string;
    },
  ): DiscordMessage {
    const name = (id: string) => this.usernames.get(id) ?? `user${id.slice(-4)}`;
    const message: DiscordMessage = {
      id: this.newId(),
      channelId,
      authorId: input.authorId,
      authorName: name(input.authorId),
      fromUser: input.fromUser,
      content: input.content,
      mentions: input.mentions.map((id) => ({ id, username: name(id) })),
      mentionRoleIds: [...input.mentionRoleIds],
      embedDescription: input.embedDescription,
      ...(input.replyTo ? { replyToId: input.replyTo } : {}),
    };
    this.channels.set(channelId, [...(this.channels.get(channelId) ?? []), message]);
    return message;
  }

  find(channelId: string, messageId: string): DiscordMessage | undefined {
    return this.channels.get(channelId)?.find((message) => message.id === messageId);
  }

  /** A stored message as the API returns it. Stored messages never hold `referencedMessage`. */
  view(message: DiscordMessage): DiscordMessage {
    const referenced = message.replyToId ? this.find(message.channelId, message.replyToId) : undefined;
    return referenced ? { ...message, referencedMessage: { ...referenced } } : { ...message };
  }

  /** The text of everything the bot posted in a channel (message text or embed description). */
  replies(channelId: string): string[] {
    return this.sent
      .filter((sent) => sent.channelId === channelId)
      .map((sent) => sent.message.content || sent.message.embed?.description || '');
  }

  /** The bot's replies to one message. */
  repliesTo(channelId: string, messageId: string): string[] {
    return this.sent
      .filter((sent) => sent.channelId === channelId && sent.message.replyTo === messageId)
      .map((sent) => sent.message.embed?.description || sent.message.content || '');
  }
}

class FakeDiscordBot implements DiscordBot {
  constructor(
    private readonly discord: FakeDiscord,
    private readonly botUserId: string,
  ) {}

  async userId(): Promise<string> {
    return this.botUserId;
  }

  async recentMessages(channelId: string): Promise<DiscordMessage[]> {
    if (this.discord.brokenChannels.has(channelId)) {
      throw new Error('Discord GET failed with HTTP 403: Missing Access');
    }
    return (this.discord.channels.get(channelId) ?? []).slice(-100).map((message) => this.discord.view(message));
  }

  async getMessage(channelId: string, messageId: string): Promise<DiscordMessage | undefined> {
    const message = this.discord.find(channelId, messageId);
    return message ? this.discord.view(message) : undefined;
  }

  async parentChannelId(channelId: string): Promise<string | undefined> {
    return this.discord.parents.get(channelId);
  }

  async send(channelId: string, message: DiscordOutgoingMessage): Promise<void> {
    if (this.discord.failSends > 0) {
      this.discord.failSends -= 1;
      throw new Error('Discord POST failed with HTTP 503: Service Unavailable');
    }
    const posted = this.discord.store(channelId, {
      authorId: this.botUserId,
      fromUser: false,
      content: message.content ?? '',
      mentions: [],
      mentionRoleIds: [],
      replyTo: message.replyTo,
      embedDescription: message.embed?.description ?? '',
    });
    this.discord.sent.push({ channelId, message, id: posted.id });
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    this.discord.channels.set(
      channelId,
      (this.discord.channels.get(channelId) ?? []).filter((message) => message.id !== messageId),
    );
    this.discord.deleted.push(messageId);
  }

  async addRole(guildId: string, userId: string, roleId: string): Promise<boolean> {
    if (!this.discord.members.get(guildId)?.has(userId)) {
      return false;
    }
    this.discord.roles.push({ guildId, userId, roleId });
    return true;
  }
}

// --------------------------------------------------------------- services

export const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export interface World {
  clock: FakeClock;
  kv: MemoryKV;
  reddit: FakeReddit;
  globalSettings: SettingsValues;
  /** url -> body served by the fake web server (the legacy importer's file). */
  files: Map<string, string>;
  /** Makes the fake web server ignore Range headers and send whole files, like some do. */
  ignoreRanges: boolean;
  discord: FakeDiscord;
}

/**
 * A fresh world. Unless `ready` is false, the legacy import is marked complete so the
 * bot processes comments right away.
 */
export function createWorld(options: { ready?: boolean } = {}): World {
  const clock = new FakeClock();
  const kv = new MemoryKV(clock.now);
  if (options.ready ?? true) {
    kv.strings.set(keys.importComplete(), JSON.stringify({ at: 'test', by: 'test' }));
  }
  return {
    clock,
    kv,
    reddit: new FakeReddit(clock),
    globalSettings: {},
    files: new Map(),
    ignoreRanges: false,
    discord: new FakeDiscord(clock),
  };
}

/** A web server for `world.files` that answers Range requests like most servers do. */
function fakeFetch(world: World): Fetch {
  const respond = (status: number, body: Uint8Array, contentRange?: string) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-range' ? (contentRange ?? null) : null) },
    arrayBuffer: async () => {
      const copy = new ArrayBuffer(body.length);
      new Uint8Array(copy).set(body);
      return copy;
    },
  });
  return async (url, init) => {
    const text = world.files.get(url);
    if (text === undefined) {
      return respond(404, new Uint8Array(0));
    }
    const file = new TextEncoder().encode(text);
    const range = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range ?? '');
    if (!range || world.ignoreRanges) {
      return respond(200, file);
    }
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]), file.length - 1);
    if (start >= file.length) {
      return respond(416, new Uint8Array(0), `bytes */${file.length}`);
    }
    return respond(206, file.subarray(start, end + 1), `bytes ${start}-${end}/${file.length}`);
  };
}

/** Services for one installation (subreddit) of the app in `world`. */
export function installation(world: World, subredditName: string, settings: SettingsValues = {}): Services {
  const values = { confirmationDelaySeconds: 0, ...world.globalSettings, ...settings };
  const global = parseGlobalSettings(values);
  return {
    reddit: world.reddit,
    kv: world.kv,
    db: new SwapDb(world.kv),
    registry: new Registry(world.kv, [...global.trustedSubreddits, global.hubSubreddit]),
    http: createHttpPort(fakeFetch(world)),
    discord: world.discord.bot,
    global,
    currentSub: subredditName.toLowerCase(),
    appUsername: world.reddit.appUsername,
    now: world.clock.now,
    log: silentLogger,
    loadCurrentConfig: async () =>
      parseSubConfig(values, { name: subredditName, displayName: subredditName, id: `t5_${subredditName}` }, world.clock.now()),
  };
}
