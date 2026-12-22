"use strict";
/**
 * In-memory fakes of the platform ports, used to exercise the bot end to end
 * without the Devvit runtime: a Redis-like KV, a fake Reddit, Discord servers with
 * SwapBot's bot in them, and a web server for the legacy importer's file.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.silentLogger = exports.FakeDiscord = exports.FakeReddit = exports.MemoryKV = exports.FakeClock = void 0;
exports.createWorld = createWorld;
exports.installation = installation;
const config_1 = require("../core/config");
const registry_1 = require("../core/registry");
const keys_1 = require("../db/keys");
const swapDb_1 = require("../db/swapDb");
const http_1 = require("../devvit/http");
// ------------------------------------------------------------------ clock
class FakeClock {
    ms;
    constructor(ms = Date.UTC(2026, 0, 15, 12, 0, 0)) {
        this.ms = ms;
    }
    now = () => this.ms;
    advance(ms) {
        this.ms += ms;
    }
}
exports.FakeClock = FakeClock;
// --------------------------------------------------------------------- KV
class MemoryKV {
    now;
    strings = new Map();
    hashes = new Map();
    zsets = new Map();
    expirations = new Map();
    constructor(now) {
        this.now = now;
    }
    purge(key) {
        const at = this.expirations.get(key);
        if (at !== undefined && at <= this.now()) {
            this.deleteKey(key);
        }
    }
    deleteKey(key) {
        this.strings.delete(key);
        this.hashes.delete(key);
        this.zsets.delete(key);
        this.expirations.delete(key);
    }
    exists(key) {
        this.purge(key);
        return this.strings.has(key) || this.hashes.has(key) || this.zsets.has(key);
    }
    async get(key) {
        this.purge(key);
        return this.strings.get(key);
    }
    async set(key, value, options) {
        if (options?.nx && this.exists(key)) {
            return null;
        }
        this.strings.set(key, value);
        if (options?.expiration) {
            this.expirations.set(key, options.expiration.getTime());
        }
        else {
            this.expirations.delete(key);
        }
        return 'OK';
    }
    async del(...keys) {
        keys.forEach((key) => this.deleteKey(key));
        return undefined;
    }
    async expire(key, seconds) {
        if (this.exists(key)) {
            this.expirations.set(key, this.now() + seconds * 1000);
        }
        return undefined;
    }
    async incrBy(key, value) {
        this.purge(key);
        const next = Number.parseInt(this.strings.get(key) ?? '0', 10) + value;
        this.strings.set(key, String(next));
        return next;
    }
    async mGet(keys) {
        return Promise.all(keys.map(async (key) => (await this.get(key)) ?? null));
    }
    hash(key, create) {
        this.purge(key);
        let hash = this.hashes.get(key);
        if (!hash && create) {
            hash = new Map();
            this.hashes.set(key, hash);
        }
        return hash;
    }
    async hGet(key, field) {
        return this.hash(key, false)?.get(field);
    }
    async hSet(key, fieldValues) {
        const hash = this.hash(key, true);
        let added = 0;
        for (const [field, value] of Object.entries(fieldValues)) {
            if (!hash.has(field)) {
                added += 1;
            }
            hash.set(field, value);
        }
        return added;
    }
    async hGetAll(key) {
        return Object.fromEntries(this.hash(key, false) ?? []);
    }
    async hDel(key, fields) {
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
    async hKeys(key) {
        return [...(this.hash(key, false)?.keys() ?? [])];
    }
    async hLen(key) {
        return this.hash(key, false)?.size ?? 0;
    }
    zset(key, create) {
        this.purge(key);
        let zset = this.zsets.get(key);
        if (!zset && create) {
            zset = new Map();
            this.zsets.set(key, zset);
        }
        return zset;
    }
    async zAdd(key, ...members) {
        const zset = this.zset(key, true);
        let added = 0;
        for (const { member, score } of members) {
            if (!zset.has(member)) {
                added += 1;
            }
            zset.set(member, score);
        }
        return added;
    }
    async zRange(key, start, stop, options) {
        const sorted = [...(this.zset(key, false) ?? [])]
            .map(([member, score]) => ({ member, score }))
            .sort((a, b) => a.score - b.score || a.member.localeCompare(b.member));
        if (options?.reverse) {
            sorted.reverse();
        }
        let result;
        if (options?.by === 'score') {
            const min = Number(start);
            const max = Number(stop);
            result = sorted.filter((item) => item.score >= min && item.score <= max);
            if (options.limit) {
                result = result.slice(options.limit.offset, options.limit.offset + options.limit.count);
            }
        }
        else {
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
    async zRem(key, members) {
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
    async zScore(key, member) {
        return this.zset(key, false)?.get(member);
    }
    async zCard(key) {
        return this.zset(key, false)?.size ?? 0;
    }
}
exports.MemoryKV = MemoryKV;
class FakeReddit {
    clock;
    appUsername;
    comments = new Map();
    posts = new Map();
    users = new Map();
    moderators = new Map();
    replies = [];
    flairs = new Map();
    wiki = new Map();
    wikiSettings = new Map();
    sentMessages = [];
    modNotifications = [];
    inbox = [];
    /** Subreddit -> its user flair template IDs. */
    userFlairTemplates = new Map();
    /** Makes setUserFlair fail with this error, like Reddit refusing the request. */
    flairError;
    /** Makes setUserFlair change nothing without an error, as Reddit does for some requests. */
    ignoreFlairUpdates = false;
    currentUsername;
    nextId = 1;
    constructor(clock, appUsername = 'swapbot-app') {
        this.clock = clock;
        this.appUsername = appUsername;
    }
    id(prefix) {
        return `${prefix}${(this.nextId++).toString(36).padStart(4, '0')}`;
    }
    addUser(username, ageDays = 400, suspended = false) {
        this.users.set(username.toLowerCase(), {
            createdAtMs: this.clock.now() - ageDays * 24 * 60 * 60 * 1000,
            suspended,
        });
    }
    addPost(input) {
        const post = {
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
    addComment(input) {
        const post = this.posts.get(input.postId);
        const comment = {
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
    repliesTo(parentId) {
        return this.replies.filter((reply) => reply.parentId === parentId).map((reply) => reply.text);
    }
    async getAppUsername() {
        return this.appUsername;
    }
    async getCurrentUsername() {
        return this.currentUsername;
    }
    async getComment(id) {
        const comment = this.comments.get(id);
        return comment ? { ...comment } : undefined;
    }
    async getPost(id) {
        const post = this.posts.get(id);
        return post ? { ...post } : undefined;
    }
    async lookupUser(username) {
        const user = this.users.get(username.toLowerCase());
        // Like Devvit's getUserByUsername(), suspended accounts look like missing ones.
        if (!user || user.suspended) {
            return { status: 'not_found' };
        }
        return { status: 'ok', createdAtMs: user.createdAtMs };
    }
    async reply(parentId, text, options) {
        const parent = this.comments.get(parentId) ?? this.posts.get(parentId);
        const postId = parent && 'postId' in parent ? parent.postId : parentId;
        const reply = this.addComment({ authorName: this.appUsername, parentId, postId, body: text });
        this.replies.push({ id: reply.id, parentId, text, locked: options.lock });
    }
    async setUserFlair(input) {
        if (this.flairError) {
            throw new Error(this.flairError);
        }
        // Like Reddit, a template the subreddit doesn't have is quietly ignored.
        const unknownTemplate = input.flairTemplateId !== undefined &&
            !(this.userFlairTemplates.get(input.subredditName) ?? []).includes(input.flairTemplateId);
        if (this.ignoreFlairUpdates || unknownTemplate) {
            return;
        }
        this.flairs.set(`${input.subredditName}:${input.username}`, input);
    }
    async getUserFlairTemplateIds(subredditName) {
        return [...(this.userFlairTemplates.get(subredditName) ?? [])];
    }
    async getUserFlairText(subredditName, username) {
        return this.flairs.get(`${subredditName}:${username}`)?.text ?? '';
    }
    async getModerators(subredditName) {
        return this.moderators.get(subredditName) ?? [];
    }
    async getWikiPage(subredditName, page) {
        return this.wiki.get(`${subredditName}/${page}`);
    }
    async createWikiPage(subredditName, page, content, settings) {
        this.wiki.set(`${subredditName}/${page}`, content);
        this.wikiSettings.set(`${subredditName}/${page}`, settings);
    }
    async updateWikiPage(subredditName, page, content) {
        this.wiki.set(`${subredditName}/${page}`, content);
    }
    async sendPrivateMessage(input) {
        this.sentMessages.push(input);
    }
    async sendModNotification(input) {
        this.modNotifications.push({ subredditName: input.subredditName, subject: input.subject, body: input.body });
    }
    receiveDm(author, subject, body) {
        const id = this.id('t4_m');
        this.inbox.push({ id, author: author.toLowerCase(), subject, body, read: false });
        return id;
    }
    async getUnreadMessages(limit) {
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
exports.FakeReddit = FakeReddit;
/**
 * Discord servers with SwapBot's bot (`bot`) in them; like the real integration, the
 * same bot is used on every server. Messages are kept per channel, oldest first;
 * like Discord, a message comes back with the message it replies to, one level deep.
 */
class FakeDiscord {
    clock;
    channels = new Map();
    /** Thread channel -> the channel it belongs to. */
    parents = new Map();
    /** Server -> member user IDs. Adding a role to anyone else fails like a 404. */
    members = new Map();
    roles = [];
    sent = [];
    deleted = [];
    usernames = new Map();
    /** Channels whose messages can't be read (the bot lost access, say). */
    brokenChannels = new Set();
    /** How many of the next messages the bot sends fail (Discord being down, say). */
    failSends = 0;
    bot;
    nextId = 1;
    constructor(clock, botUserId = '910000000000000001') {
        this.clock = clock;
        this.bot = new FakeDiscordBot(this, botUserId);
    }
    /** A new snowflake: the current (fake) time since Discord's 2015 epoch, then a counter. */
    newId() {
        return String(((BigInt(this.clock.now()) - 1420070400000n) << 22n) + BigInt(this.nextId++));
    }
    /** A server the bot is in, with its members. */
    addServer(guildId, members = []) {
        this.members.set(guildId, new Set(members));
    }
    /**
     * Posts a message as a user (or, with `notFromUser`, as another bot or a system
     * message). `mentions` are user IDs, `replyTo` a message ID in the same channel.
     */
    post(channelId, input) {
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
    store(channelId, input) {
        const name = (id) => this.usernames.get(id) ?? `user${id.slice(-4)}`;
        const message = {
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
    find(channelId, messageId) {
        return this.channels.get(channelId)?.find((message) => message.id === messageId);
    }
    /** A stored message as the API returns it. Stored messages never hold `referencedMessage`. */
    view(message) {
        const referenced = message.replyToId ? this.find(message.channelId, message.replyToId) : undefined;
        return referenced ? { ...message, referencedMessage: { ...referenced } } : { ...message };
    }
    /** The text of everything the bot posted in a channel (message text or embed description). */
    replies(channelId) {
        return this.sent
            .filter((sent) => sent.channelId === channelId)
            .map((sent) => sent.message.content || sent.message.embed?.description || '');
    }
    /** The bot's replies to one message. */
    repliesTo(channelId, messageId) {
        return this.sent
            .filter((sent) => sent.channelId === channelId && sent.message.replyTo === messageId)
            .map((sent) => sent.message.embed?.description || sent.message.content || '');
    }
}
exports.FakeDiscord = FakeDiscord;
class FakeDiscordBot {
    discord;
    botUserId;
    constructor(discord, botUserId) {
        this.discord = discord;
        this.botUserId = botUserId;
    }
    async userId() {
        return this.botUserId;
    }
    async recentMessages(channelId) {
        if (this.discord.brokenChannels.has(channelId)) {
            throw new Error('Discord GET failed with HTTP 403: Missing Access');
        }
        return (this.discord.channels.get(channelId) ?? []).slice(-100).map((message) => this.discord.view(message));
    }
    async getMessage(channelId, messageId) {
        const message = this.discord.find(channelId, messageId);
        return message ? this.discord.view(message) : undefined;
    }
    async parentChannelId(channelId) {
        return this.discord.parents.get(channelId);
    }
    async send(channelId, message) {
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
    async deleteMessage(channelId, messageId) {
        this.discord.channels.set(channelId, (this.discord.channels.get(channelId) ?? []).filter((message) => message.id !== messageId));
        this.discord.deleted.push(messageId);
    }
    async addRole(guildId, userId, roleId) {
        if (!this.discord.members.get(guildId)?.has(userId)) {
            return false;
        }
        this.discord.roles.push({ guildId, userId, roleId });
        return true;
    }
}
// --------------------------------------------------------------- services
exports.silentLogger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
};
/**
 * A fresh world. Unless `ready` is false, the legacy import is marked complete so the
 * bot processes comments right away.
 */
function createWorld(options = {}) {
    const clock = new FakeClock();
    const kv = new MemoryKV(clock.now);
    if (options.ready ?? true) {
        kv.strings.set(keys_1.keys.importComplete(), JSON.stringify({ at: 'test', by: 'test' }));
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
function fakeFetch(world) {
    const respond = (status, body, contentRange) => ({
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (name) => (name.toLowerCase() === 'content-range' ? (contentRange ?? null) : null) },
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
function installation(world, subredditName, settings = {}) {
    const values = { confirmationDelaySeconds: 0, ...world.globalSettings, ...settings };
    const global = (0, config_1.parseGlobalSettings)(values);
    return {
        reddit: world.reddit,
        kv: world.kv,
        db: new swapDb_1.SwapDb(world.kv),
        registry: new registry_1.Registry(world.kv, [...global.trustedSubreddits, global.hubSubreddit]),
        http: (0, http_1.createHttpPort)(fakeFetch(world)),
        discord: world.discord.bot,
        global,
        currentSub: subredditName.toLowerCase(),
        appUsername: world.reddit.appUsername,
        now: world.clock.now,
        log: exports.silentLogger,
        loadCurrentConfig: async () => (0, config_1.parseSubConfig)(values, { name: subredditName, displayName: subredditName, id: `t5_${subredditName}` }, world.clock.now()),
    };
}
