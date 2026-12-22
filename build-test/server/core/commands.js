"use strict";
/**
 * Moderator commands and feedback lookups.
 *
 * Ports swap.py handle_manual_adjustment ($add), handle_flair_transfer ($transfer),
 * handle_legacy_add ($batch), handle_swap_removal ($remove) and
 * handle_swap_data_request (any other DM). The same handlers back the DM commands
 * (routed to the target subreddit's installation, see core/inbox.ts) and the
 * moderator menu forms (see main.ts). Either way, only the subreddit's SwapBot admins
 * may run them (core/admins.ts). Two mod-menu-only tools live here too:
 * removeUserHistory (tools/remove_user.py) and transferUserEverywhere
 * (tools/copy_user.py with `all`).
 *
 * Because every subreddit now shares one bot account, DMs must identify the
 * subreddit: `$add`/`$remove` use the subreddit in the link, and `$batch`/`$transfer`
 * accept an optional trailing `r/<sub>` (defaulting to the only subreddit the sender
 * is an admin of).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.commandKind = commandKind;
exports.commandTokens = commandTokens;
exports.handleManualAdjustment = handleManualAdjustment;
exports.handleFlairTransfer = handleFlairTransfer;
exports.transferUserEverywhere = transferUserEverywhere;
exports.removeUserHistory = removeUserHistory;
exports.handleLegacyAdd = handleLegacyAdd;
exports.handleSwapRemoval = handleSwapRemoval;
exports.runCommand = runCommand;
exports.resolveCommandSubreddit = resolveCommandSubreddit;
exports.buildFeedbackReply = buildFeedbackReply;
exports.sendDmReply = sendDmReply;
const constants_1 = require("./constants");
const swapDb_1 = require("../db/swapDb");
const admins_1 = require("./admins");
const flair_1 = require("./flair");
const queues_1 = require("./queues");
const text_1 = require("./text");
const util_1 = require("./util");
const validation_1 = require("./validation");
const wiki_1 = require("./wiki");
function commandKind(body) {
    const text = body.trim().toLowerCase();
    if (text.startsWith('$add')) {
        return 'add';
    }
    if (text.startsWith('$transfer')) {
        return 'transfer';
    }
    if (text.startsWith('$batch')) {
        return 'batch';
    }
    if (text.startsWith('$remove')) {
        return 'remove';
    }
    return undefined;
}
/** swap.py: `[x for x in message.body.split(" ") if x]` (also splits on newlines). */
function commandTokens(body) {
    return body.split(/\s+/).filter((token) => token.length > 0);
}
/** Modmail notification for manual changes (skipped for super admins, like swap.py skipped u/RegExr). */
async function notifyMods(s, config, requester, subject, body) {
    if (s.global.superAdmins.includes(requester.username)) {
        return;
    }
    try {
        await s.reddit.sendModNotification({
            subredditName: config.subredditName,
            subredditId: config.subredditId,
            subject,
            body,
        });
    }
    catch (error) {
        s.log.warn(`Unable to send mod mail message to r/${config.subredditDisplayName}: ${(0, util_1.errorMessage)(error)}`);
    }
}
/** update_flair() after a manual change: this subreddit now, sister subreddits via their queues. */
async function refreshUsers(s, config, usernames) {
    const users = (0, util_1.unique)(usernames.map((name) => name.toLowerCase()));
    for (const user of users) {
        await (0, flair_1.applyFlair)(s, config, user, { updateWikiAndNotify: true });
    }
    const sisters = (await s.registry.resolveGivesFlairTo(config.subredditName, s.now())).filter((sub) => sub !== config.subredditName);
    await Promise.all(sisters.map((sub) => (0, queues_1.enqueueFlairRefresh)(s.kv, sub, users, s.now())));
}
async function isRealRedditor(s, username) {
    return (await s.reddit.lookupUser(username)).status === 'ok';
}
// ----------------------------------------------------------------- commands
/** $add u/<requester> u/<unresponsive user> <link>: credits the requester for a trade. */
async function handleManualAdjustment(s, config, requester, body) {
    const errorText = "\n\nPlease send a message in the form of `$add u/<requester> u/<unresponsive_user> <reddit link>` and try again (don't include the `<>` characters).";
    if (!(await (0, admins_1.canRunCommands)(s, requester.username, config.subredditName))) {
        return `Error: ${(0, admins_1.adminOnlyText)(config.subredditDisplayName)}${errorText}`;
    }
    const items = commandTokens(body);
    if (items.length < 4) {
        return `Error: Invalid Format.${errorText}`;
    }
    const user1 = (0, text_1.parseUsernameToken)(items[1] ?? '');
    const user2 = (0, text_1.parseUsernameToken)(items[2] ?? '');
    if (!user1 && !user2) {
        return `Error: No usernames could be found in the message you sent.${errorText}`;
    }
    if (!user1 || !user2) {
        return `Error: Only one username was found.${errorText}`;
    }
    const link = (0, text_1.parseRedditLink)(items[3] ?? '');
    if (!link || !link.commentId) {
        return `Error: Could not find a proper reddit URL in the message. Please ensure the URL looks like this: https://www.reddit.com/r/subreddit/comments/xxxxxxx/.../xxxxxxx${errorText}`;
    }
    const thread = `https://www.reddit.com/r/${config.subredditName}/comments/${link.postId}`;
    let post;
    try {
        post = await s.reddit.getPost((0, text_1.postFullname)(link.postId));
    }
    catch (error) {
        return `Error: ${(0, util_1.errorMessage)(error)}${errorText}`;
    }
    if (!post) {
        return `Error: Could not find the post ${thread}${errorText}`;
    }
    const postSub = post.subredditName.toLowerCase();
    if (postSub !== config.subredditName) {
        return `Error: I am not supposed to run on r/${postSub}${errorText}`;
    }
    if (![user1, user2, constants_1.AUTOMODERATOR].includes(post.authorName.toLowerCase())) {
        return `Error: Neither u/${user1} nor u/${user2} are the author of ${thread}\n\nThe author of that thread is u/${post.authorName}${errorText}`;
    }
    const added = await s.db.addBatch(config.subredditName, 'reddit', {
        [user1]: [
            { postId: link.postId, commentId: link.commentId, partner: user2, timestamp: Math.floor(s.now() / 1000) },
        ],
    });
    if (!added[user1]) {
        return `Error: This transaction was previously recorded for u/${user1}`;
    }
    await notifyMods(s, config, requester, '[Notification] Manual Flair Update', `u/${requester.username} has manually updated flair for u/${user1} because u/${user2} was unresponsive in thread ${thread}`);
    await refreshUsers(s, config, [user1]);
    return 'Success!';
}
/** $transfer u/<old> u/<new>: moves a user's history on this subreddit to a new account. */
async function handleFlairTransfer(s, config, requester, body) {
    const errorText = "\n\nPlease send a message in the form of `$transfer u/<old username> u/<new username>` and try again (don't include the `<>` characters).";
    if (!(await (0, admins_1.canRunCommands)(s, requester.username, config.subredditName))) {
        return `Error: ${(0, admins_1.adminOnlyText)(config.subredditDisplayName)}${errorText}`;
    }
    const items = commandTokens(body);
    if (items.length < 3) {
        return `Error: Invalid Format.${errorText}`;
    }
    const oldUser = (0, text_1.parseUsernameToken)(items[1] ?? '');
    const newUser = (0, text_1.parseUsernameToken)(items[2] ?? '');
    if (!oldUser && !newUser) {
        return `Error: No usernames could be found in the message you sent.${errorText}`;
    }
    if (!oldUser || !newUser) {
        return `Error: Only one username was found.${errorText}`;
    }
    // Copying a user onto themselves and then removing the "old" account would delete everything.
    if (oldUser === newUser) {
        return `Error: The old and new usernames are the same.${errorText}`;
    }
    if (!(await isRealRedditor(s, newUser))) {
        return `u/${newUser} is not a valid reddit username. Please verify the spelling and try again.`;
    }
    const moved = await moveRecord(s, config.subredditName, oldUser, newUser);
    if (!moved) {
        return `u/${oldUser} was not found in the database. Please verify the spelling and try again.`;
    }
    await notifyMods(s, config, requester, '[Notification] Manual Flair Transfer', `u/${requester.username} has manually transferred flair from u/${oldUser} to u/${newUser}.` +
        `\n\n* u/${newUser} status: ${moved.complete ? 'Success' : 'Failed'}` +
        `\n\n* u/${oldUser} status: ${moved.removeStatus}`);
    await refreshUsers(s, config, [newUser, oldUser]);
    if (!moved.complete) {
        return 'Duplicate transactions were found in the database. Was this user already copied over? I copied all non-duplicate transactions and have updated the user flair accordingly. Please reach out to u/RegExr if you require more assistance.';
    }
    return 'Success!';
}
/**
 * Copies `oldUser`'s record on `sub` to `newUser` and deletes the old one. `complete`
 * is false when some transactions were already there (they are skipped). Undefined
 * when `oldUser` has no record on `sub`.
 */
