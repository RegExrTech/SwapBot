"use strict";
/**
 * User-facing text and fixed values carried over from swap.py.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.WORK_BUDGET_MS = exports.PROCESSED_MESSAGE_TTL_SECONDS = exports.MOD_LIST_CACHE_SECONDS = exports.ACTIVE_SUBREDDIT_WINDOW_MS = exports.INVOCATION_STATE_TTL_SECONDS = exports.MAX_ANCESTOR_DEPTH = exports.WIKI_PERMLEVEL_MODS_ONLY = exports.WIKI_PERMLEVEL_APPROVED_CONTRIBUTORS = exports.WIKI_PERMLEVEL_SUBREDDIT = exports.DM_CHARACTER_LIMIT = exports.WIKI_CHARACTER_LIMIT = exports.DEFAULT_RECENT_PARTNER_WINDOW_HOURS = exports.DEFAULT_SUPER_ADMINS = exports.DEFAULT_HUB_SUBREDDIT = exports.AUTOMODERATOR = exports.DEFAULT_IGNORED_BOT_USERNAMES = exports.CREDIT_ALREADY_GIVEN_TEXT = exports.KOFI_TEXT = void 0;
exports.confirmationsWikiPage = confirmationsWikiPage;
/** Appended to every public reply and DM (swap.py `kofi_text`). */
exports.KOFI_TEXT = '\n\n---\n\n[^(Buy the developer a coffee)](https://kofi.regexr.tech) ^or [^(support this project monthly)](https://patreon.regexr.tech)';
/** Reply used when a confirmation already exists in the database (swap.py `CREDIT_ALREADY_GIVEN_TEXT`). */
exports.CREDIT_ALREADY_GIVEN_TEXT = "I already have a reference to this trade in my database. This can mean one of three things:\n\n* You made two 'different' transactions with one person in this post and expect to get +2 in your flair for it. However, users are only allowed one confirmation per partner per post. Sorry for the inconevnience, but there are no exceptions.\n\n* You or your partner already tried to confirm this transaction in this post already\n\n* Reddit was having issues earlier and I recorded the transaction but just now got around to replying and updating your flair.\n\nRegardless of which situation applies here, both you and your partner's flairs are all set and no further action is required from either of you. Thank you!";
/** Bots that are never treated as a trade partner (the hard-coded list in swap.py get_username_from_text). */
exports.DEFAULT_IGNORED_BOT_USERNAMES = [
    'digitalcodesellbot',
    'uvtrade_bot',
    'airsoftmarketbot',
    'airsoftswapbot',
    'c4c_bot',
    'acamiibobot',
];
exports.AUTOMODERATOR = 'automoderator';
/** The legacy hub subreddit that hosts per-user overview wiki pages (Config("logger") in swap.py). */
exports.DEFAULT_HUB_SUBREDDIT = 'regexrswapbot';
/** The legacy owner account; skips modmail notifications for manual commands. */
exports.DEFAULT_SUPER_ADMINS = ['regexr'];
/** server.py TIMESTAMP_DELTA_THRESHOLD (6 hours). */
exports.DEFAULT_RECENT_PARTNER_WINDOW_HOURS = 6;
/** Wiki page that holds a user's confirmations (wiki_helper.CONFIRMATIONS_WIKI_PAGE_NAME). */
function confirmationsWikiPage(username) {
    return `confirmations/${username}`;
}
/** Wiki pages are limited to 524288 bytes; swap.py used 200000 characters for confirmation pages. */
exports.WIKI_CHARACTER_LIMIT = 200000;
/** Private messages are limited to 10000 characters (swap.py handle_swap_data_request). */
exports.DM_CHARACTER_LIMIT = 10000;
/** Reddit's wiki permission levels (used by updateWikiPageSettings). */
exports.WIKI_PERMLEVEL_SUBREDDIT = 0;
exports.WIKI_PERMLEVEL_APPROVED_CONTRIBUTORS = 1;
exports.WIKI_PERMLEVEL_MODS_ONLY = 2;
/** How far up a comment chain we look for the invocation a deep reply belongs to. */
exports.MAX_ANCESTOR_DEPTH = 10;
/** How long invocation bookkeeping lives in Redis (Reddit archives posts after ~6 months). */
exports.INVOCATION_STATE_TTL_SECONDS = 200 * 24 * 60 * 60;
/** A subreddit is considered installed/active if it published a heartbeat this recently. */
exports.ACTIVE_SUBREDDIT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
/** Moderator lists are cached for this long. */
exports.MOD_LIST_CACHE_SECONDS = 10 * 60;
/** Processed-DM markers live this long. */
exports.PROCESSED_MESSAGE_TTL_SECONDS = 30 * 24 * 60 * 60;
/**
 * Scheduler and trigger handlers stop picking up new work after this long so that
 * a single run stays well within Devvit's serverless request timeout.
 */
exports.WORK_BUDGET_MS = 20_000;
