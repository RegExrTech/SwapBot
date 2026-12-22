/**
 * Comment pipeline: runs for every new comment on the subreddit (Devvit onCommentCreate).
 *
 * This replaces swap.py's polling loop (set_active_comments_and_messages,
 * handle_comment, comment archiving). Instead of tracking a list of comments, every
 * new comment is classified once:
 *
 *  - RESPONSE: its parent tags the bot (or it was written by the tagged partner
 *    further down the thread of an open invocation). If the author is the partner
 *    tagged in that invocation, the trade is confirmed. Replies that also tag the
 *    bot are treated as responses, not as new invocations.
 *  - INVOCATION: it tags the bot. It is validated and the users are told what
 *    happens next (or why it can't be confirmed).
 *  - anything else is ignored.
 *
 * Both are processed after `confirmationDelaySeconds` so AutoModerator and the spam
 * filter have time to remove comments first (swap.py checked for removed comments
 * because it naturally ran 30-120 seconds after they were posted). Until the legacy
 * database has been imported (core/readiness.ts), they wait in the pending queue.
 *
 * Only trusted subreddits (core/registry.ts) can use the bot. Everywhere else, the
 * bot answers with unauthorizedSubredditText() and never tracks the comment.
 *
 * Small Redis records make processing idempotent: the status of each invocation
 * (tracked/rejected/confirmed) and the open invocations of each post.
 */

import { AUTOMODERATOR, INVOCATION_STATE_TTL_SECONDS, KOFI_TEXT, MAX_ANCESTOR_DEPTH } from './constants';
import { keys } from '../db/keys';
import { checkBoosterCount } from './booster';
import { enqueueFlairFanout, updateFlairInline } from './flair';
import { LOCKED, withLock } from './locks';
import { enqueuePendingComment } from './queues';
import { isReady } from './readiness';
import {
  commentTrackedText,
  creditAlreadyGivenText,
  filteredReplyText,
  givingCreditText,
  partnerTooRecentText,
  unauthorizedSubredditText,
} from './replies';
import type { CommentInfo, Services } from './services';
import { bareId, commentFullname, mentionsAny, normalizeCommentText, postFullname } from './text';
import type { ConfirmationStatus, SubConfig } from './types';
import { errorMessage } from './util';
import { botNamesFor, taggedPartner, tagsBot, validateInvocation } from './validation';
import type { Rejection, ValidInvocation } from './validation';

/** The fields of a comment needed to classify it (available directly from the trigger payload). */
export interface CommentRef {
  id: string;
  parentId: string;
  postId: string;
  authorName: string;
  body: string;
}

export type InvocationStatus = 'tracked' | 'rejected' | 'confirmed';

type Classification =
  | { kind: 'ignore' }
  | { kind: 'invocation' }
  /** `alsoInvocation`: the comment is a new invocation as well (see classify(), step 2). */
  | { kind: 'response'; invocation: CommentInfo; alsoInvocation: boolean };

/** Retry delay for comments whose processing failed or hit a lock. */
const RETRY_DELAY_MS = 60_000;

/** How long a comment waits before it is checked again while the legacy import runs. */
const NOT_READY_RETRY_MS = 60_000;

// ----------------------------------------------------------------- entry points

/** onCommentCreate handler. `ref` comes from the trigger payload. */
export async function handleNewComment(s: Services, ref: CommentRef): Promise<void> {
  if (isIgnoredAuthor(s, ref.authorName)) {
    return;
  }
  const config = await s.loadCurrentConfig();
  if (!config.enabled) {
    return;
  }
  try {
    await classifyAndProcess(s, config, ref, { fromQueue: false });
  } catch (error) {
    s.log.error(`Failed to process comment ${ref.id}; retrying later: ${errorMessage(error)}`);
    await enqueuePendingComment(s.kv, config.subredditName, ref.id, s.now() + RETRY_DELAY_MS);
  }
}

/** Processes a comment from the pending queue (delayed comments and retries). Throws on failure. */
export async function processPendingComment(s: Services, config: SubConfig, commentId: string): Promise<void> {
  const comment = await s.reddit.getComment(commentFullname(commentId));
  if (!comment || isIgnoredAuthor(s, comment.authorName)) {
    return;
  }
  await classifyAndProcess(s, config, comment, { fromQueue: true });
}

export type ReprocessOutcome = 'queued' | 'handled' | 'ignored' | 'missing' | 'other-subreddit' | 'disabled';

