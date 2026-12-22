/**
 * DM command admins (shown to moderators as "SwapBot admins"): who may run $add,
 * $batch, $transfer and $remove, by private message or from the subreddit's mod
 * menu, and for which subreddits.
 *
 * Moderators of the hub subreddit assign them with the "SwapBot: DM command admins"
 * menu item (main.ts): the form shows the current list, and saving it replaces the
 * list. The legacy import seeds them from each config/<sub>.json `admins` list.
 * Super admins can run commands for every subreddit.
 */

import { keys } from '../db/keys';
import type { KV } from '../db/kv';
import type { Services } from './services';
import { normalizeSubreddit, normalizeUsername } from './text';
import { unique } from './util';

const USERNAME = /^[a-z0-9_-]{2,20}$/;
const SUBREDDIT_NAME = /^[a-z0-9_]{2,21}$/;

/** One user allowed to run DM commands for one subreddit. */
export interface AdminAssignment {
  user: string;
  sub: string;
}

function field(assignment: AdminAssignment): string {
  return `${assignment.user}|${assignment.sub}`;
}

function parseField(value: string): AdminAssignment {
  const [user = '', sub = ''] = value.split('|');
  return { user, sub };
}

function formatAssignment(assignment: AdminAssignment): string {
  return `u/${assignment.user} (r/${assignment.sub})`;
}

/** Every assignment, sorted by username and then subreddit. */
export async function listDmAdmins(kv: KV): Promise<AdminAssignment[]> {
  return (await kv.hKeys(keys.dmAdmins()))
    .map(parseField)
    .sort((a, b) => a.user.localeCompare(b.user) || a.sub.localeCompare(b.sub));
}

export async function isDmAdmin(kv: KV, user: string, sub: string): Promise<boolean> {
  return (await kv.hGet(keys.dmAdmins(), field({ user: user.toLowerCase(), sub: sub.toLowerCase() }))) !== undefined;
}

/**
 * Whether `user` may run $add, $batch, $transfer and $remove for `sub`, by private
 * message or from the mod menu: super admins for every subreddit, DM command admins
 * for the subreddits assigned to them.
 */
export async function canRunCommands(s: Services, user: string, sub: string): Promise<boolean> {
  return s.global.superAdmins.includes(user.toLowerCase()) || (await isDmAdmin(s.kv, user, sub));
}

/** The answer to anyone else (see canRunCommands). */
export function adminOnlyText(sub: string): string {
  return `Only SwapBot admins are authorized to use this command. To become a SwapBot admin for r/${sub}, message u/RegExr.`;
}

/** The subreddits `user` may run DM commands for. */
export async function dmAdminSubreddits(kv: KV, user: string): Promise<string[]> {
  const name = user.toLowerCase();
  return (await listDmAdmins(kv)).filter((assignment) => assignment.user === name).map((assignment) => assignment.sub);
}

/** The current admins, one per line (`u/modone r/edcexchange r/knife_swap`), to pre-fill the menu form. */
export async function dmAdminsText(s: Services): Promise<string> {
  const byUser = new Map<string, string[]>();
  for (const { user, sub } of await listDmAdmins(s.kv)) {
    byUser.set(user, [...(byUser.get(user) ?? []), `r/${sub}`]);
  }
  return [...byUser].map(([user, subs]) => `u/${user} ${subs.join(' ')}`).join('\n');
}

/** Who else can run commands, for the menu form's description. */
export function describeSuperAdmins(s: Services): string {
  const superAdmins = s.global.superAdmins.map((user) => `u/${user}`).join(', ');
  return `Super admins (an app setting) can run commands for every subreddit: ${superAdmins}.`;
}

/**
 * Parses one admin per line: a username followed by the subreddits they may run
 * commands for, e.g. `u/modone r/knife_swap, r/edcexchange`.
 */
function parseAssignments(raw: string): { assignments: AdminAssignment[]; errors: string[] } {
  const assignments: AdminAssignment[] = [];
  const errors: string[] = [];
  for (const line of raw.split('\n')) {
    const [first, ...rest] = line.split(/[\s,]+/).filter((token) => token.length > 0);
    if (!first) {
      continue;
    }
    const user = normalizeUsername(first);
    if (!USERNAME.test(user)) {
      errors.push(`"${first}" is not a valid username.`);
      continue;
    }
    if (rest.length === 0) {
      errors.push(`No subreddit is listed after u/${user}.`);
      continue;
    }
    for (const token of rest) {
      const sub = normalizeSubreddit(token);
      if (SUBREDDIT_NAME.test(sub)) {
        assignments.push({ user, sub });
      } else {
        errors.push(`"${token}" is not a valid subreddit name.`);
      }
    }
  }
  const distinct = unique(assignments.map(field));
  return { assignments: distinct.map(parseField), errors };
}

/**
 * Replaces every assignment with the ones in `raw` (the menu form's text). Returns a
 * message for the moderator describing what changed.
 */
export async function replaceDmAdmins(s: Services, raw: string, by: string): Promise<string> {
  const { assignments, errors } = parseAssignments(raw);
  if (errors.length > 0) {
    return `${errors.slice(0, 3).join(' ')} Nothing was changed.`;
  }
  const wanted = new Set(assignments.map(field));
  const current = await listDmAdmins(s.kv);
  const currentFields = new Set(current.map(field));
  const added = assignments.filter((assignment) => !currentFields.has(field(assignment)));
  const removed = current.filter((assignment) => !wanted.has(field(assignment)));
  if (added.length === 0 && removed.length === 0) {
    return 'No changes.';
  }
  if (added.length > 0) {
    const value = JSON.stringify({ by, at: new Date(s.now()).toISOString() });
    await s.kv.hSet(keys.dmAdmins(), Object.fromEntries(added.map((assignment) => [field(assignment), value])));
  }
  if (removed.length > 0) {
    await s.kv.hDel(keys.dmAdmins(), removed.map(field));
  }
  const addedText = added.map(formatAssignment).join(', ');
  const removedText = removed.map(formatAssignment).join(', ');
  s.log.info(`u/${by} updated the DM command admins. Added: ${addedText || 'none'}. Removed: ${removedText || 'none'}.`);
  const summary: string[] = [];
  if (added.length > 0) {
    summary.push(`Added ${addedText}.`);
  }
  if (removed.length > 0) {
    summary.push(`Removed ${removedText}.`);
  }
  return summary.join(' ');
}
