"use strict";
/**
 * Redis sorted-set work queues.
 *
 * Cross-subreddit work (flair/wiki updates for sister subs, the hub overview page,
 * DM commands) is never executed directly: it is queued for the installation that
 * owns the target subreddit, which drains its queues on every scheduler tick.
 * This keeps every Reddit write inside the subreddit whose installation makes it.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.exponentialBackoff = exponentialBackoff;
exports.enqueueFlairRefresh = enqueueFlairRefresh;
exports.enqueueOverviewRefresh = enqueueOverviewRefresh;
exports.enqueuePendingComment = enqueuePendingComment;
exports.enqueueCommand = enqueueCommand;
exports.enqueueBulkFlairRefresh = enqueueBulkFlairRefresh;
exports.enqueueAnnouncement = enqueueAnnouncement;
exports.drainQueue = drainQueue;
const keys_1 = require("../db/keys");
const util_1 = require("./util");
/** Default retry policy: after this many failures an item is dropped (and logged). */
const MAX_ATTEMPTS = 5;
/** Default delay before a failed item is retried. */
const RETRY_DELAY_MS = 5 * 60 * 1000;
/** Exponential backoff: 1, 2, 4, ... minutes, capped. */
function exponentialBackoff(capMs) {
    return (attempt) => Math.min(capMs, 60_000 * 2 ** Math.max(0, attempt - 1));
}
async function enqueueFlairRefresh(kv, sub, usernames, nowMs) {
    if (usernames.length === 0) {
        return;
    }
    await kv.zAdd(keys_1.keys.flairQueue(sub.toLowerCase()), ...usernames.map((username) => ({ member: username.toLowerCase(), score: nowMs })));
}
async function enqueueOverviewRefresh(kv, usernames, nowMs) {
    if (usernames.length === 0) {
        return;
    }
    await kv.zAdd(keys_1.keys.overviewQueue(), ...usernames.map((username) => ({ member: username.toLowerCase(), score: nowMs })));
}
/** Schedules a comment to be (re)processed by the scheduler at `dueMs`. */
async function enqueuePendingComment(kv, sub, commentId, dueMs) {
    await kv.zAdd(keys_1.keys.pendingComments(sub.toLowerCase()), { member: commentId, score: dueMs });
}
async function enqueueCommand(kv, command, nowMs) {
    await kv.zAdd(keys_1.keys.commandQueue(command.sub), { member: JSON.stringify(command), score: nowMs });
}
/** Queues "refresh everyone's flair" for `usernames` on `sub` (see keys.bulkFlairQueue). */
async function enqueueBulkFlairRefresh(kv, sub, usernames, nowMs) {
    // In slices, so a big subreddit never makes one oversized Redis request.
    for (let start = 0; start < usernames.length; start += 1000) {
        await kv.zAdd(keys_1.keys.bulkFlairQueue(sub.toLowerCase()), ...usernames.slice(start, start + 1000).map((username) => ({ member: username.toLowerCase(), score: nowMs })));
    }
}
async function enqueueAnnouncement(kv, sub, announcement, nowMs) {
    await kv.zAdd(keys_1.keys.announcementQueue(sub.toLowerCase()), { member: JSON.stringify(announcement), score: nowMs });
}
/**
 * Processes due items (score <= now) oldest-first. Scores are "not before" times:
 * producers enqueue with `now` (or a future time to delay work) and failed items
 * are pushed back by RETRY_DELAY_MS, up to MAX_ATTEMPTS. An item is removed only if
 * it was not re-queued while being processed (its score is unchanged), so
 * concurrent producers never lose work.
 */
async function drainQueue(kv, queueKey, options, handler) {
    const items = await kv.zRange(queueKey, 0, options.now(), {
        by: 'score',
        limit: { offset: 0, count: options.maxItems },
    });
    let processed = 0;
    for (const { member, score } of items.slice(0, options.maxItems)) {
        if (options.now() > options.deadlineMs) {
            break;
        }
        if (options.atMostOnce) {
            // Only the worker that actually removes the item may run it.
            if ((await kv.zRem(queueKey, [member])) === 0) {
                continue;
            }
            try {
                await handler(member);
                processed += 1;
            }
            catch (error) {
                options.log.error(`${queueKey} item ${member} failed and will not be retried: ${(0, util_1.errorMessage)(error)}`);
            }
            continue;
        }
        try {
            await handler(member);
            processed += 1;
            if ((await kv.zScore(queueKey, member)) === score) {
                await kv.zRem(queueKey, [member]);
            }
            await kv.hDel(keys_1.keys.queueAttempts(queueKey), [member]);
        }
        catch (error) {
            const attemptsKey = keys_1.keys.queueAttempts(queueKey);
            const attempts = Number.parseInt((await kv.hGet(attemptsKey, member)) ?? '0', 10) + 1;
            if (attempts >= (options.maxAttempts ?? MAX_ATTEMPTS)) {
                options.log.error(`Dropping ${queueKey} item ${member} after ${attempts} failures: ${(0, util_1.errorMessage)(error)}`);
                await kv.zRem(queueKey, [member]);
                await kv.hDel(attemptsKey, [member]);
            }
            else {
                const delayMs = options.retryDelayMs?.(attempts) ?? RETRY_DELAY_MS;
                options.log.warn(`Retrying ${queueKey} item ${member} in ${Math.round(delayMs / 1000)}s (attempt ${attempts}): ${(0, util_1.errorMessage)(error)}`);
                await kv.hSet(attemptsKey, { [member]: String(attempts) });
                await kv.zAdd(queueKey, { member, score: options.now() + delayMs });
            }
        }
    }
    return processed;
}
