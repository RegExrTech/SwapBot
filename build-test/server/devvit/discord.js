"use strict";
/**
 * Discord REST API (v10) for the Discord integration (src/server/discord/).
 *
 * SwapBot uses one Discord bot on every Discord server; its token is the secret
 * discordBotToken app setting (see core/config.ts). Needs "discord.com" in
 * permissions.http.domains.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.DiscordApiError = void 0;
exports.createDiscordBot = createDiscordBot;
const util_1 = require("../core/util");
const API = 'https://discord.com/api/v10';
const USER_AGENT = 'DiscordBot (https://www.regexr.tech, 2.0)';
/**
 * A rate-limited request is retried once if Discord asks to wait at most this long;
 * longer waits fail the call, which is retried on a later run. Short, because every
 * run must finish within Devvit's request time limit.
 */
const MAX_RETRY_WAIT_MS = 2_000;
/** Discord's message types for ordinary messages and replies; other types are system messages. */
const DEFAULT_MESSAGE_TYPE = 0;
const REPLY_MESSAGE_TYPE = 19;
/** Discord error code for a member that isn't in the server (a missing role is 10011). */
const UNKNOWN_MEMBER = 10007;
/** Every embed looks like the legacy bot's: RegExrBot author line, colour and timestamp. */
const EMBED_STYLE = {
    author: {
        name: 'RegExrBot',
        url: 'https://www.regexr.tech/',
        icon_url: 'https://cdn.discordapp.com/avatars/333321993036365826/085c4e12517e7e6770bb7ee788706aa6.png?size=256',
    },
    color: 8564590,
};
class DiscordApiError extends Error {
    status;
    code;
    constructor(status, 
    /** Discord's JSON error code, e.g. 10007 Unknown Member. */
    code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
exports.DiscordApiError = DiscordApiError;
function errorCode(body) {
    try {
        const code = JSON.parse(body).code;
        return typeof code === 'number' ? code : undefined;
    }
    catch {
        return undefined;
    }
}
function toMessage(raw, nested = false) {
    const message = {
        id: raw.id,
        channelId: raw.channel_id,
        authorId: raw.author?.id ?? '',
        authorName: raw.author?.username ?? '',
        fromUser: !raw.author?.bot && !raw.webhook_id && (raw.type === DEFAULT_MESSAGE_TYPE || raw.type === REPLY_MESSAGE_TYPE),
        content: raw.content ?? '',
        mentions: (raw.mentions ?? []).map((user) => ({ id: user.id, username: user.username ?? '' })),
        mentionRoleIds: raw.mention_roles ?? [],
        embedDescription: raw.embeds?.[0]?.description ?? '',
    };
    if (raw.type === REPLY_MESSAGE_TYPE && raw.message_reference?.message_id) {
        message.replyToId = raw.message_reference.message_id;
        // Discord includes the replied-to message one level deep only.
        if (raw.referenced_message && !nested) {
            message.referencedMessage = toMessage(raw.referenced_message, true);
        }
    }
    return message;
}
function toEmbed(embed) {
    return {
        ...EMBED_STYLE,
        timestamp: new Date().toISOString(),
        ...(embed.title ? { title: embed.title } : {}),
        ...(embed.description ? { description: embed.description } : {}),
        ...(embed.fields && embed.fields.length > 0 ? { fields: embed.fields } : {}),
    };
}
/** How long a 429 response asks us to wait, from its Retry-After header or JSON body. */
function retryAfterMs(header, body) {
    let seconds = header ? Number(header) : Number.NaN;
    if (!Number.isFinite(seconds)) {
        try {
            seconds = Number(JSON.parse(body).retry_after);
        }
        catch {
            seconds = Number.NaN;
        }
    }
    return Number.isFinite(seconds) ? Math.ceil(seconds * 1000) + 100 : Number.POSITIVE_INFINITY;
}
class RestBot {
    token;
    fetchFn;
    wait;
    botUserId;
    constructor(token, fetchFn, wait) {
        this.token = token;
        this.fetchFn = fetchFn;
        this.wait = wait;
    }
    /** Calls the API and returns its JSON (undefined for empty responses). Throws DiscordApiError. */
    async request(method, path, body) {
        // Called as a plain function: some fetch implementations reject any other `this`.
        const fetchFn = this.fetchFn;
        for (let attempt = 0;; attempt++) {
            const response = await fetchFn(`${API}${path}`, {
                method,
                headers: {
                    Authorization: `Bot ${this.token}`,
                    'User-Agent': USER_AGENT,
                    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
            const text = await response.text();
            if (response.status === 429 && attempt === 0) {
                const waitMs = retryAfterMs(response.headers.get('retry-after'), text);
                if (waitMs <= MAX_RETRY_WAIT_MS) {
                    await this.wait(waitMs);
                    continue;
                }
            }
            if (!response.ok) {
                throw new DiscordApiError(response.status, errorCode(text), `Discord ${method} ${path} failed with HTTP ${response.status}: ${text.slice(0, 200)}`);
            }
            return text ? JSON.parse(text) : undefined;
        }
    }
    /** Runs `call`, turning the given HTTP statuses (e.g. 404 Not Found) into undefined. */
    async unlessMissing(call, statuses) {
        try {
            return await call();
        }
        catch (error) {
            if (error instanceof DiscordApiError && statuses.includes(error.status)) {
                return undefined;
            }
            throw error;
        }
    }
    async userId() {
        if (!this.botUserId) {
            const user = await this.request('GET', '/users/@me');
            if (!user?.id) {
                throw new Error('Discord did not return the bot user');
            }
            this.botUserId = user.id;
        }
        return this.botUserId;
    }
    async recentMessages(channelId) {
        const raw = (await this.request('GET', `/channels/${channelId}/messages?limit=100`)) ?? [];
        return raw.map((message) => toMessage(message)).reverse();
    }
    async getMessage(channelId, messageId) {
        const raw = await this.unlessMissing(() => this.request('GET', `/channels/${channelId}/messages/${messageId}`), [403, 404]);
        return raw ? toMessage(raw) : undefined;
    }
    async parentChannelId(channelId) {
        const channel = await this.unlessMissing(() => this.request('GET', `/channels/${channelId}`), [403, 404]);
        return channel?.parent_id ?? undefined;
    }
    async send(channelId, message) {
        await this.request('POST', `/channels/${channelId}/messages`, {
            ...(message.content ? { content: message.content } : {}),
            ...(message.embed ? { embeds: [toEmbed(message.embed)] } : {}),
            ...(message.replyTo ? { message_reference: { message_id: message.replyTo, fail_if_not_exists: false } } : {}),
        });
    }
    async deleteMessage(channelId, messageId) {
        await this.unlessMissing(() => this.request('DELETE', `/channels/${channelId}/messages/${messageId}`), [404]);
    }
    async addRole(guildId, userId, roleId) {
        try {
            await this.request('PUT', `/guilds/${guildId}/members/${userId}/roles/${roleId}`);
            return true;
        }
        catch (error) {
            // A missing member is expected; a missing role is a setup mistake and is reported.
            if (error instanceof DiscordApiError && error.status === 404 && error.code === UNKNOWN_MEMBER) {
                return false;
            }
            throw error;
        }
    }
}
/** The Discord bot with the given token. */
function createDiscordBot(token, fetchFn = fetch, wait = util_1.sleep) {
    return new RestBot(token, fetchFn, wait);
}
