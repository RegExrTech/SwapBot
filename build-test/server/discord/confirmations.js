"use strict";
/**
 * Trades confirmed on Discord. This replaces the legacy Discord/confirm_transaction.py,
 * which ran every 10 seconds; the hub now reads the channels every minute.
 *
 * In a server's confirmation channel:
 *  1. A user posts a message that tags their trade partner and links the listing
 *     (or gives its message ID) in one of the server's buy/sell/trade channels. One
 *     of the two must have written the listing. The bot replies, asking the partner
 *     to reply.
 *  2. The partner the bot asked replies to the bot's message. The trade is recorded
 *     for both users on the server's subreddit (platform "discord": the post ID is
 *     the listing's channel, the comment ID the listing's message), with the same
 *     duplicate and recent-partner rules as on Reddit. Then their roles and any
 *     linked Reddit account's flair are refreshed.
 *
 * In the feedback channel, tagging a user lists their confirmed trades on the
 * subreddit. Reddit trades are listed without the partner's Reddit username, so a
 * Reddit username only reaches Discord when its owner links the account.
 *
 * Only messages from the last two days are handled (discord/util.ts). A message is
 * handled once the bot has replied to it or marked it; a trade's outcome is saved
 * before the bot announces it, so a failed reply is sent again on the next run.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.findListingReference = findListingReference;
exports.processConfirmationChannel = processConfirmationChannel;
exports.feedbackEmbeds = feedbackEmbeds;
exports.processFeedbackChannel = processFeedbackChannel;
const keys_1 = require("../db/keys");
const flair_1 = require("../core/flair");
const locks_1 = require("../core/locks");
const types_1 = require("../core/types");
const util_1 = require("../core/util");
const roles_1 = require("./roles");
const util_2 = require("./util");
const text = {
    noUsers: 'You did not mention any users in your message. Please try again.',
    noPosts: 'You did not mention any posts in your message. Please try again.',
    notFound: (messageId) => `I could not find ${messageId} in any of the BST channels. Please try again with a correct message ID.`,
    notOp: 'Neither you nor the person you tagged are the OP of the message you referenced.',
    request: (partner, author, url, contact) => `<@${partner}>, if you have **COMPLETED** a transaction with <@${author}> from the following post, please **REPLY TO THIS MESSAGE** indicating as such:\n\n${url}\n\nIf you did NOT complete such a transaction, please DO NOT REPLY to this message${contact}.`,
    notTagged: 'You replied to a message that did not tag you. Please do not do that.',
    notARequest: 'Please only reply to messages that I tag you in. Thank you!',
    duplicate: 'Sorry, but you already got credit for this transaction.',
    recent: 'Sorry, but you confirmed a transaction with this user too recently. Remember that you are only given one confirmation PER TRANSACTION, not per item.',
    recorded: (user1, user2) => `This transaction has been recorded for <@!${user1}> and <@!${user2}>.`,
    noFeedback: (user) => `<@!${user}> has not confirmed any transactions yet.`,
    moreFeedback: (count) => `...and ${count} more`,
};
function isOutcome(value) {
    return value === 'recorded' || value === 'duplicate' || value === 'recent';
}
/** Discord's limits: 1024 characters per field and 25 fields per embed (6000 characters in total). */
const FIELD_LIMIT = 1024;
const MAX_FIELDS = 25;
const EMBED_TEXT_LIMIT = 5000;
/** A feedback answer is at most this many messages. */
const MAX_FEEDBACK_MESSAGES = 3;
function listingUrl(guildId, channelId, messageId) {
    return `https://www.discord.com/channels/${guildId}/${channelId}/${messageId}`;
}
/** The moderator contact text goes right after "please DO NOT REPLY to this message". */
function contactSuffix(contact) {
    return !contact || /^[,.;:]/.test(contact) ? contact : ` ${contact}`;
}
/**
 * The listing a request refers to: the first message link, else the first link to a
 * forum post or thread (whose first message has the thread's ID), else the first
 * bare ID. `ignoredIds` are mentioned users and roles (mentions contain IDs too) and
 * the server's own ID.
 */
