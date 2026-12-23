/**
 * onAppInstall: SwapBot's super admins get a DM whenever a subreddit installs the app,
 * saying who installed it and whether the subreddit is trusted yet. Until it is,
 * SwapBot answers there that the subreddit isn't authorized.
 */

import { keys } from '../db/keys';
import { setOnce } from './locks';
import type { Services } from './services';
import { truncateSubject } from './text';
import { errorMessage } from './util';

/** Devvit can deliver a trigger more than once: one message per installation is enough. */
const DUPLICATE_WINDOW_SECONDS = 60 * 60;

export async function notifySuperAdminsOfInstall(s: Services, installer: string | undefined): Promise<void> {
  if (!(await setOnce(s.kv, keys.installNotice(s.currentSub), s.now(), DUPLICATE_WINDOW_SECONDS))) {
    return;
  }
  const sub = `r/${(await s.loadCurrentConfig()).subredditDisplayName}`;
  const trust = (await s.registry.isTrusted(s.currentSub))
    ? `${sub} is on the trusted list, so SwapBot is ready to use there.`
    : `${sub} isn't on the trusted list yet, so SwapBot tells users there that the subreddit isn't authorized to use it. To allow it, add it with "SwapBot: trusted subreddits" on r/${s.global.hubSubreddit}.`;
  const text = `${installer ? `u/${installer}` : 'A moderator'} installed SwapBot on ${sub}.\n\n${trust}`;
  for (const admin of s.global.superAdmins) {
    try {
      await s.reddit.sendPrivateMessage({ to: admin, subject: truncateSubject(`SwapBot was installed on ${sub}`), text });
    } catch (error) {
      s.log.warn(`Could not tell u/${admin} about the installation on ${sub}: ${errorMessage(error)}`);
    }
  }
}
