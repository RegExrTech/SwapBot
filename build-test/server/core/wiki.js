"use strict";
/**
 * Confirmation wiki pages.
 *
 * Ports swap.py format_swap_count(), format_swap_count_summary(),
 * format_swap_count_overview_summary() and wiki_helper.update_confirmation_page().
 *
 * Two kinds of pages are maintained:
 *  - r/<sub>/wiki/confirmations/<user>: the user's history on <sub> (written by <sub>'s installation)
 *  - r/<hub>/wiki/confirmations/<user>: one line per subreddit (written by the hub installation)
 *
 * Unlike the legacy bot, which patched the hub overview line-by-line, the overview
 * is regenerated from the database, so it can never drift or duplicate lines.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.formatSwapCount = formatSwapCount;
exports.formatSwapCountSummary = formatSwapCountSummary;
exports.overviewLine = overviewLine;
exports.buildGlobalOverview = buildGlobalOverview;
exports.writeWikiPage = writeWikiPage;
exports.updateConfirmationPage = updateConfirmationPage;
exports.regenerateOverviewPage = regenerateOverviewPage;
const constants_1 = require("./constants");
const swapDb_1 = require("../db/swapDb");
const servers_1 = require("../discord/servers");
const queues_1 = require("./queues");
const text_1 = require("./text");
const types_1 = require("./types");
const util_1 = require("./util");
const CONFIRMATION_PAGE_SETTINGS = {
    listed: false,
    permLevel: constants_1.WIKI_PERMLEVEL_APPROVED_CONTRIBUTORS,
};
/** swap.py format_swap_count(): one bullet per transaction, newest first. */
async function formatSwapCount(s, summary, config) {
    const partners = (0, util_1.unique)(Object.values(summary).flatMap((platforms) => platforms.reddit?.transactions.map((tx) => tx.partner) ?? []));
    const [partnerCounts, discord] = await Promise.all([
        s.db.getCounts(partners, [config.subredditName], 'reddit'),
        (0, servers_1.getDiscordServer)(s.kv, config.subredditName),
    ]);
    let text = '';
    let legacyCount = 0;
    for (const [subName, platforms] of Object.entries(summary)) {
        for (const platform of types_1.PLATFORMS) {
            const record = platforms[platform];
            if (!record) {
                continue;
            }
            legacyCount += record.legacyCount;
            for (const trade of [...record.transactions].reverse()) {
                if (platform === 'reddit') {
                    const url = trade.commentId
                        ? `https://www.reddit.com/r/${subName}/comments/${trade.postId}/-/${trade.commentId}`
                        : `https://redd.it/${trade.postId}`;
                    // Timestamp 0 is the default for imported data and not a real date.
                    const timeString = trade.timestamp ? `${(0, text_1.formatUtcDate)(trade.timestamp)} - ` : '';
                    const partnerCount = partnerCounts.get(trade.partner) ?? 0;
                    text += `*  [${subName}/${trade.postId}](${url}) - ${timeString}u/${trade.partner} (Has ${partnerCount} ${config.flairWord})\n\n`;
                }
                else {
                    const label = `Discord ${(0, text_1.singular)(config.flairWord)}`;
                    text += discord
                        ? `* [${label}](https://www.discord.com/channels/${discord.guildId}/${trade.postId}/${trade.commentId})\n\n`
                        : `* ${label}\n\n`;
                }
            }
        }
    }
    if (legacyCount > 0) {
        text = `* ${legacyCount} Legacy Trades (trade done before this bot was created)\n\n${text}`;
    }
    return text;
}
/** swap.py format_swap_count_summary(): the full history text for one subreddit. */
async function formatSwapCountSummary(s, config, username, characterLimit) {
    const summary = await s.db.getUserSummary([config.subredditName], username, 'reddit');
    const tradeCount = (0, swapDb_1.countFromSummary)(summary);
    let header;
    let swapCountText;
    if (tradeCount === 0) {
        header = `u/${username} has not had any ${config.flairWord} in this sub yet.`;
        swapCountText = '';
    }
    else {
        header = `u/${username} has had the following ${tradeCount} ${config.flairWord}:\n\n`;
        swapCountText = await formatSwapCount(s, summary, config);
    }
    const sisterSubs = await s.registry.resolveGetsFlairFrom(config);
    const sisterCounts = await (0, util_1.mapWithConcurrency)(sisterSubs, 10, (sub) => s.db.getCount(username, [sub], 'reddit'));
    let sisterSubText = '';
    sisterSubs.forEach((sub, index) => {
        const count = sisterCounts[index] ?? 0;
        if (count > 0) {
            sisterSubText += `\n\nThis user also has [${count} ${config.flairWord}](https://www.reddit.com/r/${sub}/wiki/confirmations/${username}) on r/${sub}`;
        }
    });
    let truncatedText = '';
    if ((header + swapCountText + sisterSubText + constants_1.KOFI_TEXT).length > characterLimit) {
        truncatedText = '* And more...';
        const amountToTruncate = (header + swapCountText + sisterSubText + constants_1.KOFI_TEXT + truncatedText).length + 1 - characterLimit;
        swapCountText = swapCountText.slice(0, Math.max(0, swapCountText.length - amountToTruncate));
        // Drop the partially truncated bullet.
        swapCountText = swapCountText.split('*').slice(0, -1).join('*');
    }
    return header + swapCountText + truncatedText + sisterSubText;
}
/** swap.py format_swap_count_overview_summary(): the hub overview line for one subreddit. */
function overviewLine(sub, username, count) {
    return `* [${count} ${sub.flairWord}](https://www.reddit.com/r/${sub.subredditName}/wiki/confirmations/${username}) on r/${sub.subredditDisplayName}`;
}
/**
 * One overview line per subreddit the user has confirmations on, highest count first.
 * Subreddits that installed the app without being trusted are left out (see
 * Registry.isListable), so a self-made subreddit cannot pad the cross-subreddit overview.
 */
