"use strict";
/**
 * Scheduler entry points.
 *
 * `process-queues` runs every minute in every installation and:
 *  1. publishes this subreddit's config + heartbeat (global awareness),
 *  2. posts announcements from the hub to this subreddit's modmail,
 *  3. on the hub, advances the legacy data import while one is running (main.ts
 *     schedules two more import runs in between, so it runs continuously),
 *  4. once the import is complete (core/readiness.ts):
 *     - runs DM commands routed to this subreddit,
 *     - processes delayed/retried comments,
 *     - refreshes flair + wiki pages queued for this subreddit (by this or other installations),
 *     - on the hub subreddit only, runs the Discord integration (discord/sync.ts) and
 *       regenerates the cross-subreddit overview pages,
 *     - last, works through "refresh everyone's flair" (mod menu) a batch at a time.
 *
 * `poll-inbox` handles the app account's DMs (see core/inbox.ts).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.BULK_FLAIR_BATCH = void 0;
exports.runQueueTick = runQueueTick;
exports.runInboxTick = runInboxTick;
exports.publishCurrentConfig = publishCurrentConfig;
const constants_1 = require("./constants");
const keys_1 = require("../db/keys");
const sync_1 = require("../discord/sync");
const announcements_1 = require("./announcements");
const comments_1 = require("./comments");
const flair_1 = require("./flair");
const importer_1 = require("./importer");
const inbox_1 = require("./inbox");
const locks_1 = require("./locks");
const queues_1 = require("./queues");
const readiness_1 = require("./readiness");
const wiki_1 = require("./wiki");
const TICK_LOCK_MS = 55_000;
const HOUR_MS = 60 * 60 * 1000;
/** "Refresh everyone's flair" users per run (it only gets the time left after everything else). */
exports.BULK_FLAIR_BATCH = 30;
/**
 * Retry policies. swap.py kept retrying comments for a day, so a Reddit or Redis
 * outage delayed trades instead of losing them: pending comments get 12 attempts
 * backing off from 1 minute to 2 hours (about 10 hours in total); flair and wiki
 * refreshes get 8 attempts over about 2 hours.
 */
const PENDING_RETRIES = { maxAttempts: 12, retryDelayMs: (0, queues_1.exponentialBackoff)(2 * HOUR_MS) };
const REFRESH_RETRIES = { maxAttempts: 8, retryDelayMs: (0, queues_1.exponentialBackoff)(HOUR_MS) };
async function runQueueTick(s) {
    const summary = {
        skipped: false,
        ready: false,
        importCommands: 0,
        importRunning: false,
        pendingComments: 0,
        commands: 0,
        flairRefreshes: 0,
        bulkFlairRefreshes: 0,
        announcements: 0,
        discordMessages: 0,
        discordRoles: 0,
        overviews: 0,
    };
    const start = s.now();
    const deadlineMs = start + constants_1.WORK_BUDGET_MS;
    const lockName = `tick:${s.currentSub}`;
    const token = await (0, locks_1.acquireLock)(s.kv, lockName, TICK_LOCK_MS, start);
    if (!token) {
        return { ...summary, skipped: true };
    }
    try {
        const config = await s.loadCurrentConfig();
        await s.registry.publish(config, s.now());
        const drain = (maxItems) => ({ maxItems, deadlineMs, now: () => s.now(), log: s.log });
        // Messages to the mods don't depend on the database, so they go out even during the import.
        summary.announcements = await (0, queues_1.drainQueue)(s.kv, keys_1.keys.announcementQueue(config.subredditName), drain(5), (member) => (0, announcements_1.sendAnnouncement)(s, config, member));
        summary.importCommands = await (0, importer_1.runImportStep)(s, deadlineMs);
        summary.importRunning = await (0, importer_1.isImportRunning)(s);
        summary.ready = await (0, readiness_1.isReady)(s);
        if (!summary.ready) {
            return summary;
        }
        if (config.enabled) {
            // Commands first: they never run twice (at most once), so give them the freshest budget.
            summary.commands = await (0, queues_1.drainQueue)(s.kv, keys_1.keys.commandQueue(config.subredditName), { ...drain(10), atMostOnce: true }, (member) => (0, inbox_1.executeQueuedCommand)(s, config, member));
            summary.pendingComments = await (0, queues_1.drainQueue)(s.kv, keys_1.keys.pendingComments(config.subredditName), { ...drain(25), ...PENDING_RETRIES }, (id) => (0, comments_1.processPendingComment)(s, config, id));
            // Untrusted subreddits can't use the bot, so their flair and wiki pages are never touched.
            if (await s.registry.isTrusted(config.subredditName)) {
                summary.flairRefreshes = await (0, queues_1.drainQueue)(s.kv, keys_1.keys.flairQueue(config.subredditName), { ...drain(25), ...REFRESH_RETRIES }, async (user) => {
                    await (0, flair_1.applyFlair)(s, config, user, { updateWikiAndNotify: true });
                });
            }
        }
        if (s.currentSub === s.global.hubSubreddit) {
            // Discord first: people are waiting for those replies.
            const discord = await (0, sync_1.runDiscordSync)(s, deadlineMs);
            summary.discordMessages = discord.messages;
            summary.discordRoles = discord.roles;
            summary.overviews = await (0, queues_1.drainQueue)(s.kv, keys_1.keys.overviewQueue(), { ...drain(25), ...REFRESH_RETRIES }, (user) => (0, wiki_1.regenerateOverviewPage)(s, user));
        }
        // "Refresh everyone's flair" goes last: it can be thousands of users, so it only
        // uses the time left. Flair only: no wiki pages or threshold messages.
        if (config.enabled && (await s.registry.isTrusted(config.subredditName))) {
            summary.bulkFlairRefreshes = await (0, queues_1.drainQueue)(s.kv, keys_1.keys.bulkFlairQueue(config.subredditName), { ...drain(exports.BULK_FLAIR_BATCH), ...REFRESH_RETRIES }, async (user) => {
                await (0, flair_1.applyFlair)(s, config, user, { updateWikiAndNotify: false });
            });
        }
    }
    finally {
        await (0, locks_1.releaseLock)(s.kv, lockName, token);
    }
    return summary;
}
async function runInboxTick(s) {
    return (0, inbox_1.pollInbox)(s, s.now() + constants_1.WORK_BUDGET_MS);
}
/** onAppInstall / onAppUpgrade: announce this subreddit to the other installations right away. */
async function publishCurrentConfig(s) {
    await s.registry.publish(await s.loadCurrentConfig(), s.now());
}
