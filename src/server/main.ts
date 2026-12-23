/**
 * SwapBot on Devvit: server entry point.
 *
 * Every entry point declared in devvit.json is handled here:
 *
 *   triggers   POST /internal/triggers/on-comment-create   every new comment (replaces polling)
 *              POST /internal/triggers/on-app-install       publish this subreddit's config, tell the super admins
 *              POST /internal/triggers/on-app-upgrade       publish this subreddit's config
 *   scheduler  POST /internal/scheduler/process-queues     every minute: queues, heartbeat, import
 *              POST /internal/scheduler/poll-inbox         every minute: DM commands/lookups
 *              POST /internal/scheduler/legacy-import      extra import runs while an import is running
 *   settings   POST /internal/settings/validate/:kind      install-settings validation
 *   menu/form  POST /internal/menu/*, /internal/form/*     moderator tools, SwapBot admin tools, hub tools (trusted
 *                                                          subreddits, DM command admins, Discord servers, Discord
 *                                                          unlinking, messages to subreddits, legacy import)
 *
 * The business logic lives in ./core and talks to Reddit/Redis through the
 * adapters in ./devvit, so it can be unit tested without the Devvit runtime.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createServer, getServerPort, scheduler } from '@devvit/web/server';
import type { SettingsValidationResponse, UiResponse } from '@devvit/web/shared';

import { removeUserHistory, runCommand, transferUserEverywhere } from './core/commands';
import { adminOnlyText, canRunCommands, describeSuperAdmins, dmAdminsText, replaceDmAdmins } from './core/admins';
import { defaultAnnouncementTargets, queueAnnouncement } from './core/announcements';
import { handleNewComment, reprocessComment } from './core/comments';
import type { CommentRef, ReprocessOutcome } from './core/comments';
import { SETTING_VALIDATORS, flairTemplateIdsInSetting } from './core/config';
import { WORK_BUDGET_MS } from './core/constants';
import {
  applyFlair,
  checkFlairApplied,
  enqueueFlairFanout,
  getModerators,
  refreshEveryonesFlair,
  unknownFlairTemplates,
} from './core/flair';
import { describeImport, getImportState, runImportStep, startImport } from './core/importer';
import { notifySuperAdminsOfInstall } from './core/installs';
import { isReady, markReady, NOT_READY_MESSAGE } from './core/readiness';
import { BULK_FLAIR_BATCH, publishCurrentConfig, runInboxTick, runQueueTick } from './core/scheduler';
import { consoleLogger } from './core/services';
import type { Services } from './core/services';
import { bareId, commentFullname, isShortShareLink, normalizeUsername, parseCommentReference, plural } from './core/text';
import { describeTrustedSubreddits, replaceTrustedSubreddits, trustedSubredditsText } from './core/trust';
import { errorMessage } from './core/util';
import { keys } from './db/keys';
import { describeError } from './devvit/kv';
import { buildServices } from './devvit/services';
import { unlinkAccounts } from './discord/pairing';
import { describeDiscordServers, discordServersText, replaceDiscordServers } from './discord/servers';

const app = express();
app.use(express.json({ limit: '2mb' }));

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
  return value && typeof value === 'object' ? (value as Json) : {};
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

/** Registers a POST handler that always answers with JSON, logging failures. */
function post(path: string, handler: (req: Request) => Promise<Json | void>, fallback: Json): void {
  app.post(path, async (req: Request, res: Response) => {
    try {
      res.json((await handler(req)) ?? fallback);
    } catch (error) {
      consoleLogger.error(`${path} failed: ${describeError(error)}`);
      res.json(fallback);
    }
  });
}

const OK: Json = { status: 'ok' };

// --------------------------------------------------------------------- triggers

/** Extracts what we need from the onCommentCreate payload ({comment, author, post, subreddit}). */
function parseCommentCreate(body: unknown): (CommentRef & { subredditName: string }) | undefined {
  const root = asObject(body);
  const event = asObject(root.event ?? root);
  const comment = asObject(event.comment);
  const id = asText(comment.id);
  if (!id) {
    return undefined;
  }
  return {
    id: commentFullname(id),
    parentId: asText(comment.parentId),
    postId: asText(comment.postId) || asText(asObject(event.post).id),
    authorName: asText(asObject(event.author).name),
    body: asText(comment.body),
    subredditName: asText(asObject(event.subreddit).name),
  };
}

