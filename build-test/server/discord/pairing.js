"use strict";
/**
 * Linking Discord and Reddit accounts. This replaces the legacy identity confirmer
 * (Discord/pair_discord.py) and its separate Reddit account.
 *
 * 1. A user posts their Reddit username (u/name) in a Discord server's pairing
 *    channel. The hub reads the channel every minute (discord/sync.ts).
 * 2. The app account sends that Reddit account a private message with a code, and
 *    the bot answers in the channel.
 * 3. The user posts the code in the pairing channel within 30 minutes, from the same
 *    Discord account. Only the Reddit account's owner can read the code, so this
 *    proves they hold both accounts. The accounts are linked: their trades count
 *    together from then on, flair and roles are refreshed, the server's verified
 *    role is added, the link is posted in the server's log channel, and the Reddit
 *    account is told how to undo it.
 *
 * Linked users who post again get the verified role again. Posting "remove",
 * "unpair" or "delete" in the pairing channel, or sending "unlink discord" to the
 * app account on Reddit, unlinks the accounts (hub moderators can also unlink them,
 * see unlinkAccounts). Linking is the only way a Reddit username reaches Discord, so
 * it is always its owner's choice (see PRIVACY.md).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.processPairingChannel = processPairingChannel;
exports.expirePairingRequests = expirePairingRequests;
exports.handlePairingDm = handlePairingDm;
exports.unlinkAccounts = unlinkAccounts;
const node_crypto_1 = require("node:crypto");
const keys_1 = require("../db/keys");
const commands_1 = require("../core/commands");
const flair_1 = require("../core/flair");
const text_1 = require("../core/text");
const util_1 = require("../core/util");
const roles_1 = require("./roles");
const servers_1 = require("./servers");
const util_2 = require("./util");
const TIME_LIMIT_MINUTES = 30;
const TIME_LIMIT_MS = TIME_LIMIT_MINUTES * 60 * 1000;
/** A request is cancelled after this many wrong codes. */
const MAX_WRONG_CODES = 3;
/** Daily limits, so nobody can use the bot to flood people with requests. */
const MAX_REQUESTS_PER_DISCORD_USER = 5;
const MAX_REQUESTS_PER_REDDIT_USER = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const REDDIT_USERNAME = /^[a-z0-9_-]{3,20}$/;
const text = {
    noUsername: 'Sorry, I was unable to detect a reddit username in your message. Please send another message, ensuring that the reddit usernames begin with u/. Thanks!',
    notFound: (user) => `Sorry, but u/${user} was not found. Please check your spelling and try again. Suspended Reddit accounts can't be verified.`,
    tryLater: (user) => `Sorry, I couldn't check u/${user} right now. Please try again in a few minutes.`,
    redditAlreadyLinked: (appUsername) => `Sorry, that Reddit account is already linked to a Discord account. Its owner can unlink it by posting "unpair" here from that Discord account, or by sending "unlink discord" to u/${appUsername} on Reddit.`,
    tooManyRequests: 'Sorry, you have asked to link too many accounts today. Please try again tomorrow.',
    redditTooManyRequests: (user) => `Sorry, u/${user} has had too many link requests today. Please try again tomorrow.`,
    sending: (user) => `I sent a code to u/${user} on Reddit. Post that code here within ${TIME_LIMIT_MINUTES} minutes to finish linking your accounts.`,
    sendFailed: (discordUserId, user) => `Sorry, <@${discordUserId}>, I was unable to send a message to u/${user}. Please check your spelling and try again. If you spelled the name correctly, the account may not accept private messages.`,
    waitingForCode: (user) => `You already asked to link u/${user}. Post the code I sent there, or wait ${TIME_LIMIT_MINUTES} minutes to start over.`,
    wrongCode: (user) => `That isn't the code I sent to u/${user}. Please post the 6-digit code from that message.`,
    tooManyWrongCodes: 'That was the third wrong code, so I cancelled the request. Post your Reddit username again to start over.',
    linked: 'Thanks! Your Discord account is now linked to your Reddit account.',
    linkedMeanwhile: 'One of these accounts was linked to another account in the meantime, so nothing was changed.',
    alreadyVerified: "Your account has already been verified so I've added the relevant role to your account. Thanks!",
    unpaired: 'I have unlinked your Reddit account from your Discord account. You are now free to link a different Reddit account.',
    timedOut: (discordUserId) => `<@${discordUserId}>, you have taken too long to complete this process. Please feel free to make a new message and restart the process at any time.`,
    notLinked: "Your Reddit account isn't linked to a Discord account.",
    unlinkedFromReddit: 'Done: your Reddit account is no longer linked to a Discord account. Roles that account already received on Discord are kept.',
};
/** The private message with the code. */
function requestMessage(request) {
    return {
        subject: `Please Confirm Your Identity on the r/${request.sub} discord server`,
        text: [
            `The Discord account ${request.discordName} asked to link itself to your Reddit account on the r/${request.sub} Discord server. Linked accounts share their trades: your Reddit trades will count toward that Discord account's roles and trade lists on every SwapBot Discord server, and the server's moderators will see which Reddit account it is.`,
            `If that was you, post this code in the server's pairing channel within ${TIME_LIMIT_MINUTES} minutes:`,
            `    ${request.code}`,
            "**Never give this code to anyone else**: whoever posts it gets your Reddit trades on Discord. If you didn't ask for this, ignore this message.",
        ].join('\n\n'),
    };
}
/** Tells the Reddit account about a new link, so a link it didn't want can be undone. */
function linkedNotice(request) {
    return {
        subject: 'Your Reddit account is now linked to Discord',
        text: `Your Reddit account was linked to the Discord account ${request.discordName} on the r/${request.sub} Discord server. Your Reddit trades now count toward its roles and trade lists on every SwapBot Discord server, and its Discord trades count on Reddit.\n\nIf this wasn't you, reply to this message with "unlink discord".`,
    };
}
/** A random six-digit code. */
function newCode() {
    return String((0, node_crypto_1.randomBytes)(4).readUInt32BE(0) % 1_000_000).padStart(6, '0');
}
function isExpired(request, nowMs) {
    return nowMs - request.requestedAt > TIME_LIMIT_MS;
}
async function listRequests(s) {
    const raw = await s.kv.hGetAll(keys_1.keys.discordPairingRequests());
    return Object.values(raw).flatMap((value) => {
        try {
            return [JSON.parse(value)];
        }
        catch {
            return [];
        }
    });
}
async function saveRequest(s, request) {
    await s.kv.hSet(keys_1.keys.discordPairingRequests(), { [request.discordUserId]: JSON.stringify(request) });
}
async function deleteRequest(s, discordUserId) {
    await s.kv.hDel(keys_1.keys.discordPairingRequests(), [discordUserId]);
}
/** Counts a request for `who` (e.g. `discord:<id>`); false once its daily limit is used up. */
async function withinDailyLimit(s, who, limit) {
    const key = keys_1.keys.discordPairingCount(who);
    // Created together with its expiration, so the count always resets after a day.
    await s.kv.set(key, '0', { nx: true, expiration: new Date(s.now() + DAY_MS) });
    return (await s.kv.incrBy(key, 1)) <= limit;
}
/**
 * Linking or unlinking changes both accounts' scores: refreshes the Reddit account's
 * flair wherever the Discord account's trades count and, after linking, the Discord
 * account's roles on every server.
 */
