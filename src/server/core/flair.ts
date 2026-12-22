/**
 * Flair calculation and updates (swap.py update_flair() / update_single_user_flair()).
 *
 * The subreddit where a confirmation happens updates its own flair inline so the
 * reply can show the new flair. Every subreddit that shares flair with it
 * (gives_flair_to), plus the current subreddit's wiki page, is refreshed through
 * that subreddit's flair queue (see core/queues.ts and core/scheduler.ts).
 *
 * Reddit quietly ignores a flair template the subreddit doesn't have, so template IDs
 * from the settings are checked first, and flair problems are reported to the
 * subreddit's mods (reportFlairProblem): otherwise they only show up in the logs.
 */

import { MOD_LIST_CACHE_SECONDS } from './constants';
import { keys } from '../db/keys';
import { queueRolesAfterFlair } from '../discord/roles';
import { setOnce } from './locks';
import { enqueueBulkFlairRefresh, enqueueFlairRefresh } from './queues';
import type { NonUpdatedUser } from './replies';
import type { Services } from './services';
import { pickThreshold } from './thresholds';
import type { SubConfig } from './types';
import { errorMessage, unique } from './util';
import { updateConfirmationPage } from './wiki';

const DAY_MS = 24 * 60 * 60 * 1000;

export type FlairDecision =
  | { action: 'blacklisted' }
  | { action: 'below-threshold'; count: number }
  | {
      action: 'set';
      count: number;
      text: string;
      templateId?: string;
      cssClass?: string;
      /** applyFlair: Reddit refused the update, so the flair didn't change. */
      error?: string;
      /** applyFlair: the flair was set, with a caveat for the moderators. */
      note?: string;
    };

export interface FlairInput {
  username: string;
  count: number;
  ageDays: number;
  isModerator: boolean;
}

/** The pure part of update_single_user_flair(): what flair (if any) the user should get. */
export function computeFlair(config: SubConfig, input: FlairInput): FlairDecision {
  const { username, count, ageDays, isModerator } = input;
  if (config.blackList.includes(username.toLowerCase())) {
    return { action: 'blacklisted' };
  }
  if (count < config.flairThreshold) {
    return { action: 'below-threshold', count };
  }
  let template = pickThreshold(config.flairTemplates, count);
  const title = pickThreshold(config.titles, count);
  const ageTitle = pickThreshold(config.ageTitles, ageDays);
  let text = '';
  // Only non-mods, and mods when display_mod_count is enabled, get counts in their flair.
  if (!isModerator || config.displayModCount) {
    text =
      count === 1 && config.flairWord.endsWith('s')
        ? `1 ${config.flairWord.slice(0, -1)}`
        : `${count} ${config.flairWord}`;
  }
  if (isModerator && config.modFlairWord) {
    template = config.modFlairTemplate;
    text = text ? `${config.modFlairWord} | ${text}` : config.modFlairWord;
  }
  if (title) {
    const fullTitle = ageTitle ? `${ageTitle} ${title}` : title;
    text = text ? `${text} | ${fullTitle}` : fullTitle;
  }
  text = text.trim();
  return template
    ? { action: 'set', count, text, templateId: template }
    : { action: 'set', count, text, cssClass: String(count) };
}

/** Account age in whole days (defaults to 1 like swap.py when it cannot be determined). */
export async function getAccountAgeDays(s: Services, username: string): Promise<number> {
  const key = keys.userCreated(username);
  let createdAtMs = Number((await s.kv.get(key)) ?? Number.NaN);
  if (!Number.isFinite(createdAtMs)) {
    const lookup = await s.reddit.lookupUser(username);
    if (lookup.status === 'ok' && lookup.createdAtMs !== undefined && Number.isFinite(lookup.createdAtMs)) {
      createdAtMs = lookup.createdAtMs;
      await s.kv.set(key, String(createdAtMs));
    }
  }
  if (!Number.isFinite(createdAtMs)) {
    s.log.warn(`Unable to get age for u/${username}. Using a default value instead.`);
    return 1;
  }
  return Math.max(0, Math.floor((s.now() - createdAtMs) / DAY_MS));
}

/** Lowercase moderator names for a subreddit, cached for a few minutes. */
export async function getModerators(s: Services, subredditName: string): Promise<string[]> {
  const key = keys.modList(subredditName);
  const cached = await s.kv.get(key);
  if (cached) {
    try {
      return JSON.parse(cached) as string[];
    } catch {
      // fall through and refetch
    }
  }
  try {
    const moderators = (await s.reddit.getModerators(subredditName)).map((name) => name.toLowerCase());
    await s.kv.set(key, JSON.stringify(moderators), {
      expiration: new Date(s.now() + MOD_LIST_CACHE_SECONDS * 1000),
    });
    return moderators;
  } catch (error) {
    s.log.warn(`Unable to get mod list from ${subredditName} with error ${errorMessage(error)}`);
    return [];
  }
}

