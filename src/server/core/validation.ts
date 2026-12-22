/**
 * Validation of an invocation comment (the comment that tags the bot and a partner).
 *
 * Ports the checks in swap.py handle_comment(), in the same order. Checks that no
 * longer apply on Devvit are dropped: private/wrong subreddit (the trigger only
 * fires for the installed subreddit) and wrong-bot detection (one app account).
 */

import { AUTOMODERATOR } from './constants';
import { compileCommentValidator } from './config';
import {
  blacklistedPostText,
  commentTooEarlyText,
  deletedPostText,
  failedValidationText,
  filteredCommentText,
  giveawayText,
  noPartnerTaggedText,
  notOpText,
  partnerNotFoundText,
  removedPostText,
  topLevelInAutomodText,
} from './replies';
import type { CommentInfo, PostInfo, Services } from './services';
import { getUsernameFromText, mentionsAny, normalizeCommentText } from './text';
import type { SubConfig } from './types';
import { unique } from './util';

const DAY_MS = 24 * 60 * 60 * 1000;

export type RejectionCode =
  | 'unauthorized-subreddit'
  | 'deleted-author'
  | 'removed-comment'
  | 'no-partner'
  | 'partner-not-found'
  | 'giveaway'
  | 'archived'
  | 'post-deleted'
  | 'post-removed'
  | 'automod-top-level'
  | 'not-op'
  | 'too-early'
  | 'blacklisted-post'
  | 'failed-validator'
  | 'removed-reply';

export interface Rejection {
  code: RejectionCode;
  /** Public reply explaining the problem; undefined means "ignore silently". */
  reply?: string;
}

export interface ValidInvocation {
  invocation: CommentInfo;
  post: PostInfo;
  /** The thread's top-level comment (the invocation itself unless it is a reply). */
  topLevelComment: CommentInfo;
  /** Lowercase author of the invocation. */
  author1: string;
  /** Lowercase username of the tagged partner. */
  partner: string;
  /** The post was written by AutoModerator (megathread): top-level comments act as posts. */
  isAutomodThread: boolean;
}

export type ValidationResult = { ok: true; value: ValidInvocation } | { ok: false; rejection: Rejection };

function reject(code: RejectionCode, reply?: string): ValidationResult {
  return { ok: false, rejection: reply === undefined ? { code } : { code, reply } };
}

/** Every name that counts as tagging this bot: the app account plus legacy aliases. */
export function botNamesFor(s: Services, config: SubConfig): string[] {
  return unique([s.appUsername, ...config.botAliases]);
}

/** Whether `comment` tags the bot (or a legacy alias) and was not written by AutoModerator or the bot. */
export function tagsBot(s: Services, config: SubConfig, comment: Pick<CommentInfo, 'authorName' | 'body'>): boolean {
  const author = comment.authorName.toLowerCase();
  if (!author || author === '[deleted]' || author.includes('automod') || author === s.appUsername) {
    return false;
  }
  return mentionsAny(normalizeCommentText(comment.body), botNamesFor(s, config));
}

/** The partner tagged in an invocation ('' if none). */
export function taggedPartner(
  s: Services,
  config: SubConfig,
  invocation: Pick<CommentInfo, 'authorName' | 'body'>,
): string {
  const author = invocation.authorName.toLowerCase();
  return getUsernameFromText(normalizeCommentText(invocation.body), [
    ...botNamesFor(s, config),
    author,
    ...s.global.ignoredBotUsernames,
  ]);
}

/** Walks up the comment chain to the top-level comment. */
export async function findTopLevelComment(s: Services, comment: CommentInfo): Promise<CommentInfo> {
  let current = comment;
  for (let depth = 0; depth < 100 && current.parentId.startsWith('t1_'); depth++) {
    const parent = await s.reddit.getComment(current.parentId);
    if (!parent) {
      break;
    }
    current = parent;
  }
  return current;
}

export async function validateInvocation(
  s: Services,
  config: SubConfig,
  invocation: CommentInfo,
): Promise<ValidationResult> {
  const author1 = invocation.authorName.toLowerCase();
  // Deleted comments/accounts: nothing to do.
  if (!author1 || author1 === '[deleted]') {
    return reject('deleted-author');
  }
  // Comments removed by the spam filter, AutoModerator or a mod (shadowbanned/filtered users).
  if (invocation.removed || invocation.spam) {
    return reject('removed-comment', filteredCommentText());
  }
  const commentText = normalizeCommentText(invocation.body);
  // The invocation must tag a partner other than the bot.
  const partner = taggedPartner(s, config, invocation);
  if (!partner) {
    return reject('no-partner', noPartnerTaggedText());
  }
  // The partner must be a real redditor (Devvit reports suspended accounts as missing too).
  const lookup = await s.reddit.lookupUser(partner);
  if (lookup.status === 'not_found') {
    return reject('partner-not-found', partnerNotFoundText(partner));
  }
  if (lookup.status === 'error') {
    // swap.py logged and carried on when the lookup failed for other reasons.
    s.log.warn(`Could not look up u/${partner}: ${lookup.error}`);
  }

  const post = await s.reddit.getPost(invocation.postId);
  if (!post) {
    throw new Error(`Unable to load post ${invocation.postId} for comment ${invocation.id}`);
  }
  // Giveaways don't count: only one side had to send anything.
  if (post.title.toLowerCase().includes('(giveaway)')) {
    return reject('giveaway', giveawayText());
  }
  if (post.archived) {
    return reject('archived');
  }
  // We can't verify that either user is OP if the post was deleted.
  if (post.deleted) {
    return reject('post-deleted', deletedPostText());
  }
  if (post.removed || post.spam) {
    return reject('post-removed', removedPostText());
  }

  const isAutomodThread = post.authorName.toLowerCase() === AUTOMODERATOR;
  let topLevelComment = invocation;
  if (isAutomodThread) {
    // In AutoModerator megathreads a top-level comment acts as the "post".
    topLevelComment = await findTopLevelComment(s, invocation);
    if (topLevelComment.id === invocation.id) {
      return reject('automod-top-level', topLevelInAutomodText());
    }
    const threadAuthor = topLevelComment.authorName.toLowerCase();
    if (author1 !== threadAuthor && partner !== threadAuthor) {
      return reject('not-op', notOpText(topLevelComment.authorName, partner));
    }
  } else {
    const op = post.authorName.toLowerCase();
    if (author1 !== op && partner !== op) {
      return reject('not-op', notOpText(post.authorName, partner));
    }
  }

  // Confirmations made too soon after the post (post_age_threshold, in days).
  const postTime = isAutomodThread ? topLevelComment.createdAtMs : post.createdAtMs;
  if (invocation.createdAtMs - postTime < config.postAgeThresholdDays * DAY_MS) {
    return reject('too-early', commentTooEarlyText());
  }

  // Posts whose title or flair contains a blacklisted word.
  let titleAndFlair = post.title.toLowerCase();
  if (post.flairText) {
    titleAndFlair += ` - flair=${post.flairText.toLowerCase()}`;
  }
  const violatedWord = config.titleBlackList.find((word) => titleAndFlair.includes(word.toLowerCase()));
  if (violatedWord) {
    return reject('blacklisted-post', blacklistedPostText(violatedWord));
  }

  // Sub-specific comment format requirements.
  const validator = compileCommentValidator(config.commentValidator);
  if (validator && !validator.test(commentText)) {
    return reject('failed-validator', failedValidationText());
  }

  return {
    ok: true,
    value: { invocation, post, topLevelComment, author1, partner, isAutomodThread },
  };
}