async function refreshAfterLinkChange(s, discordUserId, redditUser, linked, pairingSub) {
    const subs = (0, util_1.unique)([...(pairingSub ? [pairingSub] : []), ...(await s.db.getUserSubs('discord', discordUserId))]);
    for (const config of (await s.registry.getConfigs(subs)).values()) {
        await (0, flair_1.enqueueFlairFanout)(s, config, [redditUser]);
    }
    if (linked) {
        const serverSubs = (await (0, servers_1.listDiscordServers)(s.kv)).map((server) => server.sub);
        await (0, roles_1.queueDiscordRoles)(s, serverSubs, [discordUserId]);
    }
}
/** Links the accounts once the right code was posted. Returns the bot's answer. */
async function completePairing(s, server, bot, request) {
    await deleteRequest(s, request.discordUserId);
    const [discordLink, redditLink] = await Promise.all([
        s.db.getAliases('discord', request.discordUserId),
        s.db.getAliases('reddit', request.redditUser),
    ]);
    if (discordLink.reddit || redditLink.discord) {
        return text.linkedMeanwhile;
    }
    await s.db.addPairing('discord', request.discordUserId, 'reddit', request.redditUser);
    s.log.info(`Linked Discord user ${request.discordUserId} and u/${request.redditUser}`);
    await (0, util_2.bestEffort)(s.log, 'Telling the Reddit account about its new link', () => s.reddit.sendPrivateMessage({ to: request.redditUser, ...linkedNotice(request) }));
    await refreshAfterLinkChange(s, request.discordUserId, request.redditUser, true, request.sub);
    if (server.verifiedRoleId) {
        await (0, util_2.bestEffort)(s.log, 'Adding the verified role', () => bot.addRole(server.guildId, request.discordUserId, server.verifiedRoleId));
    }
    if (server.logChannel) {
        await (0, util_2.bestEffort)(s.log, 'Logging the new link', () => bot.send(server.logChannel, { content: `<@${request.discordUserId}> -> ${request.redditUser}` }));
    }
    return text.linked;
}
/** A message from someone with a pending request: it should hold the code. */
async function answerCode(s, server, bot, message, request) {
    const posted = /\b(\d{6})\b/.exec(message.content)?.[1];
    if (!posted) {
        return text.waitingForCode(request.redditUser);
    }
    if (posted === request.code) {
        return completePairing(s, server, bot, request);
    }
    const wrongCodes = (request.wrongCodes ?? 0) + 1;
    if (wrongCodes >= MAX_WRONG_CODES) {
        await deleteRequest(s, request.discordUserId);
        return text.tooManyWrongCodes;
    }
    await saveRequest(s, { ...request, wrongCodes });
    return text.wrongCode(request.redditUser);
}
/** A message from someone without a pending request. */
async function answerMessage(s, server, bot, message) {
    const linked = (await s.db.getAliases('discord', message.authorId)).reddit;
    if (linked) {
        if (/^(remove|unpair|delete)$/i.test(message.content.trim())) {
            await s.db.removePairing('discord', message.authorId, 'reddit', linked);
            await refreshAfterLinkChange(s, message.authorId, linked, false, server.sub);
            s.log.info(`Discord user ${message.authorId} unlinked u/${linked}`);
            return text.unpaired;
        }
        if (server.verifiedRoleId) {
            await (0, util_2.bestEffort)(s.log, 'Adding the verified role', () => bot.addRole(server.guildId, message.authorId, server.verifiedRoleId));
        }
        return text.alreadyVerified;
    }
    const redditUser = (0, text_1.extractUsernames)(message.content)[0];
    if (!redditUser) {
        return text.noUsername;
    }
    if (!REDDIT_USERNAME.test(redditUser)) {
        return text.notFound(redditUser);
    }
    if ((await s.db.getAliases('reddit', redditUser)).discord) {
        return text.redditAlreadyLinked(s.appUsername);
    }
    const lookup = await s.reddit.lookupUser(redditUser);
    if (lookup.status === 'error') {
        s.log.warn(`Could not look up u/${redditUser} for a pairing request: ${lookup.error}`);
        return text.tryLater(redditUser);
    }
    if (lookup.status === 'not_found') {
        return text.notFound(redditUser);
    }
    if (!(await withinDailyLimit(s, `discord:${message.authorId}`, MAX_REQUESTS_PER_DISCORD_USER))) {
        return text.tooManyRequests;
    }
    if (!(await withinDailyLimit(s, `reddit:${redditUser}`, MAX_REQUESTS_PER_REDDIT_USER))) {
        return text.redditTooManyRequests(redditUser);
    }
    const request = {
        discordUserId: message.authorId,
        discordName: message.authorName,
        redditUser,
        code: newCode(),
        wrongCodes: 0,
        sub: server.sub,
        guildId: server.guildId,
        channelId: server.pairingChannel,
        messageId: message.id,
        requestedAt: s.now(),
    };
    try {
        await s.reddit.sendPrivateMessage({ to: redditUser, ...requestMessage(request) });
    }
    catch (error) {
        s.log.warn(`Could not send the pairing message to u/${redditUser}: ${(0, util_1.errorMessage)(error)}`);
        return text.sendFailed(message.authorId, redditUser);
    }
    await saveRequest(s, request);
    s.log.info(`Discord user ${message.authorId} asked to link u/${redditUser}`);
    return text.sending(redditUser);
}
/**
 * Answers new messages in a server's pairing channel until `deadlineMs`. Returns how
 * many were answered.
 */