async function moveRecord(s, sub, oldUser, newUser) {
    const record = await s.db.getRecord(sub, 'reddit', oldUser);
    if (!record) {
        return undefined;
    }
    const copy = [
        ...Array.from({ length: record.legacyCount }, () => swapDb_1.LEGACY_TRADE),
        ...record.transactions,
    ];
    const added = await s.db.addBatch(sub, 'reddit', { [newUser]: copy });
    const removeStatus = await s.db.removeUser(sub, 'reddit', oldUser);
    return { complete: Boolean(added[newUser]), removeStatus };
}
/**
 * The transfer form's "every subreddit" option (like swap.py's tools/copy_user.py
 * with `all`), for super admins only: moves `oldName`'s history to `newName` on every
 * subreddit where they have one. Other subreddits' flair is refreshed by their own
 * installations (their flair queues).
 */
async function transferUserEverywhere(s, config, requester, oldName, newName) {
    if (!s.global.superAdmins.includes(requester.username)) {
        return 'Only SwapBot super admins can transfer a history on every subreddit.';
    }
    const oldUser = (0, text_1.normalizeUsername)(oldName);
    const newUser = (0, text_1.normalizeUsername)(newName);
    if (!oldUser || !newUser) {
        return 'Please enter both usernames.';
    }
    if (oldUser === newUser) {
        return 'Error: The old and new usernames are the same.';
    }
    if (!(await isRealRedditor(s, newUser))) {
        return `u/${newUser} is not a valid reddit username. Please verify the spelling and try again.`;
    }
    const subs = (await s.db.getUserSubs('reddit', oldUser)).sort();
    if (subs.length === 0) {
        return `u/${oldUser} was not found in the database. Please verify the spelling and try again.`;
    }
    let complete = true;
    for (const sub of subs) {
        complete = ((await moveRecord(s, sub, oldUser, newUser))?.complete ?? true) && complete;
    }
    await refreshUsers(s, config, [newUser, oldUser]);
    const installed = [...(await s.registry.getConfigs(subs)).values()]
        .filter((other) => other.installed && other.subredditName !== config.subredditName)
        .map((other) => other.subredditName);
    await Promise.all(installed.map((sub) => (0, queues_1.enqueueFlairRefresh)(s.kv, sub, [newUser, oldUser], s.now())));
    s.log.info(`u/${requester.username} transferred u/${oldUser} to u/${newUser} on ${subs.join(', ')}`);
    return (`Moved u/${oldUser}'s history to u/${newUser} on ${(0, text_1.plural)(subs.length, 'subreddit')}: ${(0, text_1.shortSubredditList)(subs)}.` +
        (complete ? '' : ' Some transactions were already there and were skipped.'));
}
/**
 * "SwapBot: remove a user's history" (mod menu, like swap.py's tools/remove_user.py):
 * deletes every confirmation `username` has on this subreddit, for SwapBot admins.
 * Their partners keep their side of each trade.
 */
