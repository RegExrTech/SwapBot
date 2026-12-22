/**
 * RedditPort implementation on top of Devvit's Reddit client (@devvit/reddit,
 * re-exported by @devvit/web/server).
 *
 * This is the only file that calls `reddit.*`. All Devvit model objects are
 * converted to plain data here so the business logic stays platform independent.
 */

import { reddit } from '@devvit/web/server';

import type {
  CommentInfo,
  InboxMessage,
  PostInfo,
  RedditPort,
  SetFlairInput,
  UserLookup,
  WikiPageSettings,
} from '../core/services';
import { commentFullname, postFullname } from '../core/text';
import { errorMessage } from '../core/util';

type DevvitComment = Awaited<ReturnType<typeof reddit.getCommentById>>;
type DevvitPost = Awaited<ReturnType<typeof reddit.getPostById>>;
type DevvitMessage = Awaited<ReturnType<Awaited<ReturnType<typeof reddit.getMessages>>['all']>>[number];
// Devvit types thing IDs as template literals (`t1_${string}` etc.).
type CommentId = Parameters<typeof reddit.getCommentById>[0];
type PostId = Parameters<typeof reddit.getPostById>[0];
type ThingId = Parameters<typeof reddit.submitComment>[0]['id'];
type SubredditId = Parameters<typeof reddit.modMail.createModNotification>[0]['subredditId'];
type WikiPermLevel = Parameters<typeof reddit.updateWikiPageSettings>[0]['permLevel'];

const EDIT_REASON = 'SwapBot confirmation update';

function toCommentInfo(comment: DevvitComment): CommentInfo {
  return {
    id: comment.id,
    parentId: comment.parentId,
    postId: comment.postId,
    authorName: comment.authorName || '[deleted]',
    body: comment.body ?? '',
    createdAtMs: comment.createdAt.getTime(),
    removed: comment.removed,
    spam: comment.spam,
    subredditName: comment.subredditName ?? '',
  };
}

function toPostInfo(post: DevvitPost): PostInfo {
  const authorName = post.authorName || '[deleted]';
  // removedByCategory: anti_evil_ops | author | automod_filtered | community_ops |
  // content_takedown | copyright_takedown | deleted | moderator | reddit
  const removedBy = (post.removedByCategory ?? '').toLowerCase();
  const deleted = authorName === '[deleted]' || removedBy === 'deleted' || removedBy === 'author';
  return {
    id: post.id,
    title: post.title ?? '',
    authorName,
    createdAtMs: post.createdAt.getTime(),
    removed: post.removed || (removedBy !== '' && !deleted),
    spam: post.spam,
    archived: post.archived,
    deleted,
    flairText: post.flair?.text ?? '',
    subredditName: post.subredditName ?? '',
  };
}