post(
  '/internal/triggers/on-comment-create',
  async (req) => {
    const event = parseCommentCreate(req.body);
    if (!event) {
      return;
    }
    const s = await buildServices(event.subredditName || undefined);
    let ref: CommentRef = event;
    // Classification needs fullnames (t1_/t3_); load the comment if the payload lacks them.
    if (!ref.authorName || !/^t[13]_/.test(ref.parentId) || !ref.postId) {
      const comment = await s.reddit.getComment(event.id);
      if (!comment) {
        return;
      }
      ref = comment;
    }
    await handleNewComment(s, ref);
  },
  OK,
);

post(
  '/internal/triggers/on-app-install',
  async (req) => {
    // The payload is {installer, subreddit}: Devvit's AppInstall event.
    const event = asObject(req.body);
    const s = await buildServices(asText(asObject(event.subreddit).name) || undefined);
    await publishCurrentConfig(s);
    await notifySuperAdminsOfInstall(s, asText(asObject(event.installer).name).toLowerCase() || undefined);
  },
  OK,
);
post('/internal/triggers/on-app-upgrade', async () => publishCurrentConfig(await buildServices()), OK);

// -------------------------------------------------------------------- scheduler

/**
 * The legacy import advances about 20 seconds (WORK_BUDGET_MS) per run: once in every
 * process-queues run, plus the extra legacy-import runs scheduled here, so that it runs
 * continuously. If scheduling fails, the import still advances once a minute.
 */
async function scheduleImportRuns(runAtMs: number[]): Promise<void> {
  for (const runAt of runAtMs) {
    try {
      await scheduler.runJob({ name: 'legacy-import', runAt: new Date(runAt) });
    } catch (error) {
      consoleLogger.warn(`Could not schedule a legacy import run: ${describeError(error)}`);
    }
  }
}

post(
  '/internal/scheduler/process-queues',
  async () => {
    const summary = await runQueueTick(await buildServices());
    if (summary.importRunning) {
      // This run imported for up to WORK_BUDGET_MS; two more runs fill the rest of the minute.
      const next = Date.now() + 1000;
      await scheduleImportRuns([next, next + WORK_BUDGET_MS]);
    }
    return { status: 'ok', ...summary };
  },
  OK,
);

post(
  '/internal/scheduler/legacy-import',
  async () => {
    const s = await buildServices();
    return { status: 'ok', importCommands: await runImportStep(s, s.now() + WORK_BUDGET_MS) };
  },
  OK,
);

post(
  '/internal/scheduler/poll-inbox',
  async () => ({ status: 'ok', handled: await runInboxTick(await buildServices()) }),
  OK,
);

// --------------------------------------------------------- settings validation

app.post('/internal/settings/validate/:kind', async (req: Request, res: Response) => {
  let result: SettingsValidationResponse = { success: true };
  try {
    const kind = asText(req.params.kind);
    const value = asObject(req.body).value;
    const error = SETTING_VALIDATORS[kind]?.(value) ?? (await checkFlairTemplates(kind, value));
    if (error) {
      result = { success: false, error };
    }
  } catch (error) {
    consoleLogger.error(`Settings validation failed: ${errorMessage(error)}`);
  }
  res.json(result);
});

/**
 * Template IDs must be the subreddit's own user flair templates: Reddit quietly ignores
 * others. Saving is never blocked because Reddit couldn't be asked.
 */
async function checkFlairTemplates(kind: string, value: unknown): Promise<string | undefined> {
  const ids = flairTemplateIdsInSetting(kind, value);
  if (ids.length === 0) {
    return undefined;
  }
  try {
    return await unknownFlairTemplates(await buildServices(), ids);
  } catch (error) {
    consoleLogger.warn(`Could not check the flair template IDs: ${describeError(error)}`);
    return undefined;
  }
}

// ------------------------------------------------------------- moderator tools

function toast(text: string): UiResponse {
  return { showToast: text.length > 300 ? `${text.slice(0, 297)}...` : text };
}

const UNAUTHORIZED_SUBREDDIT_TOAST =
  'This subreddit is not authorized to use this bot. Please reach out to u/RegExr to get started.';

/**
 * Registers a menu item or form endpoint. Only moderators use these, so a failure
 * shows them the reason (it is logged too) instead of a bare error.
 */
function ui(path: string, handler: (req: Request) => Promise<UiResponse>): void {
  app.post(path, async (req: Request, res: Response) => {
    consoleLogger.info(`${path} requested`);
    try {
      res.json(await handler(req));
    } catch (error) {
      const reason = describeError(error);
      consoleLogger.error(`${path} failed: ${reason}`);
      res.json(toast(`Something went wrong: ${reason}`));
    }
  });
}

/** Form submissions carry the field values either directly or under `values`. */
function formValues(body: unknown): Json {
  const root = asObject(body);
  return root.values && typeof root.values === 'object' ? asObject(root.values) : root;
}

