"use strict";
/**
 * DM polling (the message half of swap.py's main loop).
 *
 * Devvit has no trigger for private messages, so a scheduler task polls the app
 * account's unread inbox. Every installation shares the same app account (and so
 * the same inbox), so a global lock makes sure only one installation polls at a
 * time. Mod commands are routed to the installation of the subreddit they target;
 * feedback lookups only read data and are answered right away.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.pollInbox = pollInbox;
exports.handleInboxMessage = handleInboxMessage;
exports.executeQueuedCommand = executeQueuedCommand;
const constants_1 = require("./constants");
const keys_1 = require("../db/keys");
const pairing_1 = require("../discord/pairing");
const commands_1 = require("./commands");
const locks_1 = require("./locks");
const queues_1 = require("./queues");
const readiness_1 = require("./readiness");
const util_1 = require("./util");
/**
 * Every installation runs poll-inbox each minute, but they all share one inbox.
 * The lock is never released early: it doubles as a rate limit so the inbox is
 * polled about once per interval no matter how many subreddits install the app.
 */
const INBOX_POLL_INTERVAL_MS = 50_000;
/**
 * The inbox also receives a username mention for every invocation and a reply
 * notification for every reply to the bot, across all subreddits. Reading several
 * full pages per poll keeps that traffic from starving mod-command DMs.
 */
const INBOX_PAGE_SIZE = 100;
const INBOX_MAX_PAGES = 5;
/** Handles unread messages until the inbox is empty or `deadlineMs`. Returns how many were handled. */
async function pollInbox(s, deadlineMs) {
    // Lookups and commands need the full database; DMs stay unread until it is imported.
    if (!(await (0, readiness_1.isReady)(s))) {
        return 0;
    }
    if (!(await (0, locks_1.acquireLock)(s.kv, 'inbox', INBOX_POLL_INTERVAL_MS, s.now()))) {
        return 0; // another installation polled recently
    }
    let handled = 0;
    for (let page = 0; page < INBOX_MAX_PAGES && s.now() < deadlineMs; page++) {
        const messages = await s.reddit.getUnreadMessages(INBOX_PAGE_SIZE);
        for (const message of messages) {
            if (s.now() > deadlineMs) {
                break;
            }
            try {
                await handleInboxMessage(s, message);
                handled += 1;
            }
            catch (error) {
                s.log.error(`Failed to handle message ${message.id}: ${(0, util_1.errorMessage)(error)}`);
            }
        }
        if (messages.length < INBOX_PAGE_SIZE) {
            break; // that was the last page
        }
    }
    return handled;
}
async function markRead(s, message) {
    try {
        await message.markRead();
    }
    catch (error) {
        // swap.py blacklisted "stuck" messages; the processed marker below covers that.
        s.log.warn(`Unable to mark message ${message.id} as read: ${(0, util_1.errorMessage)(error)}`);
    }
}
/**
 * Reddit sends some subreddit notices "from u/<moderator> via r/<sub>", for example
 * the moderator invitation the app account gets when a subreddit installs the app.
 * Devvit reports that moderator as the author, so these look like DMs. swap.py
 * special-cased the invitation too.
 */
const MODERATOR_INVITE_PATTERN = /invited to become a moderator/i;
async function handleInboxMessage(s, message) {
    // Username mentions and comment replies are handled by the comment trigger;
    // messages from subreddits need no action on Devvit.
    if (!message.isPrivateMessage || !message.author || message.author === s.appUsername) {
        await markRead(s, message);
        return;
    }
    // At most once: claim the message before acting so a crash can never run a command twice.
    const claimed = await (0, locks_1.setOnce)(s.kv, keys_1.keys.processedMessage(message.id), s.now(), constants_1.PROCESSED_MESSAGE_TTL_SECONDS);
    await markRead(s, message);
    if (!claimed) {
        return;
    }
    if (MODERATOR_INVITE_PATTERN.test(message.body)) {
        s.log.info(`Ignored moderator invitation ${message.id} sent by u/${message.author}`);
        return;
    }
    // "unlink discord" (discord/pairing.ts).
    if (!(0, commands_1.commandKind)(message.body) && (await (0, pairing_1.handlePairingDm)(s, message))) {
        return;
    }
    if ((0, commands_1.commandKind)(message.body)) {
        const target = await (0, commands_1.resolveCommandSubreddit)(s, message.author, message.body);
        if ('error' in target) {
            await (0, commands_1.sendDmReply)(s, message.author, message.subject, target.error);
            return;
        }
        if (!(await s.registry.isActive(target.sub, s.now()))) {
            await (0, commands_1.sendDmReply)(s, message.author, message.subject, `Error: I am not supposed to run on r/${target.sub}. Make sure the app is installed and enabled there.`);
            return;
        }
        await (0, queues_1.enqueueCommand)(s.kv, {
            messageId: message.id,
            author: message.author,
            subject: message.subject,
            body: message.body,
            sub: target.sub,
        }, s.now());
        return;
    }
    await (0, commands_1.sendDmReply)(s, message.author, message.subject, await (0, commands_1.buildFeedbackReply)(s, message.subject, message.body));
}
/**
 * Runs a DM command in the target subreddit's installation and replies by DM.
 * Never throws: commands are not idempotent (e.g. $batch), so they must not be retried.
 */
async function executeQueuedCommand(s, config, member) {
    let command;
    try {
        command = JSON.parse(member);
    }
    catch {
        s.log.error(`Dropping malformed command ${member}`);
        return;
    }
    let reply;
    try {
        reply = await (0, commands_1.runCommand)(s, config, { username: command.author.toLowerCase() }, command.body);
    }
    catch (error) {
        s.log.error(`Command ${command.messageId} failed: ${(0, util_1.errorMessage)(error)}`);
        reply = 'Error: Something went wrong while running your command. Please check the result and contact u/RegExr if you need help.';
    }
    await (0, commands_1.sendDmReply)(s, command.author, command.subject, reply);
}
