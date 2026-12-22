"use strict";
/**
 * Public reply texts, ported verbatim from swap.py's handle_* / inform_* helpers.
 * `replyToComment` (core/comments.ts) adds the "Hello, u/<author>." prefix and
 * the Ko-fi footer exactly like swap.py's reply().
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.noPartnerTaggedText = noPartnerTaggedText;
exports.unauthorizedSubredditText = unauthorizedSubredditText;
exports.removedPostText = removedPostText;
exports.deletedPostText = deletedPostText;
exports.blacklistedPostText = blacklistedPostText;
exports.commentTooEarlyText = commentTooEarlyText;
exports.giveawayText = giveawayText;
exports.topLevelInAutomodText = topLevelInAutomodText;
exports.notOpText = notOpText;
exports.filteredCommentText = filteredCommentText;
exports.filteredReplyText = filteredReplyText;
exports.partnerNotFoundText = partnerNotFoundText;
exports.failedValidationText = failedValidationText;
exports.commentTrackedText = commentTrackedText;
exports.creditAlreadyGivenText = creditAlreadyGivenText;
exports.partnerTooRecentText = partnerTooRecentText;
exports.givingCreditText = givingCreditText;
const constants_1 = require("./constants");
function noPartnerTaggedText() {
    return 'You did not tag anyone other than this bot in your comment. Please post a new top level comment tagging this bot and the person you traded with to get credit for the trade.';
}
/** Reply on subreddits that are not on the trusted list (they can't use the bot). */
function unauthorizedSubredditText() {
    return 'Sorry, but this subreddit is not authorized to use this bot. Please have a moderator reach out to u/RegExr to get started.';
}
function removedPostText() {
    return 'Sorry, but the post you just commented on was removed by a moderator. Removed posts cannot be used to confirm transactions. If you believe this post was removed in error, please reach out to the mods via mod mail to get it approved. Otherwise, please try again on a post that has not been removed. Thanks!';
}
function deletedPostText() {
    return 'The OP of this submission has deleted the post. As such, this bot cannot verify that either you or the person you tagged are the OP of this post. No credit can be given for this trade because of this. Please do not delete posts again in the future. Thanks!';
}
function blacklistedPostText(postType) {
    return `Sorry, but I am not allowed to confirm transactions on ${postType} posts. Thanks!`;
}
function commentTooEarlyText() {
    return 'You tried to confirm a transaction too quickly! Please make sure that all transactions are confirmed **AFTER** *both* parties have received their end of the deal, **NOT BEFORE**, and that you are doing the confirmation in the post where the transaction originated. Please feel free to try confirming again at a later date or in the correct post. This comment will no longer be tracked. Thanks!';
}
function giveawayText() {
    return 'This post is marked as a (giveaway). As such, it cannot be used to confirm any transactions as no transactions have occured. Giveaways are not valid for increasing your feedback score. This comment will not be tracked and no feedback will be given.';
}
function topLevelInAutomodText() {
    return 'Confirmations done in a thread authored by Automoderator should be done as replies to the comment where the transaction originated, **NOT** as top level replies to the post. Please make a new comment replying to the original comment in this thread that initiated the transaction. Thank you!';
}
function notOpText(opAuthor, incorrectName) {
    return `Neither you nor the person you tagged are the OP of this post so credit will not be given and this comment will no longer be tracked. The original author is \`${opAuthor.toLowerCase()}\` but you tagged \`${incorrectName}\`. If you meant to tag someone else, please make a **NEW** comment and tag the correct person (**editing your comment will do nothing**). Thanks!`;
}
function filteredCommentText() {
    return 'Thank you for tagging the Confirmation Bot. Unfortunately, your comment has been removed. As such, we cannot confirm transactions between you and your partner. Comments are usually removed either by the reddit spam filter or by automod for not meeting the sub\'s participation requirements. Please wait some time and try again, or try again once you meet this sub\'s participation requirements.';
}
function filteredReplyText() {
    return 'The person you are attempting to confirm a trade with is unable to leave public comments on this sub. As such, this trade cannot be counted. Sorry for the inconvenience.';
}
/**
 * swap.py had separate replies for unknown and suspended partners. Devvit's
 * getUserByUsername() returns undefined for both, so one reply covers both cases.
 */
function partnerNotFoundText(taggedUsername) {
    return `The person you tagged, u/${taggedUsername}, is not a real redditor or their account has been suspended. You can verify this by clicking the tag. This most likely means you misspelled your partner's name **OR** they deleted their account **OR** their account was suspended by the Reddit site-wide Admins. If you made a spelling mistake, please make a **NEW** comment with the correct spelling. *Editing* this comment will do nothing. If your partner has deleted their account or been suspended, you will NOT be able to confirm your transaction (if their account is unsuspended, you will need to make a new comment as **this comment will no longer be tracked**). Sorry for the inconvenience.`;
}
function failedValidationText() {
    return 'This comment is missing some information or is not formatted properly. Please refer to the sub rules for more information.';
}
function commentTrackedText(input) {
    const partner = `u/${input.partner}`;
    const modmailLink = `https://www.reddit.com/message/compose/?to=r/${input.subredditName}` +
        '&subject=Incorrectly%20Tagged%20Confirmation' +
        `&message=u%2F${input.taggingUser}%20incorrectly%20tagged%20me%20in%20this%20comment%3A%20https%3A%2F%2Fwww.reddit.com%2Fcomments%2F${input.postId}%2F-%2F${input.commentId}`;
    return (`This comment is now being tracked. Your flair will update once your partner replies to your comment.\n\n` +
        `${partner}, please reply to the above comment with your feedback **ONLY AFTER YOUR TRANSACTION IS COMPLETE** and *both* sides have received their end of the transaction. Once you reply, you will both get credit and your flair scores will increase.\n\n` +
        `${partner}, if you did **NOT** complete a transaction with this person, please **DO NOT** reply to their comment as this will confirm the transaction. Instead, please [message the moderators](${modmailLink}) so we can contact the user and handle the situation.\n\n` +
        `Thank you!`);
}
function creditAlreadyGivenText() {
    return constants_1.CREDIT_ALREADY_GIVEN_TEXT;
}
function partnerTooRecentText(author1) {
    return `Sorry, but you and your partner, u/${author1}, have confirmed a transaction together too recently. As such, I cannot count this transaction. Remember that you are only allowed ONE confirmation **per transaction**, *not* per item. Even if the transaction included multiple items from multiple posts, you only get one confirmation per transaction.`;
}
/** swap.py inform_giving_credit(). */
function givingCreditText(config, nonUpdatedUsers, userFlairText) {
    let text = config.confirmationText;
    if (nonUpdatedUsers.length > 0) {
        text += `\n\n---\n\nThis trade **has** been recorded for **both** users in the database. However, the following user(s) have a total number of ${config.flairWord.toLowerCase()} that is below the threshold of ${config.flairThreshold} and have **not** had their flair updated:`;
        for (const user of nonUpdatedUsers) {
            text += `\n\n* ${user.username} - ${user.count} ${config.flairWord}`;
        }
        text += '\n\nFlair for those users will update only once they reach the flair threshold mentioned above.';
    }
    if (userFlairText.size > 0) {
        text += `\n\n---\n\n${[...userFlairText.entries()]
            .map(([user, flair]) => `* u/${user} -> ${flair}`)
            .join('\n')}`;
    }
    return text;
}