/** Defense in depth: menu items are moderator-only in devvit.json, but verify anyway. */
async function currentModerator(s: Services): Promise<string | undefined> {
  const username = await s.reddit.getCurrentUsername();
  if (!username) {
    return undefined;
  }
  return (await getModerators(s, s.currentSub)).includes(username) ? username : undefined;
}

/** Who may use a menu item: their username, or the toast explaining why they can't. */
type CheckResult = { username: string } | { denied: UiResponse };

/** Refresh flair and the process-comment tools are for every moderator of the subreddit. */
async function checkModerator(s: Services): Promise<CheckResult> {
  const username = await currentModerator(s);
  return username ? { username } : { denied: toast('Only moderators of this subreddit can do that.') };
}

/**
 * The $command menu items (add, add legacy, transfer, remove), refresh everyone's
 * flair and remove a user's history are only for the subreddit's SwapBot admins:
 * moderators who are DM command admins for it (assigned on the hub), or super admins.
 */
async function checkCommandAdmin(s: Services): Promise<CheckResult> {
  const check = await checkModerator(s);
  if ('denied' in check) {
    return check;
  }
  if (!(await canRunCommands(s, check.username, s.currentSub))) {
    return { denied: toast(adminOnlyText(s.currentSub)) };
  }
  return check;
}

/**
 * The checks shared by the tools that change this subreddit's data: `check` passes,
 * the legacy import is done, and the subreddit is trusted. Returns the services and
 * the moderator's username, or the toast explaining why the tool can't run.
 */
async function servicesFor(
  check: (s: Services) => Promise<CheckResult>,
): Promise<{ s: Services; username: string } | { denied: UiResponse }> {
  const s = await buildServices();
  const result = await check(s);
  if ('denied' in result) {
    return result;
  }
  if (!(await isReady(s))) {
    return { denied: toast(NOT_READY_MESSAGE) };
  }
  if (!(await s.registry.isTrusted(s.currentSub))) {
    return { denied: toast(UNAUTHORIZED_SUBREDDIT_TOAST) };
  }
  return { s, username: result.username };
}

/** Opens a SwapBot admin form, or tells the moderator why they can't use it. */
async function commandForm(showForm: NonNullable<UiResponse['showForm']>): Promise<UiResponse> {
  const check = await checkCommandAdmin(await buildServices());
  return 'denied' in check ? check.denied : { showForm };
}

/** Runs a `$command` on behalf of the moderator using the menu and shows the outcome. */
async function runMenuCommand(body: string): Promise<UiResponse> {
  const s = await buildServices();
  const check = await checkCommandAdmin(s);
  if ('denied' in check) {
    return check.denied;
  }
  if (!(await isReady(s))) {
    return toast(NOT_READY_MESSAGE);
  }
  const reply = await runCommand(s, await s.loadCurrentConfig(), { username: check.username }, body);
  // Drop the DM-syntax help that follows error messages.
  return toast(reply.split('\n\n')[0] ?? reply);
}

function usernameArg(value: unknown): string {
  return `u/${normalizeUsername(asText(value))}`;
}

ui('/internal/menu/add-confirmation', async () =>
  commandForm({
    name: 'addConfirmationForm',
    form: {
      title: 'SwapBot: add a confirmation manually',
      description:
        'Credits the requester for a trade whose partner never replied ($add). Only the requester gets credit.',
      acceptLabel: 'Add confirmation',
      fields: [
        { type: 'string', name: 'requester', label: 'Requester (gets the credit)', required: true },
        { type: 'string', name: 'partner', label: 'Unresponsive partner', required: true },
        { type: 'string', name: 'link', label: 'Link to the comment that tagged the bot', required: true },
      ],
    },
  }),
);

ui('/internal/form/add-confirmation', async (req) => {
  const values = formValues(req.body);
  return runMenuCommand(
    `$add ${usernameArg(values.requester)} ${usernameArg(values.partner)} ${asText(values.link).trim()}`,
  );
});

ui('/internal/menu/add-legacy', async () =>
  commandForm({
    name: 'addLegacyForm',
    form: {
      title: 'SwapBot: add legacy confirmations',
      description: 'Adds 1-10 confirmations that happened before the bot existed ($batch).',
      acceptLabel: 'Add',
      fields: [
        { type: 'string', name: 'username', label: 'Username', required: true },
        { type: 'number', name: 'count', label: 'Number of confirmations (1-10)', defaultValue: 1, required: true },
      ],
    },
  }),
);

ui('/internal/form/add-legacy', async (req) => {
  const values = formValues(req.body);
  return runMenuCommand(`$batch ${usernameArg(values.username)} ${asText(values.count).trim()}`);
});

