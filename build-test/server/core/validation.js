"use strict";
/**
 * Validation of an invocation comment (the comment that tags the bot and a partner).
 *
 * Ports the checks in swap.py handle_comment(), in the same order. Checks that no
 * longer apply on Devvit are dropped: private/wrong subreddit (the trigger only
 * fires for the installed subreddit) and wrong-bot detection (one app account).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.botNamesFor = botNamesFor;
exports.tagsBot = tagsBot;
exports.taggedPartner = taggedPartner;
exports.findTopLevelComment = findTopLevelComment;
exports.validateInvocation = validateInvocation;
const constants_1 = require("./constants");
const config_1 = require("./config");
const replies_1 = require("./replies");
const text_1 = require("./text");
const util_1 = require("./util");
const DAY_MS = 24 * 60 * 60 * 1000;
function reject(code, reply) {
    return { ok: false, rejection: reply === undefined ? { code } : { code, reply } };
}
/** Every name that counts as tagging this bot: the app account plus legacy aliases. */
function botNamesFor(s, config) {
    return (0, util_1.unique)([s.appUsername, ...config.botAliases]);
}
/** Whether `comment` tags the bot (or a legacy alias) and was not written by AutoModerator or the bot. */
function tagsBot(s, config, comment) {
    const author = comment.authorName.toLowerCase();
    if (!author || author === '[deleted]' || author.includes('automod') || author === s.appUsername) {
        return false;
    }
    return (0, text_1.mentionsAny)((0, text_1.normalizeCommentText)(comment.body), botNamesFor(s, config));
}
/** The partner tagged in an invocation ('' if none). */
function taggedPartner(s, config, invocation) {
    const author = invocation.authorName.toLowerCase();
    return (0, text_1.getUsernameFromText)((0, text_1.normalizeCommentText)(invocation.body), [
        ...botNamesFor(s, config),
        author,
        ...s.global.ignoredBotUsernames,
    ]);
}
/** Walks up the comment chain to the top-level comment. */
async function findTopLevelComment(s, comment) {
    let current = comment;
    for (let depth = 0; depth < 100 && current.parentId.startsWith('t1_'); depth++) {
        const parent = await s.reddit.getComment(current.parentId);
        if (!parent) {
            break;
        }
        current = parent;
    }
    return current;
}
async function validateInvocation(s, config, invocation) {
    const author1 = invocation.authorName.toLowerCase();
    // Deleted comments/accounts: nothing to do.
    if (!author1 || author1 === '[deleted]') {
        return reject('deleted-author');
    }
    // Comments removed by the spam filter, AutoModerator or a mod (shadowbanned/filtered users).
    if (invocation.removed || invocation.spam) {
        return reject('removed-comment', (0, replies_1.filteredCommentText)());
    }
    const commentText = (0, text_1.normalizeCommentText)(invocation.body);
    // The invocation must tag a partner other than the bot.
    const partner = taggedPartner(s, config, invocation);
    if (!partner) {
        return reject('no-partner', (0, replies_1.noPartnerTaggedText)());
    }
    // The partner must be a real redditor (Devvit reports suspended accounts as missing too).
    const lookup = await s.reddit.lookupUser(partner);
    if (lookup.status === 'not_found') {
        return reject('partner-not-found', (0, replies_1.partnerNotFoundText)(partner));
    }
    if (lookup.status === 'error') {
        // swap.py logged and carried on when the lookup failed for other reasons.
        s.log.warn(`Could not look up u/${partner}: ${lookup.error}`);
    }
    const post = await s.reddit.getPost(invocation.postId);
    if (!post) {
        throw new Error(`Unable to load post ${invocation.postId} for comment ${invocation.id}`);
    }
    // Giveaways don't count: only one side had to send anything.
    if (post.title.toLowerCase().includes('(giveaway)')) {
        return reject('giveaway', (0, replies_1.giveawayText)());
    }
    if (post.archived) {
        return reject('archived');
    }
    // We can't verify that either user is OP if the post was deleted.
    if (post.deleted) {
        return reject('post-deleted', (0, replies_1.deletedPostText)());
    }
    if (post.removed || post.spam) {
        return reject('post-removed', (0, replies_1.removedPostText)());
    }
    const isAutomodThread = post.authorName.toLowerCase() === constants_1.AUTOMODERATOR;
    let topLevelComment = invocation;
    if (isAutomodThread) {
        // In AutoModerator megathreads a top-level comment acts as the "post".
        topLevelComment = await findTopLevelComment(s, invocation);
        if (topLevelComment.id === invocation.id) {
            return reject('automod-top-level', (0, replies_1.topLevelInAutomodText)());
        }
        const threadAuthor = topLevelComment.authorName.toLowerCase();
        if (author1 !== threadAuthor && partner !== threadAuthor) {
            return reject('not-op', (0, replies_1.notOpText)(topLevelComment.authorName, partner));
        }
    }
    else {
        const op = post.authorName.toLowerCase();
        if (author1 !== op && partner !== op) {
            return reject('not-op', (0, replies_1.notOpText)(post.authorName, partner));
        }
    }
    // Confirmations made too soon after the post (post_age_threshold, in days).
    const postTime = isAutomodThread ? topLevelComment.createdAtMs : post.createdAtMs;
    if (invocation.createdAtMs - postTime < config.postAgeThresholdDays * DAY_MS) {
        return reject('too-early', (0, replies_1.commentTooEarlyText)());
    }
    // Posts whose title or flair contains a blacklisted word.
    let titleAndFlair = post.title.toLowerCase();
    if (post.flairText) {
        titleAndFlair += ` - flair=${post.flairText.toLowerCase()}`;
    }
    const violatedWord = config.titleBlackList.find((word) => titleAndFlair.includes(word.toLowerCase()));
    if (violatedWord) {
        return reject('blacklisted-post', (0, replies_1.blacklistedPostText)(violatedWord));
    }
    // Sub-specific comment format requirements.
    const validator = (0, config_1.compileCommentValidator)(config.commentValidator);
    if (validator && !validator.test(commentText)) {
        return reject('failed-validator', (0, replies_1.failedValidationText)());
    }
    return {
        ok: true,
        value: { invocation, post, topLevelComment, author1, partner, isAutomodThread },
    };
}
