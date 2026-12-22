"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const comments_1 = require("../core/comments");
const admins_1 = require("../core/admins");
const commands_1 = require("../core/commands");
const readiness_1 = require("../core/readiness");
const scheduler_1 = require("../core/scheduler");
const text_1 = require("../core/text");
const keys_1 = require("../db/keys");
const fakes_1 = require("./fakes");
const BOT = 'swapbot-app';
(0, node_test_1.describe)('DM commands and feedback lookups', () => {
    let world;
    const knifeSwap = () => (0, fakes_1.installation)(world, 'knife_swap');
    const edc = () => (0, fakes_1.installation)(world, 'edcexchange', { flairWord: 'Trades' });
    (0, node_test_1.beforeEach)(async () => {
        world = (0, fakes_1.createWorld)();
        world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
        for (const user of ['alice', 'alice2', 'bob', 'carol', 'modone', 'modtwo', 'regexr', 'randomuser']) {
            world.reddit.addUser(user);
        }
        world.reddit.moderators.set('knife_swap', ['modone', 'menuonlymod']);
        await (0, scheduler_1.publishCurrentConfig)(knifeSwap());
        await (0, scheduler_1.publishCurrentConfig)(edc());
        // DM command admins are assigned on the hub subreddit.
        await (0, admins_1.replaceDmAdmins)((0, fakes_1.installation)(world, 'RegExrSwapBot'), 'u/modone r/knife_swap\nu/modtwo r/edcexchange', 'regexr');
    });
    async function confirmedTrade() {
        const post = world.reddit.addPost({ authorName: 'alice', subredditName: 'knife_swap' });
        const invocation = world.reddit.addComment({ authorName: 'bob', parentId: post.id, postId: post.id, body: `u/${BOT} u/alice` });
        await (0, comments_1.handleNewComment)(knifeSwap(), invocation);
        const response = world.reddit.addComment({ authorName: 'alice', parentId: invocation.id, postId: post.id, body: 'confirmed' });
        await (0, comments_1.handleNewComment)(knifeSwap(), response);
        return { post, invocation, response };
    }
    /** DM -> inbox poll (any installation) -> command queue -> target installation's tick. */
    async function dm(author, body, subject = 'command') {
        world.reddit.receiveDm(author, subject, body);
        world.clock.advance(60_000); // the inbox is polled about once a minute
        await (0, scheduler_1.runInboxTick)(edc());
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        await (0, scheduler_1.runQueueTick)(edc());
        return world.reddit.sentMessages.filter((m) => m.to === author).at(-1)?.text;
    }
    (0, node_test_1.it)('$batch from an admin adds legacy confirmations, updates flair and notifies mods', async () => {
        const reply = await dm('modone', '$batch u/alice 3');
        strict_1.default.match(reply ?? '', /^Success!/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 3);
        strict_1.default.equal(world.reddit.flairs.get('knife_swap:alice')?.text, '3 Swaps');
        strict_1.default.match(world.reddit.wiki.get('knife_swap/confirmations/alice') ?? '', /\* 3 Legacy Trades/);
        strict_1.default.deepEqual(world.reddit.modNotifications.at(-1), {
            subredditName: 'knife_swap',
            subject: '[Notification] Manual Flair Update',
            body: 'u/modone has manually updated flair for u/alice by 3 Swaps',
        });
        strict_1.default.ok(world.reddit.inbox.every((message) => message.read));
    });
    (0, node_test_1.it)('rejects unauthorized users and bad arguments', async () => {
        strict_1.default.match((await dm('randomuser', '$batch u/alice 3 r/knife_swap')) ?? '', /^Error: Only SwapBot admins are authorized/);
        strict_1.default.match((await dm('modone', '$batch u/alice 11')) ?? '', /^Error: 11 is an invalid amount\./);
        strict_1.default.match((await dm('modone', '$batch u/alice three')) ?? '', /^Error: three is not an integer\./);
        strict_1.default.match((await dm('modone', '$batch u/ghost_user 1')) ?? '', /^Error: u\/ghost_user is not a real redditor/);
        strict_1.default.match((await dm('regexr', '$batch u/alice 1')) ?? '', /could not tell which subreddit/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
    });
    (0, node_test_1.it)('super admins can target any subreddit and skip modmail notifications', async () => {
        const reply = await dm('regexr', '$batch u/alice 2 r/edcexchange');
        strict_1.default.match(reply ?? '', /^Success!/);
        strict_1.default.equal(await edc().db.getCount('alice', ['edcexchange'], 'reddit'), 2);
        strict_1.default.equal(world.reddit.modNotifications.length, 0);
    });
    (0, node_test_1.it)('$add credits the requester for an unresponsive partner', async () => {
        const post = world.reddit.addPost({ authorName: 'alice', subredditName: 'knife_swap' });
        const link = `https://www.reddit.com/r/knife_swap/comments/${(0, text_1.bareId)(post.id)}/-/abc123`;
        strict_1.default.match((await dm('modone', `$add u/alice u/bob ${link}`)) ?? '', /^Success!/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 1);
        strict_1.default.equal(await knifeSwap().db.getCount('bob', ['knife_swap'], 'reddit'), 0);
        strict_1.default.match((await dm('modone', `$add u/alice u/bob ${link}`)) ?? '', /previously recorded for u\/alice/);
        strict_1.default.match((await dm('modone', `$add u/carol u/bob ${link}`)) ?? '', /Neither u\/carol nor u\/bob are the author/);
    });
    (0, node_test_1.it)('$remove deletes a confirmation from both users', async () => {
        const { post, invocation } = await confirmedTrade();
        const link = `https://www.reddit.com/r/knife_swap/comments/${(0, text_1.bareId)(post.id)}/-/${(0, text_1.bareId)(invocation.id)}`;
        const reply = await dm('modone', `$remove ${link}`);
        strict_1.default.match(reply ?? '', /^I have successfully removed the confirmation from/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
        strict_1.default.equal(await knifeSwap().db.getCount('bob', ['knife_swap'], 'reddit'), 0);
        strict_1.default.equal(world.reddit.modNotifications.at(-1)?.subject, '[Notification] Manual Swap Removal');
        strict_1.default.match((await dm('modone', `$remove ${link}`)) ?? '', /^Unable to find transaction in database for r\/knife_swap/);
    });
    (0, node_test_1.it)('$remove also accepts a link to the confirming reply', async () => {
        const { post, response } = await confirmedTrade();
        const link = `https://www.reddit.com/r/knife_swap/comments/${(0, text_1.bareId)(post.id)}/-/${(0, text_1.bareId)(response.id)}`;
        strict_1.default.match((await dm('modone', `$remove ${link}`)) ?? '', /for u\/bob and u\/alice\n/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
    });
    (0, node_test_1.it)('$remove only removes the linked trade when several share an AutoModerator thread comment', async () => {
        const mega = world.reddit.addPost({ authorName: 'AutoModerator', subredditName: 'knife_swap', title: 'Weekly WTB' });
        const wtb = world.reddit.addComment({ authorName: 'alice', parentId: mega.id, postId: mega.id, body: 'WTB knives' });
        await (0, comments_1.handleNewComment)(knifeSwap(), wtb);
        const invocations = [];
        for (const seller of ['bob', 'carol']) {
            const invocation = world.reddit.addComment({ authorName: seller, parentId: wtb.id, postId: mega.id, body: `u/${BOT} u/alice` });
            await (0, comments_1.handleNewComment)(knifeSwap(), invocation);
            const reply = world.reddit.addComment({ authorName: 'alice', parentId: invocation.id, postId: mega.id, body: 'confirmed' });
            await (0, comments_1.handleNewComment)(knifeSwap(), reply);
            invocations.push(invocation);
        }
        // Both trades are stored under the top-level WTB comment.
        strict_1.default.equal((await knifeSwap().db.findTransactions('knife_swap', (0, text_1.bareId)(mega.id), (0, text_1.bareId)(wtb.id))).length, 4);
        const link = `https://www.reddit.com/r/knife_swap/comments/${(0, text_1.bareId)(mega.id)}/-/${(0, text_1.bareId)(invocations[1]?.id ?? '')}`;
        strict_1.default.match((await dm('modone', `$remove ${link}`)) ?? '', /for u\/(carol and u\/alice|alice and u\/carol)\n/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 1);
        strict_1.default.equal(await knifeSwap().db.getCount('bob', ['knife_swap'], 'reddit'), 1);
        strict_1.default.equal(await knifeSwap().db.getCount('carol', ['knife_swap'], 'reddit'), 0);
        // The remaining trade can still be found and removed.
        const bobLink = `https://www.reddit.com/r/knife_swap/comments/${(0, text_1.bareId)(mega.id)}/-/${(0, text_1.bareId)(invocations[0]?.id ?? '')}`;
        strict_1.default.match((await dm('modone', `$remove ${bobLink}`)) ?? '', /for u\/(bob and u\/alice|alice and u\/bob)\n/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
    });
    (0, node_test_1.it)('$transfer moves history to a new account', async () => {
        await confirmedTrade();
        const reply = await dm('modone', '$transfer u/alice u/alice2');
        strict_1.default.match(reply ?? '', /^Success!/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice2', ['knife_swap'], 'reddit'), 1);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
        strict_1.default.equal(world.reddit.flairs.get('knife_swap:alice2')?.text, '1 Swap');
    });
    (0, node_test_1.it)('$transfer keeps legacy trades without a post ID', async () => {
        // As imported: two old trades with the same partner and no post ID.
        await world.kv.hSet(keys_1.keys.transactions('knife_swap', 'reddit', 'alice'), {
            '||bob': '{"t":0,"i":0}',
            '||bob|2': '{"t":0,"i":1}',
        });
        await knifeSwap().db.touchUser('knife_swap', 'reddit', 'alice');
        strict_1.default.match((await dm('modone', '$transfer u/alice u/alice2')) ?? '', /^Success!/);
        strict_1.default.equal(await knifeSwap().db.getCount('alice2', ['knife_swap'], 'reddit'), 2);
        strict_1.default.equal(await knifeSwap().db.getRecord('knife_swap', 'reddit', 'alice'), undefined);
    });
    (0, node_test_1.it)('$transfer refuses to copy a user onto themselves (which would delete their history)', async () => {
        await confirmedTrade();
        strict_1.default.match((await dm('modone', '$transfer u/alice u/Alice')) ?? '', /^Error: The old and new usernames are the same\./);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 1);
    });
    (0, node_test_1.it)('answers feedback requests with a cross-subreddit overview or one subreddit', async () => {
        await confirmedTrade();
        strict_1.default.match((await dm('randomuser', 'How about u/bob?', 'feedback')) ?? '', /u\/bob has 1 confirmations across the following subreddits:\n\n\* \[1 Swaps\]/);
        strict_1.default.match((await dm('randomuser', 'u/bob on r/knife_swap', 'feedback')) ?? '', /^u\/bob has had the following 1 Swaps:/);
        strict_1.default.match((await dm('randomuser', 'hello there', 'feedback')) ?? '', /You did not specify a username to check/);
    });
    (0, node_test_1.it)('ignores the moderator invitation sent when a subreddit installs the app', async () => {
        // Devvit reports the invitation as a DM from the moderator who installed the app.
        world.reddit.receiveDm('modone', '', 'gadzooks! **you are invited to become a moderator** of [r/knife_swap: Knife Swap](https://www.reddit.com/r/knife_swap/)!');
        world.clock.advance(60_000);
        strict_1.default.equal(await (0, scheduler_1.runInboxTick)(edc()), 1);
        strict_1.default.deepEqual(world.reddit.sentMessages, []);
        strict_1.default.ok(world.reddit.inbox.every((message) => message.read));
    });
    (0, node_test_1.it)('only lets SwapBot admins run commands, not every moderator', async () => {
        // menuonlymod moderates r/knife_swap but is not one of its DM command admins.
        strict_1.default.equal(await (0, admins_1.canRunCommands)(knifeSwap(), 'menuonlymod', 'knife_swap'), false);
        strict_1.default.equal(await (0, admins_1.canRunCommands)(knifeSwap(), 'modone', 'knife_swap'), true);
        strict_1.default.equal(await (0, admins_1.canRunCommands)(knifeSwap(), 'regexr', 'any_sub'), true, 'super admins');
        const config = await knifeSwap().loadCurrentConfig();
        strict_1.default.match(await (0, commands_1.runCommand)(knifeSwap(), config, { username: 'menuonlymod' }, '$batch u/bob 1'), /^Error: Only SwapBot admins are authorized to use this command\. To become a SwapBot admin for r\/knife_swap, message u\/RegExr\.\n\n/);
        strict_1.default.equal(await knifeSwap().db.getCount('bob', ['knife_swap'], 'reddit'), 0);
        strict_1.default.equal(await (0, commands_1.runCommand)(knifeSwap(), config, { username: 'modone' }, '$batch u/bob 1'), 'Success!');
    });
    (0, node_test_1.it)('limits DM command admins to the subreddits assigned to them on the hub', async () => {
        strict_1.default.match((await dm('modtwo', '$batch u/alice 1 r/knife_swap')) ?? '', /^Error: Only SwapBot admins are authorized/);
        strict_1.default.match((await dm('modtwo', '$batch u/alice 1')) ?? '', /^Success!/);
        strict_1.default.equal(await edc().db.getCount('alice', ['edcexchange'], 'reddit'), 1);
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
        // A subreddit's own settings can no longer make someone an admin.
        const withOldSetting = () => (0, fakes_1.installation)(world, 'knife_swap', { admins: 'randomuser' });
        const config = await withOldSetting().loadCurrentConfig();
        strict_1.default.match(await (0, commands_1.runCommand)(withOldSetting(), config, { username: 'randomuser' }, '$batch u/bob 1'), /^Error: Only SwapBot admins are authorized/);
    });
    (0, node_test_1.it)('refuses commands for subreddits that are not trusted', async () => {
        const scam = () => (0, fakes_1.installation)(world, 'scam_swap');
        await (0, scheduler_1.publishCurrentConfig)(scam());
        const expected = /^Error: r\/scam_swap is not authorized to use this bot\. Please reach out to u\/RegExr to get started\./;
        const config = await scam().loadCurrentConfig();
        strict_1.default.match(await (0, commands_1.runCommand)(scam(), config, { username: 'modone' }, '$batch u/bob 1'), expected);
        world.reddit.receiveDm('regexr', '', '$batch u/bob 2 r/scam_swap');
        world.clock.advance(60_000);
        await (0, scheduler_1.runInboxTick)(edc());
        await (0, scheduler_1.runQueueTick)(scam());
        strict_1.default.match(world.reddit.sentMessages.filter((m) => m.to === 'regexr').at(-1)?.text ?? '', expected);
        strict_1.default.equal(await scam().db.getCount('bob', ['scam_swap'], 'reddit'), 0);
    });
    (0, node_test_1.it)('leaves DMs unread until the legacy import is complete', async () => {
        await world.kv.del(keys_1.keys.importComplete());
        world.reddit.receiveDm('modone', 'command', '$batch u/alice 3');
        world.clock.advance(60_000);
        strict_1.default.equal(await (0, scheduler_1.runInboxTick)(edc()), 0);
        strict_1.default.ok(world.reddit.inbox.every((message) => !message.read));
        await (0, readiness_1.markReady)(edc(), 'regexr');
        strict_1.default.equal(await (0, scheduler_1.runInboxTick)(edc()), 1);
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 3);
    });
    (0, node_test_1.it)('reads several pages of a busy inbox in one poll', async () => {
        for (let i = 0; i < 230; i++) {
            world.reddit.receiveDm('randomuser', '', 'hello there');
        }
        world.reddit.receiveDm('modone', '', '$batch u/alice 2');
        world.clock.advance(60_000);
        strict_1.default.equal(await (0, scheduler_1.runInboxTick)(edc()), 231);
        await (0, scheduler_1.runQueueTick)(knifeSwap());
        strict_1.default.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 2);
    });
});