async function removeUserHistory(s, config, requester, username) {
    if (!(await (0, admins_1.canRunCommands)(s, requester.username, config.subredditName))) {
        return (0, admins_1.adminOnlyText)(config.subredditDisplayName);
    }
    const user = (0, text_1.normalizeUsername)(username);
    if (!user) {
        return 'Please enter a username.';
    }
    const record = await s.db.getRecord(config.subredditName, 'reddit', user);
    if (!record) {
        return `u/${user} has no confirmations on r/${config.subredditDisplayName}.`;
    }
    const count = record.legacyCount + record.transactions.length;
    await s.db.removeUser(config.subredditName, 'reddit', user);
    await notifyMods(s, config, requester, '[Notification] Manual History Removal', `u/${requester.username} has removed all of u/${user}'s confirmations (${count}).`);
    await refreshUsers(s, config, [user]);
    return `Removed all of u/${user}'s confirmations on r/${config.subredditDisplayName} (${count}).`;
}
/** $batch u/<user> <1-10>: adds legacy confirmations. */
async function handleLegacyAdd(s, config, requester, body) {
    const errorText = "\n\nPlease send a message in the form of `$batch u/<username> <number>` where `<number>` is an integer between 1 and 10 and try again (don't include the `<>` characters).";
    if (!(await (0, admins_1.canRunCommands)(s, requester.username, config.subredditName))) {
        return `Error: ${(0, admins_1.adminOnlyText)(config.subredditDisplayName)}${errorText}`;
    }
    const items = commandTokens(body);
    if (items.length < 3) {
        return `Error: Invalid Format.${errorText}`;
    }
    const user = (0, text_1.parseUsernameToken)(items[1] ?? '');
    if (!user) {
        return `Error: No usernames could be found in the message you sent.${errorText}`;
    }
    if (!(await isRealRedditor(s, user))) {
        return `Error: u/${user} is not a real redditor. Verify this by clicking their name and checking if their profile exists.${errorText}`;
    }
    const rawCount = items[2] ?? '';
    if (!/^[+-]?\d+$/.test(rawCount)) {
        return `Error: ${rawCount} is not an integer.${errorText}`;
    }
    const count = Number.parseInt(rawCount, 10);
    if (count <= 0 || count > 10) {
        return `Error: ${rawCount} is an invalid amount.${errorText}`;
    }
    const added = await s.db.addBatch(config.subredditName, 'reddit', {
        [user]: Array.from({ length: count }, () => swapDb_1.LEGACY_TRADE),
    });
    if (!added[user]) {
        return 'Error: Something went wrong. Contact u/RegExr for help.';
    }
    await notifyMods(s, config, requester, '[Notification] Manual Flair Update', `u/${requester.username} has manually updated flair for u/${user} by ${count} ${config.flairWord}`);
    await refreshUsers(s, config, [user]);
    return 'Success!';
}
/**
 * Finds the trade a `$remove` link points at. The link may be to the comment that
 * tagged the bot or to the partner's confirming reply. AutoModerator-thread trades
 * are stored under the thread's top-level comment, which several trades can share,
 * so matches must involve the two users of the linked invocation.
 */