/**
 * "SwapBot: process this comment" and "SwapBot: process comments" (mod menu, like
 * swap.py's tools/add_comment.py): handles a comment the bot missed, for example one
 * posted before the app was installed, as if it had just been posted. It goes through
 * the pending queue, so the usual checks and retries apply; a comment the bot already
 * handled is left alone.
 */
export async function reprocessComment(s: Services, config: SubConfig, commentId: string): Promise<ReprocessOutcome> {
  if (!config.enabled) {
    return 'disabled';
  }
  const comment = commentId ? await s.reddit.getComment(commentFullname(commentId)) : undefined;
  if (!comment) {
    return 'missing';
  }
  // Each subreddit's installation handles its own comments (and their flair).
  if (comment.subredditName && comment.subredditName.toLowerCase() !== config.subredditName) {
    return 'other-subreddit';
  }
  if (isIgnoredAuthor(s, comment.authorName)) {
    return 'ignored';
  }
  const plan = await planComment(s, config, comment);
  if (plan.kind === 'ignore') {
    return 'ignored';
  }
  if (!plan.confirms && !plan.invokes) {
    return 'handled';
  }
  await enqueuePendingComment(s.kv, config.subredditName, comment.id, s.now());
  return 'queued';
}

// --------------------------------------------------------------- classification

function isIgnoredAuthor(s: Services, authorName: string): boolean {
  const author = authorName.toLowerCase();
  return !author || author === '[deleted]' || author === AUTOMODERATOR || author === s.appUsername;
}

/** Whether `username` is the partner tagged in `invocation` (and not its author). */
function isTaggedPartner(s: Services, config: SubConfig, invocation: CommentInfo, username: string): boolean {
  const user = username.toLowerCase();
  return user !== invocation.authorName.toLowerCase() && taggedPartner(s, config, invocation) === user;
}

async function classify(s: Services, config: SubConfig, ref: CommentRef): Promise<Classification> {
  let parent: CommentInfo | undefined;
  let parentTagsBot = false;
  if (ref.parentId.startsWith('t1_')) {
    parent = await s.reddit.getComment(ref.parentId);
    parentTagsBot = parent !== undefined && tagsBot(s, config, parent);
    // 1. The tagged partner replying to an invocation. swap.py never treated a reply
    //    to a comment that tags the bot as a new invocation, so a bot-tagging comment
    //    whose own parent also tags the bot is itself a response, not an invocation.
    if (
      parent &&
      parentTagsBot &&
      isTaggedPartner(s, config, parent, ref.authorName) &&
      !(await isReplyToBotTag(s, config, parent))
    ) {
      return { kind: 'response', invocation: parent, alsoInvocation: false };
    }
  }
  // A comment that tags the bot is a new invocation unless it replies to one that does.
  const isInvocation = !parentTagsBot && mentionsAny(normalizeCommentText(ref.body), botNamesFor(s, config));
  // 2. The tagged partner of an open invocation replying anywhere below it (swap.py
  //    accepted any reply in the invocation's comment tree). If that reply also tags
  //    the bot and someone other than the invocation's author, swap.py handled it as
  //    a new invocation as well.
  const deep = await findOpenInvocationAncestor(s, ref, parent);
  if (deep) {
    const partner = isInvocation ? taggedPartner(s, config, ref) : '';
    return {
      kind: 'response',
      invocation: deep,
      alsoInvocation: partner !== '' && partner !== deep.authorName.toLowerCase(),
    };
  }
  // 3. A new comment tagging the bot.
  return isInvocation ? { kind: 'invocation' } : { kind: 'ignore' };
}

/** Whether `comment`'s parent tags the bot (which makes `comment` a response, not an invocation). */
async function isReplyToBotTag(s: Services, config: SubConfig, comment: CommentInfo): Promise<boolean> {
  if (!comment.parentId.startsWith('t1_')) {
    return false;
  }
  const parent = await s.reddit.getComment(comment.parentId);
  return parent !== undefined && tagsBot(s, config, parent);
}

async function findOpenInvocationAncestor(
  s: Services,
  ref: CommentRef,
  parent: CommentInfo | undefined,
): Promise<CommentInfo | undefined> {
  if (!parent) {
    return undefined;
  }
  const open = await s.kv.hGetAll(keys.postInvocations(bareId(ref.postId)));
  const author = ref.authorName.toLowerCase();
  const candidates = new Set(
    Object.entries(open)
      .filter(([, partner]) => partner === author)
      .map(([invocationId]) => invocationId),
  );
  if (candidates.size === 0) {
    return undefined;
  }
  let current: CommentInfo | undefined = parent;
  for (let depth = 0; current && depth < MAX_ANCESTOR_DEPTH; depth++) {
    if (candidates.has(current.id)) {
      return current;
    }
    if (!current.parentId.startsWith('t1_')) {
      return undefined;
    }
    current = await s.reddit.getComment(current.parentId);
  }
  return undefined;
}

