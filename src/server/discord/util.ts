/** Helpers shared by the Discord integration. */

import { keys } from '../db/keys';
import type { DiscordBot, DiscordMessage, Logger, Services } from '../core/services';
import { errorMessage } from '../core/util';

/** Appended to the bot's embed replies, like the legacy Discord bot's `kofi_text`. */
export const DISCORD_KOFI_TEXT = '\n\n---\nBuy the developer a coffee: <https://kofi.regexr.tech>';

/**
 * Only messages from the last two days are handled. Older ones are left alone, so a
 * quiet channel's history (say, messages the legacy bot never answered) is never
 * dug up.
 */
export const MAX_MESSAGE_AGE_MS = 48 * 60 * 60 * 1000;

/** Handled markers (keys.discordHandled) outlive the two days in which messages are handled. */
const HANDLED_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** Marker value for a message that needs nothing more. */
export const HANDLED = 'done';

/** Discord IDs (snowflakes) start with their creation time: milliseconds since 2015. */
const DISCORD_EPOCH_MS = 1_420_070_400_000n;

export function snowflakeTimeMs(id: string): number {
  try {
    return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS);
  } catch {
    return 0;
  }
}

/** IDs of the messages the bot has replied to. Those are already handled. */
export function repliedToIds(messages: readonly DiscordMessage[], botId: string): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.authorId === botId && message.replyToId) {
      ids.add(message.replyToId);
    }
  }
  return ids;
}

/**
 * The messages people posted in the last two days that the bot hasn't answered or
 * marked as handled, oldest first, with the marker a message may still carry (a
 * trade's outcome waiting to be announced, for example).
 */
export async function messagesToHandle(
  s: Services,
  messages: readonly DiscordMessage[],
  botId: string,
): Promise<Array<{ message: DiscordMessage; marker: string | undefined }>> {
  const replied = repliedToIds(messages, botId);
  const candidates = messages.filter(
    (message) =>
      message.fromUser && !replied.has(message.id) && s.now() - snowflakeTimeMs(message.id) <= MAX_MESSAGE_AGE_MS,
  );
  if (candidates.length === 0) {
    return [];
  }
  const markers = await s.kv.mGet(candidates.map((message) => keys.discordHandled(message.id)));
  return candidates
    .map((message, index) => ({ message, marker: markers[index] ?? undefined }))
    .filter((candidate) => candidate.marker !== HANDLED);
}

/** Marks a message as handled (or records where its handling got to). */
export async function markHandled(s: Services, messageId: string, value = HANDLED): Promise<void> {
  await s.kv.set(keys.discordHandled(messageId), value, { expiration: new Date(s.now() + HANDLED_TTL_MS) });
}

/** Replies like the legacy bot: the text in an embed, followed by the Ko-fi line. */
export async function replyWithEmbed(bot: DiscordBot, channelId: string, replyTo: string, text: string): Promise<void> {
  await bot.send(channelId, { embed: { description: `${text}${DISCORD_KOFI_TEXT}` }, replyTo });
}

/** Runs something that is nice to have; failures are only logged. */
export async function bestEffort(log: Logger, what: string, call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
  } catch (error) {
    log.warn(`${what} failed: ${errorMessage(error)}`);
  }
}
