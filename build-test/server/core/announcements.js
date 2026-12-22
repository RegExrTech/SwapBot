"use strict";
/**
 * Announcements from the hub (like swap.py's tools/announcement.py).
 *
 * "SwapBot: message subreddits" on the hub queues a message for every listed
 * subreddit, and each subreddit's own installation posts it to its modmail on its
 * next scheduler run: an installation only writes to its own subreddit.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.defaultAnnouncementTargets = defaultAnnouncementTargets;
exports.queueAnnouncement = queueAnnouncement;
exports.sendAnnouncement = sendAnnouncement;
const constants_1 = require("./constants");
const queues_1 = require("./queues");
const text_1 = require("./text");
const util_1 = require("./util");
/** Reddit's limits for modmail subjects and messages. */
const MAX_SUBJECT_LENGTH = 100;
const MAX_BODY_LENGTH = 10_000;
const SUBREDDIT_NAME = /^[a-z0-9_]{2,21}$/;
/** Subreddits with a live installation (it published a heartbeat recently, so it drains its queues). */
async function liveInstallations(s) {
    const heartbeats = await s.registry.listSubs();
    const configs = await s.registry.getConfigs([...heartbeats.keys()]);
    const live = new Set();
    for (const [sub, config] of configs) {
        if (config.installed && s.now() - (heartbeats.get(sub) ?? 0) <= constants_1.ACTIVE_SUBREDDIT_WINDOW_MS) {
            live.add(sub);
        }
    }
    return live;
}
/** The menu form's default "To": every trusted subreddit with SwapBot installed, except the hub. */
async function defaultAnnouncementTargets(s) {
    const trusted = await s.registry.trustedSubs();
    return [...(await liveInstallations(s))]
        .filter((sub) => trusted.has(sub) && sub !== s.global.hubSubreddit)
        .sort()
        .map((sub) => `r/${sub}`)
        .join('\n');
}
/** Queues the message for every subreddit in `to`. Returns the answer for the moderator. */
async function queueAnnouncement(s, input) {
    const subject = input.subject.trim();
    const body = input.body.trim();
    if (!subject || !body) {
        return 'Please fill in both the subject and the message.';
    }
    if (subject.length > MAX_SUBJECT_LENGTH) {
        return `The subject can be at most ${MAX_SUBJECT_LENGTH} characters.`;
    }
    if (body.length > MAX_BODY_LENGTH) {
        return `The message can be at most ${MAX_BODY_LENGTH} characters.`;
    }
    const listed = (0, util_1.unique)(input.to.split(/[\s,]+/).map(text_1.normalizeSubreddit).filter((sub) => sub.length > 0));
    const invalid = listed.filter((sub) => !SUBREDDIT_NAME.test(sub));
    if (invalid.length > 0) {
        return `"${invalid[0]}" is not a valid subreddit name. Nothing was sent.`;
    }
    if (listed.length === 0) {
        return 'Please list at least one subreddit under "To".';
    }
    const live = await liveInstallations(s);
    const targets = listed.filter((sub) => live.has(sub));
    const skipped = listed.filter((sub) => !live.has(sub));
    const announcement = { subject, body, by: input.by, at: s.now() };
    await Promise.all(targets.map((sub) => (0, queues_1.enqueueAnnouncement)(s.kv, sub, announcement, s.now())));
    s.log.info(`u/${input.by} sent "${subject}" to ${targets.length} subreddits`);
    const notSent = skipped.length > 0 ? ` Not sent to ${(0, text_1.shortSubredditList)(skipped)}: SwapBot isn't installed there.` : '';
    return targets.length > 0
        ? `Sending to ${(0, text_1.plural)(targets.length, 'subreddit')} within a minute.${notSent}`
        : `Nothing was sent.${notSent}`;
}
/** Posts a queued announcement to this subreddit's modmail (scheduler, in `config`'s installation). */
async function sendAnnouncement(s, config, member) {
    let announcement;
    try {
        announcement = JSON.parse(member);
    }
    catch (error) {
        s.log.warn(`Skipping an unreadable announcement: ${(0, util_1.errorMessage)(error)}`);
        return;
    }
    await s.reddit.sendModNotification({
        subredditName: config.subredditName,
        subredditId: config.subredditId,
        subject: announcement.subject,
        body: announcement.body,
    });
    s.log.info(`Posted "${announcement.subject}" from u/${announcement.by} to r/${config.subredditName}'s modmail`);
}