/**
 * What a comment calls for: the invocation it confirms (if any), and whether it is a
 * new invocation that hasn't been handled yet.
 */
async function planComment(
  s: Services,
  config: SubConfig,
  ref: CommentRef,
): Promise<{ kind: Classification['kind']; confirms: string | undefined; invokes: boolean }> {
  const classification = await classify(s, config, ref);
  if (classification.kind === 'ignore') {
    return { kind: 'ignore', confirms: undefined, invokes: false };
  }
  // Only the tagged partner confirms (the invocation may have been edited since it
  // was tracked).
  let confirms: string | undefined;
  if (
    classification.kind === 'response' &&
    isTaggedPartner(s, config, classification.invocation, ref.authorName) &&
    !(await isInvocationClosed(s, classification.invocation.id))
  ) {
    confirms = classification.invocation.id;
  }
  const invokes =
    (classification.kind === 'invocation' || (classification.kind === 'response' && classification.alsoInvocation)) &&
    !(await getInvocationStatus(s, ref.id));
  return { kind: classification.kind, confirms, invokes };
}

async function classifyAndProcess(
  s: Services,
  config: SubConfig,
  ref: CommentRef,
  options: { fromQueue: boolean },
): Promise<void> {
  const { confirms, invokes } = await planComment(s, config, ref);
  if (!confirms && !invokes) {
    return;
  }
  const delayMs = config.confirmationDelaySeconds * 1000;
  // Nothing is validated, recorded or replied to until the legacy data is imported.
  if (!(await isReady(s))) {
    s.log.warn(
      `Comment ${ref.id} is queued until the legacy data import is complete. A super admin can import the data, or start processing without it, from the subreddit menu item "SwapBot: legacy data import".`,
    );
    await enqueuePendingComment(s.kv, config.subredditName, ref.id, s.now() + Math.max(delayMs, NOT_READY_RETRY_MS));
    return;
  }
  // Give AutoModerator and the spam filter time to remove the comment first, so
  // removed comments get the "filtered" reply instead of a public confirmation.
  if (!options.fromQueue && delayMs > 0) {
    const seconds = config.confirmationDelaySeconds;
    s.log.info(`Comment ${ref.id} will be handled in ${seconds}-${seconds + 60}s (the "Processing delay" setting).`);
    await enqueuePendingComment(s.kv, config.subredditName, ref.id, s.now() + delayMs);
    return;
  }
  if (confirms) {
    await processResponse(s, config, ref.id, confirms);
  }
  if (invokes) {
    await processInvocation(s, config, ref.id);
  }
}

// ---------------------------------------------------------- invocation records

async function getInvocationStatus(s: Services, invocationId: string): Promise<InvocationStatus | undefined> {
  const status = await s.kv.get(keys.invocation(invocationId));
  return status === 'tracked' || status === 'rejected' || status === 'confirmed' ? status : undefined;
}

async function isInvocationClosed(s: Services, invocationId: string): Promise<boolean> {
  const status = await getInvocationStatus(s, invocationId);
  return status === 'rejected' || status === 'confirmed';
}

/** Records the final status of an invocation and removes it from the post's open invocations. */
async function closeInvocation(
  s: Services,
  invocation: CommentInfo,
  status: 'rejected' | 'confirmed',
): Promise<void> {
  await s.kv.set(keys.invocation(invocation.id), status, {
    expiration: new Date(s.now() + INVOCATION_STATE_TTL_SECONDS * 1000),
  });
  await s.kv.hDel(keys.postInvocations(bareId(invocation.postId)), [invocation.id]);
}

async function trackInvocation(s: Services, value: ValidInvocation): Promise<void> {
  const openKey = keys.postInvocations(bareId(value.invocation.postId));
  await s.kv.set(keys.invocation(value.invocation.id), 'tracked', {
    expiration: new Date(s.now() + INVOCATION_STATE_TTL_SECONDS * 1000),
  });
  await s.kv.hSet(openKey, { [value.invocation.id]: value.partner });
  await s.kv.expire(openKey, INVOCATION_STATE_TTL_SECONDS);
}