ui('/internal/menu/transfer-user', async () =>
  commandForm({
    name: 'transferUserForm',
    form: {
      title: "SwapBot: transfer a user's history",
      description: 'Moves every confirmation on this subreddit from one account to another ($transfer).',
      acceptLabel: 'Transfer',
      fields: [
        { type: 'string', name: 'oldUsername', label: 'Old username', required: true },
        { type: 'string', name: 'newUsername', label: 'New username', required: true },
        {
          type: 'boolean',
          name: 'everywhere',
          label: 'On every subreddit (SwapBot super admins only)',
          helpText: 'Moves the history on every subreddit that uses SwapBot, not just this one.',
          defaultValue: false,
        },
      ],
    },
  }),
);

ui('/internal/form/transfer-user', async (req) => {
  const values = formValues(req.body);
  if (values.everywhere !== true) {
    return runMenuCommand(`$transfer ${usernameArg(values.oldUsername)} ${usernameArg(values.newUsername)}`);
  }
  const tool = await servicesFor(checkCommandAdmin);
  if ('denied' in tool) {
    return tool.denied;
  }
  const { s, username } = tool;
  const reply = await transferUserEverywhere(
    s,
    await s.loadCurrentConfig(),
    { username },
    asText(values.oldUsername),
    asText(values.newUsername),
  );
  return toast(reply);
});

ui('/internal/menu/remove-confirmation', async (req) => {
  const s = await buildServices();
  const check = await checkCommandAdmin(s);
  if ('denied' in check) {
    return check.denied;
  }
  const targetId = asText(asObject(req.body).targetId);
  const comment = targetId ? await s.reddit.getComment(targetId) : undefined;
  if (!comment) {
    return toast('Could not load that comment.');
  }
  const link = `https://www.reddit.com/r/${s.currentSub}/comments/${bareId(comment.postId)}/-/${bareId(comment.id)}`;
  return {
    showForm: {
      name: 'removeConfirmationForm',
      form: {
        title: 'SwapBot: remove a confirmation',
        description:
          'Removes the confirmation recorded for this comment from both users ($remove). Use it on the comment that tagged the bot or on the confirming reply.',
        acceptLabel: 'Remove',
        fields: [{ type: 'string', name: 'link', label: 'Comment that tagged the bot', defaultValue: link, required: true }],
      },
    },
  };
});

ui('/internal/form/remove-confirmation', async (req) =>
  runMenuCommand(`$remove ${asText(formValues(req.body).link).trim()}`),
);

const REPROCESS_TOASTS: Record<ReprocessOutcome, string> = {
  queued: 'SwapBot will handle this comment within a minute, as if it had just been posted.',
  handled: 'SwapBot has already handled this comment, so there is nothing to redo.',
  ignored:
    "There's nothing to process: this comment doesn't tag SwapBot (or one of this subreddit's old bot usernames), and it isn't the tagged partner replying to a comment that does.",
  missing: 'Could not load that comment.',
  'other-subreddit': 'That comment is on another subreddit. Use this on that subreddit instead.',
  disabled: "SwapBot is turned off in this subreddit's settings.",
};

/** Handles a comment the bot missed (posted before the app was installed, say). */
ui('/internal/menu/process-comment', async (req) => {
  const tool = await servicesFor(checkModerator);
  if ('denied' in tool) {
    return tool.denied;
  }
  const { s } = tool;
  const outcome = await reprocessComment(s, await s.loadCurrentConfig(), asText(asObject(req.body).targetId));
  return toast(REPROCESS_TOASTS[outcome]);
});

/** The most comments one "process comments" submission handles (each takes a few lookups). */
const MAX_COMMENTS_PER_SUBMISSION = 50;

type ProcessCommentsOutcome = ReprocessOutcome | 'short-link' | 'not-a-comment';

/** How each outcome is counted when several comments are processed at once. */
const PROCESSED_SUMMARY: Record<ProcessCommentsOutcome, string> = {
  queued: 'queued (SwapBot handles them within a minute)',
  handled: 'already handled',
  ignored: "don't involve SwapBot",
  missing: "couldn't be loaded",
  'other-subreddit': 'are on another subreddit',
  disabled: 'skipped because SwapBot is turned off here',
  'short-link': 'are short share links (open them and copy the full address instead)',
  'not-a-comment': "aren't links to comments or comment IDs",
};

