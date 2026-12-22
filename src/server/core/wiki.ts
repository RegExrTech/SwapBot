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

import {
  confirmationsWikiPage,
  KOFI_TEXT,
  WIKI_CHARACTER_LIMIT,
  WIKI_PERMLEVEL_APPROVED_CONTRIBUTORS,
} from './constants';
import { countFromSummary } from '../db/swapDb';
import { getDiscordServer } from '../discord/servers';
import { enqueueOverviewRefresh } from './queues';
import type { Services, WikiPageSettings } from './services';
import { formatUtcDate, singular } from './text';
import { PLATFORMS } from './types';
import type { SubConfig, UserSummary } from './types';
import { mapWithConcurrency, unique } from './util';

const CONFIRMATION_PAGE_SETTINGS: WikiPageSettings = {
  listed: false,
  permLevel: WIKI_PERMLEVEL_APPROVED_CONTRIBUTORS,
};

/** swap.py format_swap_count(): one bullet per transaction, newest first. */
export async function formatSwapCount(
  s: Services,
  summary: UserSummary,
  config: SubConfig,
): Promise<string> {
  const partners = unique(
    Object.values(summary).flatMap((platforms) => platforms.reddit?.transactions.map((tx) => tx.partner) ?? []),
  );
  const [partnerCounts, discord] = await Promise.all([
    s.db.getCounts(partners, [config.subredditName], 'reddit'),
    getDiscordServer(s.kv, config.subredditName),
  ]);
  let text = '';
  let legacyCount = 0;
  for (const [subName, platforms] of Object.entries(summary)) {
    for (const platform of PLATFORMS) {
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
          const timeString = trade.timestamp ? `${formatUtcDate(trade.timestamp)} - ` : '';
          const partnerCount = partnerCounts.get(trade.partner) ?? 0;
          text += `*  [${subName}/${trade.postId}](${url}) - ${timeString}u/${trade.partner} (Has ${partnerCount} ${config.flairWord})\n\n`;
        } else {
          const label = `Discord ${singular(config.flairWord)}`;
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
export async function formatSwapCountSummary(
  s: Services,
  config: SubConfig,
  username: string,
  characterLimit: number,
): Promise<string> {
  const summary = await s.db.getUserSummary([config.subredditName], username, 'reddit');
  const tradeCount = countFromSummary(summary);
  let header: string;
  let swapCountText: string;
  if (tradeCount === 0) {
    header = `u/${username} has not had any ${config.flairWord} in this sub yet.`;
    swapCountText = '';
  } else {
    header = `u/${username} has had the following ${tradeCount} ${config.flairWord}:\n\n`;
    swapCountText = await formatSwapCount(s, summary, config);
  }

  const sisterSubs = await s.registry.resolveGetsFlairFrom(config);
  const sisterCounts = await mapWithConcurrency(sisterSubs, 10, (sub) =>
    s.db.getCount(username, [sub], 'reddit'),
  );
  let sisterSubText = '';
  sisterSubs.forEach((sub, index) => {
    const count = sisterCounts[index] ?? 0;
    if (count > 0) {
      sisterSubText += `\n\nThis user also has [${count} ${config.flairWord}](https://www.reddit.com/r/${sub}/wiki/confirmations/${username}) on r/${sub}`;
    }
  });

  let truncatedText = '';
  if ((header + swapCountText + sisterSubText + KOFI_TEXT).length > characterLimit) {
    truncatedText = '* And more...';
    const amountToTruncate =
      (header + swapCountText + sisterSubText + KOFI_TEXT + truncatedText).length + 1 - characterLimit;
    swapCountText = swapCountText.slice(0, Math.max(0, swapCountText.length - amountToTruncate));
    // Drop the partially truncated bullet.
    swapCountText = swapCountText.split('*').slice(0, -1).join('*');
  }
  return header + swapCountText + truncatedText + sisterSubText;
}

/** swap.py format_swap_count_overview_summary(): the hub overview line for one subreddit. */
export function overviewLine(
  sub: { subredditName: string; subredditDisplayName: string; flairWord: string },
  username: string,
  count: number,
): string {
  return `* [${count} ${sub.flairWord}](https://www.reddit.com/r/${sub.subredditName}/wiki/confirmations/${username}) on r/${sub.subredditDisplayName}`;
}

export interface GlobalOverview {
  lines: string[];
  total: number;
}

/**
 * One overview line per subreddit the user has confirmations on, highest count first.
 * Subreddits that installed the app without being trusted are left out (see
 * Registry.isListable), so a self-made subreddit cannot pad the cross-subreddit overview.
 */
export async function buildGlobalOverview(s: Services, username: string): Promise<GlobalOverview> {
  const allSubs = await s.db.getUserSubsIncludingAliases('reddit', username);
  const listable = await mapWithConcurrency(allSubs, 10, (sub) => s.registry.isListable(sub));
  const subs = allSubs.filter((_, index) => listable[index]);
  const [configs, counts] = await Promise.all([
    s.registry.getConfigs(subs),
    mapWithConcurrency(subs, 10, (sub) => s.db.getCount(username, [sub], 'reddit')),
  ]);
  const entries = subs
    .map((sub, index) => ({ sub, count: counts[index] ?? 0, config: configs.get(sub) }))
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count || a.sub.localeCompare(b.sub));
  return {
    lines: entries.map((entry) =>
      overviewLine(
        {
          subredditName: entry.sub,
          subredditDisplayName: entry.config?.subredditDisplayName || entry.sub,
          flairWord: entry.config?.flairWord || 'Confirmations',
        },
        username,
        entry.count,
      ),
    ),
    total: entries.reduce((sum, entry) => sum + entry.count, 0),
  };
}

/** Creates the page (unlisted, editable by approved contributors) or updates it if the content changed. */
export async function writeWikiPage(
  s: Services,
  subredditName: string,
  page: string,
  content: string,
  settings: WikiPageSettings = CONFIRMATION_PAGE_SETTINGS,
): Promise<void> {
  const existing = await s.reddit.getWikiPage(subredditName, page);
  if (existing === undefined) {
    await s.reddit.createWikiPage(subredditName, page, content, settings);
  } else if (existing.trim() !== content.trim()) {
    await s.reddit.updateWikiPage(subredditName, page, content);
  }
}

/** wiki_helper.update_confirmation_page() for the subreddit; the hub page is queued. */
export async function updateConfirmationPage(
  s: Services,
  config: SubConfig,
  username: string,
): Promise<void> {
  const content = await formatSwapCountSummary(s, config, username, WIKI_CHARACTER_LIMIT);
  await writeWikiPage(s, config.subredditName, confirmationsWikiPage(username), content);
  await enqueueOverviewRefresh(s.kv, [username], s.now());
}

/** Regenerates r/<hub>/wiki/confirmations/<user>. Must run in the hub installation. */
export async function regenerateOverviewPage(s: Services, username: string): Promise<void> {
  const { lines } = await buildGlobalOverview(s, username);
  const page = confirmationsWikiPage(username);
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