async function rejectInvocation(s: Services, invocation: CommentInfo, rejection: Rejection): Promise<void> {
  s.log.info(
    `Removing comment reddit.com/comments/${bareId(invocation.postId)}/-/${bareId(invocation.id)} because: ${rejection.code}`,
  );
  if (rejection.reply) {
    await replyToComment(s, invocation, rejection.reply);
  }
  await closeInvocation(s, invocation, 'rejected');
}

// ----------------------------------------------------------------- processing

/** Validates a new invocation and replies with either the problem or the "now tracked" notice. */
async function processInvocation(s: Services, config: SubConfig, invocationId: string): Promise<void> {
  if (await getInvocationStatus(s, invocationId)) {
    return; // already handled (or a response already confirmed it)
  }
  const outcome = await withLock(s.kv, `inv:${invocationId}`, { ttlMs: 60_000, now: () => s.now() }, async () => {
    if (await getInvocationStatus(s, invocationId)) {
      return;
    }
    const invocation = await s.reddit.getComment(invocationId);
    if (!invocation) {
      return;
    }
    // Only trusted subreddits may use the bot; the comment is closed and never tracked.
    if (!(await s.registry.isTrusted(config.subredditName))) {
      await rejectInvocation(s, invocation, { code: 'unauthorized-subreddit', reply: unauthorizedSubredditText() });
      return;
    }
    const result = await validateInvocation(s, config, invocation);
    if (!result.ok) {
      await rejectInvocation(s, invocation, result.rejection);
      return;
    }
    const { partner, author1, post } = result.value;
    await trackInvocation(s, result.value);
    s.log.info(`Tracking ${invocation.id}: u/${author1} tagged u/${partner} on ${post.id}`);
    await replyToComment(
      s,
      invocation,
      commentTrackedText({
        partner,
        postId: bareId(post.id),
        commentId: bareId(invocation.id),
        subredditName: config.subredditName,
        taggingUser: author1,
      }),
    );
  });
  if (outcome === LOCKED) {
    // Another worker holds the lock; check again later in case it did not finish.
    await enqueuePendingComment(s.kv, config.subredditName, invocationId, s.now() + RETRY_DELAY_MS);
  }
}

/** The tagged partner replied: re-validate the invocation and confirm the trade. */
async function processResponse(
  s: Services,
  config: SubConfig,
  responseId: string,
  invocationId: string,
): Promise<void> {
  const outcome = await withLock(
    s.kv,
    `inv:${invocationId}`,
    { ttlMs: 60_000, waitMs: 3_000, now: () => s.now() },
    async () => {
      if (await isInvocationClosed(s, invocationId)) {
        return;
      }
      const [invocation, response] = await Promise.all([
        s.reddit.getComment(invocationId),
        s.reddit.getComment(responseId),
      ]);
      if (!invocation || !response || !isTaggedPartner(s, config, invocation, response.authorName)) {
        return;
      }
      // The subreddit may have lost its trusted status since the invocation was tracked.
      if (!(await s.registry.isTrusted(config.subredditName))) {
        s.log.info(`Not confirming ${invocation.id}: r/${config.subredditName} is not a trusted subreddit`);
        await replyToComment(s, response, unauthorizedSubredditText());
        await closeInvocation(s, invocation, 'rejected');
        return;
      }
      // The post, comment or users may have changed since the invocation was made.
      const result = await validateInvocation(s, config, invocation);
      if (!result.ok) {
        await rejectInvocation(s, invocation, result.rejection);
        return;
      }
      await confirmTrade(s, config, result.value, response);
    },
  );
  if (outcome === LOCKED) {
    await enqueuePendingComment(s.kv, config.subredditName, responseId, s.now() + RETRY_DELAY_MS);
  }
}

async function recordConfirmation(
  s: Services,
  config: SubConfig,
  value: ValidInvocation,
  author2: string,
  topLevelCommentId: string | undefined,
): Promise<Record<string, ConfirmationStatus>> {
  const pair = [value.author1, author2].sort().join('|');
  const result = await withLock(
    s.kv,
    `pair:${pair}`,
    { ttlMs: 30_000, waitMs: 5_000, now: () => s.now() },
    () =>
      s.db.recordConfirmation({
        sub: config.subredditName,
        platform: 'reddit',
        author1: value.author1,
        author2,
        postId: bareId(value.post.id),
        commentId: bareId(value.invocation.id),
        ...(topLevelCommentId ? { topLevelCommentId } : {}),
        nowSeconds: Math.floor(s.now() / 1000),
        recentWindowSeconds: s.global.recentPartnerWindowSeconds,
      }),
  );
  if (result === LOCKED) {
    throw new Error(`Timed out waiting for the confirmation lock for ${pair}`);
  }
  return result;
}