function describeProcessed(outcomes: ProcessCommentsOutcome[]): string {
  const [only] = outcomes;
  if (outcomes.length === 1 && only) {
    switch (only) {
      case 'short-link':
        return "That's a short share link, which doesn't include the comment. Open it, then copy the full address from your browser (it contains /comments/).";
      case 'not-a-comment':
        return "That isn't a link to a comment or a comment ID.";
      default:
        return REPROCESS_TOASTS[only];
    }
  }
  const counts = new Map<ProcessCommentsOutcome, number>();
  for (const outcome of outcomes) {
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  }
  const parts = [...counts].map(([outcome, count]) => `${count} ${PROCESSED_SUMMARY[outcome]}`);
  return `Processed ${outcomes.length} comments: ${parts.join(', ')}.`;
}

ui('/internal/menu/process-comments', async () => ({
  showForm: {
    name: 'processCommentsForm',
    form: {
      title: 'SwapBot: process comments',
      description:
        'Handles comments SwapBot missed (posted before it was installed, say) as if they had just been posted. Comments it already handled are left alone. On a comment itself, "SwapBot: process this comment" in its menu does the same.',
      acceptLabel: 'Process',
      fields: [
        {
          type: 'paragraph',
          name: 'comments',
          label: 'Links to the comments (or their IDs), one per line',
          helpText: 'On each comment, choose Share, then Copy link, and paste the link here.',
          required: true,
        },
      ],
    },
  },
}));

ui('/internal/form/process-comments', async (req) => {
  const tool = await servicesFor(checkModerator);
  if ('denied' in tool) {
    return tool.denied;
  }
  const { s } = tool;
  const config = await s.loadCurrentConfig();
  if (!config.enabled) {
    return toast(REPROCESS_TOASTS.disabled);
  }
  // Links never contain spaces, so any whitespace separates them.
  const entries = [...new Set(asText(formValues(req.body).comments).split(/\s+/).filter((entry) => entry.length > 0))];
  if (entries.length === 0) {
    return toast('Please paste a link to a comment.');
  }
  if (entries.length > MAX_COMMENTS_PER_SUBMISSION) {
    return toast(`Please paste at most ${MAX_COMMENTS_PER_SUBMISSION} comments at a time.`);
  }
  const outcomes: ProcessCommentsOutcome[] = [];
  for (const entry of entries) {
    const commentId = isShortShareLink(entry) ? undefined : parseCommentReference(entry);
    if (commentId) {
      outcomes.push(await reprocessComment(s, config, commentId));
    } else {
      outcomes.push(isShortShareLink(entry) ? 'short-link' : 'not-a-comment');
    }
  }
  return toast(describeProcessed(outcomes));
});

ui('/internal/menu/refresh-flair', async () => ({
  showForm: {
    name: 'refreshFlairForm',
    form: {
      title: "SwapBot: refresh a user's flair",
      description: "Recalculates the user's flair and wiki page from the database.",
      acceptLabel: 'Refresh',
      fields: [{ type: 'string', name: 'username', label: 'Username', required: true }],
    },
  },
}));

ui('/internal/form/refresh-flair', async (req) => {
  const tool = await servicesFor(checkModerator);
  if ('denied' in tool) {
    return tool.denied;
  }
  const { s } = tool;
  const username = normalizeUsername(asText(formValues(req.body).username));
  if (!username) {
    return toast('Please enter a username.');
  }
  const config = await s.loadCurrentConfig();
  const decision = await applyFlair(s, config, username, { updateWikiAndNotify: true });
  await enqueueFlairFanout(s, config, [username]);
  switch (decision.action) {
    case 'set': {
      // Only claim success once Reddit has really changed the flair.
      if (decision.error) {
        return toast(`Couldn't set u/${username}'s flair to "${decision.text}". Reddit said: ${decision.error}`);
      }
      const notApplied = await checkFlairApplied(s, config, username, decision.text);
      if (notApplied) {
        return toast(notApplied);
      }
      return toast(`u/${username} -> ${decision.text || '(no text)'}${decision.note ? `. ${decision.note}` : ''}`);
    }
    case 'below-threshold':
      return toast(`u/${username} has ${decision.count} ${config.flairWord}, below the flair threshold.`);
    default:
      return toast(`u/${username} is on the flair black list, so their flair was not changed.`);
  }
});

/** "about a minute", "about 20 minutes", "about 3 hours". */
function roughDuration(minutes: number): string {
  if (minutes <= 1) {
    return 'about a minute';
  }
  return minutes < 90 ? `about ${Math.round(minutes)} minutes` : `about ${Math.round(minutes / 60)} hours`;
}

