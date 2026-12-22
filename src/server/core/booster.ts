/**
 * Flair booster detection (swap.py check_booster_count()).
 *
 * After a successful confirmation, looks for users with a low score who confirmed
 * many transactions in a short window with other low-score users, and alerts the
 * subreddit's mods via modmail.
 */

import { countFromSummary } from '../db/swapDb';
import type { Services } from './services';
import { singular } from './text';
import { PLATFORMS } from './types';
import type { Platform, SubConfig, Transaction } from './types';

interface RecentTransaction extends Transaction {
  sub: string;
  platform: Platform;
}

interface ValidRecentTransaction extends RecentTransaction {
  partnerCount: number;
}

function sameTransaction(a: RecentTransaction, b: RecentTransaction): boolean {
  return (
    a.sub === b.sub &&
    a.platform === b.platform &&
    a.postId === b.postId &&
    a.commentId === b.commentId &&
    a.partner === b.partner
  );
}

/** Returns true if an alert was sent. */
export async function checkBoosterCount(s: Services, config: SubConfig, username: string): Promise<boolean> {
  const hours = config.boosterCheckHoursThreshold;
  const countThreshold = config.boosterCheckCountThreshold;
  const maxScore = config.boosterCheckMaxScore;
  // Any of the booster_check values being set to 0 disables the check.
  if (!hours || !countThreshold || !maxScore) {
    return false;
  }
  const windowStart = Math.floor(s.now() / 1000) - hours * 60 * 60;

  // swap.py looked at every subreddit; only the ones the user has data in can matter.
  const subs = await s.db.getUserSubsIncludingAliases('reddit', username);
  const summary = await s.db.getUserSummary(subs, username, 'reddit');
  const recent: RecentTransaction[] = [];
  let subTransactionCount = 0;
  for (const [sub, platforms] of Object.entries(summary)) {
    for (const platform of PLATFORMS) {
      const record = platforms[platform];
      if (!record) {
        continue;
      }
      if (sub === config.subredditName) {
        subTransactionCount += record.legacyCount + record.transactions.length;
      }
      for (const tx of record.transactions) {
        if (tx.timestamp > windowStart) {
          recent.push({ ...tx, sub, platform });
        }
      }
    }
  }
  if (recent.length < countThreshold || subTransactionCount >= maxScore) {
    return false;
  }

  const valid: ValidRecentTransaction[] = [];
  for (const tx of recent) {
    const partnerCount = countFromSummary(await s.db.getUserSummary([tx.sub], tx.partner, tx.platform));
    if (partnerCount < maxScore) {
      valid.push({ ...tx, partnerCount });
    }
  }
  if (valid.length < countThreshold) {
    return false;
  }
  // Only alert if the most recent transaction is one of the suspicious ones;
  // otherwise every later confirmation would repeat the same alert.
  const mostRecent = recent.reduce((latest, tx) => (tx.timestamp >= latest.timestamp ? tx : latest));
  if (!valid.some((tx) => sameTransaction(tx, mostRecent))) {
    return false;
  }

  const scope = config.getsFlairFrom.length === 0 ? 'ON THIS SUB ONLY ' : '';
  let message =
    `u/${username} has confirmed [${valid.length} ${config.flairWord}](https://www.reddit.com/r/${config.subredditName}/wiki/confirmations/${username}) ` +
    `within the last ${hours} hours which is above your threshold of ${countThreshold} confirmations in that time period ` +
    `because their flair score of **${subTransactionCount}** ${scope}is below ${maxScore} confirmations.\n\n` +
    'Their recent confirmations are as follows:\n\n';
  for (const tx of valid) {
    if (tx.platform === 'reddit') {
      message += `* u/${tx.partner} ([${tx.partnerCount} ${config.flairWord}](https://www.reddit.com/r/${tx.sub}/wiki/confirmations/${tx.partner})) - [${tx.sub} ${singular(config.flairWord)} - ${tx.postId}](https://www.reddit.com/r/${tx.sub}/comments/${tx.postId}/-/${tx.commentId})\n`;
    } else {
      message += `* ${tx.partner} - Discord transaction from ${tx.sub} - ${tx.postId} - ${tx.commentId}\n`;
    }
  }
  message +=
    '\nThis message does **NOT** mean that the user in question is boosting their flair score, just that they *might* be doing as such. Please take a look and act accordingly.\n\n' +
    'Please reach out directly to u/RegExr if you have any questions.';
  await s.reddit.sendModNotification({
    subredditName: config.subredditName,
    subredditId: config.subredditId,
    subject: 'Potential Flair Booster Found',
    body: message,
  });
  return true;
}