/** The second half of swap.py handle_comment(): record, update flair and reply. */
async function confirmTrade(
  s: Services,
  config: SubConfig,
  value: ValidInvocation,
  response: CommentInfo,
): Promise<void> {
  const { invocation, post, author1 } = value;
  const author2 = response.authorName.toLowerCase();
  const where = `reddit.com/comments/${bareId(post.id)}/-/${bareId(invocation.id)}`;

  // The partner must be able to leave public comments on the sub.
  if (response.removed || response.spam) {
    await rejectInvocation(s, invocation, { code: 'removed-reply', reply: filteredReplyText() });
    return;
  }

  // At least one of them must be OP of the post (or of the thread in AutoModerator posts).
  const op = post.authorName.toLowerCase();
  const isSubmitter = (comment: CommentInfo) => comment.authorName.toLowerCase() === op;
  let statuses: Record<string, ConfirmationStatus>;
  if (isSubmitter(response) || isSubmitter(invocation)) {
    statuses = await recordConfirmation(s, config, value, author2, undefined);
  } else if (value.isAutomodThread) {
    statuses = await recordConfirmation(s, config, value, author2, bareId(value.topLevelComment.id));
  } else {
    statuses = {
      [author1]: { isDuplicate: true, isRecent: false },
      [author2]: { isDuplicate: true, isRecent: false },
    };
  }

  const users = [author1, author2];
  const results = Object.values(statuses);
  if (results.some((status) => status.isDuplicate)) {
    s.log.info(`Credit already given for ${where}`);
    await enqueueFlairFanout(s, config, users);
    await replyToComment(s, response, creditAlreadyGivenText());
  } else if (results.some((status) => status.isRecent)) {
    s.log.warn(`Partner interaction too recent for u/${author1} and u/${author2} (${where})`);
    await enqueueFlairFanout(s, config, users);
    await replyToComment(s, response, partnerTooRecentText(author1));
  } else {
    const inline = await updateFlairInline(s, config, users);
    await enqueueFlairFanout(s, config, users);
    await replyToComment(s, response, givingCreditText(config, inline.nonUpdatedUsers, inline.flairTexts));
    s.log.info(
      `Confirmed ${where}: ${[...inline.flairTexts.entries()].map(([user, flair]) => `u/${user} -> ${flair}`).join(', ') || 'no flair changes'}`,
    );
    for (const user of users) {
      try {
        await checkBoosterCount(s, config, user);
      } catch (error) {
        s.log.warn(`Booster check failed for u/${user}: ${errorMessage(error)}`);
      }
    }
  }
  await closeInvocation(s, invocation, 'confirmed');
}

// ------------------------------------------------------------------- replies

/**
 * swap.py reply(): "Hello, u/<author>. <text>" plus the Ko-fi footer, locked by
 * default. If replying fails, tries once more on the parent comment/post.
 */
export async function replyToComment(
  s: Services,
  comment: Pick<CommentInfo, 'id' | 'authorName' | 'parentId'>,
  text: string,
  options: { lock?: boolean; tryParent?: boolean } = {},
): Promise<void> {
  const lock = options.lock ?? true;
  const body = `Hello, u/${comment.authorName}. ${text}${KOFI_TEXT}`;
  try {
    await s.reddit.reply(comment.id, body, { lock });
  } catch (error) {
    if (options.tryParent ?? true) {
      try {
        if (comment.parentId.startsWith('t1_')) {
          const parent = await s.reddit.getComment(comment.parentId);
          if (parent) {
            await replyToComment(s, parent, text, { lock, tryParent: false });
            return;
          }
        } else if (comment.parentId.startsWith('t3_')) {
          const post = await s.reddit.getPost(postFullname(comment.parentId));
          if (post) {
            await replyToComment(s, { id: post.id, authorName: post.authorName, parentId: '' }, text, {
              lock,
              tryParent: false,
            });
            return;
          }
        }
      } catch (parentError) {
        s.log.warn(`Replying to the parent of ${comment.id} also failed: ${errorMessage(parentError)}`);
      }
    }
    s.log.error(`Unable to reply to comment ${comment.id} with text:\n${body}\n${errorMessage(error)}`);
  }
}
