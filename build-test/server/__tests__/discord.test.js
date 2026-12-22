"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const comments_1 = require("../core/comments");
const config_1 = require("../core/config");
const scheduler_1 = require("../core/scheduler");
const keys_1 = require("../db/keys");
const discord_1 = require("../devvit/discord");
const confirmations_1 = require("../discord/confirmations");
const servers_1 = require("../discord/servers");
const fakes_1 = require("./fakes");
const BOT = 'swapbot-app';
// Discord IDs (snowflakes).
const GUILD = '900000000000000001';
const GUILD2 = '900000000000000002';
const BOT_USER = '910000000000000001';
const CONFIRM = '920000000000000001';
const FEEDBACK = '920000000000000002';
const PAIRING = '920000000000000003';
const LOG = '920000000000000004';
const BST = '920000000000000005';
const THREAD = '920000000000000006';
const OFF_TOPIC = '920000000000000007';
const VERIFIED = '930000000000000001';
const ROLE_1 = '930000000000000002';
const ROLE_3 = '930000000000000003';
const ROLE_EDC = '930000000000000004';
const ALICE = '800000000000000001';
const BOB = '800000000000000002';
const CAROL = '800000000000000003';
const DAVE = '800000000000000004';
const KNIFE_SWAP_SERVER = `r/knife_swap server=${GUILD} confirmations=${CONFIRM} feedback=${FEEDBACK} pairing=${PAIRING} log=${LOG} verified-role=${VERIFIED} bst=${BST}`;
(0, node_test_1.describe)('Discord integration', () => {
    let world;
    const hub = () => (0, fakes_1.installation)(world, 'RegExrSwapBot', { enabled: false });
    const knifeSwap = () => (0, fakes_1.installation)(world, 'knife_swap', {
        discordRoles: `1: ${ROLE_1}\n3: ${ROLE_3}`,
        discordModContactText: 'and message the mods',
    });
    const edc = () => (0, fakes_1.installation)(world, 'edcexchange', { getsFlairFrom: 'knife_swap', discordRoles: `1: ${ROLE_EDC}` });
    (0, node_test_1.beforeEach)(async () => {
        world = (0, fakes_1.createWorld)();
        world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
        for (const user of ['alice', 'bob', 'carol']) {
            world.reddit.addUser(user);
        }
        world.discord.usernames.set(ALICE, 'alice_d');
        world.discord.usernames.set(BOB, 'bob_d');
        world.discord.addServer(GUILD, [ALICE, BOB, CAROL]);
        world.discord.addServer(GUILD2, [ALICE, BOB]);
        world.discord.parents.set(THREAD, BST);
        await (0, scheduler_1.publishCurrentConfig)(knifeSwap());
        await (0, scheduler_1.publishCurrentConfig)(edc());
        strict_1.default.equal(await (0, servers_1.replaceDiscordServers)(hub(), `${KNIFE_SWAP_SERVER}\nr/edcexchange server=${GUILD2}`, 'regexr'), 'Added r/edcexchange, r/knife_swap.');
    });
    /** One scheduler run of the hub, which does all the Discord work. */
    async function sync() {
        world.clock.advance(60_000);
        await (0, scheduler_1.runQueueTick)(hub());
    }
    function botReplyTo(channelId, message) {
        const sent = world.discord.sent.find((entry) => entry.channelId === channelId && entry.message.replyTo === message.id);
        strict_1.default.ok(sent, `the bot replied to message ${message.id}`);
        return sent;
    }
    const textOf = (sent) => sent.message.embed?.description || sent.message.content || '';
    function postListing(author, channelId = BST) {
        return world.discord.post(channelId, { author, content: 'Selling a nice knife' });
    }
    /** Step 1 in the confirmation channel: `author` tags `partner` and links the listing. */
    async function requestTrade(author, partner, listing) {
        const request = world.discord.post(CONFIRM, {
            author,
            content: `<@${partner}> https://discord.com/channels/${GUILD}/${listing.channelId}/${listing.id}`,
            mentions: [partner],
        });
        await sync();
        return request;
    }
    /** Step 2: `partner` replies to the bot's request. Returns the bot's answer. */
    async function confirmTrade(partner, request) {
        const botRequest = botReplyTo(CONFIRM, request);
        const reply = world.discord.post(CONFIRM, { author: partner, content: 'Confirmed, thanks!', replyTo: botRequest.id });
        await sync();
        return textOf(botReplyTo(CONFIRM, reply));
    }
    (0, node_test_1.describe)('Discord server list (hub menu)', () => {
        (0, node_test_1.it)('shows the list in the menu format and validates edits', async () => {
            strict_1.default.equal(await (0, servers_1.discordServersText)(hub()), `r/edcexchange server=${GUILD2}\n${KNIFE_SWAP_SERVER}`);
            strict_1.default.equal(await (0, servers_1.replaceDiscordServers)(hub(), `${KNIFE_SWAP_SERVER}\nr/edcexchange server=${GUILD2}`, 'regexr'), 'No changes.');
            for (const [line, error] of [
                ['r/x server=1', /"r\/x" is not a valid subreddit name/],
                [`r/knife_swap server=${GUILD} colour=${BST}`, /"colour" is not one of server, confirmations/],
                ['r/knife_swap server=12345', /does not hold a Discord ID/],
                [`r/knife_swap pairing=${PAIRING}`, /server=<Discord server ID> is missing/],
                [`r/knife_swap server=${GUILD}\nknife_swap server=${GUILD2}`, /r\/knife_swap is listed twice/],
            ]) {
                strict_1.default.match(await (0, servers_1.replaceDiscordServers)(hub(), line, 'regexr'), error);
                strict_1.default.match(await (0, servers_1.replaceDiscordServers)(hub(), line, 'regexr'), /Nothing was changed\.$/);
            }
            strict_1.default.equal(await (0, servers_1.replaceDiscordServers)(hub(), `r/knife_swap server=${GUILD}`, 'regexr'), 'Updated r/knife_swap. Removed r/edcexchange.');
            strict_1.default.equal(await (0, servers_1.discordServersText)(hub()), `r/knife_swap server=${GUILD}`);
        });
        (0, node_test_1.it)('points out servers that cannot work', async () => {
            strict_1.default.equal(await (0, servers_1.describeDiscordServers)(hub()), '');
            await (0, servers_1.replaceDiscordServers)(hub(), `r/knife_swap server=${GUILD} confirmations=${CONFIRM}\nr/scam_swap server=900000000000000099`, 'regexr');
            const notes = await (0, servers_1.describeDiscordServers)(hub());
            strict_1.default.match(notes, /r\/knife_swap has a confirmations channel but no bst channels/);
            strict_1.default.match(notes, /r\/scam_swap is not a trusted subreddit/);
            strict_1.default.doesNotMatch(notes, /token/);
            strict_1.default.match(await (0, servers_1.describeDiscordServers)({ ...hub(), discord: undefined }), /^There is no Discord bot token yet: set it with npx devvit settings set discordBotToken\./);
        });
    });
    (0, node_test_1.describe)('trades confirmed on Discord', () => {
        (0, node_test_1.it)('asks the partner, records the trade for both users and adds roles', async () => {
            const listing = postListing(ALICE);
            const request = await requestTrade(BOB, ALICE, listing);
            const url = `https://www.discord.com/channels/${GUILD}/${BST}/${listing.id}`;
            strict_1.default.match(textOf(botReplyTo(CONFIRM, request)), new RegExp(`^<@${ALICE}>, if you have \\*\\*COMPLETED\\*\\* a transaction with <@${BOB}> from the following post, please \\*\\*REPLY TO THIS MESSAGE\\*\\* indicating as such:\\n\\n${url.replace(/\./g, '\\.')}\\n\\nIf you did NOT complete such a transaction, please DO NOT REPLY to this message and message the mods\\.\\n\\n---\\nBuy the developer a coffee`));
            strict_1.default.equal(await confirmTrade(ALICE, request), `This transaction has been recorded for <@!${BOB}> and <@!${ALICE}>.\n\n---\nBuy the developer a coffee: <https://kofi.regexr.tech>`);
            const db = hub().db;
            strict_1.default.equal(await db.getCount(ALICE, ['knife_swap'], 'discord'), 1);
            strict_1.default.equal(await db.getCount(BOB, ['knife_swap'], 'discord'), 1);
            strict_1.default.deepEqual((await db.getTransactions('knife_swap', 'discord', ALICE)).map(({ partner, postId, commentId }) => ({ partner, postId, commentId })), [{ partner: BOB, postId: BST, commentId: listing.id }]);
            // Roles on this server, and on r/edcexchange's server, which counts r/knife_swap trades.
            strict_1.default.deepEqual(world.discord.roles.map(({ guildId, userId, roleId }) => `${guildId}:${userId}:${roleId}`).sort(), [`${GUILD}:${ALICE}:${ROLE_1}`, `${GUILD}:${BOB}:${ROLE_1}`, `${GUILD2}:${ALICE}:${ROLE_EDC}`, `${GUILD2}:${BOB}:${ROLE_EDC}`].sort());
            // Reading the channel again changes nothing.
            const sentBefore = world.discord.sent.length;
            await sync();
            await sync();
            strict_1.default.equal(world.discord.sent.length, sentBefore);
            strict_1.default.equal(await db.getCount(ALICE, ['knife_swap'], 'discord'), 1);
        });
        (0, node_test_1.it)('applies the legacy duplicate and recent-partner rules', async () => {
            const listing = postListing(ALICE);
            await confirmTrade(ALICE, await requestTrade(BOB, ALICE, listing));
            strict_1.default.match(await confirmTrade(ALICE, await requestTrade(BOB, ALICE, listing)), /^Sorry, but you already got credit for this transaction\./);
            strict_1.default.match(await confirmTrade(ALICE, await requestTrade(BOB, ALICE, postListing(ALICE))), /^Sorry, but you confirmed a transaction with this user too recently\./);
            world.clock.advance(7 * 60 * 60 * 1000);
            strict_1.default.match(await confirmTrade(ALICE, await requestTrade(BOB, ALICE, postListing(BOB))), /^This transaction has been recorded/);
            strict_1.default.equal(await hub().db.getCount(ALICE, ['knife_swap'], 'discord'), 2);
        });
        (0, node_test_1.it)('explains what is wrong with a request, like the legacy bot', async () => {
            const ask = async (content, mentions = []) => {
                const message = world.discord.post(CONFIRM, { author: BOB, content, mentions });
                await sync();
                return textOf(botReplyTo(CONFIRM, message)).split('\n\n---\n')[0] ?? '';
            };
            const listing = postListing(ALICE);
            strict_1.default.equal(await ask(`traded with alice ${listing.id}`), 'You did not mention any users in your message. Please try again.');
            strict_1.default.equal(await ask(`<@${ALICE}> thanks!`, [ALICE]), 'You did not mention any posts in your message. Please try again.');
            strict_1.default.equal(await ask(`<@${ALICE}> 999999999999999999`, [ALICE]), 'I could not find 999999999999999999 in any of the BST channels. Please try again with a correct message ID.');
            const offTopic = world.discord.post(OFF_TOPIC, { author: ALICE, content: 'not a listing' });
            strict_1.default.match(await ask(`<@${ALICE}> https://discord.com/channels/${GUILD}/${OFF_TOPIC}/${offTopic.id}`, [ALICE]), /^I could not find/);
            strict_1.default.equal(await ask(`<@${ALICE}> ${postListing(CAROL).id}`, [ALICE]), 'Neither you nor the person you tagged are the OP of the message you referenced.');
            // A bare listing ID is looked up in every BST channel, and threads in BST channels count.
            strict_1.default.match(await ask(`<@${ALICE}> ${listing.id}`, [ALICE]), /^<@800000000000000001>, if you have/);
            const threadListing = postListing(ALICE, THREAD);
            strict_1.default.match(await ask(`<@${ALICE}> https://discord.com/channels/${GUILD}/${THREAD}/${threadListing.id}`, [ALICE]), new RegExp(`/channels/${GUILD}/${THREAD}/${threadListing.id}`));
        });
        (0, node_test_1.it)('only lets the partner the bot asked confirm', async () => {
            const answer = async (author, replyTo) => {
                const reply = world.discord.post(CONFIRM, { author, content: 'confirmed', replyTo });
                await sync();
                return textOf(botReplyTo(CONFIRM, reply)).split('\n\n---\n')[0] ?? '';
            };
            // BOB tags ALICE (who wrote the listing) and CAROL: the bot asks ALICE.
            const request = world.discord.post(CONFIRM, {
                author: BOB,
                content: `<@${ALICE}> <@${CAROL}> ${postListing(ALICE).id}`,
                mentions: [ALICE, CAROL],
            });
            await sync();
            const botRequest = botReplyTo(CONFIRM, request);
            strict_1.default.match(textOf(botRequest), new RegExp(`^<@${ALICE}>, if you have`));
            strict_1.default.equal(await answer(CAROL, botRequest.id), 'You replied to a message that did not tag you. Please do not do that.');
            // Editing CAROL into a request later doesn't help either.
            const other = await requestTrade(BOB, ALICE, postListing(ALICE));
            world.discord.find(CONFIRM, other.id)?.mentions.push({ id: CAROL, username: 'carol_d' });
            strict_1.default.equal(await answer(CAROL, botReplyTo(CONFIRM, other).id), 'You replied to a message that did not tag you. Please do not do that.');
            const badRequest = world.discord.post(CONFIRM, { author: CAROL, content: `<@${ALICE}> hi`, mentions: [ALICE] });
            await sync();
            strict_1.default.equal(await answer(ALICE, botReplyTo(CONFIRM, badRequest).id), 'Please only reply to messages that I tag you in. Thank you!');
            strict_1.default.equal(await hub().db.getCount(CAROL, ['knife_swap'], 'discord'), 0);
            strict_1.default.equal(await hub().db.getCount(ALICE, ['knife_swap'], 'discord'), 0);
        });
        (0, node_test_1.it)('announces a recorded trade on the next run if the reply failed, without recording it twice', async () => {
            const request = await requestTrade(BOB, ALICE, postListing(ALICE));
            const reply = world.discord.post(CONFIRM, { author: ALICE, content: 'yes', replyTo: botReplyTo(CONFIRM, request).id });
            world.discord.failSends = 1;
            await sync();
            strict_1.default.deepEqual(world.discord.repliesTo(CONFIRM, reply.id), []);
            strict_1.default.equal(await hub().db.getCount(ALICE, ['knife_swap'], 'discord'), 1);
            await sync();
            strict_1.default.match(world.discord.repliesTo(CONFIRM, reply.id)[0] ?? '', /^This transaction has been recorded/);
            strict_1.default.equal(await hub().db.getCount(ALICE, ['knife_swap'], 'discord'), 1);
            await sync();
            strict_1.default.equal(world.discord.repliesTo(CONFIRM, reply.id).length, 1);
        });
        (0, node_test_1.it)('ignores bots, system messages and messages more than two days old', async () => {
            const fromBot = world.discord.post(CONFIRM, { author: DAVE, content: 'beep', notFromUser: true });
            const old = world.discord.post(CONFIRM, { author: BOB, content: 'no mentions here' });
            world.clock.advance(49 * 60 * 60 * 1000);
            await sync();
            strict_1.default.deepEqual(world.discord.repliesTo(CONFIRM, fromBot.id), []);
            strict_1.default.deepEqual(world.discord.repliesTo(CONFIRM, old.id), []);
        });
        (0, node_test_1.it)('refreshes the flair of linked Reddit accounts', async () => {
            await hub().db.addPairing('discord', ALICE, 'reddit', 'alice');
            await confirmTrade(ALICE, await requestTrade(BOB, ALICE, postListing(ALICE)));
            const queued = await world.kv.zRange(keys_1.keys.flairQueue('knife_swap'), 0, -1, { by: 'rank' });
            strict_1.default.deepEqual(queued.map((entry) => entry.member), ['alice']);
            await (0, scheduler_1.runQueueTick)(knifeSwap());
            strict_1.default.equal(world.reddit.flairs.get('knife_swap:alice')?.text, '1 Swap');
        });
        (0, node_test_1.it)('finds the listing a request refers to', () => {
            strict_1.default.deepEqual((0, confirmations_1.findListingReference)(`<@${ALICE}> https://discord.com/channels/${GUILD}/${BST}/${CAROL}`, [ALICE]), {
                channelId: BST,
                messageId: CAROL,
            });
            strict_1.default.deepEqual((0, confirmations_1.findListingReference)(`<@${ALICE}> ${CAROL}`, [ALICE]), { messageId: CAROL });
            strict_1.default.equal((0, confirmations_1.findListingReference)(`<@${ALICE}> <@&${ROLE_1}>`, [ALICE, ROLE_1]), undefined);
            // A link to a forum post or thread: its first message has the thread's ID.
            strict_1.default.deepEqual((0, confirmations_1.findListingReference)(`https://discord.com/channels/${GUILD}/${THREAD}`, [GUILD]), {
                channelId: THREAD,
                messageId: THREAD,
            });
        });
    });
    (0, node_test_1.describe)('feedback lookups on Discord', () => {
        (0, node_test_1.it)('lists confirmed trades without the Reddit usernames of partners', async () => {
            const listing = postListing(ALICE);
            await confirmTrade(ALICE, await requestTrade(BOB, ALICE, listing));
            // alice also traded on Reddit, with bob, and linked her accounts.
            await hub().db.addPairing('discord', ALICE, 'reddit', 'alice');
            await hub().db.addTransaction('knife_swap', 'reddit', 'alice', { partner: 'bob', postId: 'p1', commentId: 'c1', timestamp: 1 });
            const lookup = world.discord.post(FEEDBACK, { author: CAROL, content: `<@${ALICE}>`, mentions: [ALICE] });
            await sync();
            const reply = botReplyTo(FEEDBACK, lookup);
            strict_1.default.equal(reply.message.content, 'Buy the developer a coffee: <https://kofi.regexr.tech>');
            strict_1.default.equal(reply.message.embed?.title, 'alice_d has 2 confirmed transactions');
            strict_1.default.deepEqual(reply.message.embed?.fields, [
                {
                    name: 'Detailed Feedback List',
                    value: `[Reddit trade](https://www.reddit.com/r/knife_swap/comments/p1/-/c1) | [${BOB}](https://www.discord.com/channels/${GUILD}/${BST}/${listing.id})`,
                },
            ]);
            const nobody = world.discord.post(FEEDBACK, { author: CAROL, content: `<@${DAVE}>`, mentions: [DAVE] });
            await sync();
            strict_1.default.match(textOf(botReplyTo(FEEDBACK, nobody)), new RegExp(`^<@!${DAVE}> has not confirmed any transactions yet\\.`));
        });
        (0, node_test_1.it)('splits long lists within Discord limits, in at most three messages', async () => {
            const items = Array.from({ length: 400 }, (_, i) => `[${BOB}](https://www.discord.com/channels/${GUILD}/${BST}/${i})`);
            const all = (0, confirmations_1.feedbackEmbeds)('bob_d has 400 confirmed transactions', items, Number.POSITIVE_INFINITY);
            strict_1.default.ok(all.length > 3);
            strict_1.default.equal(all[0]?.title, 'bob_d has 400 confirmed transactions');
            strict_1.default.equal(all[0]?.fields?.[0]?.name, 'Detailed Feedback List');
            for (const embed of all) {
                const fields = embed.fields ?? [];
                strict_1.default.ok(fields.length > 0 && fields.length <= 25);
                strict_1.default.ok(fields.every((field) => field.value.length > 0 && field.value.length <= 1024));
                strict_1.default.ok(fields.reduce((total, field) => total + field.value.length, 0) <= 5000);
            }
            strict_1.default.deepEqual(all.flatMap((embed) => (embed.fields ?? []).flatMap((field) => field.value.split(' | '))), items);
            // A real lookup: 2000 legacy confirmations are summed up after three messages.
            world.kv.strings.set(keys_1.keys.legacyCount('knife_swap', 'discord', BOB), '2000');
            await hub().db.touchUser('knife_swap', 'discord', BOB);
            const lookup = world.discord.post(FEEDBACK, { author: CAROL, content: `<@${BOB}>`, mentions: [BOB] });
            await sync();
            const sent = world.discord.sent.filter((entry) => entry.channelId === FEEDBACK);
            strict_1.default.equal(sent.length, 3);
            strict_1.default.equal(sent[0]?.message.replyTo, lookup.id);
            strict_1.default.equal(sent[0]?.message.embed?.title, 'bob_d has 2000 confirmed transactions');
            strict_1.default.deepEqual(sent.slice(1).map((entry) => entry.message.content), ['continued...', 'continued...']);
            const shown = sent.flatMap((entry) => entry.message.embed?.fields ?? []);
            const more = /^\.\.\.and (\d+) more$/.exec(shown.at(-1)?.value ?? '');
            strict_1.default.ok(more, 'the last field sums up the rest');
            const listed = shown.slice(0, -1).flatMap((field) => field.value.split(' | ')).length;
            strict_1.default.equal(listed + Number(more?.[1]), 2000);
        });
    });
    (0, node_test_1.describe)('roles after Reddit confirmations', () => {
        async function redditTrade() {
            const post = world.reddit.addPost({ authorName: 'alice', subredditName: 'knife_swap' });
            const invocation = world.reddit.addComment({ authorName: 'bob', parentId: post.id, postId: post.id, body: `u/${BOT} u/alice` });
            await (0, comments_1.handleNewComment)(knifeSwap(), invocation);
            const response = world.reddit.addComment({ authorName: 'alice', parentId: invocation.id, postId: post.id, body: 'confirmed' });
            await (0, comments_1.handleNewComment)(knifeSwap(), response);
        }
        (0, node_test_1.it)('adds the role a linked user reached', async () => {
            await hub().db.addPairing('reddit', 'alice', 'discord', ALICE);
            await redditTrade();
            const queued = await world.kv.zRange(keys_1.keys.discordRoleQueue(), 0, -1, { by: 'rank' });
            strict_1.default.deepEqual(queued.map((entry) => entry.member), [`knife_swap|${ALICE}`]);
            await sync();
            strict_1.default.deepEqual(world.discord.roles, [{ guildId: GUILD, userId: ALICE, roleId: ROLE_1 }]);
            strict_1.default.equal(await world.kv.zCard(keys_1.keys.discordRoleQueue()), 0);
        });
        (0, node_test_1.it)('does nothing for users who are not linked or not on the server', async () => {
            await redditTrade();
            strict_1.default.equal(await world.kv.zCard(keys_1.keys.discordRoleQueue()), 0);
            await hub().db.addPairing('reddit', 'alice', 'discord', DAVE);
            world.clock.advance(7 * 60 * 60 * 1000);
            await redditTrade();
            await sync();
            strict_1.default.deepEqual(world.discord.roles, []);
            strict_1.default.equal(await world.kv.zCard(keys_1.keys.discordRoleQueue()), 0);
        });
    });
    (0, node_test_1.describe)('linking Discord and Reddit accounts', () => {
        async function dm(author, body) {
            world.reddit.receiveDm(author, '', body);
            world.clock.advance(60_000);
            await (0, scheduler_1.runInboxTick)(knifeSwap());
            return world.reddit.sentMessages.filter((message) => message.to === author).at(-1)?.text;
        }
        /** Posts in the pairing channel and returns the bot's answer. */
        async function pair(author, content) {
            const message = world.discord.post(PAIRING, { author, content });
            await sync();
            return { message, reply: textOf(botReplyTo(PAIRING, message)) };
        }
        /** The code in the last pairing message sent to a Reddit user. */
        function codeSentTo(redditUser) {
            const message = world.reddit.sentMessages.filter((sent) => sent.to === redditUser).at(-1);
            return /^ {4}(\d{6})$/m.exec(message?.text ?? '')?.[1] ?? '';
        }
        (0, node_test_1.it)('links the accounts once the code sent on Reddit is posted on Discord', async () => {
            strict_1.default.match((await pair(ALICE, 'u/alice')).reply, /^I sent a code to u\/alice on Reddit\. Post that code here within 30 minutes/);
            const request = world.reddit.sentMessages.at(-1);
            strict_1.default.equal(request?.to, 'alice');
            strict_1.default.equal(request?.subject, 'Please Confirm Your Identity on the r/knife_swap discord server');
            strict_1.default.match(request?.text ?? '', /The Discord account alice_d asked to link itself to your Reddit account/);
            strict_1.default.match(request?.text ?? '', /Never give this code to anyone else/);
            const code = codeSentTo('alice');
            strict_1.default.match(code, /^\d{6}$/);
            strict_1.default.match((await pair(ALICE, 'did it work?')).reply, /^You already asked to link u\/alice\. Post the code I sent there/);
            strict_1.default.match((await pair(ALICE, code === '111111' ? '222222' : '111111')).reply, /^That isn't the code I sent to u\/alice/);
            strict_1.default.equal((await pair(ALICE, `here it is: ${code}`)).reply, 'Thanks! Your Discord account is now linked to your Reddit account.');
            strict_1.default.equal((await hub().db.getAliases('discord', ALICE)).reddit, 'alice');
            strict_1.default.equal((await hub().db.getAliases('reddit', 'alice')).discord, ALICE);
            strict_1.default.deepEqual(world.discord.roles, [{ guildId: GUILD, userId: ALICE, roleId: VERIFIED }]);
            strict_1.default.deepEqual(world.discord.replies(LOG), [`<@${ALICE}> -> alice`]);
            const notice = world.reddit.sentMessages.at(-1);
            strict_1.default.equal(notice?.subject, 'Your Reddit account is now linked to Discord');
            strict_1.default.match(notice?.text ?? '', /reply to this message with "unlink discord"/);
            strict_1.default.deepEqual((await world.kv.zRange(keys_1.keys.flairQueue('knife_swap'), 0, -1, { by: 'rank' })).map((e) => e.member), ['alice']);
            // Posting again re-adds the verified role; "unpair" unlinks without naming the account.
            strict_1.default.match((await pair(ALICE, 'hello again')).reply, /^Your account has already been verified/);
            strict_1.default.equal(world.discord.roles.filter((role) => role.roleId === VERIFIED).length, 2);
            const unpaired = (await pair(ALICE, 'unpair')).reply;
            strict_1.default.match(unpaired, /^I have unlinked your Reddit account from your Discord account\./);
            strict_1.default.doesNotMatch(unpaired, /alice/);
            strict_1.default.deepEqual(await hub().db.getAliases('discord', ALICE), {});
            strict_1.default.deepEqual(await hub().db.getAliases('reddit', 'alice'), {});
        });
        (0, node_test_1.it)("can't be used to take over someone else's Reddit account", async () => {
            // DAVE asks first; it doesn't stop alice from linking her own Discord account.
            strict_1.default.match((await pair(DAVE, 'u/alice')).reply, /^I sent a code to u\/alice/);
            const daveCode = codeSentTo('alice');
            strict_1.default.match((await pair(ALICE, 'u/alice')).reply, /^I sent a code to u\/alice/);
            const aliceCode = codeSentTo('alice');
            strict_1.default.match(world.reddit.sentMessages.at(-1)?.text ?? '', /The Discord account alice_d asked/);
            // A code only works for the Discord account that asked for it.
            if (aliceCode !== daveCode) {
                strict_1.default.match((await pair(DAVE, aliceCode)).reply, /^That isn't the code/);
            }
            strict_1.default.match((await pair(ALICE, aliceCode)).reply, /^Thanks! Your Discord account is now linked/);
            strict_1.default.equal((await hub().db.getAliases('reddit', 'alice')).discord, ALICE);
            strict_1.default.equal((await pair(DAVE, daveCode)).reply, 'One of these accounts was linked to another account in the meantime, so nothing was changed.');
            strict_1.default.equal((await hub().db.getAliases('reddit', 'alice')).discord, ALICE);
            // Three wrong codes cancel a request.
            strict_1.default.match((await pair(CAROL, 'u/carol')).reply, /^I sent a code to u\/carol/);
            const carolCode = codeSentTo('carol');
            const wrong = carolCode === '000001' ? '000002' : '000001';
            await pair(CAROL, wrong);
            await pair(CAROL, wrong);
            strict_1.default.match((await pair(CAROL, wrong)).reply, /^That was the third wrong code, so I cancelled the request/);
            strict_1.default.match((await pair(CAROL, carolCode)).reply, /^Sorry, I was unable to detect a reddit username/);
            strict_1.default.deepEqual(await hub().db.getAliases('discord', CAROL), {});
        });
        (0, node_test_1.it)('lets the Reddit account unlink by DM', async () => {
            strict_1.default.match((await dm('alice', 'unlink discord')) ?? '', /isn't linked to a Discord account/);
            await hub().db.addPairing('discord', ALICE, 'reddit', 'alice');
            strict_1.default.match((await dm('alice', 'unlink discord')) ?? '', /^Done: your Reddit account is no longer linked/);
            strict_1.default.deepEqual(await hub().db.getAliases('reddit', 'alice'), {});
            strict_1.default.deepEqual(await hub().db.getAliases('discord', ALICE), {});
        });
        (0, node_test_1.it)('turns down requests it cannot send, like the legacy bot', async () => {
            strict_1.default.match((await pair(ALICE, 'please link me')).reply, /^Sorry, I was unable to detect a reddit username/);
            strict_1.default.match((await pair(ALICE, 'u/ghost_user')).reply, /^Sorry, but u\/ghost_user was not found\./);
            await hub().db.addPairing('discord', CAROL, 'reddit', 'carol');
            const taken = (await pair(ALICE, 'u/carol')).reply;
            strict_1.default.match(taken, /^Sorry, that Reddit account is already linked to a Discord account\./);
            strict_1.default.doesNotMatch(taken, /<@/, 'the linked Discord account is neither named nor pinged');
            const lookup = world.reddit.lookupUser.bind(world.reddit);
            world.reddit.lookupUser = async () => ({ status: 'error', error: 'Reddit is down' });
            strict_1.default.match((await pair(ALICE, 'u/alice')).reply, /^Sorry, I couldn't check u\/alice right now/);
            world.reddit.lookupUser = lookup;
            const send = world.reddit.sendPrivateMessage.bind(world.reddit);
            world.reddit.sendPrivateMessage = async () => {
                throw new Error('NOT_WHITELISTED_BY_USER_MESSAGE');
            };
            strict_1.default.match((await pair(BOB, 'u/bob')).reply, new RegExp(`^Sorry, <@${BOB}>, I was unable to send a message to u/bob`));
            world.reddit.sendPrivateMessage = send;
            strict_1.default.match((await pair(BOB, 'u/bob')).reply, /^I sent a code to u\/bob/);
        });
        (0, node_test_1.it)('lets requests expire after 30 minutes', async () => {
            const { message } = await pair(ALICE, 'u/alice');
            const code = codeSentTo('alice');
            world.clock.advance(31 * 60 * 1000);
            await sync();
            strict_1.default.match(world.discord.repliesTo(PAIRING, message.id).at(-1) ?? '', new RegExp(`^<@${ALICE}>, you have taken too long to complete this process\\.`));
            strict_1.default.ok(world.discord.deleted.includes(message.id));
            await pair(ALICE, code);
            strict_1.default.deepEqual(await hub().db.getAliases('discord', ALICE), {});
        });
        (0, node_test_1.it)('limits requests per Discord account and per Reddit account each day', async () => {
            const expire = async () => {
                world.clock.advance(31 * 60 * 1000);
                await sync();
            };
            for (let i = 1; i <= 5; i++) {
                world.reddit.addUser(`user${i}`);
                strict_1.default.match((await pair(DAVE, `u/user${i}`)).reply, /^I sent a code/);
                await expire();
            }
            strict_1.default.match((await pair(DAVE, 'u/alice')).reply, /^Sorry, you have asked to link too many accounts today/);
            for (const asker of [ALICE, BOB, CAROL]) {
                strict_1.default.match((await pair(asker, 'u/bob')).reply, /^I sent a code to u\/bob/);
            }
            await expire();
            world.discord.usernames.set('800000000000000005', 'erin_d');
            strict_1.default.match((await pair('800000000000000005', 'u/bob')).reply, /^Sorry, u\/bob has had too many link requests today/);
        });
    });
    (0, node_test_1.describe)('which servers are handled', () => {
        (0, node_test_1.it)('skips untrusted subreddits, waits for the bot token, says why, and survives broken channels', async () => {
            const warnings = [];
            const log = { info: () => undefined, warn: (message) => warnings.push(message), error: () => undefined };
            const loudSync = async (services = {}) => {
                world.clock.advance(60_000);
                await (0, scheduler_1.runQueueTick)({ ...hub(), log, ...services });
            };
            world.globalSettings = { trustedSubreddits: 'edcexchange' };
            const ignored = world.discord.post(PAIRING, { author: ALICE, content: 'u/alice' });
            await loudSync();
            strict_1.default.deepEqual(world.discord.repliesTo(PAIRING, ignored.id), []);
            strict_1.default.ok(warnings.includes("Skipping r/knife_swap's Discord server: r/knife_swap is not a trusted subreddit."), warnings.join('\n'));
            world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
            world.discord.brokenChannels.add(PAIRING);
            const request = await requestTrade(BOB, ALICE, postListing(ALICE));
            strict_1.default.match(textOf(botReplyTo(CONFIRM, request)), /^<@800000000000000001>, if you have/);
            // Without the bot token nothing is answered, and every run says why...
            world.discord.brokenChannels.clear();
            const early = world.discord.post(PAIRING, { author: BOB, content: 'u/bob' });
            await loudSync({ discord: undefined });
            strict_1.default.deepEqual(world.discord.repliesTo(PAIRING, early.id), []);
            strict_1.default.ok(warnings.includes('Skipping Discord: the discordBotToken app setting is empty (npx devvit settings set discordBotToken).'), warnings.join('\n'));
            // ...and once it is set, the waiting message is answered.
            await sync();
            strict_1.default.match(world.discord.repliesTo(PAIRING, early.id)[0] ?? '', /^I sent a code to u\/bob/);
        });
    });
});
(0, node_test_1.describe)('Discord REST adapter', () => {
    function fakeFetch(responses) {
        const calls = [];
        const fetch = async (url, init) => {
            calls.push({ url, ...init });
            const next = responses.shift() ?? { status: 204 };
            return {
                ok: next.status >= 200 && next.status < 300,
                status: next.status,
                headers: { get: (name) => next.headers?.[name.toLowerCase()] ?? null },
                text: async () => (next.body === undefined ? '' : JSON.stringify(next.body)),
            };
        };
        return { fetch, calls };
    }
    (0, node_test_1.it)('reads the bot token', () => {
        strict_1.default.equal((0, config_1.parseDiscordBotToken)({ discordBotToken: '  token-one \n' }), 'token-one');
        strict_1.default.equal((0, config_1.parseDiscordBotToken)({}), '');
    });
    (0, node_test_1.it)('maps messages and sends replies as embeds', async () => {
        const { fetch, calls } = fakeFetch([
            {
                status: 200,
                body: [
                    {
                        id: '3',
                        channel_id: CONFIRM,
                        type: 19,
                        author: { id: ALICE, username: 'alice_d' },
                        content: 'confirmed',
                        mentions: [],
                        message_reference: { message_id: '2' },
                        referenced_message: { id: '2', channel_id: CONFIRM, type: 0, author: { id: BOT_USER }, embeds: [{ description: 'request' }] },
                    },
                    { id: '1', channel_id: CONFIRM, type: 0, author: { id: BOB, username: 'bob_d' }, content: `<@${ALICE}>`, mentions: [{ id: ALICE, username: 'alice_d' }] },
                    { id: '0', channel_id: CONFIRM, type: 6, author: { id: BOB } },
                    { id: '-1', channel_id: CONFIRM, type: 0, author: { id: DAVE, bot: true } },
                    { id: '-2', channel_id: CONFIRM, type: 0, author: { id: DAVE }, webhook_id: '5' },
                ],
            },
            { status: 200, body: { id: '4' } },
        ]);
        const bot = (0, discord_1.createDiscordBot)('token-one', fetch);
        const messages = await bot.recentMessages(CONFIRM);
        strict_1.default.equal(calls[0]?.url, `https://discord.com/api/v10/channels/${CONFIRM}/messages?limit=100`);
        strict_1.default.equal(calls[0]?.headers.Authorization, 'Bot token-one');
        strict_1.default.deepEqual(messages.map((message) => message.id), ['-2', '-1', '0', '1', '3']);
        strict_1.default.deepEqual(messages.map((message) => message.fromUser), [false, false, false, true, true]);
        messages.splice(0, 3);
        strict_1.default.deepEqual(messages[0]?.mentions, [{ id: ALICE, username: 'alice_d' }]);
        strict_1.default.equal(messages[0]?.replyToId, undefined);
        strict_1.default.equal(messages[1]?.replyToId, '2');
        strict_1.default.equal(messages[1]?.referencedMessage?.authorId, BOT_USER);
        strict_1.default.equal(messages[1]?.referencedMessage?.embedDescription, 'request');
        await bot.send(CONFIRM, { embed: { description: 'Recorded' }, replyTo: '3' });
        strict_1.default.equal(calls[1]?.method, 'POST');
        const body = JSON.parse(calls[1]?.body ?? '{}');
        strict_1.default.equal(body.embeds[0]?.description, 'Recorded');
        strict_1.default.equal(body.embeds[0]?.author.name, 'RegExrBot');
        strict_1.default.equal(body.embeds[0]?.color, 8564590);
        strict_1.default.deepEqual(body.message_reference, { message_id: '3', fail_if_not_exists: false });
    });
    (0, node_test_1.it)('waits out short rate limits and treats missing messages and members as missing', async () => {
        const waits = [];
        const { fetch, calls } = fakeFetch([
            { status: 429, body: { retry_after: 1.5 } },
            { status: 204 },
            { status: 404, body: { code: 10007 } },
            { status: 403, body: { code: 50013 } },
            { status: 404, body: { code: 10008 } },
            { status: 200, body: { id: BOT_USER } },
            { status: 404, body: { code: 10011 } },
            { status: 429, body: { retry_after: 10 } },
            { status: 429, body: { retry_after: 0.5 } },
            { status: 429, body: { retry_after: 0.5 } },
        ]);
        const bot = (0, discord_1.createDiscordBot)('token-two', fetch, async (ms) => {
            waits.push(ms);
        });
        strict_1.default.equal(await bot.addRole(GUILD2, ALICE, ROLE_1), true);
        strict_1.default.deepEqual(waits, [1600]);
        strict_1.default.equal(calls[0]?.url, `https://discord.com/api/v10/guilds/${GUILD2}/members/${ALICE}/roles/${ROLE_1}`);
        strict_1.default.equal(calls[0]?.method, 'PUT');
        strict_1.default.equal(calls[0]?.headers.Authorization, 'Bot token-two');
        strict_1.default.equal(await bot.addRole(GUILD2, DAVE, ROLE_1), false);
        await strict_1.default.rejects(bot.addRole(GUILD2, ALICE, ROLE_3), /HTTP 403/);
        strict_1.default.equal(await bot.getMessage(CONFIRM, '42'), undefined);
        strict_1.default.equal(await bot.userId(), BOT_USER);
        strict_1.default.equal(await bot.userId(), BOT_USER);
        strict_1.default.equal(calls.length, 6, 'the bot user ID is fetched once');
        // A missing role is a setup mistake, not a missing member.
        await strict_1.default.rejects(bot.addRole(GUILD2, ALICE, '930000000000000099'), /HTTP 404/);
        // Long waits and repeated rate limits fail the call (it is retried on a later run).
        await strict_1.default.rejects(bot.addRole(GUILD2, ALICE, ROLE_1), /HTTP 429/);
        await strict_1.default.rejects(bot.addRole(GUILD2, ALICE, ROLE_1), /HTTP 429/);
        strict_1.default.deepEqual(waits, [1600, 600]);
    });
});
