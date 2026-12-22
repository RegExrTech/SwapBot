"use strict";
/**
 * Editing the trusted-subreddit list from Reddit.
 *
 * Only trusted subreddits can use SwapBot, and only they count for `*` flair
 * sharing and the cross-subreddit overviews (see core/registry.ts). Moderators of
 * the hub subreddit edit the list kept in Redis with the "SwapBot: trusted
 * subreddits" menu item (main.ts): the form shows the current list, and saving it
 * replaces the list. The hub itself and the `trustedSubreddits` app setting are
 * always trusted and can't be changed there.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.trustedSubredditsText = trustedSubredditsText;
exports.describeTrustedSubreddits = describeTrustedSubreddits;
exports.replaceTrustedSubreddits = replaceTrustedSubreddits;
const text_1 = require("./text");
const util_1 = require("./util");
const SUBREDDIT_NAME = /^[a-z0-9_]{2,21}$/;
function formatList(subs) {
    return subs.map((sub) => `r/${sub}`).join(', ');
}
/** The editable list, one subreddit per line, to pre-fill the menu form. */
async function trustedSubredditsText(s) {
    return (await s.registry.listedTrustedSubs()).join('\n');
}
/** What the form can't change, for its description. */
async function describeTrustedSubreddits(s) {
    const listed = await s.registry.listedTrustedSubs();
    const fromSetting = s.global.trustedSubreddits.filter((sub) => !listed.includes(sub));
    const parts = [`r/${s.global.hubSubreddit} is always trusted.`];
    if (fromSetting.length > 0) {
        parts.push(`Also trusted through the trustedSubreddits app setting (only the developer can change it): ${formatList(fromSetting)}.`);
    }
    return parts.join(' ');
}
/**
 * Replaces the editable list with `raw` (comma or newline separated subreddits).
 * Returns a message for the moderator describing what changed.
 */
async function replaceTrustedSubreddits(s, raw, by) {
    const wanted = (0, util_1.unique)((0, text_1.splitList)(raw).map(text_1.normalizeSubreddit).filter((sub) => sub.length > 0));
    const invalid = wanted.filter((sub) => !SUBREDDIT_NAME.test(sub));
    if (invalid.length > 0) {
        return `Not valid subreddit names: ${invalid.slice(0, 5).join(', ')}. Nothing was changed.`;
    }
    const listed = await s.registry.listedTrustedSubs();
    const added = wanted.filter((sub) => !listed.includes(sub)).sort();
    const removed = listed.filter((sub) => !wanted.includes(sub));
    if (added.length === 0 && removed.length === 0) {
        return 'No changes.';
    }
    await s.registry.updateTrustedList(added, removed, by, s.now());
    s.log.info(`u/${by} updated the trusted subreddits. Added: ${formatList(added) || 'none'}. Removed: ${formatList(removed) || 'none'}.`);
    const summary = [];
    if (added.length > 0) {
        summary.push(`Added ${formatList(added)}.`);
    }
    if (removed.length > 0) {
        summary.push(`Removed ${formatList(removed)}.`);
    }
    return summary.join(' ');
}