async function processPairingChannel(s, server, bot, botId, deadlineMs) {
    const messages = await bot.recentMessages(server.pairingChannel);
    let answered = 0;
    for (const { message } of await (0, util_2.messagesToHandle)(s, messages, botId)) {
        if (s.now() > deadlineMs) {
            break;
        }
        try {
            const pending = (await listRequests(s)).find((request) => request.discordUserId === message.authorId && request.guildId === server.guildId && !isExpired(request, s.now()));
            const reply = pending
                ? await answerCode(s, server, bot, message, pending)
                : await answerMessage(s, server, bot, message);
            await bot.send(server.pairingChannel, { content: reply, replyTo: message.id });
            await (0, util_2.markHandled)(s, message.id);
            answered += 1;
        }
        catch (error) {
            s.log.error(`Pairing message ${message.id} on r/${server.sub}'s Discord server failed: ${(0, util_1.errorMessage)(error)}`);
        }
    }
    return answered;
}
/** Ends requests whose code wasn't posted in time and tells the user, like the legacy bot. */
async function expirePairingRequests(s) {
    for (const request of (await listRequests(s)).filter((pending) => isExpired(pending, s.now()))) {
        await deleteRequest(s, request.discordUserId);
        const server = await (0, servers_1.getDiscordServer)(s.kv, request.sub);
        const bot = server?.guildId === request.guildId ? s.discord : undefined;
        if (bot) {
            await (0, util_2.bestEffort)(s.log, 'The pairing timeout reply', () => bot.send(request.channelId, { content: text.timedOut(request.discordUserId), replyTo: request.messageId }));
            await (0, util_2.bestEffort)(s.log, 'Deleting the timed-out pairing message', () => bot.deleteMessage(request.channelId, request.messageId));
        }
    }
}
/**
 * Called for private messages to the app account that aren't $commands
 * (core/inbox.ts): "unlink discord" unlinks the sender's Discord account. Returns
 * true if the message was that request.
 */