async function findLinkedTransaction(s, config, postId, commentId) {
    const sub = config.subredditName;
    const linked = await s.reddit.getComment((0, text_1.commentFullname)(commentId));
    const parent = linked?.parentId.startsWith('t1_') ? await s.reddit.getComment(linked.parentId) : undefined;
    for (const invocation of [linked, parent]) {
        if (!invocation || !(0, validation_1.tagsBot)(s, config, invocation)) {
            continue;
        }
        const pair = [invocation.authorName.toLowerCase(), (0, validation_1.taggedPartner)(s, config, invocation)];
        if (!pair[1]) {
            continue;
        }
        const ids = (0, util_1.unique)([(0, text_1.bareId)(invocation.id), (0, text_1.bareId)((await (0, validation_1.findTopLevelComment)(s, invocation)).id)]);
        for (const id of ids) {
            const match = (await s.db.findTransactions(sub, postId, id)).find((tx) => pair.includes(tx.author) && pair.includes(tx.partner));
            if (match) {
                return match;
            }
        }
    }
    // The comments may have been deleted or edited since: fall back to what was recorded
    // under the linked comment itself (server.py's lookup), unless that is ambiguous.
    const direct = await s.db.findTransactions(sub, postId, commentId);
    const pairs = new Set(direct.map((tx) => [tx.author, tx.partner].sort().join('|')));
    if (pairs.size > 1) {
        return {
            error: 'Error: Several confirmations were recorded under that comment. Please send the link to the comment that tagged the bot for the trade you want to remove.',
        };
    }
    return direct[0] ?? { error: await s.db.missingTransactionError(sub) };
}
/** $remove <link to the invocation comment>: removes a confirmation from both users. */
async function handleSwapRemoval(s, config, requester, body) {
    const errorText = `\n\nPlease send a message in the form of \`$remove https://www.reddit.com/r/${config.subredditDisplayName}/comments/<post_id>/-/<comment_id>\` by clicking the share button on a comment where the bot was tagged to start the confirmation process and try again.`;
    if (!(await (0, admins_1.canRunCommands)(s, requester.username, config.subredditName))) {
        return `Error: ${(0, admins_1.adminOnlyText)(config.subredditDisplayName)}${errorText}`;
    }
    const items = commandTokens(body);
    if (items.length < 2) {
        return `Error: Invalid Format.${errorText}`;
    }
    const url = items[1] ?? '';
    const link = (0, text_1.parseRedditLink)(url);
    if (!link || !link.commentId) {
        return `Error: Malformed URL.${errorText}`;
    }
    const found = await findLinkedTransaction(s, config, link.postId, link.commentId);
    if ('error' in found) {
        return found.error;
    }
    const { author, partner, postId, commentId, platform } = found;
    try {
        await s.db.removeTransactions(config.subredditName, platform, author, [{ postId, commentId, partner }]);
        await s.db.removeTransactions(config.subredditName, platform, partner, [
            { postId, commentId, partner: author },
        ]);
    }
    catch (error) {
        s.log.error(`Failed to remove swap ${url}: ${(0, util_1.errorMessage)(error)}`);
        return `Failed to remove swap with URL ${url}. Please send this URL to u/RegExr for assistance.`;
    }
    await notifyMods(s, config, requester, '[Notification] Manual Swap Removal', `u/${requester.username} has manually removed a swap from u/${author} and u/${partner} from:\n\n${url}`);
    await refreshUsers(s, config, [author, partner]);
    return `I have successfully removed the confirmation from \n\n${url}\n\nfor u/${author} and u/${partner}`;
}
/** Dispatches a `$command` message body. */
async function runCommand(s, config, requester, body) {
    // Only trusted subreddits may use the bot (see core/registry.ts).
    if (!(await s.registry.isTrusted(config.subredditName))) {
        return `Error: r/${config.subredditDisplayName} is not authorized to use this bot. Please reach out to u/RegExr to get started.`;
    }
    switch (commandKind(body)) {
        case 'add':
            return handleManualAdjustment(s, config, requester, body);
        case 'transfer':
            return handleFlairTransfer(s, config, requester, body);
        case 'batch':
            return handleLegacyAdd(s, config, requester, body);
        case 'remove':
            return handleSwapRemoval(s, config, requester, body);
        default:
            return 'Unknown command.';
    }
}
/**
 * Picks the subreddit a DM command targets: the subreddit in the link, an explicit
 * `r/<sub>` token, or the only subreddit the sender is an admin of.
 */