/** Recalculates the flair of everyone with confirmations here (swap.py's tools/assign_all_flair.py). */
ui('/internal/menu/refresh-all-flair', async () => {
  const tool = await servicesFor(checkCommandAdmin);
  if ('denied' in tool) {
    return tool.denied;
  }
  const { s, username } = tool;
  const config = await s.loadCurrentConfig();
  if (!config.enabled) {
    return toast(REPROCESS_TOASTS.disabled);
  }
  const where = `r/${config.subredditDisplayName}`;
  const left = await s.kv.zCard(keys.bulkFlairQueue(config.subredditName));
  if (left > 0) {
    return toast(`SwapBot is already refreshing everyone's flair on ${where}: ${plural(left, 'user')} to go.`);
  }
  const count = await refreshEveryonesFlair(s, config);
  if (count === 0) {
    return toast(`Nobody has confirmations on ${where} yet, so there is no flair to refresh.`);
  }
  s.log.info(`u/${username} started a flair refresh of ${plural(count, 'user')} on ${where}`);
  return toast(
    `Refreshing the flair of ${plural(count, 'user')} on ${where} in the background, ${BULK_FLAIR_BATCH} a minute (${roughDuration(count / BULK_FLAIR_BATCH)}). Wiki pages are left alone and nobody is messaged.`,
  );
});

ui('/internal/menu/remove-user', async () =>
  commandForm({
    name: 'removeUserForm',
    form: {
      title: "SwapBot: remove a user's history",
      description:
        "Deletes every confirmation the user has on this subreddit, legacy ones included, and updates their flair. Their trade partners keep their side of each trade. This can't be undone.",
      acceptLabel: 'Remove',
      fields: [{ type: 'string', name: 'username', label: 'Username', required: true }],
    },
  }),
);

ui('/internal/form/remove-user', async (req) => {
  const tool = await servicesFor(checkCommandAdmin);
  if ('denied' in tool) {
    return tool.denied;
  }
  const { s, username } = tool;
  return toast(
    await removeUserHistory(s, await s.loadCurrentConfig(), { username }, asText(formValues(req.body).username)),
  );
});

// ---------------------------------------------------------- legacy data import

/**
 * The importer writes to the shared database, so it runs from the hub subreddit and
 * only for the app's super admins. Returns the username, or the toast explaining why not.
 */
async function checkImportAdmin(s: Services): Promise<{ username: string } | { denied: UiResponse }> {
  if (s.currentSub !== s.global.hubSubreddit) {
    return { denied: toast(`The legacy import can only be run from r/${s.global.hubSubreddit}.`) };
  }
  const username = await s.reddit.getCurrentUsername();
  return username && s.global.superAdmins.includes(username)
    ? { username }
    : { denied: toast('Only SwapBot super admins can do that.') };
}

ui('/internal/menu/legacy-import', async () => {
  const s = await buildServices();
  const check = await checkImportAdmin(s);
  if ('denied' in check) {
    return check.denied;
  }
  const status = (await isReady(s))
    ? 'SwapBot is processing confirmations.'
    : 'SwapBot is waiting for the import: comments are queued and DMs stay unread.';
  return {
    showForm: {
      name: 'legacyImportForm',
      form: {
        title: 'SwapBot: legacy data import',
        description: `${describeImport(await getImportState(s))} ${status} Import files are made by scripts/import_legacy_db.py (--output for the first import, --backfill once SwapBot is live), and their host must be allow-listed under permissions.http in devvit.json.`,
        acceptLabel: 'Submit',
        fields: [
          {
            type: 'string',
            name: 'fileUrl',
            label: 'Import file URL (starts or resumes the import)',
            helpText: 'For example https://files.example.com/swapbot-import.jsonl',
          },
          {
            type: 'boolean',
            name: 'markComplete',
            label: 'Start processing now (skip or finish the import)',
            helpText: 'Only for brand-new deployments without legacy data, or after importing some other way.',
            defaultValue: false,
          },
        ],
      },
    },
  };
});

ui('/internal/form/legacy-import', async (req) => {
  const s = await buildServices();
  const check = await checkImportAdmin(s);
  if ('denied' in check) {
    return check.denied;
  }
  const values = formValues(req.body);
  if (values.markComplete === true) {
    // Processing with half-imported data would recalculate flair from partial counts.
    if ((await getImportState(s))?.status === 'running') {
      return toast('An import is still running. SwapBot starts processing on its own when it finishes.');
    }
    await markReady(s, check.username);
    return toast('Done: SwapBot is now processing confirmations.');
  }
  const fileUrl = asText(values.fileUrl).trim();
  if (!fileUrl) {
    return toast('Please enter the import file URL.');
  }
  let message: string;
  try {
    message = await startImport(s, fileUrl, check.username);
  } catch (error) {
    // Logged too: the toast is easy to miss, and nothing else records why.
    consoleLogger.warn(`Legacy import could not start: ${errorMessage(error)}`);
    return toast(`The import could not start: ${errorMessage(error)}`);
  }
  // Start right away instead of at the next scheduler tick.
  await scheduleImportRuns([Date.now() + 1000]);
  return toast(message);
});