/** The score shown on `config`'s flair: confirmations on the sub plus every sub it gets flair from. */
export async function getFlairCount(s: Services, config: SubConfig, username: string): Promise<number> {
  const subs = [config.subredditName, ...(await s.registry.resolveGetsFlairFrom(config))];
  return s.db.getCount(username, subs, 'reddit');
}

/** Sends the configured message_thresholds DM once per user, subreddit and count. */
export async function maybeSendThresholdMessage(
  s: Services,
  config: SubConfig,
  username: string,
  count: number,
): Promise<void> {
  const message = config.messageThresholds[String(count)];
  if (!message) {
    return;
  }
  if (!(await setOnce(s.kv, keys.thresholdMessage(config.subredditName, username, count), s.now()))) {
    return;
  }
  try {
    await s.reddit.sendPrivateMessage({
      to: username,
      subject: `A message from r/${config.subredditDisplayName} regarding your flair score.`,
      text: message,
    });
  } catch (error) {
    s.log.warn(`Unable to send message to u/${username} with content ${message}: ${errorMessage(error)}`);
  }
}

const TEMPLATE_HELP =
  'In SwapBot\'s settings (Mod Tools > Installed apps > SwapBot), use template IDs from Mod Tools > User flair ("Copy ID" on each template) in "Flair templates by score" and "Moderator flair template ID".';
const TEMPLATE_NOTE =
  "The flair template in SwapBot's settings isn't one of this subreddit's user flair templates, so the flair was set as plain text.";

/** Reads the subreddit's user flair template IDs from Reddit and caches them for a few minutes. */
async function fetchFlairTemplates(s: Services, sub: string): Promise<string[]> {
  const ids = await s.reddit.getUserFlairTemplateIds(sub);
  await s.kv.set(keys.flairTemplates(sub), JSON.stringify(ids), {
    expiration: new Date(s.now() + MOD_LIST_CACHE_SECONDS * 1000),
  });
  return ids;
}

/** Whether the subreddit has this user flair template. True if Reddit can't be asked: never block flair over it. */
async function hasFlairTemplate(s: Services, sub: string, templateId: string): Promise<boolean> {
  try {
    const cached = await s.kv.get(keys.flairTemplates(sub));
    const ids = cached ? (JSON.parse(cached) as string[]) : await fetchFlairTemplates(s, sub);
    return ids.includes(templateId);
  } catch (error) {
    s.log.warn(`Unable to get the user flair templates of r/${sub}: ${errorMessage(error)}`);
    return true;
  }
}

/**
 * Logs a flair problem and tells the subreddit's mods by modmail, at most once a day:
 * otherwise flair problems only show up in the app's logs.
 */
export async function reportFlairProblem(s: Services, config: SubConfig, problem: string): Promise<void> {
  s.log.error(`r/${config.subredditName}: ${problem}`);
  if (!(await setOnce(s.kv, keys.flairProblemNotice(config.subredditName), s.now(), DAY_MS / 1000))) {
    return;
  }
  try {
    await s.reddit.sendModNotification({
      subredditName: config.subredditName,
      subredditId: config.subredditId,
      subject: `SwapBot: a problem updating flair on r/${config.subredditDisplayName}`,
      body:
        `${problem}\n\n` +
        'SwapBot sends this message at most once a day while flair updates have problems. Once it is fixed, refresh a user with "SwapBot: refresh a user\'s flair", or ask one of your SwapBot admins to run "SwapBot: refresh everyone\'s flair".',
    });
  } catch (error) {
    s.log.warn(`Could not tell r/${config.subredditName}'s mods about the flair problem: ${errorMessage(error)}`);
  }
}

/**
 * update_single_user_flair() for the subreddit this installation runs on.
 * With `updateWikiAndNotify`, also rewrites the wiki page and sends threshold DMs.
 */
export async function applyFlair(
  s: Services,
  config: SubConfig,
  username: string,
  options: { updateWikiAndNotify: boolean },
): Promise<FlairDecision> {
  const user = username.toLowerCase();
  const [count, ageDays, moderators] = await Promise.all([
    getFlairCount(s, config, user),
    getAccountAgeDays(s, user),
    getModerators(s, config.subredditName),
  ]);
  try {
    // The legacy bot updated Discord roles here too (see discord/roles.ts).
    await queueRolesAfterFlair(s, config, user);
  } catch (error) {
    s.log.warn(`Queueing the Discord role update failed for u/${user}: ${errorMessage(error)}`);
  }
  let decision = computeFlair(config, { username: user, count, ageDays, isModerator: moderators.includes(user) });
  if (decision.action !== 'set') {
    return decision;
  }
  if (decision.templateId && !(await hasFlairTemplate(s, config.subredditName, decision.templateId))) {
    // Reddit would quietly ignore the update, so set the flair as plain text instead.
    await reportFlairProblem(
      s,
      config,
      `Flair template ${decision.templateId} in SwapBot's settings isn't one of r/${config.subredditDisplayName}'s user flair templates, so u/${user}'s flair was set as plain text ("${decision.text}") instead. ${TEMPLATE_HELP}`,
    );
    decision = { action: 'set', count: decision.count, text: decision.text, cssClass: String(decision.count), note: TEMPLATE_NOTE };
  }
  try {
    await s.reddit.setUserFlair({
      subredditName: config.subredditName,
      username: user,
      text: decision.text,
      ...(decision.templateId ? { flairTemplateId: decision.templateId } : {}),
      ...(decision.cssClass ? { cssClass: decision.cssClass } : {}),
    });
  } catch (error) {
    const reason = errorMessage(error);
    await reportFlairProblem(s, config, `SwapBot couldn't set u/${user}'s flair to "${decision.text}". Reddit said: ${reason}`);
    decision = { ...decision, error: reason };
  }
  if (options.updateWikiAndNotify) {
    // The DM goes first: it is idempotent and must not depend on the wiki write succeeding.
    await maybeSendThresholdMessage(s, config, user, count);
    await updateConfirmationPage(s, config, user);
  }
  return decision;
}