async function resolveCommandSubreddit(s, author, body) {
    const kind = commandKind(body);
    const items = commandTokens(body);
    if (kind === 'add' || kind === 'remove') {
        const link = (0, text_1.parseRedditLink)(items[kind === 'add' ? 3 : 1] ?? '');
        if (link?.subreddit) {
            return { sub: link.subreddit };
        }
    }
    const explicit = items.map(text_1.parseSubredditToken).find((sub) => Boolean(sub));
    if (explicit) {
        return { sub: explicit };
    }
    const adminOf = await (0, admins_1.dmAdminSubreddits)(s.kv, author);
    if (adminOf.length === 1 && adminOf[0]) {
        return { sub: adminOf[0] };
    }
    return {
        error: 'Error: I could not tell which subreddit this command is for. Please add the subreddit to the end of your message, for example `$batch u/<username> <number> r/<subreddit>`.',
    };
}
// ---------------------------------------------------------- feedback lookups
/**
 * swap.py handle_swap_data_request(): replies to any non-command DM that mentions
 * a username. With `r/<sub>` it returns that subreddit's history; otherwise an
 * overview across every subreddit (the bot is no longer tied to one subreddit).
 */
async function buildFeedbackReply(s, subject, body) {
    const text = `${body} ${subject}`.replace(/[\r\n]/g, ' ');
    const username = (0, text_1.getUsernameFromText)(text, [s.appUsername, ...s.global.ignoredBotUsernames]);
    if (!username) {
        return 'Hi there,\n\nYou did not specify a username to check. Please ensure that you have a user name in the body of the message you just sent me. Please feel free to try again. Thanks!';
    }
    const requestedSub = /(?<![a-z0-9_])r\/([a-z0-9_]+)/i.exec(text)?.[1]?.toLowerCase();
    if (requestedSub) {
        const config = await s.registry.getConfig(requestedSub);
        if (config) {
            return (0, wiki_1.formatSwapCountSummary)(s, config, username, constants_1.DM_CHARACTER_LIMIT);
        }
    }
    const overview = await (0, wiki_1.buildGlobalOverview)(s, username);
    if (overview.lines.length === 0) {
        return `u/${username} has not had any confirmations on any subreddit that uses this bot yet.`;
    }
    const footer = `\n\nFull details: https://www.reddit.com/r/${s.global.hubSubreddit}/wiki/confirmations/${username}`;
    let reply = `u/${username} has ${overview.total} confirmations across the following subreddits:\n\n`;
    for (const line of overview.lines) {
        if ((reply + line + footer + constants_1.KOFI_TEXT).length + 1 > constants_1.DM_CHARACTER_LIMIT) {
            reply += '* And more...\n';
            break;
        }
        reply += `${line}\n`;
    }
    return reply + footer;
}
/** swap.py reply_to_message(): replies to a DM (with the Ko-fi footer). */
async function sendDmReply(s, to, subject, text) {
    const base = subject.trim() || 'SwapBot';
    try {
        await s.reddit.sendPrivateMessage({
            to,
            subject: (0, text_1.truncateSubject)(base.toLowerCase().startsWith('re:') ? base : `re: ${base}`),
            text: `${text}${constants_1.KOFI_TEXT}`,
        });
    }
    catch (error) {
        s.log.warn(`Could not reply to u/${to}: ${(0, util_1.errorMessage)(error)}`);
    }
}
