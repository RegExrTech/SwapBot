/**
 * Announcements from the hub (like swap.py's tools/announcement.py).
 *
 * "SwapBot: message subreddits" on the hub queues a message for every listed
 * subreddit, and each subreddit's own installation posts it to its modmail on its
 * next scheduler run: an installation only writes to its own subreddit.
 */

import { ACTIVE_SUBREDDIT_WINDOW_MS } from './constants';
import type { Announcement } from './queues';
import { enqueueAnnouncement } from './queues';
import type { Services } from './services';
import { normalizeSubreddit, plural, shortSubredditList } from './text';
import type { SubConfig } from './types';
import { errorMessage, unique } from './util';

/** Reddit's limits for modmail subjects and messages. */
const MAX_SUBJECT_LENGTH = 100;
const MAX_BODY_LENGTH = 10_000;
const SUBREDDIT_NAME = /^[a-z0-9_]{2,21}$/;

/** Subreddits with a live installation (it published a heartbeat recently, so it drains its queues). */
async function liveInstallations(s: Services): Promise<Set<string>> {
  const heartbeats = await s.registry.listSubs();
  const configs = await s.registry.getConfigs([...heartbeats.keys()]);
  const live = new Set<string>();
  for (const [sub, config] of configs) {
    if (config.installed && s.now() - (heartbeats.get(sub) ?? 0) <= ACTIVE_SUBREDDIT_WINDOW_MS) {
      live.add(sub);
    }
  }
  return live;
}

/** The menu form's default "To": every trusted subreddit with SwapBot installed, except the hub. */
export async function defaultAnnouncementTargets(s: Services): Promise<string> {
  const trusted = await s.registry.trustedSubs();
  return [...(await liveInstallations(s))]
    .filter((sub) => trusted.has(sub) && sub !== s.global.hubSubreddit)
    .sort()
    .map((sub) => `r/${sub}`)
    .join('\n');
}

/** Queues the message for every subreddit in `to`. Returns the answer for the moderator. */
export async function queueAnnouncement(
  s: Services,
  input: { to: string; subject: string; body: string; by: string },
): Promise<string> {
  const subject = input.subject.trim();
  const body = input.body.trim();
  if (!subject || !body) {
    return 'Please fill in both the subject and the message.';
  }
  if (subject.length > MAX_SUBJECT_LENGTH) {
    return `The subject can be at most ${MAX_SUBJECT_LENGTH} characters.`;
  }
  if (body.length > MAX_BODY_LENGTH) {
    return `The message can be at most ${MAX_BODY_LENGTH} characters.`;
  }
  const listed = unique(input.to.split(/[\s,]+/).map(normalizeSubreddit).filter((sub) => sub.length > 0));
  const invalid = listed.filter((sub) => !SUBREDDIT_NAME.test(sub));
  if (invalid.length > 0) {
    return `"${invalid[0]}" is not a valid subreddit name. Nothing was sent.`;
  }
  if (listed.length === 0) {
    return 'Please list at least one subreddit under "To".';
  }
  const live = await liveInstallations(s);
  const targets = listed.filter((sub) => live.has(sub));
  const skipped = listed.filter((sub) => !live.has(sub));
  const announcement: Announcement = { subject, body, by: input.by, at: s.now() };
  await Promise.all(targets.map((sub) => enqueueAnnouncement(s.kv, sub, announcement, s.now())));
  s.log.info(`u/${input.by} sent "${subject}" to ${targets.length} subreddits`);
  const notSent = skipped.length > 0 ? ` Not sent to ${shortSubredditList(skipped)}: SwapBot isn't installed there.` : '';
  return targets.length > 0
    ? `Sending to ${plural(targets.length, 'subreddit')} within a minute.${notSent}`
    : `Nothing was sent.${notSent}`;
}

/** Posts a queued announcement to this subreddit's modmail (scheduler, in `config`'s installation). */
export async function sendAnnouncement(s: Services, config: SubConfig, member: string): Promise<void> {
  let announcement: Announcement;
  try {
    announcement = JSON.parse(member) as Announcement;
  } catch (error) {
    s.log.warn(`Skipping an unreadable announcement: ${errorMessage(error)}`);
    return;
  }
  await s.reddit.sendModNotification({
    subredditName: config.subredditName,
    subredditId: config.subredditId,
    subject: announcement.subject,
    body: announcement.body,
  });
  s.log.info(`Posted "${announcement.subject}" from u/${announcement.by} to r/${config.subredditName}'s modmail`);
}