// ------------------------------------------------- hub settings: trust and admins

/**
 * Menu items can't be limited to one subreddit in devvit.json, so the hub-only items
 * (trusted subreddits, DM command admins, Discord servers, unlinking Discord accounts,
 * messages to subreddits) show up in every installed subreddit's mod menu but only
 * work for moderators of the hub. Returns the moderator's username, or the toast
 * explaining why they can't use the item.
 */
async function checkHubModerator(s: Services, what: string): Promise<CheckResult> {
  if (s.currentSub !== s.global.hubSubreddit) {
    return { denied: toast(`${what} can only be managed from r/${s.global.hubSubreddit}.`) };
  }
  const username = await currentModerator(s);
  return username ? { username } : { denied: toast(`Only moderators of r/${s.global.hubSubreddit} can do that.`) };
}

/** Text-box height for an editable list: a little taller than its content. */
function listBoxHeight(text: string): number {
  return Math.min(20, Math.max(6, text.split('\n').length + 2));
}

/**
 * The hub forms replace the whole list with what was submitted, so a submission
 * without the field must never be read as "clear the list".
 */
const NOTHING_SUBMITTED = toast('Nothing was submitted, so nothing was changed.');

ui('/internal/menu/trusted-subreddits', async () => {
  const s = await buildServices();
  const check = await checkHubModerator(s, 'Trusted subreddits');
  if ('denied' in check) {
    return check.denied;
  }
  const current = await trustedSubredditsText(s);
  return {
    showForm: {
      name: 'trustedSubredditsForm',
      form: {
        title: 'SwapBot: trusted subreddits',
        description: `Only trusted subreddits can use SwapBot, and only they count for * flair sharing and the overview pages. Edit the list below; saving replaces it. ${await describeTrustedSubreddits(s)}`,
        acceptLabel: 'Save',
        fields: [
          {
            type: 'paragraph',
            name: 'subreddits',
            label: 'Trusted subreddits',
            helpText: 'One subreddit per line. Removed subreddits stop being able to use SwapBot right away.',
            defaultValue: current,
            lineHeight: listBoxHeight(current),
          },
        ],
      },
    },
  };
});

ui('/internal/form/trusted-subreddits', async (req) => {
  const s = await buildServices();
  const check = await checkHubModerator(s, 'Trusted subreddits');
  if ('denied' in check) {
    return check.denied;
  }
  const submitted = formValues(req.body).subreddits;
  if (typeof submitted !== 'string') {
    return NOTHING_SUBMITTED;
  }
  return toast(await replaceTrustedSubreddits(s, submitted, check.username));
});

ui('/internal/menu/dm-admins', async () => {
  const s = await buildServices();
  const check = await checkHubModerator(s, 'DM command admins');
  if ('denied' in check) {
    return check.denied;
  }
  const current = await dmAdminsText(s);
  return {
    showForm: {
      name: 'dmAdminsForm',
      form: {
        title: 'SwapBot: DM command admins',
        description: `These users are the SwapBot admins of the subreddits listed with them: they can run $add, $batch, $transfer and $remove there by private message, and use SwapBot's admin tools in the subreddit's mod menu if they moderate it. Other moderators can't. Edit the list below; saving replaces it. ${describeSuperAdmins(s)}`,
        acceptLabel: 'Save',
        fields: [
          {
            type: 'paragraph',
            name: 'admins',
            label: 'DM command admins',
            helpText: 'One admin per line: a username and their subreddits, for example: u/modone r/knife_swap r/EDCexchange',
            defaultValue: current,
            lineHeight: listBoxHeight(current),
          },
        ],
      },
    },
  };
});

ui('/internal/form/dm-admins', async (req) => {
  const s = await buildServices();
  const check = await checkHubModerator(s, 'DM command admins');
  if ('denied' in check) {
    return check.denied;
  }
  const submitted = formValues(req.body).admins;
  if (typeof submitted !== 'string') {
    return NOTHING_SUBMITTED;
  }
  return toast(await replaceDmAdmins(s, submitted, check.username));
});