function findListingReference(content, ignoredIds) {
    for (const match of content.matchAll(/\/(\d{17,20})\/(\d{17,20})\/(\d{17,20})/g)) {
        const [, , channelId = '', messageId = ''] = match;
        if (!ignoredIds.includes(channelId) && !ignoredIds.includes(messageId)) {
            return { channelId, messageId };
        }
    }
    for (const match of content.matchAll(/channels\/\d{17,20}\/(\d{17,20})(?![/\d])/g)) {
        const threadId = match[1] ?? '';
        if (!ignoredIds.includes(threadId)) {
            return { channelId: threadId, messageId: threadId };
        }
    }
    for (const match of content.matchAll(/\d{17,20}/g)) {
        if (!ignoredIds.includes(match[0])) {
            return { messageId: match[0] };
        }
    }
    return undefined;
}
/** Looks for the listing in the server's buy/sell/trade channels (or a thread in one). */
async function findListing(bot, server, ref) {
    if (ref.channelId) {
        const isBst = server.bstChannels.includes(ref.channelId) ||
            server.bstChannels.includes((await bot.parentChannelId(ref.channelId)) ?? '');
        const listing = isBst ? await bot.getMessage(ref.channelId, ref.messageId) : undefined;
        return listing ? { channelId: ref.channelId, authorId: listing.authorId } : undefined;
    }
    for (const channelId of server.bstChannels) {
        const listing = await bot.getMessage(channelId, ref.messageId);
        if (listing) {
            return { channelId, authorId: listing.authorId };
        }
    }
    return undefined;
}
/** The partner and listing in one of the bot's confirmation requests. */
function parseRequest(description) {
    const partner = /^<@!?(\d+)>/.exec(description)?.[1];
    const url = /https:\/\/\S+/.exec(description)?.[0];
    const listing = url && !url.includes('kofi') ? /\/channels\/\d+\/(\d+)\/(\d+)/.exec(url) : undefined;
    return partner && listing?.[1] && listing[2] ? { partner, channelId: listing[1], messageId: listing[2] } : undefined;
}
/** Step 1: someone tagged their partner and a listing. */
async function handleRequest(s, server, config, bot, botId, message) {
    const reply = async (body) => {
        await (0, util_2.replyWithEmbed)(bot, server.confirmationChannel, message.id, body);
        await (0, util_2.markHandled)(s, message.id);
    };
    const ignored = [botId, message.authorId];
    const partner = (0, util_1.unique)(message.mentions.map((user) => user.id)).find((id) => !ignored.includes(id));
    if (!partner) {
        return reply(text.noUsers);
    }
    // Custom emoji (<:name:id>) and channel mentions (<#id>) contain IDs too.
    const content = message.content.replace(/<a?:\w+:\d+>|<#\d+>/g, '');
    const ref = findListingReference(content, [
        ...message.mentions.map((user) => user.id),
        ...message.mentionRoleIds,
        ...ignored,
        server.guildId,
    ]);
    if (!ref) {
        return reply(text.noPosts);
    }
    const listing = await findListing(bot, server, ref);
    if (!listing) {
        return reply(text.notFound(ref.messageId));
    }
    if (listing.authorId !== message.authorId && listing.authorId !== partner) {
        return reply(text.notOp);
    }
    const url = listingUrl(server.guildId, listing.channelId, ref.messageId);
    return reply(text.request(partner, message.authorId, url, contactSuffix(config?.discordModContactText ?? '')));
}
/**
 * Records the trade once, keeping the outcome in the reply's marker so that it can
 * be announced again if the run stops before the bot's reply goes out. Returns
 * undefined if an earlier run already announced it.
 */
async function recordTrade(s, sub, messageId, users, listing) {
    const pair = [...users].sort().join('|');
    const outcome = await (0, locks_1.withLock)(s.kv, `discordpair:${pair}`, { ttlMs: 30_000, waitMs: 2_000, now: () => s.now() }, async () => {
        const earlier = await s.kv.get(keys_1.keys.discordHandled(messageId));
        if (earlier) {
            return isOutcome(earlier) ? earlier : undefined;
        }
        const statuses = Object.values(await s.db.recordConfirmation({
            sub,
            platform: 'discord',
            author1: users[0],
            author2: users[1],
            postId: listing.channelId,
            commentId: listing.messageId,
            nowSeconds: Math.floor(s.now() / 1000),
            recentWindowSeconds: s.global.recentPartnerWindowSeconds,
        }));
        const result = statuses.some((status) => status.isDuplicate)
            ? 'duplicate'
            : statuses.some((status) => status.isRecent)
                ? 'recent'
                : 'recorded';
        await (0, util_2.markHandled)(s, messageId, result);
        return result;
    });
    if (outcome === locks_1.LOCKED) {
        throw new Error(`Timed out waiting for the confirmation lock for ${pair}`);
    }
    return outcome;
}
/** After a Discord trade: roles on every server that counts it, and linked Reddit accounts' flair. */
async function refreshAfterTrade(s, sub, config, discordUserIds) {
    await (0, roles_1.queueDiscordRoles)(s, await (0, roles_1.discordRoleTargets)(s, sub), discordUserIds);
    const links = await Promise.all(discordUserIds.map((id) => s.db.getAliases('discord', id)));
    const redditUsers = links.map((link) => link.reddit).filter((user) => Boolean(user));
    if (config && redditUsers.length > 0) {
        await (0, flair_1.enqueueFlairFanout)(s, config, redditUsers);
    }
}
/** Step 2: someone replied to the bot's request. `marker` is the reply's handled marker, if any. */
async function handlePartnerReply(s, server, config, bot, message, marker) {
    const reply = async (body) => {
        await (0, util_2.replyWithEmbed)(bot, server.confirmationChannel, message.id, body);
        await (0, util_2.markHandled)(s, message.id);
    };
    // Discord only includes one level of replies, so load the bot's message to find the request.
    const botMessage = await bot.getMessage(server.confirmationChannel, message.replyToId ?? '');
    if (!botMessage) {
        return; // can't be read right now: try again next run
    }
    const request = botMessage.referencedMessage;
    if (!request) {
        return (0, util_2.markHandled)(s, message.id); // the request was deleted
    }
    const asked = parseRequest(botMessage.embedDescription);
    if (!asked) {
        return reply(text.notARequest);
    }
    // Only the partner the bot asked can confirm, even if the request was edited since.
    if (message.authorId !== asked.partner) {
        return reply(text.notTagged);
    }
    const users = [message.authorId, request.authorId];
    const outcome = isOutcome(marker) ? marker : await recordTrade(s, server.sub, message.id, users, asked);
    if (!outcome) {
        return;
    }
    if (outcome === 'recorded') {
        s.log.info(`Recorded a Discord trade on r/${server.sub} between ${users[0]} and ${users[1]}`);
        await (0, util_2.bestEffort)(s.log, `Refreshing roles and flair after a Discord trade on r/${server.sub}`, () => refreshAfterTrade(s, server.sub, config, users));
    }
    return reply(outcome === 'recorded' ? text.recorded(users[1], users[0]) : text[outcome]);
}
/**
 * Answers new messages in a server's confirmation channel until `deadlineMs`.
 * Returns how many were handled.
 */
async function processConfirmationChannel(s, server, config, bot, botId, deadlineMs) {
    const messages = await bot.recentMessages(server.confirmationChannel);
    let handled = 0;
    for (const { message, marker } of await (0, util_2.messagesToHandle)(s, messages, botId)) {
        if (s.now() > deadlineMs) {
            break;
        }
        try {
            if (!message.replyToId) {
                await handleRequest(s, server, config, bot, botId, message);
            }
            else if (message.referencedMessage?.authorId === botId) {
                await handlePartnerReply(s, server, config, bot, message, marker);
            }
            else {
                continue; // a conversation between users
            }
            handled += 1;
        }
        catch (error) {
            s.log.error(`Discord message ${message.id} on r/${server.sub}'s server failed: ${(0, util_1.errorMessage)(error)}`);
        }
    }
    return handled;
}
/** One entry per confirmed trade (and per legacy confirmation), like the legacy feedback list. */
function feedbackItems(server, record) {
    const items = [];
    for (const platform of types_1.PLATFORMS) {
        for (const trade of record[platform]?.transactions ?? []) {
            if (platform === 'reddit') {
                const url = trade.commentId
                    ? `https://www.reddit.com/r/${server.sub}/comments/${trade.postId}/-/${trade.commentId}`
                    : `https://redd.it/${trade.postId}`;
                // No partner name: their Reddit username stays out of Discord unless they link.
                items.push(`[Reddit trade](${url})`);
            }
            else {
                items.push(`[${trade.partner}](${listingUrl(server.guildId, trade.postId, trade.commentId)})`);
            }
        }
    }
    for (const platform of types_1.PLATFORMS) {
        for (let i = 0; i < (record[platform]?.legacyCount ?? 0); i++) {
            items.push('LEGACY TRADE');
        }
    }
    return items;
}
/**
 * Splits the feedback list into embeds within Discord's limits, one message each.
 * Beyond `maxEmbeds` messages, the rest is summed up as "...and N more".
 */
function feedbackEmbeds(title, items, maxEmbeds = MAX_FEEDBACK_MESSAGES) {
    const values = [];
    for (const item of items) {
        const last = values.at(-1);
        if (last && last.value.length + 3 + item.length <= FIELD_LIMIT) {
            last.value += ` | ${item}`;
            last.items += 1;
        }
        else {
            values.push({ value: item, items: 1 });
        }
    }
    const embeds = [];
    for (const { value, items: count } of values) {
        let embed = embeds.at(-1);
        if (!embed || embed.fields.length >= MAX_FIELDS || embed.size + value.length > EMBED_TEXT_LIMIT) {
            embed = { fields: [], size: 0 };
            embeds.push(embed);
        }
        const name = embeds.length === 1 && embed.fields.length === 0 ? 'Detailed Feedback List' : '-';
        embed.fields.push({ name, value, items: count });
        embed.size += value.length;
    }
    const shown = embeds.slice(0, maxEmbeds);
    const last = shown.at(-1);
    if (last && embeds.length > shown.length) {
        if (last.fields.length >= MAX_FIELDS) {
            last.fields.pop();
        }
        const listed = shown.flatMap((embed) => embed.fields).reduce((total, field) => total + field.items, 0);
        last.fields.push({ name: '-', value: text.moreFeedback(items.length - listed), items: 0 });
    }
    return shown.map((embed, index) => ({
        ...(index === 0 ? { title } : {}),
        fields: embed.fields.map(({ name, value }) => ({ name, value })),
    }));
}
/**
 * Answers new messages in a server's feedback channel until `deadlineMs`. Returns
 * how many were answered.
 */
async function processFeedbackChannel(s, server, bot, botId, deadlineMs) {
    const messages = await bot.recentMessages(server.feedbackChannel);
    let answered = 0;
    for (const { message } of await (0, util_2.messagesToHandle)(s, messages, botId)) {
        if (s.now() > deadlineMs) {
            break;
        }
        const user = message.mentions[0];
        if (message.replyToId || !user) {
            continue;
        }
        try {
            const record = (await s.db.getUserSummary([server.sub], user.id, 'discord'))[server.sub];
            const items = record ? feedbackItems(server, record) : [];
            if (items.length === 0) {
                await (0, util_2.replyWithEmbed)(bot, server.feedbackChannel, message.id, text.noFeedback(user.id));
            }
            else {
                const embeds = feedbackEmbeds(`${user.username} has ${items.length} confirmed transactions`, items);
                for (const [index, embed] of embeds.entries()) {
                    await bot.send(server.feedbackChannel, index === 0
                        ? { content: util_2.DISCORD_KOFI_TEXT.replace(/^\n\n---\n/, ''), embed, replyTo: message.id }
                        : { content: 'continued...', embed });
                }
            }
            await (0, util_2.markHandled)(s, message.id);
            answered += 1;
        }
        catch (error) {
            s.log.error(`Feedback request ${message.id} on r/${server.sub}'s server failed: ${(0, util_1.errorMessage)(error)}`);
        }
    }
    return answered;
}
