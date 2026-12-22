"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const comments_1 = require("../core/comments");
const constants_1 = require("../core/constants");
const readiness_1 = require("../core/readiness");
const scheduler_1 = require("../core/scheduler");
const text_1 = require("../core/text");
const keys_1 = require("../db/keys");
const swapDb_1 = require("../db/swapDb");
const fakes_1 = require("./fakes");
const BOT = 'swapbot-app';
const HOUR_MS = 60 * 60 * 1000;
(0, node_test_1.describe)('comment pipeline (stateless replacement for swap.py handle_comment)', () => {
    let world;
    let settings;
    (0, node_test_1.beforeEach)(() => {
        world = (0, fakes_1.createWorld)();
        world.globalSettings = { trustedSubreddits: 'knife_swap' };
        settings = {};
        for (const user of ['alice', 'bob', 'carol', 'dave', 'modone']) {
            world.reddit.addUser(user);
        }
        world.reddit.addUser('banned_guy', 400, true);
        world.reddit.moderators.set('knife_swap', ['modone']);
    });
    /** Fresh services per "request", like production. */
    const knifeSwap = (extra = {}) => (0, fakes_1.installation)(world, 'knife_swap', { ...settings, ...extra });
    function post(input = {}) {
        return world.reddit.addPost({ authorName: 'alice', subredditName: 'knife_swap', ...input });
    }
    async function comment(parent, authorName, body, extra = {}) {
        const postId = parent.postId ?? parent.id;
        const created = world.reddit.addComment({ authorName, parentId: parent.id, postId, body, ...extra });
        await (0, comments_1.handleNewComment)(knifeSwap(), created);
        return created;
    }
    function lastReply(parentId) {
        return world.reddit.repliesTo(parentId).at(-1);
    }
    (0, node_test_1.it)('tracks an invocation, confirms on the partner reply, then updates flair and wiki pages', async () => {
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice thanks for the knife!`);
        const tracked = lastReply(invocation.id) ?? '';
        strict_1.default.match(tracked, /^Hello, u\/bob\. This comment is now being tracked\./);
        strict_1.default.ok(tracked.includes('u/alice, please reply to the above comment'));
        strict_1.default.ok(tracked.endsWith(constants_1.KOFI_TEXT));
        strict_1.default.equal(world.reddit.replies.at(-1)?.locked, true);
        const response = await comment(invocation, 'alice', 'Confirmed, great buyer');
        const credit = lastReply(response.id) ?? '';
        strict_1.default.match(credit, /^Hello, u\/alice\. Added/);
        strict_1.default.ok(credit.includes('* u/bob -> 1 Swap'));
        strict_1.default.ok(credit.includes('* u/alice -> 1 Swap'));
        strict_1.default.deepEqual(world.reddit.flairs.get('knife_swap:alice'), {
            subredditName: 'knife_swap',
            username: 'alice',
            text: '1 Swap',
            cssClass: '1',
        });
        // The flair queue now refreshes wiki pages for both users.
        const tick = await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.equal(tick.flairRefreshes, 2);
        const wiki = world.reddit.wiki.get('knife_swap/confirmations/alice') ?? '';
        strict_1.default.equal(wiki, `u/alice has had the following 1 Swaps:\n\n*  [knife_swap/${(0, text_1.bareId)(p.id)}](https://www.reddit.com/r/knife_swap/comments/${(0, text_1.bareId)(p.id)}/-/${(0, text_1.bareId)(invocation.id)}) - 2026-01-15 - u/bob (Has 1 Swaps)\n\n`);
        strict_1.default.deepEqual(world.reddit.wikiSettings.get('knife_swap/confirmations/alice'), { listed: false, permLevel: 1 });
        // The hub installation regenerates the cross-subreddit overview page.
        const hub = await (0, scheduler_1.runQueueTick)((0, fakes_1.installation)(world, 'RegExrSwapBot'));
        strict_1.default.equal(hub.overviews, 2);
        strict_1.default.equal(world.reddit.wiki.get('regexrswapbot/confirmations/bob'), '* [1 Swaps](https://www.reddit.com/r/knife_swap/wiki/confirmations/bob) on r/knife_swap');
        // Further replies on a confirmed invocation are ignored.
        const repliesBefore = world.reddit.replies.length;
        await comment(invocation, 'alice', 'thanks again!');
        strict_1.default.equal(world.reddit.replies.length, repliesBefore);
    });
    (0, node_test_1.it)('waits confirmationDelaySeconds before handling invocations and replies (lets AutoModerator act first)', async () => {
        settings = { confirmationDelaySeconds: 30 };
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice`);
        const response = await comment(invocation, 'alice', 'confirmed');
        strict_1.default.equal(world.reddit.replies.length, 0);
        strict_1.default.equal(await world.kv.zCard(keys_1.keys.pendingComments('knife_swap')), 2);
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.equal(world.reddit.replies.length, 0, 'not due yet');
        world.clock.advance(31_000);
        // AutoModerator removed the reply in the meantime.
        const stored = world.reddit.comments.get(response.id);
        stored.removed = true;
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.match(world.reddit.repliesTo(invocation.id)[0] ?? '', /now being tracked/);
        strict_1.default.match(lastReply(invocation.id) ?? '', /unable to leave public comments/);
        strict_1.default.equal(await world.kv.zCard(keys_1.keys.pendingComments('knife_swap')), 0);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
    });
    (0, node_test_1.it)('gives a removed invocation the filtered-comment reply instead of a public "tracked" reply', async () => {
        settings = { confirmationDelaySeconds: 30 };
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice`);
        world.reddit.comments.get(invocation.id).removed = true;
        world.clock.advance(31_000);
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.equal(world.reddit.repliesTo(invocation.id).length, 1);
        strict_1.default.match(lastReply(invocation.id) ?? '', /your comment has been removed/);
    });
    (0, node_test_1.it)('queues everything until the legacy import is complete', async () => {
        await world.kv.del(keys_1.keys.importComplete());
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice`);
        const response = await comment(invocation, 'alice', 'confirmed');
        world.clock.advance(10 * 60_000);
        const tick = await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.equal(tick.ready, false);
        strict_1.default.equal(tick.pendingComments, 0);
        strict_1.default.equal(world.reddit.replies.length, 0);
        strict_1.default.equal(world.reddit.flairs.size, 0);
        strict_1.default.equal(await world.kv.zCard(keys_1.keys.pendingComments('knife_swap')), 2);
        await (0, readiness_1.markReady)(knifeSwap(), 'regexr');
        strict_1.default.equal((await (0, scheduler_1.runQueueTick)(knifeSwap())).pendingComments, 2);
        strict_1.default.match(world.reddit.repliesTo(invocation.id)[0] ?? '', /now being tracked/);
        strict_1.default.match(lastReply(response.id) ?? '', /Added/);
    });
    (0, node_test_1.it)('handles duplicate and concurrent trigger deliveries only once', async () => {
        const p = post();
        const invocation = world.reddit.addComment({ authorName: 'bob', parentId: p.id, postId: p.id, body: `u/${BOT} u/alice` });
        await Promise.all([(0, comments_1.handleNewComment)(knifeSwap(), invocation), (0, comments_1.handleNewComment)(knifeSwap(), invocation)]);
        await (0, comments_1.handleNewComment)(knifeSwap(), invocation);
        strict_1.default.equal(world.reddit.repliesTo(invocation.id).length, 1);
        const response = world.reddit.addComment({ authorName: 'alice', parentId: invocation.id, postId: p.id, body: 'confirmed' });
        await Promise.all([(0, comments_1.handleNewComment)(knifeSwap(), response), (0, comments_1.handleNewComment)(knifeSwap(), response)]);
        await (0, comments_1.handleNewComment)(knifeSwap(), response);
        strict_1.default.equal(world.reddit.repliesTo(response.id).length, 1);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 1);
        // A delivery that lost the race may have been queued for a retry; it finds the work done.
        world.clock.advance(2 * 60_000);
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.equal(world.reddit.repliesTo(invocation.id).length, 1);
        strict_1.default.equal(world.reddit.repliesTo(response.id).length, 1);
    });
    (0, node_test_1.it)('rejects invalid invocations with the legacy messages and ignores later replies', async () => {
        const cases = [
            { name: 'no partner', body: `u/${BOT} thanks`, expect: /You did not tag anyone other than this bot/ },
            { name: 'unknown partner', body: `u/${BOT} u/ghost_user`, expect: /The person you tagged, u\/ghost_user, is not a real redditor/ },
            { name: 'suspended partner', body: `u/${BOT} u/banned_guy`, post: { authorName: 'bob' }, expect: /u\/banned_guy, is not a real redditor or their account has been suspended/ },
            { name: 'not OP', body: `u/${BOT} u/carol`, expect: /The original author is `alice` but you tagged `carol`/ },
            { name: 'giveaway', body: `u/${BOT} u/alice`, post: { title: '(Giveaway) free knife' }, expect: /marked as a \(giveaway\)/ },
            { name: 'removed post', body: `u/${BOT} u/alice`, post: { removed: true }, expect: /was removed by a moderator/ },
            { name: 'deleted post', body: `u/${BOT} u/alice`, post: { deleted: true, authorName: '[deleted]' }, expect: /has deleted the post/ },
            { name: 'archived post', body: `u/${BOT} u/alice`, post: { archived: true }, expect: undefined },
            { name: 'blacklisted title', body: `u/${BOT} u/alice`, post: { title: '[WTB] knife' }, settings: { titleBlackList: 'wtb' }, expect: /not allowed to confirm transactions on wtb posts/ },
            { name: 'blacklisted flair', body: `u/${BOT} u/alice`, post: { flairText: 'Closed' }, settings: { titleBlackList: 'flair=closed' }, expect: /flair=closed posts/ },
            { name: 'validator', body: `u/${BOT} u/alice`, settings: { commentValidator: 'price:\\s*\\$\\d+' }, expect: /missing some information/ },
            { name: 'too early', body: `u/${BOT} u/alice`, settings: { postAgeThreshold: 2 }, expect: /too quickly/ },
            { name: 'filtered comment', body: `u/${BOT} u/alice`, extra: { spam: true }, expect: /your comment has been removed/ },
        ];
        for (const testCase of cases) {
            settings = testCase.settings ?? {};
            const p = post(testCase.post ?? {});
            const invocation = await comment(p, 'bob', testCase.body, testCase.extra ?? {});
            const reply = lastReply(invocation.id);
            if (testCase.expect) {
                strict_1.default.match(reply ?? '', testCase.expect, testCase.name);
            }
            else {
                strict_1.default.equal(reply, undefined, testCase.name);
            }
            const before = world.reddit.replies.length;
            await comment(invocation, 'alice', 'confirmed');
            strict_1.default.equal(world.reddit.replies.length, before, `${testCase.name}: reply after rejection is ignored`);
        }
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
    });
    (0, node_test_1.it)('handles AutoModerator megathreads using the top-level comment', async () => {
        const mega = post({ authorName: 'AutoModerator', title: 'Weekly WTB thread' });
        const topLevelInvocation = await comment(mega, 'bob', `u/${BOT} u/alice`);
        strict_1.default.match(lastReply(topLevelInvocation.id) ?? '', /should be done as replies to the comment/);
        const wtb = await comment(mega, 'alice', 'WTB a slipjoint');
        const invocation = await comment(wtb, 'bob', `sold to you u/${BOT} u/alice`);
        strict_1.default.match(lastReply(invocation.id) ?? '', /now being tracked/);
        const response = await comment(invocation, 'alice', 'confirmed');
        strict_1.default.match(lastReply(response.id) ?? '', /Added/);
        const tx = await knifeSwap().db.getTransactions('knife_swap', 'reddit', 'bob');
        strict_1.default.deepEqual(tx.map((t) => t.commentId), [(0, text_1.bareId)(wtb.id)]);
        // Neither user wrote the top-level comment.
        const other = await comment(wtb, 'carol', `u/${BOT} u/dave`);
        strict_1.default.match(lastReply(other.id) ?? '', /The original author is `alice` but you tagged `dave`/);
    });
    (0, node_test_1.it)('reports duplicates on the same post and partners who confirmed too recently', async () => {
        const first = post();
        const inv1 = await comment(first, 'bob', `u/${BOT} u/alice`);
        await comment(inv1, 'alice', 'confirmed');
        world.clock.advance(HOUR_MS);
        const inv2 = await comment(first, 'bob', `u/${BOT} u/alice second item`);
        const dup = await comment(inv2, 'alice', 'confirmed');
        strict_1.default.equal(lastReply(dup.id), `Hello, u/alice. ${constants_1.CREDIT_ALREADY_GIVEN_TEXT}${constants_1.KOFI_TEXT}`);
        const second = post();
        const inv3 = await comment(second, 'bob', `u/${BOT} u/alice`);
        const recent = await comment(inv3, 'alice', 'confirmed');
        strict_1.default.match(lastReply(recent.id) ?? '', /you and your partner, u\/bob, have confirmed a transaction together too recently/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 1);
        world.clock.advance(6 * HOUR_MS);
        const third = post();
        const inv4 = await comment(third, 'bob', `u/${BOT} u/alice`);
        const ok = await comment(inv4, 'alice', 'confirmed');
        strict_1.default.ok((lastReply(ok.id) ?? '').includes('* u/alice -> 2 Swaps'));
    });
    (0, node_test_1.it)('treats a reply that tags the bot as a response, and ignores replies from other users', async () => {
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice`);
        const bystander = await comment(invocation, 'carol', `u/${BOT} u/dave nice deal`);
        strict_1.default.equal(lastReply(bystander.id), undefined);
        const response = await comment(invocation, 'alice', `u/${BOT} confirmed u/bob`);
        strict_1.default.match(lastReply(response.id) ?? '', /Added/);
        // Replies to that response are neither responses to it nor new invocations.
        const repliesBefore = world.reddit.replies.length;
        await comment(response, 'bob', `thanks u/${BOT} u/alice!`);
        await comment(bystander, 'dave', `u/${BOT} u/carol confirmed`);
        strict_1.default.equal(world.reddit.replies.length, repliesBefore);
    });
    (0, node_test_1.it)('accepts the partner replying deeper in the invocation thread', async () => {
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice`);
        const question = await comment(invocation, 'carol', 'how was it?');
        const response = await comment(question, 'alice', 'great, confirmed');
        strict_1.default.match(lastReply(response.id) ?? '', /Added/);
        strict_1.default.equal(await world.kv.hLen(keys_1.keys.postInvocations((0, text_1.bareId)(p.id))), 0);
    });
    (0, node_test_1.it)('also handles a deeper reply that tags the bot and a new partner as a new invocation', async () => {
        // Tagging the bot and the invocation's own author is just a confirmation.
        const p1 = post();
        const inv1 = await comment(p1, 'bob', `u/${BOT} u/alice`);
        const q1 = await comment(inv1, 'carol', 'did it arrive?');
        const confirmOnly = await comment(q1, 'alice', `yes! u/${BOT} u/bob confirmed`);
        strict_1.default.deepEqual(world.reddit.repliesTo(confirmOnly.id).length, 1);
        strict_1.default.match(lastReply(confirmOnly.id) ?? '', /Added/);
        // Tagging someone else starts a second trade, like swap.py did.
        const p2 = post({ authorName: 'dave' });
        const inv2 = await comment(p2, 'carol', `u/${BOT} u/dave`);
        const q2 = await comment(inv2, 'bob', 'did you get mine too?');
        const both = await comment(q2, 'dave', `got it carol, thanks! u/${BOT} u/bob yours shipped`);
        const replies = world.reddit.repliesTo(both.id);
        strict_1.default.equal(replies.length, 2);
        strict_1.default.match(replies[0] ?? '', /Added/);
        strict_1.default.match(replies[1] ?? '', /now being tracked/);
        const bobConfirms = await comment(both, 'bob', 'received, thanks');
        strict_1.default.match(lastReply(bobConfirms.id) ?? '', /Added/);
        strict_1.default.equal(await knifeSwap().db.getCount('dave', ['knife_swap'], 'reddit'), 2);
    });
    (0, node_test_1.it)('accepts legacy bot usernames configured as aliases', async () => {
        settings = { botAliases: 'KnifeSwapBot' };
        const p = post();
        const invocation = await comment(p, 'bob', 'u/KnifeSwapBot u/alice');
        strict_1.default.match(lastReply(invocation.id) ?? '', /now being tracked/);
    });
    (0, node_test_1.it)('lists users below the flair threshold in the confirmation reply', async () => {
        settings = { flairThreshold: 2 };
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice`);
        const response = await comment(invocation, 'alice', 'confirmed');
        const reply = lastReply(response.id) ?? '';
        strict_1.default.ok(reply.includes('below the threshold of 2 and have **not** had their flair updated'));
        strict_1.default.ok(reply.includes('* bob - 1 Swaps'));
        strict_1.default.equal(world.reddit.flairs.size, 0);
    });
    (0, node_test_1.it)('shares flair with subreddits that get flair from this one', async () => {
        world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
        const edc = (extra = {}) => (0, fakes_1.installation)(world, 'edcexchange', { flairWord: 'Trades', getsFlairFrom: 'knife_swap', ...extra });
        await (0, scheduler_1.publishCurrentConfig)(knifeSwap());
        await (0, scheduler_1.publishCurrentConfig)(edc());
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice`);
        await comment(invocation, 'alice', 'confirmed');
        strict_1.default.deepEqual((await world.kv.zRange(keys_1.keys.flairQueue('edcexchange'), 0, -1, { by: 'rank' })).map((m) => m.member).sort(), ['alice', 'bob']);
        await (0, scheduler_1.runQueueTick)(edc());
        strict_1.default.equal(world.reddit.flairs.get('edcexchange:alice')?.text, '1 Trade');
        strict_1.default.equal(world.reddit.wiki.get('edcexchange/confirmations/alice'), 'u/alice has not had any Trades in this sub yet.\n\nThis user also has [1 Trades](https://www.reddit.com/r/knife_swap/wiki/confirmations/alice) on r/knife_swap');
    });
    (0, node_test_1.it)('only lets `*` flair sharing and the hub overview count trusted subreddits', async () => {
        world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
        const star = () => (0, fakes_1.installation)(world, 'edcexchange', { flairWord: 'Trades', getsFlairFrom: '*' });
        const scam = () => (0, fakes_1.installation)(world, 'scam_swap');
        for (const s of [knifeSwap(), star(), scam()]) {
            await (0, scheduler_1.publishCurrentConfig)(s);
        }
        // An untrusted installation and a retired legacy subreddit (data only, no config) have history.
        await scam().db.addBatch('scam_swap', 'reddit', { alice: Array.from({ length: 5 }, () => swapDb_1.LEGACY_TRADE) });
        await scam().db.addBatch('old_swap', 'reddit', { alice: [swapDb_1.LEGACY_TRADE] });
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice`);
        await comment(invocation, 'alice', 'confirmed');
        await (0, scheduler_1.runQueueTick)(star());
        strict_1.default.equal(world.reddit.flairs.get('edcexchange:alice')?.text, '1 Trade', 'scam_swap and old_swap are not counted');
        strict_1.default.deepEqual(await star().registry.resolveGivesFlairTo('scam_swap', world.clock.now()), []);
        strict_1.default.deepEqual(await star().registry.resolveGivesFlairTo('knife_swap', world.clock.now()), ['edcexchange']);
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        await (0, scheduler_1.runQueueTick)((0, fakes_1.installation)(world, 'RegExrSwapBot'));
        const overview = world.reddit.wiki.get('regexrswapbot/confirmations/alice') ?? '';
        strict_1.default.match(overview, /on r\/knife_swap/);
        strict_1.default.match(overview, /on r\/old_swap/);
        strict_1.default.doesNotMatch(overview, /scam_swap/);
    });
    (0, node_test_1.it)('sends message_thresholds DMs exactly once', async () => {
        settings = { messageThresholds: '1: Welcome to the club!' };
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice`);
        await comment(invocation, 'alice', 'confirmed');
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        const dms = world.reddit.sentMessages.filter((m) => m.text === 'Welcome to the club!');
        strict_1.default.deepEqual(dms.map((m) => m.to).sort(), ['alice', 'bob']);
        strict_1.default.equal(dms[0]?.subject, 'A message from r/knife_swap regarding your flair score.');
        // A manual refresh at the same count does not send it again.
        await world.kv.zAdd(keys_1.keys.flairQueue('knife_swap'), { member: 'alice', score: world.clock.now() });
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.equal(world.reddit.sentMessages.filter((m) => m.text === 'Welcome to the club!').length, 2);
    });
    (0, node_test_1.it)('alerts mods about potential flair boosters', async () => {
        settings = { boosterCheckCountThreshold: 2, boosterCheckHoursThreshold: 24, boosterCheckMaxScore: 5 };
        const first = post();
        const inv1 = await comment(first, 'bob', `u/${BOT} u/alice`);
        await comment(inv1, 'alice', 'confirmed');
        strict_1.default.equal(world.reddit.modNotifications.length, 0);
        world.clock.advance(7 * HOUR_MS);
        const second = post();
        const inv2 = await comment(second, 'carol', `u/${BOT} u/alice`);
        await comment(inv2, 'alice', 'confirmed');
        const alerts = world.reddit.modNotifications.filter((n) => n.subject === 'Potential Flair Booster Found');
        strict_1.default.equal(alerts.length, 1);
        strict_1.default.match(alerts[0]?.body ?? '', /^u\/alice has confirmed \[2 Swaps\]/);
        strict_1.default.match(alerts[0]?.body ?? '', /flair score of \*\*2\*\* ON THIS SUB ONLY is below 5/);
    });
    (0, node_test_1.it)('ignores comments from the bot itself and AutoModerator', async () => {
        const p = post();
        await comment(p, BOT, `u/${BOT} u/alice`);
        await comment(p, 'AutoModerator', `Tag u/${BOT} and your partner to confirm.`);
        strict_1.default.equal(world.reddit.replies.length, 0);
    });
    (0, node_test_1.it)('tells untrusted subreddits they are not authorized and never tracks their comments', async () => {
        world.globalSettings = {};
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice`);
        strict_1.default.equal(lastReply(invocation.id), `Hello, u/bob. Sorry, but this subreddit is not authorized to use this bot. Please have a moderator reach out to u/RegExr to get started.${constants_1.KOFI_TEXT}`);
        strict_1.default.equal(await world.kv.hLen(keys_1.keys.postInvocations((0, text_1.bareId)(p.id))), 0, 'not tracked');
        // Duplicate deliveries and the partner's reply get nothing more.
        await (0, comments_1.handleNewComment)(knifeSwap(), invocation);
        await comment(invocation, 'alice', 'confirmed');
        strict_1.default.equal(world.reddit.replies.length, 1);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
    });
    (0, node_test_1.it)('stops confirming on a subreddit that loses its trusted status', async () => {
        const p = post();
        const invocation = await comment(p, 'bob', `u/${BOT} u/alice`);
        strict_1.default.match(lastReply(invocation.id) ?? '', /now being tracked/);
        world.globalSettings = {};
        const response = await comment(invocation, 'alice', 'confirmed');
        strict_1.default.match(lastReply(response.id) ?? '', /not authorized to use this bot/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
        strict_1.default.equal(await world.kv.hLen(keys_1.keys.postInvocations((0, text_1.bareId)(p.id))), 0, 'no longer tracked');
    });
    (0, node_test_1.it)('always trusts the hub subreddit', async () => {
        world.globalSettings = {};
        const p = world.reddit.addPost({ authorName: 'alice', subredditName: 'regexrswapbot' });
        const invocation = world.reddit.addComment({ authorName: 'bob', parentId: p.id, postId: p.id, body: `u/${BOT} u/alice` });
        await (0, comments_1.handleNewComment)((0, fakes_1.installation)(world, 'RegExrSwapBot'), invocation);
        strict_1.default.match(lastReply(invocation.id) ?? '', /now being tracked/);
    });
    (0, node_test_1.it)('processes comments it missed when asked from the mod menu (posted before the install, say)', async () => {
        const p = post();
        // Neither comment ever reached the bot.
        const invocation = world.reddit.addComment({
            authorName: 'bob',
            parentId: p.id,
            postId: p.id,
            body: `/u/${BOT}; /u/alice  Thank you for the trade!`,
        });
        const response = world.reddit.addComment({ authorName: 'alice', parentId: invocation.id, postId: p.id, body: 'confirmed' });
        const config = await knifeSwap().loadCurrentConfig();
        strict_1.default.equal(await (0, comments_1.reprocessComment)(knifeSwap(), config, invocation.id), 'queued');
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.match(lastReply(invocation.id) ?? '', /now being tracked/);
        strict_1.default.equal(await (0, comments_1.reprocessComment)(knifeSwap(), config, response.id), 'queued');
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.match(lastReply(response.id) ?? '', /^Hello, u\/alice\. Added/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 1);
        // Asking again changes nothing, and comments that don't involve the bot are left alone.
        strict_1.default.equal(await (0, comments_1.reprocessComment)(knifeSwap(), config, invocation.id), 'handled');
        strict_1.default.equal(await (0, comments_1.reprocessComment)(knifeSwap(), config, response.id), 'handled');
        const chatter = world.reddit.addComment({ authorName: 'carol', parentId: p.id, postId: p.id, body: 'nice knife' });
        strict_1.default.equal(await (0, comments_1.reprocessComment)(knifeSwap(), config, chatter.id), 'ignored');
        strict_1.default.equal(await (0, comments_1.reprocessComment)(knifeSwap(), config, 't1_missing'), 'missing');
        // Comments on other subreddits belong to that subreddit's installation.
        const elsewhere = world.reddit.addPost({ authorName: 'alice', subredditName: 'edcexchange' });
        const otherSub = world.reddit.addComment({ authorName: 'bob', parentId: elsewhere.id, postId: elsewhere.id, body: `u/${BOT} u/alice` });
        strict_1.default.equal(await (0, comments_1.reprocessComment)(knifeSwap(), config, otherSub.id), 'other-subreddit');
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.equal(world.reddit.replies.length, 2);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 1);
    });
});
