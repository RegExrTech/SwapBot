/**
 * Discord REST API (v10) for the Discord integration (src/server/discord/).
 *
 * SwapBot uses one Discord bot on every Discord server; its token is the secret
 * discordBotToken app setting (see core/config.ts). Needs "discord.com" in
 * permissions.http.domains.
 */

import type { DiscordBot, DiscordEmbed, DiscordMessage, DiscordOutgoingMessage } from '../core/services';
import { sleep } from '../core/util';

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

/** The part of `fetch` used here, so tests can fake Discord. */
export type DiscordFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** The fields of Discord's message object that SwapBot reads. */
interface RawMessage {
  id: string;
  channel_id: string;
  type?: number;
  author?: { id: string; username?: string; bot?: boolean };
  webhook_id?: string;
  content?: string;
  mentions?: Array<{ id: string; username?: string }>;
  mention_roles?: string[];
  message_reference?: { message_id?: string };
  referenced_message?: RawMessage | null;
  embeds?: Array<{ description?: string }>;
}

export class DiscordApiError extends Error {
  constructor(
    readonly status: number,
    /** Discord's JSON error code, e.g. 10007 Unknown Member. */
    readonly code: number | undefined,
    message: string,
  ) {
    super(message);
  }
}

function errorCode(body: string): number | undefined {
  try {
    const code = (JSON.parse(body) as { code?: unknown }).code;
    return typeof code === 'number' ? code : undefined;
  } catch {
    return undefined;
  }
}

function toMessage(raw: RawMessage, nested = false): DiscordMessage {
  const message: DiscordMessage = {
    id: raw.id,
    channelId: raw.channel_id,
    authorId: raw.author?.id ?? '',
    authorName: raw.author?.username ?? '',
    fromUser:
      !raw.author?.bot && !raw.webhook_id && (raw.type === DEFAULT_MESSAGE_TYPE || raw.type === REPLY_MESSAGE_TYPE),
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

function toEmbed(embed: DiscordEmbed): Record<string, unknown> {
  return {
    ...EMBED_STYLE,
    timestamp: new Date().toISOString(),
    ...(embed.title ? { title: embed.title } : {}),
    ...(embed.description ? { description: embed.description } : {}),
    ...(embed.fields && embed.fields.length > 0 ? { fields: embed.fields } : {}),
  };
}

/** How long a 429 response asks us to wait, from its Retry-After header or JSON body. */
function retryAfterMs(header: string | null, body: string): number {
  let seconds = header ? Number(header) : Number.NaN;
  if (!Number.isFinite(seconds)) {
    try {
      seconds = Number((JSON.parse(body) as { retry_after?: unknown }).retry_after);
    } catch {
      seconds = Number.NaN;
    }
  }
  return Number.isFinite(seconds) ? Math.ceil(seconds * 1000) + 100 : Number.POSITIVE_INFINITY;
}

class RestBot implements DiscordBot {
  private botUserId: string | undefined;

  constructor(
    private readonly token: string,
    private readonly fetchFn: DiscordFetch,
    private readonly wait: (ms: number) => Promise<void>,
  ) {}

  /** Calls the API and returns its JSON (undefined for empty responses). Throws DiscordApiError. */
  private async request<T>(method: string, path: string, body?: unknown): Promise<T | undefined> {
    // Called as a plain function: some fetch implementations reject any other `this`.
    const fetchFn = this.fetchFn;
    for (let attempt = 0; ; attempt++) {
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
        throw new DiscordApiError(
          response.status,
          errorCode(text),
          `Discord ${method} ${path} failed with HTTP ${response.status}: ${text.slice(0, 200)}`,
        );
      }
      return text ? (JSON.parse(text) as T) : undefined;
    }
  }

  /** Runs `call`, turning the given HTTP statuses (e.g. 404 Not Found) into undefined. */
  private async unlessMissing<T>(call: () => Promise<T>, statuses: readonly number[]): Promise<T | undefined> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof DiscordApiError && statuses.includes(error.status)) {
        return undefined;
      }
      throw error;
    }
  }

  async userId(): Promise<string> {
    if (!this.botUserId) {
      const user = await this.request<{ id?: string }>('GET', '/users/@me');
      if (!user?.id) {
        throw new Error('Discord did not return the bot user');
      }
      this.botUserId = user.id;
    }
    return this.botUserId;
  }

  async recentMessages(channelId: string): Promise<DiscordMessage[]> {
    const raw = (await this.request<RawMessage[]>('GET', `/channels/${channelId}/messages?limit=100`)) ?? [];
    return raw.map((message) => toMessage(message)).reverse();
  }

  async getMessage(channelId: string, messageId: string): Promise<DiscordMessage | undefined> {
    const raw = await this.unlessMissing(
      () => this.request<RawMessage>('GET', `/channels/${channelId}/messages/${messageId}`),
      [403, 404],
    );
    return raw ? toMessage(raw) : undefined;
  }

  async parentChannelId(channelId: string): Promise<string | undefined> {
    const channel = await this.unlessMissing(
      () => this.request<{ parent_id?: string | null }>('GET', `/channels/${channelId}`),
      [403, 404],
    );
    return channel?.parent_id ?? undefined;
  }

  async send(channelId: string, message: DiscordOutgoingMessage): Promise<void> {
    await this.request('POST', `/channels/${channelId}/messages`, {
      ...(message.content ? { content: message.content } : {}),
      ...(message.embed ? { embeds: [toEmbed(message.embed)] } : {}),
      ...(message.replyTo ? { message_reference: { message_id: message.replyTo, fail_if_not_exists: false } } : {}),
    });
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    await this.unlessMissing(() => this.request('DELETE', `/channels/${channelId}/messages/${messageId}`), [404]);
  }

  async addRole(guildId: string, userId: string, roleId: string): Promise<boolean> {
    try {
      await this.request('PUT', `/guilds/${guildId}/members/${userId}/roles/${roleId}`);
      return true;
    } catch (error) {
      // A missing member is expected; a missing role is a setup mistake and is reported.
      if (error instanceof DiscordApiError && error.status === 404 && error.code === UNKNOWN_MEMBER) {
        return false;
      }
      throw error;
    }
  }
}

/** The Discord bot with the given token. */
export function createDiscordBot(
  token: string,
  fetchFn: DiscordFetch = fetch,
  wait: (ms: number) => Promise<void> = sleep,
): DiscordBot {
  return new RestBot(token, fetchFn, wait);
}
