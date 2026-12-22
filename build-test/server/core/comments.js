"use strict";
/**
 * Comment pipeline: runs for every new comment on the subreddit (Devvit onCommentCreate).
 *
 * This replaces swap.py's polling loop (set_active_comments_and_messages,
 * handle_comment, comment archiving). Instead of tracking a list of comments, every
 * new comment is classified once:
 *
 *  - RESPONSE: its parent tags the bot (or it was written by the tagged partner
 *    further down the thread of an open invocation). If the author is the partner
 *    tagged in that invocation, the trade is confirmed. Replies that also tag the
 *    bot are treated as responses, not as new invocations.
 *  - INVOCATION: it tags the bot. It is validated and the users are told what
 *    happens next (or why it can't be confirmed).
 *  - anything else is ignored.
 *
 * Both are processed after `confirmationDelaySeconds` so AutoModerator and the spam
 * filter have time to remove comments first (swap.py checked for removed comments
 * because it naturally ran 30-120 seconds after they were posted). Until the legacy
 * database has been imported (core/readiness.ts), they wait in the pending queue.
 *
 * Only trusted subreddits (core/registry.ts) can use the bot. Everywhere else, the
 * bot answers with unauthorizedSubredditText() and never tracks the comment.
 *
 * Small Redis records make processing idempotent: the status of each invocation
 * (tracked/rejected/confirmed) and the open invocations of each post.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.handleNewComment = handleNewComment;
exports.processPendingComment = processPendingComment;
exports.reprocessComment = reprocessComment;
exports.replyToComment = replyToComment;
const constants_1 = require("./constants");
const keys_1 = require("../db/keys");
const booster_1 = require("./booster");
const flair_1 = require("./flair");
const locks_1 = require("./locks");
const queues_1 = require("./queues");
const readiness_1 = require("./readiness");
const replies_1 = require("./replies");
const text_1 = require("./text");
const util_1 = require("./util");
const validation_1 = require("./validation");
/** Retry delay for comments whose processing failed or hit a lock. */
const RETRY_DELAY_MS = 60_000;
/** How long a comment waits before it is checked again while the legacy import runs. */
const NOT_READY_RETRY_MS = 60_000;
// ----------------------------------------------------------------- entry points
/** onCommentCreate handler. `ref` comes from the trigger payload. */
async function handleNewComment(s, ref) {
    if (isIgnoredAuthor(s, ref.authorName)) {
        return;
    }
    const config = await s.loadCurrentConfig();
    if (!config.enabled) {
        return;
    }
    try {
        await classifyAndProcess(s, config, ref, { fromQueue: false });
    }
    catch (error) {
        s.log.error(`Failed to process comment ${ref.id}; retrying later: ${(0, util_1.errorMessage)(error)}`);
        await (0, queues_1.enqueuePendingComment)(s.kv, config.subredditName, ref.id, s.now() + RETRY_DELAY_MS);
    }
}
/** Processes a comment from the pending queue (delayed comments and retries). Throws on failure. */
async function processPendingComment(s, config, commentId) {
    const comment = await s.reddit.getComment((0, text_1.commentFullname)(commentId));
    if (!comment || isIgnoredAuthor(s, comment.authorName)) {
        return;
    }
    await classifyAndProcess(s, config, comment, { fromQueue: true });
}
/**
 * "SwapBot: process this comment" and "SwapBot: process comments" (mod menu, like
 * swap.py's tools/add_comment.py): handles a comment the bot missed, for example one
 * posted before the app was installed, as if it had just been posted. It goes through
 * the pending queue, so the usual checks and retries apply; a comment the bot already
 * handled is left alone.
 */
