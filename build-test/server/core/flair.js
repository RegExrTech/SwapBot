"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.computeFlair = computeFlair;
exports.getAccountAgeDays = getAccountAgeDays;
exports.getModerators = getModerators;
exports.getFlairCount = getFlairCount;
exports.maybeSendThresholdMessage = maybeSendThresholdMessage;
exports.reportFlairProblem = reportFlairProblem;
exports.applyFlair = applyFlair;
exports.checkFlairApplied = checkFlairApplied;
exports.unknownFlairTemplates = unknownFlairTemplates;
exports.updateFlairInline = updateFlairInline;
exports.enqueueFlairFanout = enqueueFlairFanout;
exports.refreshEveryonesFlair = refreshEveryonesFlair;
const constants_1 = require("./constants");
const keys_1 = require("../db/keys");
const roles_1 = require("../discord/roles");
const locks_1 = require("./locks");
const queues_1 = require("./queues");
const thresholds_1 = require("./thresholds");
const util_1 = require("./util");
const wiki_1 = require("./wiki");
const DAY_MS = 24 * 60 * 60 * 1000;
/** The pure part of update_single_user_flair(): what flair (if any) the user should get. */
function computeFlair(config, input) {
    const { username, count, ageDays, isModerator } = input;
    if (config.blackList.includes(username.toLowerCase())) {
        return { action: 'blacklisted' };
    }
    if (count < config.flairThreshold) {
        return { action: 'below-threshold', count };
    }
    let template = (0, thresholds_1.pickThreshold)(config.flairTemplates, count);
    const title = (0, thresholds_1.pickThreshold)(config.titles, count);
    const ageTitle = (0, thresholds_1.pickThreshold)(config.ageTitles, ageDays);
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
async function getAccountAgeDays(s, username) {
    const key = keys_1.keys.userCreated(username);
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
async function getModerators(s, subredditName) {
    const key = keys_1.keys.modList(subredditName);
    const cached = await s.kv.get(key);
    if (cached) {
        try {
            return JSON.parse(cached);
        }
        catch {
            // fall through and refetch
        }
    }
    try {
        const moderators = (await s.reddit.getModerators(subredditName)).map((name) => name.toLowerCase());
        await s.kv.set(key, JSON.stringify(moderators), {
            expiration: new Date(s.now() + constants_1.MOD_LIST_CACHE_SECONDS * 1000),
        });
        return moderators;
    }
    catch (error) {
        s.log.warn(`Unable to get mod list from ${subredditName} with error ${(0, util_1.errorMessage)(error)}`);
        return [];
    }
}
/** The score shown on `config`'s flair: confirmations on the sub plus every sub it gets flair from. */
async function getFlairCount(s, config, username) {
    const subs = [config.subredditName, ...(await s.registry.resolveGetsFlairFrom(config))];
    return s.db.getCount(username, subs, 'reddit');
}
/** Sends the configured message_thresholds DM once per user, subreddit and count. */
async function maybeSendThresholdMessage(s, config, username, count) {
    const message = config.messageThresholds[String(count)];
    if (!message) {
        return;
    }
    if (!(await (0, locks_1.setOnce)(s.kv, keys_1.keys.thresholdMessage(config.subredditName, username, count), s.now()))) {
        return;
    }
    try {
        await s.reddit.sendPrivateMessage({
            to: username,
            subject: `A message from r/${config.subredditDisplayName} regarding your flair score.`,
            text: message,
        });
    }
    catch (error) {
        s.log.warn(`Unable to send message to u/${username} with content ${message}: ${(0, util_1.errorMessage)(error)}`);
    }
}
const TEMPLATE_HELP = 'In SwapBot\'s settings (Mod Tools > Installed apps > SwapBot), use template IDs from Mod Tools > User flair ("Copy ID" on each template) in "Flair templates by score" and "Moderator flair template ID".';
const TEMPLATE_NOTE = "The flair template in SwapBot's settings isn't one of this subreddit's user flair templates, so the flair was set as plain text.";
/** Reads the subreddit's user flair template IDs from Reddit and caches them for a few minutes. */
async function fetchFlairTemplates(s, sub) {
    const ids = await s.reddit.getUserFlairTemplateIds(sub);
    await s.kv.set(keys_1.keys.flairTemplates(sub), JSON.stringify(ids), {
        expiration: new Date(s.now() + constants_1.MOD_LIST_CACHE_SECONDS * 1000),
    });
    return ids;
}
/** Whether the subreddit has this user flair template. True if Reddit can't be asked: never block flair over it. */
async function hasFlairTemplate(s, sub, templateId) {
    try {
        const cached = await s.kv.get(keys_1.keys.flairTemplates(sub));
        const ids = cached ? JSON.parse(cached) : await fetchFlairTemplates(s, sub);
        return ids.includes(templateId);
    }
    catch (error) {
        s.log.warn(`Unable to get the user flair templates of r/${sub}: ${(0, util_1.errorMessage)(error)}`);
        return true;
    }
}
/**
 * Logs a flair problem and tells the subreddit's mods by modmail, at most once a day:
 * otherwise flair problems only show up in the app's logs.
 */
async function reportFlairProblem(s, config, problem) {
    s.log.error(`r/${config.subredditName}: ${problem}`);
    if (!(await (0, locks_1.setOnce)(s.kv, keys_1.keys.flairProblemNotice(config.subredditName), s.now(), DAY_MS / 1000))) {
        return;
    }
    try {
        await s.reddit.sendModNotification({
            subredditName: config.subredditName,
            subredditId: config.subredditId,
            subject: `SwapBot: a problem updating flair on r/${config.subredditDisplayName}`,
            body: `${problem}\n\n` +
                'SwapBot sends this message at most once a day while flair updates have problems. Once it is fixed, refresh a user with "SwapBot: refresh a user\'s flair", or ask one of your SwapBot admins to run "SwapBot: refresh everyone\'s flair".',
        });
    }
    catch (error) {
        s.log.warn(`Could not tell r/${config.subredditName}'s mods about the flair problem: ${(0, util_1.errorMessage)(error)}`);
    }
}
/**
 * update_single_user_flair() for the subreddit this installation runs on.
 * With `updateWikiAndNotify`, also rewrites the wiki page and sends threshold DMs.
 */
async function applyFlair(s, config, username, options) {
    const user = username.toLowerCase();
    const [count, ageDays, moderators] = await Promise.all([
        getFlairCount(s, config, user),
        getAccountAgeDays(s, user),
        getModerators(s, config.subredditName),
    ]);
    try {
        // The legacy bot updated Discord roles here too (see discord/roles.ts).
        await (0, roles_1.queueRolesAfterFlair)(s, config, user);
    }
    catch (error) {
        s.log.warn(`Queueing the Discord role update failed for u/${user}: ${(0, util_1.errorMessage)(error)}`);
    }
    let decision = computeFlair(config, { username: user, count, ageDays, isModerator: moderators.includes(user) });
    if (decision.action !== 'set') {
        return decision;
    }
    if (decision.templateId && !(await hasFlairTemplate(s, config.subredditName, decision.templateId))) {
        // Reddit would quietly ignore the update, so set the flair as plain text instead.
        await reportFlairProblem(s, config, `Flair template ${decision.templateId} in SwapBot's settings isn't one of r/${config.subredditDisplayName}'s user flair templates, so u/${user}'s flair was set as plain text ("${decision.text}") instead. ${TEMPLATE_HELP}`);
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
    }
    catch (error) {
        const reason = (0, util_1.errorMessage)(error);
        await reportFlairProblem(s, config, `SwapBot couldn't set u/${user}'s flair to "${decision.text}". Reddit said: ${reason}`);
        decision = { ...decision, error: reason };
    }
    if (options.updateWikiAndNotify) {
        // The DM goes first: it is idempotent and must not depend on the wiki write succeeding.
        await maybeSendThresholdMessage(s, config, user, count);
        await (0, wiki_1.updateConfirmationPage)(s, config, user);
    }
    return decision;
}
/**
 * Reddit can accept a flair update and still not apply it, so "refresh a user's flair"
 * reads the flair back. Returns what went wrong (also reported to the mods), or
 * undefined if the flair is right or can't be read.
 */
async function checkFlairApplied(s, config, username, text) {
    let current;
    try {
        current = await s.reddit.getUserFlairText(config.subredditName, username);
    }
    catch (error) {
        s.log.warn(`Could not read u/${username}'s flair back: ${(0, util_1.errorMessage)(error)}`);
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
async function unknownFlairTemplates(s, ids) {
    if (ids.length === 0) {
        return undefined;
    }
    const templates = await fetchFlairTemplates(s, s.currentSub);
    const unknown = (0, util_1.unique)(ids).filter((id) => !templates.includes(id));
    if (unknown.length === 0) {
        return undefined;
    }
    return `${unknown.join(', ')} ${unknown.length === 1 ? "isn't one of" : "aren't"} this subreddit's user flair templates. Copy each template's ID from Mod Tools > User flair.`;
}
/** Updates flair on the current subreddit only; used to build the confirmation reply. */
async function updateFlairInline(s, config, usernames) {
    const result = { nonUpdatedUsers: [], flairTexts: new Map() };
    for (const username of (0, util_1.unique)(usernames.map((name) => name.toLowerCase()))) {
        const decision = await applyFlair(s, config, username, { updateWikiAndNotify: false });
        if (decision.action === 'below-threshold') {
            result.nonUpdatedUsers.push({ username, count: decision.count });
        }
        else if (decision.action === 'set' && decision.text) {
            result.flairTexts.set(username, decision.text);
        }
    }
    return result;
}
/**
 * Queues a full refresh (flair, wiki page, threshold DMs) of `usernames` on the
 * current subreddit and on every active subreddit that gets flair from it.
 */
async function enqueueFlairFanout(s, config, usernames) {
    const targets = (0, util_1.unique)([
        config.subredditName,
        ...(await s.registry.resolveGivesFlairTo(config.subredditName, s.now())),
    ]);
    await Promise.all(targets.map((sub) => (0, queues_1.enqueueFlairRefresh)(s.kv, sub, usernames, s.now())));
}
/**
 * "SwapBot: refresh everyone's flair" (mod menu, like swap.py's
 * tools/assign_all_flair.py): queues every user with confirmations on this subreddit
 * for a flair update. The scheduler works through them a batch at a time after all
 * other work, and only sets flair: wiki pages and threshold messages are left alone.
 * Returns how many users were queued.
 */
async function refreshEveryonesFlair(s, config) {
    const users = await s.db.getSubUsers(config.subredditName, 'reddit');
    await (0, queues_1.enqueueBulkFlairRefresh)(s.kv, config.subredditName, users, s.now());
    return users.length;
}
