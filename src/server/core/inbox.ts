/**
 * DM polling (the message half of swap.py's main loop).
 *
 * Devvit has no trigger for private messages, so a scheduler task polls the app
 * account's unread inbox. Every installation shares the same app account (and so
 * the same inbox), so a global lock makes sure only one installation polls at a
 * time. Mod commands are routed to the installation of the subreddit they target;
 * feedback lookups only read data and are answered right away.
 */

import { PROCESSED_MESSAGE_TTL_SECONDS } from './constants';
import { keys } from '../db/keys';
import { handlePairingDm } from '../discord/pairing';
import { buildFeedbackReply, commandKind, resolveCommandSubreddit, runCommand, sendDmReply } from './commands';
import { acquireLock, setOnce } from './locks';
import { enqueueCommand } from './queues';
import type { QueuedCommand } from './queues';
import { isReady } from './readiness';
import type { InboxMessage, Services } from './services';
import type { SubConfig } from './types';
import { errorMessage } from './util';

/**
 * Every installation runs poll-inbox each minute, but they all share one inbox.
 * The lock is never released early: it doubles as a rate limit so the inbox is
 * polled about once per interval no matter how many subreddits install the app.
 */
const INBOX_POLL_INTERVAL_MS = 50_000;
/**
 * The inbox also receives a username mention for every invocation and a reply
 * notification for every reply to the bot, across all subreddits. Reading several
 * full pages per poll keeps that traffic from starving mod-command DMs.
 */
const INBOX_PAGE_SIZE = 100;
const INBOX_MAX_PAGES = 5;

/** Handles unread messages until the inbox is empty or `deadlineMs`. Returns how many were handled. */
export async function pollInbox(s: Services, deadlineMs: number): Promise<number> {
  // Lookups and commands need the full database; DMs stay unread until it is imported.
  if (!(await isReady(s))) {
    return 0;
  }
  if (!(await acquireLock(s.kv, 'inbox', INBOX_POLL_INTERVAL_MS, s.now()))) {
    return 0; // another installation polled recently
  }
  let handled = 0;
  for (let page = 0; page < INBOX_MAX_PAGES && s.now() < deadlineMs; page++) {
    const messages = await s.reddit.getUnreadMessages(INBOX_PAGE_SIZE);
    for (const message of messages) {
      if (s.now() > deadlineMs) {
        break;
      }
      try {
        await handleInboxMessage(s, message);
        handled += 1;
      } catch (error) {
        s.log.error(`Failed to handle message ${message.id}: ${errorMessage(error)}`);
      }
    }
    if (messages.length < INBOX_PAGE_SIZE) {
      break; // that was the last page
    }
  }
  return handled;
}

async function markRead(s: Services, message: InboxMessage): Promise<void> {
  try {
    await message.markRead();
  } catch (error) {
    // swap.py blacklisted "stuck" messages; the processed marker below covers that.
    s.log.warn(`Unable to mark message ${message.id} as read: ${errorMessage(error)}`);
  }
}

/**
 * Reddit sends some subreddit notices "from u/<moderator> via r/<sub>", for example
 * the moderator invitation the app account gets when a subreddit installs the app.
 * Devvit reports that moderator as the author, so these look like DMs. swap.py
 * special-cased the invitation too.
 */
const MODERATOR_INVITE_PATTERN = /invited to become a moderator/i;

export async function handleInboxMessage(s: Services, message: InboxMessage): Promise<void> {
  // Username mentions and comment replies are handled by the comment trigger;
  // messages from subreddits need no action on Devvit.
  if (!message.isPrivateMessage || !message.author || message.author === s.appUsername) {
    await markRead(s, message);
    return;
  }
  // At most once: claim the message before acting so a crash can never run a command twice.
  const claimed = await setOnce(
    s.kv,
    keys.processedMessage(message.id),
    s.now(),
    PROCESSED_MESSAGE_TTL_SECONDS,
  );
  await markRead(s, message);
  if (!claimed) {
    return;
  }
  if (MODERATOR_INVITE_PATTERN.test(message.body)) {
    s.log.info(`Ignored moderator invitation ${message.id} sent by u/${message.author}`);
    return;
  }
  // "unlink discord" (discord/pairing.ts).
  if (!commandKind(message.body) && (await handlePairingDm(s, message))) {
    return;
  }

  if (commandKind(message.body)) {
    const target = await resolveCommandSubreddit(s, message.author, message.body);
    if ('error' in target) {
      await sendDmReply(s, message.author, message.subject, target.error);
      return;
    }
    if (!(await s.registry.isActive(target.sub, s.now()))) {
      await sendDmReply(
        s,
        message.author,
        message.subject,
        `Error: I am not supposed to run on r/${target.sub}. Make sure the app is installed and enabled there.`,
      );
      return;
    }
    await enqueueCommand(
      s.kv,
      {
        messageId: message.id,
        author: message.author,
        subject: message.subject,
        body: message.body,
        sub: target.sub,
      },
      s.now(),
    );
    return;
  }

  await sendDmReply(s, message.author, message.subject, await buildFeedbackReply(s, message.subject, message.body));
}

/**
 * Runs a DM command in the target subreddit's installation and replies by DM.
 * Never throws: commands are not idempotent (e.g. $batch), so they must not be retried.
 */
export async function executeQueuedCommand(s: Services, config: SubConfig, member: string): Promise<void> {
  let command: QueuedCommand;
  try {
    command = JSON.parse(member) as QueuedCommand;
  } catch {
    s.log.error(`Dropping malformed command ${member}`);
    return;
  }
  let reply: string;
  try {
    reply = await runCommand(s, config, { username: command.author.toLowerCase() }, command.body);
  } catch (error) {
    s.log.error(`Command ${command.messageId} failed: ${errorMessage(error)}`);
    reply = 'Error: Something went wrong while running your command. Please check the result and contact u/RegExr if you need help.';
  }
  await sendDmReply(s, command.author, command.subject, reply);
}