async function reprocessComment(s, config, commentId) {
    if (!config.enabled) {
        return 'disabled';
    }
    const comment = commentId ? await s.reddit.getComment((0, text_1.commentFullname)(commentId)) : undefined;
    if (!comment) {
        return 'missing';
    }
    // Each subreddit's installation handles its own comments (and their flair).
    if (comment.subredditName && comment.subredditName.toLowerCase() !== config.subredditName) {
        return 'other-subreddit';
    }
    if (isIgnoredAuthor(s, comment.authorName)) {
        return 'ignored';
    }
    const plan = await planComment(s, config, comment);
    if (plan.kind === 'ignore') {
        return 'ignored';
    }
    if (!plan.confirms && !plan.invokes) {
        return 'handled';
    }
    await (0, queues_1.enqueuePendingComment)(s.kv, config.subredditName, comment.id, s.now());
    return 'queued';
}
// --------------------------------------------------------------- classification
function isIgnoredAuthor(s, authorName) {
    const author = authorName.toLowerCase();
    return !author || author === '[deleted]' || author === constants_1.AUTOMODERATOR || author === s.appUsername;
}
/** Whether `username` is the partner tagged in `invocation` (and not its author). */
function isTaggedPartner(s, config, invocation, username) {
    const user = username.toLowerCase();
    return user !== invocation.authorName.toLowerCase() && (0, validation_1.taggedPartner)(s, config, invocation) === user;
}
async function classify(s, config, ref) {
    let parent;
    let parentTagsBot = false;
    if (ref.parentId.startsWith('t1_')) {
        parent = await s.reddit.getComment(ref.parentId);
        parentTagsBot = parent !== undefined && (0, validation_1.tagsBot)(s, config, parent);
        // 1. The tagged partner replying to an invocation. swap.py never treated a reply
        //    to a comment that tags the bot as a new invocation, so a bot-tagging comment
        //    whose own parent also tags the bot is itself a response, not an invocation.
        if (parent &&
            parentTagsBot &&
            isTaggedPartner(s, config, parent, ref.authorName) &&
            !(await isReplyToBotTag(s, config, parent))) {
            return { kind: 'response', invocation: parent, alsoInvocation: false };
        }
    }
    // A comment that tags the bot is a new invocation unless it replies to one that does.
    const isInvocation = !parentTagsBot && (0, text_1.mentionsAny)((0, text_1.normalizeCommentText)(ref.body), (0, validation_1.botNamesFor)(s, config));
    // 2. The tagged partner of an open invocation replying anywhere below it (swap.py
    //    accepted any reply in the invocation's comment tree). If that reply also tags
    //    the bot and someone other than the invocation's author, swap.py handled it as
    //    a new invocation as well.
    const deep = await findOpenInvocationAncestor(s, ref, parent);
    if (deep) {
        const partner = isInvocation ? (0, validation_1.taggedPartner)(s, config, ref) : '';
        return {
            kind: 'response',
            invocation: deep,
            alsoInvocation: partner !== '' && partner !== deep.authorName.toLowerCase(),
        };
    }
    // 3. A new comment tagging the bot.
    return isInvocation ? { kind: 'invocation' } : { kind: 'ignore' };
}
/** Whether `comment`'s parent tags the bot (which makes `comment` a response, not an invocation). */
async function isReplyToBotTag(s, config, comment) {
    if (!comment.parentId.startsWith('t1_')) {
        return false;
    }
    const parent = await s.reddit.getComment(comment.parentId);
    return parent !== undefined && (0, validation_1.tagsBot)(s, config, parent);
}
async function findOpenInvocationAncestor(s, ref, parent) {
    if (!parent) {
        return undefined;
    }
    const open = await s.kv.hGetAll(keys_1.keys.postInvocations((0, text_1.bareId)(ref.postId)));
    const author = ref.authorName.toLowerCase();
    const candidates = new Set(Object.entries(open)
        .filter(([, partner]) => partner === author)
        .map(([invocationId]) => invocationId));
    if (candidates.size === 0) {
        return undefined;
    }
    let current = parent;
    for (let depth = 0; current && depth < constants_1.MAX_ANCESTOR_DEPTH; depth++) {
        if (candidates.has(current.id)) {
            return current;
        }
        if (!current.parentId.startsWith('t1_')) {
            return undefined;
        }
        current = await s.reddit.getComment(current.parentId);
    }
    return undefined;
}
/**
 * What a comment calls for: the invocation it confirms (if any), and whether it is a
 * new invocation that hasn't been handled yet.
 */
