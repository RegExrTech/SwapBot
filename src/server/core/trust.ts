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

import type { Services } from './services';
import { normalizeSubreddit, splitList } from './text';
import { unique } from './util';

const SUBREDDIT_NAME = /^[a-z0-9_]{2,21}$/;

function formatList(subs: readonly string[]): string {
  return subs.map((sub) => `r/${sub}`).join(', ');
}

/** The editable list, one subreddit per line, to pre-fill the menu form. */
export async function trustedSubredditsText(s: Services): Promise<string> {
  return (await s.registry.listedTrustedSubs()).join('\n');
}

/** What the form can't change, for its description. */
export async function describeTrustedSubreddits(s: Services): Promise<string> {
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
export async function replaceTrustedSubreddits(s: Services, raw: string, by: string): Promise<string> {
  const wanted = unique(splitList(raw).map(normalizeSubreddit).filter((sub) => sub.length > 0));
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
  const summary: string[] = [];
  if (added.length > 0) {
    summary.push(`Added ${formatList(added)}.`);
  }
  if (removed.length > 0) {
    summary.push(`Removed ${formatList(removed)}.`);
  }
  return summary.join(' ');
}