ui('/internal/menu/discord-servers', async () => {
  const s = await buildServices();
  const check = await checkHubModerator(s, 'Discord servers');
  if ('denied' in check) {
    return check.denied;
  }
  const current = await discordServersText(s);
  return {
    showForm: {
      name: 'discordServersForm',
      form: {
        title: 'SwapBot: Discord servers',
        description:
          `The Discord server of each subreddit that uses SwapBot on Discord: trades in its confirmations channel count on the subreddit, its pairing channel links Discord and Reddit accounts, and its roles follow the subreddit's "Discord roles by score" setting. Invite SwapBot's Discord bot to every server (its token is the discordBotToken app setting). Edit the list below; saving replaces it. ${await describeDiscordServers(s)}`.trim(),
        acceptLabel: 'Save',
        fields: [
          {
            type: 'paragraph',
            name: 'servers',
            label: 'Discord servers',
            helpText:
              'One subreddit per line, with Discord IDs: r/knife_swap server=<id> confirmations=<channel> feedback=<channel> pairing=<channel> log=<channel> verified-role=<role> bst=<channel>,<channel>. Only server is required.',
            defaultValue: current,
            lineHeight: listBoxHeight(current),
          },
        ],
      },
    },
  };
});

ui('/internal/form/discord-servers', async (req) => {
  const s = await buildServices();
  const check = await checkHubModerator(s, 'Discord servers');
  if ('denied' in check) {
    return check.denied;
  }
  const submitted = formValues(req.body).servers;
  if (typeof submitted !== 'string') {
    return NOTHING_SUBMITTED;
  }
  const result = await replaceDiscordServers(s, submitted, check.username);
  // Point out servers that can't work right away, instead of only when the form is reopened.
  return toast(result.endsWith('Nothing was changed.') ? result : `${result} ${await describeDiscordServers(s)}`.trim());
});

/** Unlinks a Reddit account from its Discord account (swap.py's tools/remove_username_pairing.py). */
ui('/internal/menu/unlink-discord', async () => {
  const s = await buildServices();
  const check = await checkHubModerator(s, 'Discord links');
  if ('denied' in check) {
    return check.denied;
  }
  return {
    showForm: {
      name: 'unlinkDiscordForm',
      form: {
        title: 'SwapBot: unlink a Discord account',
        description: `Unlinks a Reddit account from its Discord account, so their trades stop counting together. Roles the Discord account already has are kept. Users can do this themselves by posting "unpair" in a pairing channel, or by sending "unlink discord" to u/${s.appUsername}.`,
        acceptLabel: 'Unlink',
        fields: [
          {
            type: 'string',
            name: 'account',
            label: 'Reddit username or Discord user ID',
            helpText: 'For example u/someone or 123456789012345678',
            required: true,
          },
        ],
      },
    },
  };
});

ui('/internal/form/unlink-discord', async (req) => {
  const s = await buildServices();
  const check = await checkHubModerator(s, 'Discord links');
  if ('denied' in check) {
    return check.denied;
  }
  return toast(await unlinkAccounts(s, asText(formValues(req.body).account), check.username));
});

/** Messages the mod teams of SwapBot subreddits (swap.py's tools/announcement.py). */
ui('/internal/menu/announcement', async () => {
  const s = await buildServices();
  const check = await checkHubModerator(s, 'Messages to subreddits');
  if ('denied' in check) {
    return check.denied;
  }
  const to = await defaultAnnouncementTargets(s);
  return {
    showForm: {
      name: 'announcementForm',
      form: {
        title: 'SwapBot: message subreddits',
        description:
          'Sends a message to the mod team of every subreddit listed under To. It arrives in their modmail within a minute. To starts out with every trusted subreddit that has SwapBot installed.',
        acceptLabel: 'Send',
        fields: [
          {
            type: 'paragraph',
            name: 'to',
            label: 'To',
            helpText: 'One subreddit per line.',
            defaultValue: to,
            lineHeight: listBoxHeight(to),
            required: true,
          },
          { type: 'string', name: 'subject', label: 'Subject', required: true },
          { type: 'paragraph', name: 'body', label: 'Message', lineHeight: 10, required: true },
        ],
      },
    },
  };
});

ui('/internal/form/announcement', async (req) => {
  const s = await buildServices();
  const check = await checkHubModerator(s, 'Messages to subreddits');
  if ('denied' in check) {
    return check.denied;
  }
  const values = formValues(req.body);
  const reply = await queueAnnouncement(s, {
    to: asText(values.to),
    subject: asText(values.subject),
    body: asText(values.body),
    by: check.username,
  });
  return toast(reply);
});

// ----------------------------------------------------------------------- server

// Devvit only shows a generic error when an endpoint is missing, which happens when
// devvit.json lists a route the uploaded build doesn't have. Log those requests.
app.use((req: Request, res: Response) => {
  consoleLogger.error(`No route for ${req.method} ${req.path}. Is the installed build older than its devvit.json?`);
  res.status(404).json({ status: 'not found' });
});

const server = createServer(app);
server.on('error', (error: Error) => consoleLogger.error(`server error: ${error.stack ?? error.message}`));
server.listen(getServerPort());