function isNotFound(error: unknown): boolean {
  return /not.?found|404|PAGE_NOT_FOUND|does ?n[o']t exist/i.test(errorMessage(error));
}

/** Username of a private message's sender ('' if it came from a subreddit). */
function messageAuthor(message: DevvitMessage): string {
  const from = message.from;
  return from.type === 'user' ? from.username.toLowerCase() : '';
}

export class DevvitRedditPort implements RedditPort {
  async getAppUsername(): Promise<string> {
    const user = await reddit.getAppUser();
    if (!user) {
      throw new Error('getAppUser() returned no user');
    }
    return user.username.toLowerCase();
  }

  async getCurrentUsername(): Promise<string | undefined> {
    try {
      return (await reddit.getCurrentUsername())?.toLowerCase();
    } catch {
      return undefined;
    }
  }

  async getComment(id: string): Promise<CommentInfo | undefined> {
    try {
      return toCommentInfo(await reddit.getCommentById(commentFullname(id) as CommentId));
    } catch (error) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async getPost(id: string): Promise<PostInfo | undefined> {
    try {
      return toPostInfo(await reddit.getPostById(postFullname(id) as PostId));
    } catch (error) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async lookupUser(username: string): Promise<UserLookup> {
    try {
      // Resolves to undefined when the user doesn't exist or is suspended (per the
      // @devvit/reddit docs), so the two cases can no longer be told apart.
      const user = await reddit.getUserByUsername(username);
      if (!user) {
        return { status: 'not_found' };
      }
      const createdAtMs = user.createdAt?.getTime();
      return createdAtMs && Number.isFinite(createdAtMs) ? { status: 'ok', createdAtMs } : { status: 'ok' };
    } catch (error) {
      const message = errorMessage(error);
      if (isNotFound(error) || /USER_DOESNT_EXIST|suspend/i.test(message)) {
        return { status: 'not_found' };
      }
      return { status: 'error', error: message };
    }
  }

  async reply(parentId: string, text: string, options: { lock: boolean }): Promise<void> {
    const comment = await reddit.submitComment({ id: parentId as ThingId, text, runAs: 'APP' });
    if (options.lock) {
      try {
        await comment.lock();
      } catch {
        // swap.py ignored lock failures too.
      }
    }
  }

  async setUserFlair(input: SetFlairInput): Promise<void> {
    await reddit.setUserFlair({
      subredditName: input.subredditName,
      username: input.username,
      text: input.text,
      ...(input.flairTemplateId ? { flairTemplateId: input.flairTemplateId } : {}),
      ...(input.cssClass ? { cssClass: input.cssClass } : {}),
    });
  }

  async getUserFlairTemplateIds(subredditName: string): Promise<string[]> {
    const templates = await reddit.getUserFlairTemplates(subredditName);
    return templates.map((template) => template.id);
  }

  async getUserFlairText(subredditName: string, username: string): Promise<string> {
    const user = await reddit.getUserByUsername(username);
    const flair = user ? await user.getUserFlairBySubreddit(subredditName) : undefined;
    return flair?.flairText ?? '';
  }

  async getModerators(subredditName: string): Promise<string[]> {
    const moderators = await reddit.getModerators({ subredditName }).all();
    return moderators.map((user) => user.username.toLowerCase());
  }

  async getWikiPage(subredditName: string, page: string): Promise<string | undefined> {
    try {
      const wikiPage = await reddit.getWikiPage(subredditName, page);
      return wikiPage.content ?? '';
    } catch (error) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async createWikiPage(
    subredditName: string,
    page: string,
    content: string,
    settings: WikiPageSettings,
  ): Promise<void> {
    await reddit.createWikiPage({ subredditName, page, content, reason: EDIT_REASON });
    await reddit.updateWikiPageSettings({
      subredditName,
      page,
      listed: settings.listed,
      // WikiPagePermissionLevel is a numeric enum: 0 subreddit, 1 approved contributors, 2 mods.
      permLevel: settings.permLevel as WikiPermLevel,
    });
  }

  async updateWikiPage(subredditName: string, page: string, content: string): Promise<void> {
    await reddit.updateWikiPage({ subredditName, page, content, reason: EDIT_REASON });
  }

  async sendPrivateMessage(input: { to: string; subject: string; text: string }): Promise<void> {
    await reddit.sendPrivateMessage({ to: input.to, subject: input.subject, text: input.text });
  }

  async sendModNotification(input: {
    subredditName: string;
    subredditId: string;
    subject: string;
    body: string;
  }): Promise<void> {
    if (input.subredditId.startsWith('t5_')) {
      try {
        await reddit.modMail.createModNotification({
          subject: input.subject,
          bodyMarkdown: input.body,
          subredditId: input.subredditId as SubredditId,
        });
        return;
      } catch (error) {
        console.warn(`[swapbot] createModNotification failed, falling back to a PM: ${errorMessage(error)}`);
      }
    }
    // A private message to /r/<sub> goes to that subreddit's moderators (swap.py: subreddit.message()).
    await reddit.sendPrivateMessage({ to: `/r/${input.subredditName}`, subject: input.subject, text: input.body });
  }

  async getUnreadMessages(limit: number): Promise<InboxMessage[]> {
    const listing = await reddit.getMessages({ type: 'unread', limit, pageSize: limit });
    const messages = await listing.get(limit);
    // Reddit lists newest first; handle the oldest first like swap.py did.
    return messages.reverse().map((message) => ({
      id: message.id,
      author: messageAuthor(message),
      // Devvit's PrivateMessage does not expose the subject line.
      subject: '',
      body: message.body ?? '',
      isPrivateMessage: message.id.startsWith('t4_'),
      markRead: () => message.markAsRead(),
    }));
  }
}
