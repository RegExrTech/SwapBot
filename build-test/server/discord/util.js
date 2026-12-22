"use strict";
/** Helpers shared by the Discord integration. */
Object.defineProperty(exports, "__esModule", { value: true });
exports.HANDLED = exports.MAX_MESSAGE_AGE_MS = exports.DISCORD_KOFI_TEXT = void 0;
exports.snowflakeTimeMs = snowflakeTimeMs;
exports.repliedToIds = repliedToIds;
exports.messagesToHandle = messagesToHandle;
exports.markHandled = markHandled;
exports.replyWithEmbed = replyWithEmbed;
exports.bestEffort = bestEffort;
const keys_1 = require("../db/keys");
const util_1 = require("../core/util");
/** Appended to the bot's embed replies, like the legacy Discord bot's `kofi_text`. */
exports.DISCORD_KOFI_TEXT = '\n\n---\nBuy the developer a coffee: <https://kofi.regexr.tech>';
/**
 * Only messages from the last two days are handled. Older ones are left alone, so a
 * quiet channel's history (say, messages the legacy bot never answered) is never
 * dug up.
 */
exports.MAX_MESSAGE_AGE_MS = 48 * 60 * 60 * 1000;
/** Handled markers (keys.discordHandled) outlive the two days in which messages are handled. */
const HANDLED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Marker value for a message that needs nothing more. */
exports.HANDLED = 'done';
/** Discord IDs (snowflakes) start with their creation time: milliseconds since 2015. */
const DISCORD_EPOCH_MS = 1420070400000n;
function snowflakeTimeMs(id) {
    try {
        return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS);
    }
    catch {
        return 0;
    }
}
/** IDs of the messages the bot has replied to. Those are already handled. */
function repliedToIds(messages, botId) {
    const ids = new Set();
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
async function messagesToHandle(s, messages, botId) {
    const replied = repliedToIds(messages, botId);
    const candidates = messages.filter((message) => message.fromUser && !replied.has(message.id) && s.now() - snowflakeTimeMs(message.id) <= exports.MAX_MESSAGE_AGE_MS);
    if (candidates.length === 0) {
        return [];
    }
    const markers = await s.kv.mGet(candidates.map((message) => keys_1.keys.discordHandled(message.id)));
    return candidates
        .map((message, index) => ({ message, marker: markers[index] ?? undefined }))
        .filter((candidate) => candidate.marker !== exports.HANDLED);
}
/** Marks a message as handled (or records where its handling got to). */
async function markHandled(s, messageId, value = exports.HANDLED) {
    await s.kv.set(keys_1.keys.discordHandled(messageId), value, { expiration: new Date(s.now() + HANDLED_TTL_MS) });
}
/** Replies like the legacy bot: the text in an embed, followed by the Ko-fi line. */
async function replyWithEmbed(bot, channelId, replyTo, text) {
    await bot.send(channelId, { embed: { description: `${text}${exports.DISCORD_KOFI_TEXT}` }, replyTo });
}
/** Runs something that is nice to have; failures are only logged. */
async function bestEffort(log, what, call) {
    try {
        await call();
    }
    catch (error) {
        log.warn(`${what} failed: ${(0, util_1.errorMessage)(error)}`);
    }
}