async function buildGlobalOverview(s, username) {
    const allSubs = await s.db.getUserSubsIncludingAliases('reddit', username);
    const listable = await (0, util_1.mapWithConcurrency)(allSubs, 10, (sub) => s.registry.isListable(sub));
    const subs = allSubs.filter((_, index) => listable[index]);
    const [configs, counts] = await Promise.all([
        s.registry.getConfigs(subs),
        (0, util_1.mapWithConcurrency)(subs, 10, (sub) => s.db.getCount(username, [sub], 'reddit')),
    ]);
    const entries = subs
        .map((sub, index) => ({ sub, count: counts[index] ?? 0, config: configs.get(sub) }))
        .filter((entry) => entry.count > 0)
        .sort((a, b) => b.count - a.count || a.sub.localeCompare(b.sub));
    return {
        lines: entries.map((entry) => overviewLine({
            subredditName: entry.sub,
            subredditDisplayName: entry.config?.subredditDisplayName || entry.sub,
            flairWord: entry.config?.flairWord || 'Confirmations',
        }, username, entry.count)),
        total: entries.reduce((sum, entry) => sum + entry.count, 0),
    };
}
/** Creates the page (unlisted, editable by approved contributors) or updates it if the content changed. */
async function writeWikiPage(s, subredditName, page, content, settings = CONFIRMATION_PAGE_SETTINGS) {
    const existing = await s.reddit.getWikiPage(subredditName, page);
    if (existing === undefined) {
        await s.reddit.createWikiPage(subredditName, page, content, settings);
    }
    else if (existing.trim() !== content.trim()) {
        await s.reddit.updateWikiPage(subredditName, page, content);
    }
}
/** wiki_helper.update_confirmation_page() for the subreddit; the hub page is queued. */
async function updateConfirmationPage(s, config, username) {
    const content = await formatSwapCountSummary(s, config, username, constants_1.WIKI_CHARACTER_LIMIT);
    await writeWikiPage(s, config.subredditName, (0, constants_1.confirmationsWikiPage)(username), content);
    await (0, queues_1.enqueueOverviewRefresh)(s.kv, [username], s.now());
}
/** Regenerates r/<hub>/wiki/confirmations/<user>. Must run in the hub installation. */
async function regenerateOverviewPage(s, username) {
    const { lines } = await buildGlobalOverview(s, username);
    const page = (0, constants_1.confirmationsWikiPage)(username);
    if (lines.length > 0) {
        await writeWikiPage(s, s.global.hubSubreddit, page, lines.join('\n'));
        return;
    }
    // Nothing to show (e.g. every confirmation was removed): only touch an existing page.
    const placeholder = `u/${username} has not had any confirmations yet.`;
    const existing = await s.reddit.getWikiPage(s.global.hubSubreddit, page);
    if (existing !== undefined && existing.trim() !== placeholder) {
        await s.reddit.updateWikiPage(s.global.hubSubreddit, page, placeholder);
    }
}