async function handlePairingDm(s, message) {
    if (!/^\s*unlink discord\s*$/i.test(message.body)) {
        return false;
    }
    const linked = (await s.db.getAliases('reddit', message.author)).discord;
    if (!linked) {
        await (0, commands_1.sendDmReply)(s, message.author, message.subject, text.notLinked);
        return true;
    }
    await s.db.removePairing('reddit', message.author, 'discord', linked);
    await refreshAfterLinkChange(s, linked, message.author, false);
    s.log.info(`u/${message.author} unlinked Discord user ${linked}`);
    await (0, commands_1.sendDmReply)(s, message.author, message.subject, text.unlinkedFromReddit);
    return true;
}
/** Discord user IDs (snowflakes) are 17-20 digits today; Reddit usernames typed with u/ never match. */
const DISCORD_USER_ID = /^\d{15,22}$/;
/**
 * "SwapBot: unlink a Discord account" on the hub (swap.py's
 * tools/remove_username_pairing.py): unlinks a Reddit account from its Discord
 * account. `account` is a Reddit username or a Discord user ID. Returns the answer
 * for the moderator.
 */
async function unlinkAccounts(s, account, by) {
    const typed = account.trim();
    if (!typed) {
        return 'Please enter a Reddit username or Discord user ID.';
    }
    let redditUser;
    let discordUserId;
    if (DISCORD_USER_ID.test(typed)) {
        discordUserId = typed;
        redditUser = (await s.db.getAliases('discord', discordUserId)).reddit;
        if (!redditUser) {
            return `Discord user ${discordUserId} isn't linked to a Reddit account.`;
        }
    }
    else {
        redditUser = (0, text_1.normalizeUsername)(typed);
        discordUserId = (await s.db.getAliases('reddit', redditUser)).discord;
        if (!discordUserId) {
            return `u/${redditUser} isn't linked to a Discord account.`;
        }
    }
    await s.db.removePairing('reddit', redditUser, 'discord', discordUserId);
    await refreshAfterLinkChange(s, discordUserId, redditUser, false);
    s.log.info(`u/${by} unlinked u/${redditUser} from Discord user ${discordUserId}`);
    return `Unlinked u/${redditUser} from Discord user ${discordUserId}. Roles that account already has on Discord are kept.`;
}