async function planComment(s, config, ref) {
    const classification = await classify(s, config, ref);
    if (classification.kind === 'ignore') {
        return { kind: 'ignore', confirms: undefined, invokes: false };
    }
    // Only the tagged partner confirms (the invocation may have been edited since it
    // was tracked).
    let confirms;
    if (classification.kind === 'response' &&
        isTaggedPartner(s, config, classification.invocation, ref.authorName) &&
        !(await isInvocationClosed(s, classification.invocation.id))) {
        confirms = classification.invocation.id;
    }
    const invokes = (classification.kind === 'invocation' || (classification.kind === 'response' && classification.alsoInvocation)) &&
        !(await getInvocationStatus(s, ref.id));
    return { kind: classification.kind, confirms, invokes };
}
async function classifyAndProcess(s, config, ref, options) {
    const { confirms, invokes } = await planComment(s, config, ref);
    if (!confirms && !invokes) {
        return;
    }
    const delayMs = config.confirmationDelaySeconds * 1000;
    // Nothing is validated, recorded or replied to until the legacy data is imported.
    if (!(await (0, readiness_1.isReady)(s))) {
        s.log.warn(`Comment ${ref.id} is queued until the legacy data import is complete. A super admin can import the data, or start processing without it, from the subreddit menu item "SwapBot: legacy data import".`);
        await (0, queues_1.enqueuePendingComment)(s.kv, config.subredditName, ref.id, s.now() + Math.max(delayMs, NOT_READY_RETRY_MS));
        return;
    }
    // Give AutoModerator and the spam filter time to remove the comment first, so
    // removed comments get the "filtered" reply instead of a public confirmation.
    if (!options.fromQueue && delayMs > 0) {
        const seconds = config.confirmationDelaySeconds;
        s.log.info(`Comment ${ref.id} will be handled in ${seconds}-${seconds + 60}s (the "Processing delay" setting).`);
        await (0, queues_1.enqueuePendingComment)(s.kv, config.subredditName, ref.id, s.now() + delayMs);
        return;
    }
    if (confirms) {
        await processResponse(s, config, ref.id, confirms);
    }
    if (invokes) {
        await processInvocation(s, config, ref.id);
    }
}
// ---------------------------------------------------------- invocation records
async function getInvocationStatus(s, invocationId) {
    const status = await s.kv.get(keys_1.keys.invocation(invocationId));
    return status === 'tracked' || status === 'rejected' || status === 'confirmed' ? status : undefined;
}
async function isInvocationClosed(s, invocationId) {
    const status = await getInvocationStatus(s, invocationId);
    return status === 'rejected' || status === 'confirmed';
}
/** Records the final status of an invocation and removes it from the post's open invocations. */
async function closeInvocation(s, invocation, status) {
    await s.kv.set(keys_1.keys.invocation(invocation.id), status, {
        expiration: new Date(s.now() + constants_1.INVOCATION_STATE_TTL_SECONDS * 1000),
    });
    await s.kv.hDel(keys_1.keys.postInvocations((0, text_1.bareId)(invocation.postId)), [invocation.id]);
}
async function trackInvocation(s, value) {
    const openKey = keys_1.keys.postInvocations((0, text_1.bareId)(value.invocation.postId));
    await s.kv.set(keys_1.keys.invocation(value.invocation.id), 'tracked', {
        expiration: new Date(s.now() + constants_1.INVOCATION_STATE_TTL_SECONDS * 1000),
    });
    await s.kv.hSet(openKey, { [value.invocation.id]: value.partner });
    await s.kv.expire(openKey, constants_1.INVOCATION_STATE_TTL_SECONDS);
}
async function rejectInvocation(s, invocation, rejection) {
    s.log.info(`Removing comment reddit.com/comments/${(0, text_1.bareId)(invocation.postId)}/-/${(0, text_1.bareId)(invocation.id)} because: ${rejection.code}`);
    if (rejection.reply) {
        await replyToComment(s, invocation, rejection.reply);
    }
    await closeInvocation(s, invocation, 'rejected');
}
// ----------------------------------------------------------------- processing
/** Validates a new invocation and replies with either the problem or the "now tracked" notice. */
async function processInvocation(s, config, invocationId) {
    if (await getInvocationStatus(s, invocationId)) {
        return; // already handled (or a response already confirmed it)
    }
    const outcome = await (0, locks_1.withLock)(s.kv, `inv:${invocationId}`, { ttlMs: 60_000, now: () => s.now() }, async () => {
        if (await getInvocationStatus(s, invocationId)) {
            return;
        }
        const invocation = await s.reddit.getComment(invocationId);
        if (!invocation) {
            return;
        }
        // Only trusted subreddits may use the bot; the comment is closed and never tracked.
        if (!(await s.registry.isTrusted(config.subredditName))) {
            await rejectInvocation(s, invocation, { code: 'unauthorized-subreddit', reply: (0, replies_1.unauthorizedSubredditText)() });
            return;
        }
        const result = await (0, validation_1.validateInvocation)(s, config, invocation);
        if (!result.ok) {
            await rejectInvocation(s, invocation, result.rejection);
            return;
        }
        const { partner, author1, post } = result.value;
        await trackInvocation(s, result.value);
        s.log.info(`Tracking ${invocation.id}: u/${author1} tagged u/${partner} on ${post.id}`);
        await replyToComment(s, invocation, (0, replies_1.commentTrackedText)({
            partner,
            postId: (0, text_1.bareId)(post.id),
            commentId: (0, text_1.bareId)(invocation.id),
            subredditName: config.subredditName,
            taggingUser: author1,
        }));
    });
    if (outcome === locks_1.LOCKED) {
        // Another worker holds the lock; check again later in case it did not finish.
        await (0, queues_1.enqueuePendingComment)(s.kv, config.subredditName, invocationId, s.now() + RETRY_DELAY_MS);
    }
}
/** The tagged partner replied: re-validate the invocation and confirm the trade. */
async function processResponse(s, config, responseId, invocationId) {
    const outcome = await (0, locks_1.withLock)(s.kv, `inv:${invocationId}`, { ttlMs: 60_000, waitMs: 3_000, now: () => s.now() }, async () => {
        if (await isInvocationClosed(s, invocationId)) {
            return;
        }
        const [invocation, response] = await Promise.all([
            s.reddit.getComment(invocationId),
            s.reddit.getComment(responseId),
        ]);
        if (!invocation || !response || !isTaggedPartner(s, config, invocation, response.authorName)) {
            return;
        }
        // The subreddit may have lost its trusted status since the invocation was tracked.
        if (!(await s.registry.isTrusted(config.subredditName))) {
            s.log.info(`Not confirming ${invocation.id}: r/${config.subredditName} is not a trusted subreddit`);
            await replyToComment(s, response, (0, replies_1.unauthorizedSubredditText)());
            await closeInvocation(s, invocation, 'rejected');
            return;
        }
        // The post, comment or users may have changed since the invocation was made.
        const result = await (0, validation_1.validateInvocation)(s, config, invocation);
        if (!result.ok) {
            await rejectInvocation(s, invocation, result.rejection);
            return;
        }
        await confirmTrade(s, config, result.value, response);
    });
    if (outcome === locks_1.LOCKED) {
        await (0, queues_1.enqueuePendingComment)(s.kv, config.subredditName, responseId, s.now() + RETRY_DELAY_MS);
    }
}
async function recordConfirmation(s, config, value, author2, topLevelCommentId) {
    const pair = [value.author1, author2].sort().join('|');
    const result = await (0, locks_1.withLock)(s.kv, `pair:${pair}`, { ttlMs: 30_000, waitMs: 5_000, now: () => s.now() }, () => s.db.recordConfirmation({
        sub: config.subredditName,
        platform: 'reddit',
        author1: value.author1,
        author2,
        postId: (0, text_1.bareId)(value.post.id),
        commentId: (0, text_1.bareId)(value.invocation.id),
        ...(topLevelCommentId ? { topLevelCommentId } : {}),
        nowSeconds: Math.floor(s.now() / 1000),
        recentWindowSeconds: s.global.recentPartnerWindowSeconds,
    }));
    if (result === locks_1.LOCKED) {
        throw new Error(`Timed out waiting for the confirmation lock for ${pair}`);
    }
    return result;
}
/** The second half of swap.py handle_comment(): record, update flair and reply. */
async function confirmTrade(s, config, value, response) {
    const { invocation, post, author1 } = value;
    const author2 = response.authorName.toLowerCase();
    const where = `reddit.com/comments/${(0, text_1.bareId)(post.id)}/-/${(0, text_1.bareId)(invocation.id)}`;
    // The partner must be able to leave public comments on the sub.
    if (response.removed || response.spam) {
        await rejectInvocation(s, invocation, { code: 'removed-reply', reply: (0, replies_1.filteredReplyText)() });
        return;
    }
    // At least one of them must be OP of the post (or of the thread in AutoModerator posts).
    const op = post.authorName.toLowerCase();
    const isSubmitter = (comment) => comment.authorName.toLowerCase() === op;
    let statuses;
    if (isSubmitter(response) || isSubmitter(invocation)) {
        statuses = await recordConfirmation(s, config, value, author2, undefined);
    }
    else if (value.isAutomodThread) {
        statuses = await recordConfirmation(s, config, value, author2, (0, text_1.bareId)(value.topLevelComment.id));
    }
    else {
        statuses = {
            [author1]: { isDuplicate: true, isRecent: false },
            [author2]: { isDuplicate: true, isRecent: false },
        };
    }
    const users = [author1, author2];
    const results = Object.values(statuses);
    if (results.some((status) => status.isDuplicate)) {
        s.log.info(`Credit already given for ${where}`);
        await (0, flair_1.enqueueFlairFanout)(s, config, users);
        await replyToComment(s, response, (0, replies_1.creditAlreadyGivenText)());
    }
    else if (results.some((status) => status.isRecent)) {
        s.log.warn(`Partner interaction too recent for u/${author1} and u/${author2} (${where})`);
        await (0, flair_1.enqueueFlairFanout)(s, config, users);
        await replyToComment(s, response, (0, replies_1.partnerTooRecentText)(author1));
    }
    else {
        const inline = await (0, flair_1.updateFlairInline)(s, config, users);
        await (0, flair_1.enqueueFlairFanout)(s, config, users);
        await replyToComment(s, response, (0, replies_1.givingCreditText)(config, inline.nonUpdatedUsers, inline.flairTexts));
        s.log.info(`Confirmed ${where}: ${[...inline.flairTexts.entries()].map(([user, flair]) => `u/${user} -> ${flair}`).join(', ') || 'no flair changes'}`);
        for (const user of users) {
            try {
                await (0, booster_1.checkBoosterCount)(s, config, user);
            }
            catch (error) {
                s.log.warn(`Booster check failed for u/${user}: ${(0, util_1.errorMessage)(error)}`);
            }
        }
    }
    await closeInvocation(s, invocation, 'confirmed');
}
// ------------------------------------------------------------------- replies
/**
 * swap.py reply(): "Hello, u/<author>. <text>" plus the Ko-fi footer, locked by
 * default. If replying fails, tries once more on the parent comment/post.
 */
async function replyToComment(s, comment, text, options = {}) {
    const lock = options.lock ?? true;
    const body = `Hello, u/${comment.authorName}. ${text}${constants_1.KOFI_TEXT}`;
    try {
        await s.reddit.reply(comment.id, body, { lock });
    }
    catch (error) {
        if (options.tryParent ?? true) {
            try {
                if (comment.parentId.startsWith('t1_')) {
                    const parent = await s.reddit.getComment(comment.parentId);
                    if (parent) {
                        await replyToComment(s, parent, text, { lock, tryParent: false });
                        return;
                    }
                }
                else if (comment.parentId.startsWith('t3_')) {
                    const post = await s.reddit.getPost((0, text_1.postFullname)(comment.parentId));
                    if (post) {
                        await replyToComment(s, { id: post.id, authorName: post.authorName, parentId: '' }, text, {
                            lock,
                            tryParent: false,
                        });
                        return;
                    }
                }
            }
            catch (parentError) {
                s.log.warn(`Replying to the parent of ${comment.id} also failed: ${(0, util_1.errorMessage)(parentError)}`);
            }
        }
        s.log.error(`Unable to reply to comment ${comment.id} with text:\n${body}\n${(0, util_1.errorMessage)(error)}`);
    }
}