/**
 * Reddit can accept a flair update and still not apply it, so "refresh a user's flair"
 * reads the flair back. Returns what went wrong (also reported to the mods), or
 * undefined if the flair is right or can't be read.
 */
export async function checkFlairApplied(
  s: Services,
  config: SubConfig,
  username: string,
  text: string,
): Promise<string | undefined> {
  let current: string;
  try {
    current = await s.reddit.getUserFlairText(config.subredditName, username);
  } catch (error) {
    s.log.warn(`Could not read u/${username}'s flair back: ${errorMessage(error)}`);
    return undefined;
  }
  if (current.trim() === text.trim()) {
    return undefined;
  }
  const problem = `Reddit accepted SwapBot's update of u/${username}'s flair to "${text}" but didn't apply it (the flair is ${current ? `"${current}"` : 'empty'}). Check that u/${s.appUsername} is a moderator of r/${config.subredditDisplayName} with permission to manage flair.`;
  await reportFlairProblem(s, config, problem);
  return problem;
}

/**
 * For the settings page: why some of these template IDs can't be used, or undefined if
 * they all can. Reads the templates fresh (a mod may have just made one) and updates
 * the cache that applyFlair uses.
 */
export async function unknownFlairTemplates(s: Services, ids: readonly string[]): Promise<string | undefined> {
  if (ids.length === 0) {
    return undefined;
  }
  const templates = await fetchFlairTemplates(s, s.currentSub);
  const unknown = unique(ids).filter((id) => !templates.includes(id));
  if (unknown.length === 0) {
    return undefined;
  }
  return `${unknown.join(', ')} ${unknown.length === 1 ? "isn't one of" : "aren't"} this subreddit's user flair templates. Copy each template's ID from Mod Tools > User flair.`;
}

export interface InlineFlairResult {
  /** Users below the flair threshold (listed in the confirmation reply). */
  nonUpdatedUsers: NonUpdatedUser[];
  /** username -> new flair text on the current subreddit. */
  flairTexts: Map<string, string>;
}

/** Updates flair on the current subreddit only; used to build the confirmation reply. */
export async function updateFlairInline(
  s: Services,
  config: SubConfig,
  usernames: readonly string[],
): Promise<InlineFlairResult> {
  const result: InlineFlairResult = { nonUpdatedUsers: [], flairTexts: new Map() };
  for (const username of unique(usernames.map((name) => name.toLowerCase()))) {
    const decision = await applyFlair(s, config, username, { updateWikiAndNotify: false });
    if (decision.action === 'below-threshold') {
      result.nonUpdatedUsers.push({ username, count: decision.count });
    } else if (decision.action === 'set' && decision.text) {
      result.flairTexts.set(username, decision.text);
    }
  }
  return result;
}

/**
 * Queues a full refresh (flair, wiki page, threshold DMs) of `usernames` on the
 * current subreddit and on every active subreddit that gets flair from it.
 */
export async function enqueueFlairFanout(
  s: Services,
  config: SubConfig,
  usernames: readonly string[],
): Promise<void> {
  const targets = unique([
    config.subredditName,
    ...(await s.registry.resolveGivesFlairTo(config.subredditName, s.now())),
  ]);
  await Promise.all(targets.map((sub) => enqueueFlairRefresh(s.kv, sub, usernames, s.now())));
}

/**
 * "SwapBot: refresh everyone's flair" (mod menu, like swap.py's
 * tools/assign_all_flair.py): queues every user with confirmations on this subreddit
 * for a flair update. The scheduler works through them a batch at a time after all
 * other work, and only sets flair: wiki pages and threshold messages are left alone.
 * Returns how many users were queued.
 */
export async function refreshEveryonesFlair(s: Services, config: SubConfig): Promise<number> {
  const users = await s.db.getSubUsers(config.subredditName, 'reddit');
  await enqueueBulkFlairRefresh(s.kv, config.subredditName, users, s.now());
  return users.length;
}
