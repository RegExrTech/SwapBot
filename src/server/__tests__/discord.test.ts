import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { handleNewComment } from '../core/comments';
import { parseDiscordBotToken } from '../core/config';
import { publishCurrentConfig, runInboxTick, runQueueTick } from '../core/scheduler';
import type { DiscordMessage, Services } from '../core/services';
import { keys } from '../db/keys';
import { createDiscordBot } from '../devvit/discord';
import type { DiscordFetch } from '../devvit/discord';
import { feedbackEmbeds, findListingReference } from '../discord/confirmations';
import { describeDiscordServers, discordServersText, replaceDiscordServers } from '../discord/servers';
import { createWorld, installation } from './fakes';
import type { FakeDiscordSent, World } from './fakes';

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

describe('Discord integration', () => {
  let world: World;
  const hub = (): Services => installation(world, 'RegExrSwapBot', { enabled: false });
  const knifeSwap = (): Services =>
    installation(world, 'knife_swap', {
      discordRoles: `1: ${ROLE_1}\n3: ${ROLE_3}`,
      discordModContactText: 'and message the mods',
    });
  const edc = (): Services =>
    installation(world, 'edcexchange', { getsFlairFrom: 'knife_swap', discordRoles: `1: ${ROLE_EDC}` });

  beforeEach(async () => {
    world = createWorld();
    world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
    for (const user of ['alice', 'bob', 'carol']) {
      world.reddit.addUser(user);
    }
    world.discord.usernames.set(ALICE, 'alice_d');
    world.discord.usernames.set(BOB, 'bob_d');
    world.discord.addServer(GUILD, [ALICE, BOB, CAROL]);
    world.discord.addServer(GUILD2, [ALICE, BOB]);
    world.discord.parents.set(THREAD, BST);
    await publishCurrentConfig(knifeSwap());
    await publishCurrentConfig(edc());
    assert.equal(
      await replaceDiscordServers(hub(), `${KNIFE_SWAP_SERVER}\nr/edcexchange server=${GUILD2}`, 'regexr'),
      'Added r/edcexchange, r/knife_swap.',
    );
  });

  /** One scheduler run of the hub, which does all the Discord work. */
  async function sync(): Promise<void> {
    world.clock.advance(60_000);
    await runQueueTick(hub());
  }

  function botReplyTo(channelId: string, message: DiscordMessage): FakeDiscordSent {
    const sent = world.discord.sent.find((entry) => entry.channelId === channelId && entry.message.replyTo === message.id);
    assert.ok(sent, `the bot replied to message ${message.id}`);
    return sent;
  }

  const textOf = (sent: FakeDiscordSent) => sent.message.embed?.description || sent.message.content || '';

  function postListing(author: string, channelId = BST): DiscordMessage {
    return world.discord.post(channelId, { author, content: 'Selling a nice knife' });
  }

  /** Step 1 in the confirmation channel: `author` tags `partner` and links the listing. */
  async function requestTrade(author: string, partner: string, listing: DiscordMessage): Promise<DiscordMessage> {
    const request = world.discord.post(CONFIRM, {
      author,
      content: `<@${partner}> https://discord.com/channels/${GUILD}/${listing.channelId}/${listing.id}`,
      mentions: [partner],
    });
    await sync();
    return request;
  }

  /** Step 2: `partner` replies to the bot's request. Returns the bot's answer. */
  async function confirmTrade(partner: string, request: DiscordMessage): Promise<string> {
    const botRequest = botReplyTo(CONFIRM, request);
    const reply = world.discord.post(CONFIRM, { author: partner, content: 'Confirmed, thanks!', replyTo: botRequest.id });
    await sync();
    return textOf(botReplyTo(CONFIRM, reply));
  }

  describe('Discord server list (hub menu)', () => {
    it('shows the list in the menu format and validates edits', async () => {
      assert.equal(await discordServersText(hub()), `r/edcexchange server=${GUILD2}\n${KNIFE_SWAP_SERVER}`);
      assert.equal(
        await replaceDiscordServers(hub(), `${KNIFE_SWAP_SERVER}\nr/edcexchange server=${GUILD2}`, 'regexr'),
        'No changes.',
      );
      for (const [line, error] of [
        ['r/x server=1', /"r\/x" is not a valid subreddit name/],
        [`r/knife_swap server=${GUILD} colour=${BST}`, /"colour" is not one of server, confirmations/],
        ['r/knife_swap server=12345', /does not hold a Discord ID/],
        [`r/knife_swap pairing=${PAIRING}`, /server=<Discord server ID> is missing/],
        [`r/knife_swap server=${GUILD}\nknife_swap server=${GUILD2}`, /r\/knife_swap is listed twice/],
      ] as const) {
        assert.match(await replaceDiscordServers(hub(), line, 'regexr'), error);
        assert.match(await replaceDiscordServers(hub(), line, 'regexr'), /Nothing was changed\.$/);
      }
      assert.equal(await replaceDiscordServers(hub(), `r/knife_swap server=${GUILD}`, 'regexr'), 'Updated r/knife_swap. Removed r/edcexchange.');
      assert.equal(await discordServersText(hub()), `r/knife_swap server=${GUILD}`);
    });

    it('points out servers that cannot work', async () => {
      assert.equal(await describeDiscordServers(hub()), '');
      await replaceDiscordServers(
        hub(),
        `r/knife_swap server=${GUILD} confirmations=${CONFIRM}\nr/scam_swap server=900000000000000099`,
        'regexr',
      );
      const notes = await describeDiscordServers(hub());
      assert.match(notes, /r\/knife_swap has a confirmations channel but no bst channels/);
      assert.match(notes, /r\/scam_swap is not a trusted subreddit/);
      assert.doesNotMatch(notes, /token/);
      assert.match(
        await describeDiscordServers({ ...hub(), discord: undefined }),
        /^There is no Discord bot token yet: set it with npx devvit settings set discordBotToken\./,
      );
    });
  });

  describe('trades confirmed on Discord', () => {
    it('asks the partner, records the trade for both users and adds roles', async () => {
      const listing = postListing(ALICE);
      const request = await requestTrade(BOB, ALICE, listing);
      const url = `https://www.discord.com/channels/${GUILD}/${BST}/${listing.id}`;
      assert.match(
        textOf(botReplyTo(CONFIRM, request)),
        new RegExp(
          `^<@${ALICE}>, if you have \\*\\*COMPLETED\\*\\* a transaction with <@${BOB}> from the following post, please \\*\\*REPLY TO THIS MESSAGE\\*\\* indicating as such:\\n\\n${url.replace(/\./g, '\\.')}\\n\\nIf you did NOT complete such a transaction, please DO NOT REPLY to this message and message the mods\\.\\n\\n---\\nBuy the developer a coffee`,
        ),
      );

      assert.equal(await confirmTrade(ALICE, request), `This transaction has been recorded for <@!${BOB}> and <@!${ALICE}>.\n\n---\nBuy the developer a coffee: <https://kofi.regexr.tech>`);
      const db = hub().db;
      assert.equal(await db.getCount(ALICE, ['knife_swap'], 'discord'), 1);
      assert.equal(await db.getCount(BOB, ['knife_swap'], 'discord'), 1);
      assert.deepEqual(
        (await db.getTransactions('knife_swap', 'discord', ALICE)).map(({ partner, postId, commentId }) => ({ partner, postId, commentId })),
        [{ partner: BOB, postId: BST, commentId: listing.id }],
      );
      // Roles on this server, and on r/edcexchange's server, which counts r/knife_swap trades.
      assert.deepEqual(
        world.discord.roles.map(({ guildId, userId, roleId }) => `${guildId}:${userId}:${roleId}`).sort(),
        [`${GUILD}:${ALICE}:${ROLE_1}`, `${GUILD}:${BOB}:${ROLE_1}`, `${GUILD2}:${ALICE}:${ROLE_EDC}`, `${GUILD2}:${BOB}:${ROLE_EDC}`].sort(),
      );

      // Reading the channel again changes nothing.
      const sentBefore = world.discord.sent.length;
      await sync();
      await sync();
      assert.equal(world.discord.sent.length, sentBefore);
      assert.equal(await db.getCount(ALICE, ['knife_swap'], 'discord'), 1);
    });

    it('applies the legacy duplicate and recent-partner rules', async () => {
      const listing = postListing(ALICE);
      await confirmTrade(ALICE, await requestTrade(BOB, ALICE, listing));
      assert.match(await confirmTrade(ALICE, await requestTrade(BOB, ALICE, listing)), /^Sorry, but you already got credit for this transaction\./);
      assert.match(
        await confirmTrade(ALICE, await requestTrade(BOB, ALICE, postListing(ALICE))),
        /^Sorry, but you confirmed a transaction with this user too recently\./,
      );
      world.clock.advance(7 * 60 * 60 * 1000);
      assert.match(await confirmTrade(ALICE, await requestTrade(BOB, ALICE, postListing(BOB))), /^This transaction has been recorded/);
      assert.equal(await hub().db.getCount(ALICE, ['knife_swap'], 'discord'), 2);
    });

    it('explains what is wrong with a request, like the legacy bot', async () => {
      const ask = async (content: string, mentions: string[] = []) => {
        const message = world.discord.post(CONFIRM, { author: BOB, content, mentions });
        await sync();
        return textOf(botReplyTo(CONFIRM, message)).split('\n\n---\n')[0] ?? '';
      };
      const listing = postListing(ALICE);
      assert.equal(await ask(`traded with alice ${listing.id}`), 'You did not mention any users in your message. Please try again.');
      assert.equal(await ask(`<@${ALICE}> thanks!`, [ALICE]), 'You did not mention any posts in your message. Please try again.');
      assert.equal(
        await ask(`<@${ALICE}> 999999999999999999`, [ALICE]),
        'I could not find 999999999999999999 in any of the BST channels. Please try again with a correct message ID.',
      );
      const offTopic = world.discord.post(OFF_TOPIC, { author: ALICE, content: 'not a listing' });
      assert.match(await ask(`<@${ALICE}> https://discord.com/channels/${GUILD}/${OFF_TOPIC}/${offTopic.id}`, [ALICE]), /^I could not find/);
      assert.equal(
        await ask(`<@${ALICE}> ${postListing(CAROL).id}`, [ALICE]),
        'Neither you nor the person you tagged are the OP of the message you referenced.',
      );
      // A bare listing ID is looked up in every BST channel, and threads in BST channels count.
      assert.match(await ask(`<@${ALICE}> ${listing.id}`, [ALICE]), /^<@800000000000000001>, if you have/);
      const threadListing = postListing(ALICE, THREAD);
      assert.match(
        await ask(`<@${ALICE}> https://discord.com/channels/${GUILD}/${THREAD}/${threadListing.id}`, [ALICE]),
        new RegExp(`/channels/${GUILD}/${THREAD}/${threadListing.id}`),
      );
    });

    it('only lets the partner the bot asked confirm', async () => {
      const answer = async (author: string, replyTo: string) => {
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
      assert.match(textOf(botRequest), new RegExp(`^<@${ALICE}>, if you have`));
      assert.equal(await answer(CAROL, botRequest.id), 'You replied to a message that did not tag you. Please do not do that.');
      // Editing CAROL into a request later doesn't help either.
      const other = await requestTrade(BOB, ALICE, postListing(ALICE));
      world.discord.find(CONFIRM, other.id)?.mentions.push({ id: CAROL, username: 'carol_d' });
      assert.equal(await answer(CAROL, botReplyTo(CONFIRM, other).id), 'You replied to a message that did not tag you. Please do not do that.');

      const badRequest = world.discord.post(CONFIRM, { author: CAROL, content: `<@${ALICE}> hi`, mentions: [ALICE] });
      await sync();
      assert.equal(await answer(ALICE, botReplyTo(CONFIRM, badRequest).id), 'Please only reply to messages that I tag you in. Thank you!');
      assert.equal(await hub().db.getCount(CAROL, ['knife_swap'], 'discord'), 0);
      assert.equal(await hub().db.getCount(ALICE, ['knife_swap'], 'discord'), 0);
    });

    it('announces a recorded trade on the next run if the reply failed, without recording it twice', async () => {
      const request = await requestTrade(BOB, ALICE, postListing(ALICE));
      const reply = world.discord.post(CONFIRM, { author: ALICE, content: 'yes', replyTo: botReplyTo(CONFIRM, request).id });
      world.discord.failSends = 1;
      await sync();
      assert.deepEqual(world.discord.repliesTo(CONFIRM, reply.id), []);
      assert.equal(await hub().db.getCount(ALICE, ['knife_swap'], 'discord'), 1);
      await sync();
      assert.match(world.discord.repliesTo(CONFIRM, reply.id)[0] ?? '', /^This transaction has been recorded/);
      assert.equal(await hub().db.getCount(ALICE, ['knife_swap'], 'discord'), 1);
      await sync();
      assert.equal(world.discord.repliesTo(CONFIRM, reply.id).length, 1);
    });

    it('ignores bots, system messages and messages more than two days old', async () => {
      const fromBot = world.discord.post(CONFIRM, { author: DAVE, content: 'beep', notFromUser: true });
      const old = world.discord.post(CONFIRM, { author: BOB, content: 'no mentions here' });
      world.clock.advance(49 * 60 * 60 * 1000);
      await sync();
      assert.deepEqual(world.discord.repliesTo(CONFIRM, fromBot.id), []);
      assert.deepEqual(world.discord.repliesTo(CONFIRM, old.id), []);
    });

    it('refreshes the flair of linked Reddit accounts', async () => {
      await hub().db.addPairing('discord', ALICE, 'reddit', 'alice');
      await confirmTrade(ALICE, await requestTrade(BOB, ALICE, postListing(ALICE)));
      const queued = await world.kv.zRange(keys.flairQueue('knife_swap'), 0, -1, { by: 'rank' });
      assert.deepEqual(queued.map((entry) => entry.member), ['alice']);
      await runQueueTick(knifeSwap());
      assert.equal(world.reddit.flairs.get('knife_swap:alice')?.text, '1 Swap');
    });

    it('finds the listing a request refers to', () => {
      assert.deepEqual(findListingReference(`<@${ALICE}> https://discord.com/channels/${GUILD}/${BST}/${CAROL}`, [ALICE]), {
        channelId: BST,
        messageId: CAROL,
      });
      assert.deepEqual(findListingReference(`<@${ALICE}> ${CAROL}`, [ALICE]), { messageId: CAROL });
      assert.equal(findListingReference(`<@${ALICE}> <@&${ROLE_1}>`, [ALICE, ROLE_1]), undefined);
      // A link to a forum post or thread: its first message has the thread's ID.
      assert.deepEqual(findListingReference(`https://discord.com/channels/${GUILD}/${THREAD}`, [GUILD]), {
        channelId: THREAD,
        messageId: THREAD,
      });
    });
  });

  describe('feedback lookups on Discord', () => {
    it('lists confirmed trades without the Reddit usernames of partners', async () => {
      const listing = postListing(ALICE);
      await confirmTrade(ALICE, await requestTrade(BOB, ALICE, listing));
      // alice also traded on Reddit, with bob, and linked her accounts.
      await hub().db.addPairing('discord', ALICE, 'reddit', 'alice');
      await hub().db.addTransaction('knife_swap', 'reddit', 'alice', { partner: 'bob', postId: 'p1', commentId: 'c1', timestamp: 1 });

      const lookup = world.discord.post(FEEDBACK, { author: CAROL, content: `<@${ALICE}>`, mentions: [ALICE] });
      await sync();
      const reply = botReplyTo(FEEDBACK, lookup);
      assert.equal(reply.message.content, 'Buy the developer a coffee: <https://kofi.regexr.tech>');
      assert.equal(reply.message.embed?.title, 'alice_d has 2 confirmed transactions');
      assert.deepEqual(reply.message.embed?.fields, [
        {
          name: 'Detailed Feedback List',
          value: `[Reddit trade](https://www.reddit.com/r/knife_swap/comments/p1/-/c1) | [${BOB}](https://www.discord.com/channels/${GUILD}/${BST}/${listing.id})`,
        },
      ]);

      const nobody = world.discord.post(FEEDBACK, { author: CAROL, content: `<@${DAVE}>`, mentions: [DAVE] });
      await sync();
      assert.match(textOf(botReplyTo(FEEDBACK, nobody)), new RegExp(`^<@!${DAVE}> has not confirmed any transactions yet\\.`));
    });

    it('splits long lists within Discord limits, in at most three messages', async () => {
      const items = Array.from({ length: 400 }, (_, i) => `[${BOB}](https://www.discord.com/channels/${GUILD}/${BST}/${i})`);
      const all = feedbackEmbeds('bob_d has 400 confirmed transactions', items, Number.POSITIVE_INFINITY);
      assert.ok(all.length > 3);
      assert.equal(all[0]?.title, 'bob_d has 400 confirmed transactions');
      assert.equal(all[0]?.fields?.[0]?.name, 'Detailed Feedback List');
      for (const embed of all) {
        const fields = embed.fields ?? [];
        assert.ok(fields.length > 0 && fields.length <= 25);
        assert.ok(fields.every((field) => field.value.length > 0 && field.value.length <= 1024));
        assert.ok(fields.reduce((total, field) => total + field.value.length, 0) <= 5000);
      }
      assert.deepEqual(all.flatMap((embed) => (embed.fields ?? []).flatMap((field) => field.value.split(' | '))), items);

      // A real lookup: 2000 legacy confirmations are summed up after three messages.
      world.kv.strings.set(keys.legacyCount('knife_swap', 'discord', BOB), '2000');
      await hub().db.touchUser('knife_swap', 'discord', BOB);
      const lookup = world.discord.post(FEEDBACK, { author: CAROL, content: `<@${BOB}>`, mentions: [BOB] });
      await sync();
      const sent = world.discord.sent.filter((entry) => entry.channelId === FEEDBACK);
      assert.equal(sent.length, 3);
      assert.equal(sent[0]?.message.replyTo, lookup.id);
      assert.equal(sent[0]?.message.embed?.title, 'bob_d has 2000 confirmed transactions');
      assert.deepEqual(sent.slice(1).map((entry) => entry.message.content), ['continued...', 'continued...']);
      const shown = sent.flatMap((entry) => entry.message.embed?.fields ?? []);
      const more = /^\.\.\.and (\d+) more$/.exec(shown.at(-1)?.value ?? '');
      assert.ok(more, 'the last field sums up the rest');
      const listed = shown.slice(0, -1).flatMap((field) => field.value.split(' | ')).length;
      assert.equal(listed + Number(more?.[1]), 2000);
    });
  });

  describe('roles after Reddit confirmations', () => {
    async function redditTrade(): Promise<void> {
      const post = world.reddit.addPost({ authorName: 'alice', subredditName: 'knife_swap' });
      const invocation = world.reddit.addComment({ authorName: 'bob', parentId: post.id, postId: post.id, body: `u/${BOT} u/alice` });
      await handleNewComment(knifeSwap(), invocation);
      const response = world.reddit.addComment({ authorName: 'alice', parentId: invocation.id, postId: post.id, body: 'confirmed' });
      await handleNewComment(knifeSwap(), response);
    }

    it('adds the role a linked user reached', async () => {
      await hub().db.addPairing('reddit', 'alice', 'discord', ALICE);
      await redditTrade();
      const queued = await world.kv.zRange(keys.discordRoleQueue(), 0, -1, { by: 'rank' });
      assert.deepEqual(queued.map((entry) => entry.member), [`knife_swap|${ALICE}`]);
      await sync();
      assert.deepEqual(world.discord.roles, [{ guildId: GUILD, userId: ALICE, roleId: ROLE_1 }]);
      assert.equal(await world.kv.zCard(keys.discordRoleQueue()), 0);
    });

    it('does nothing for users who are not linked or not on the server', async () => {
      await redditTrade();
      assert.equal(await world.kv.zCard(keys.discordRoleQueue()), 0);
      await hub().db.addPairing('reddit', 'alice', 'discord', DAVE);
      world.clock.advance(7 * 60 * 60 * 1000);
      await redditTrade();
      await sync();
      assert.deepEqual(world.discord.roles, []);
      assert.equal(await world.kv.zCard(keys.discordRoleQueue()), 0);
    });
  });

  describe('linking Discord and Reddit accounts', () => {
    async function dm(author: string, body: string): Promise<string | undefined> {
      world.reddit.receiveDm(author, '', body);
      world.clock.advance(60_000);
      await runInboxTick(knifeSwap());
      return world.reddit.sentMessages.filter((message) => message.to === author).at(-1)?.text;
    }

    /** Posts in the pairing channel and returns the bot's answer. */
    async function pair(author: string, content: string): Promise<{ message: DiscordMessage; reply: string }> {
      const message = world.discord.post(PAIRING, { author, content });
      await sync();
      return { message, reply: textOf(botReplyTo(PAIRING, message)) };
    }

    /** The code in the last pairing message sent to a Reddit user. */
    function codeSentTo(redditUser: string): string {
      const message = world.reddit.sentMessages.filter((sent) => sent.to === redditUser).at(-1);
      return /^ {4}(\d{6})$/m.exec(message?.text ?? '')?.[1] ?? '';
    }

    it('links the accounts once the code sent on Reddit is posted on Discord', async () => {
      assert.match((await pair(ALICE, 'u/alice')).reply, /^I sent a code to u\/alice on Reddit\. Post that code here within 30 minutes/);
      const request = world.reddit.sentMessages.at(-1);
      assert.equal(request?.to, 'alice');
      assert.equal(request?.subject, 'Please Confirm Your Identity on the r/knife_swap discord server');
      assert.match(request?.text ?? '', /The Discord account alice_d asked to link itself to your Reddit account/);
      assert.match(request?.text ?? '', /Never give this code to anyone else/);
      const code = codeSentTo('alice');
      assert.match(code, /^\d{6}$/);

      assert.match((await pair(ALICE, 'did it work?')).reply, /^You already asked to link u\/alice\. Post the code I sent there/);
      assert.match((await pair(ALICE, code === '111111' ? '222222' : '111111')).reply, /^That isn't the code I sent to u\/alice/);
      assert.equal((await pair(ALICE, `here it is: ${code}`)).reply, 'Thanks! Your Discord account is now linked to your Reddit account.');
      assert.equal((await hub().db.getAliases('discord', ALICE)).reddit, 'alice');
      assert.equal((await hub().db.getAliases('reddit', 'alice')).discord, ALICE);
      assert.deepEqual(world.discord.roles, [{ guildId: GUILD, userId: ALICE, roleId: VERIFIED }]);
      assert.deepEqual(world.discord.replies(LOG), [`<@${ALICE}> -> alice`]);
      const notice = world.reddit.sentMessages.at(-1);
      assert.equal(notice?.subject, 'Your Reddit account is now linked to Discord');
      assert.match(notice?.text ?? '', /reply to this message with "unlink discord"/);
      assert.deepEqual((await world.kv.zRange(keys.flairQueue('knife_swap'), 0, -1, { by: 'rank' })).map((e) => e.member), ['alice']);

      // Posting again re-adds the verified role; "unpair" unlinks without naming the account.
      assert.match((await pair(ALICE, 'hello again')).reply, /^Your account has already been verified/);
      assert.equal(world.discord.roles.filter((role) => role.roleId === VERIFIED).length, 2);
      const unpaired = (await pair(ALICE, 'unpair')).reply;
      assert.match(unpaired, /^I have unlinked your Reddit account from your Discord account\./);
      assert.doesNotMatch(unpaired, /alice/);
      assert.deepEqual(await hub().db.getAliases('discord', ALICE), {});
      assert.deepEqual(await hub().db.getAliases('reddit', 'alice'), {});
    });

    it("can't be used to take over someone else's Reddit account", async () => {
      // DAVE asks first; it doesn't stop alice from linking her own Discord account.
      assert.match((await pair(DAVE, 'u/alice')).reply, /^I sent a code to u\/alice/);
      const daveCode = codeSentTo('alice');
      assert.match((await pair(ALICE, 'u/alice')).reply, /^I sent a code to u\/alice/);
      const aliceCode = codeSentTo('alice');
      assert.match(world.reddit.sentMessages.at(-1)?.text ?? '', /The Discord account alice_d asked/);
      // A code only works for the Discord account that asked for it.
      if (aliceCode !== daveCode) {
        assert.match((await pair(DAVE, aliceCode)).reply, /^That isn't the code/);
      }
      assert.match((await pair(ALICE, aliceCode)).reply, /^Thanks! Your Discord account is now linked/);
      assert.equal((await hub().db.getAliases('reddit', 'alice')).discord, ALICE);
      assert.equal((await pair(DAVE, daveCode)).reply, 'One of these accounts was linked to another account in the meantime, so nothing was changed.');
      assert.equal((await hub().db.getAliases('reddit', 'alice')).discord, ALICE);

      // Three wrong codes cancel a request.
      assert.match((await pair(CAROL, 'u/carol')).reply, /^I sent a code to u\/carol/);
      const carolCode = codeSentTo('carol');
      const wrong = carolCode === '000001' ? '000002' : '000001';
      await pair(CAROL, wrong);
      await pair(CAROL, wrong);
      assert.match((await pair(CAROL, wrong)).reply, /^That was the third wrong code, so I cancelled the request/);
      assert.match((await pair(CAROL, carolCode)).reply, /^Sorry, I was unable to detect a reddit username/);
      assert.deepEqual(await hub().db.getAliases('discord', CAROL), {});
    });

    it('lets the Reddit account unlink by DM', async () => {
      assert.match((await dm('alice', 'unlink discord')) ?? '', /isn't linked to a Discord account/);
      await hub().db.addPairing('discord', ALICE, 'reddit', 'alice');
      assert.match((await dm('alice', 'unlink discord')) ?? '', /^Done: your Reddit account is no longer linked/);
      assert.deepEqual(await hub().db.getAliases('reddit', 'alice'), {});
      assert.deepEqual(await hub().db.getAliases('discord', ALICE), {});
    });

    it('turns down requests it cannot send, like the legacy bot', async () => {
      assert.match((await pair(ALICE, 'please link me')).reply, /^Sorry, I was unable to detect a reddit username/);
      assert.match((await pair(ALICE, 'u/ghost_user')).reply, /^Sorry, but u\/ghost_user was not found\./);
      await hub().db.addPairing('discord', CAROL, 'reddit', 'carol');
      const taken = (await pair(ALICE, 'u/carol')).reply;
      assert.match(taken, /^Sorry, that Reddit account is already linked to a Discord account\./);
      assert.doesNotMatch(taken, /<@/, 'the linked Discord account is neither named nor pinged');

      const lookup = world.reddit.lookupUser.bind(world.reddit);
      world.reddit.lookupUser = async () => ({ status: 'error', error: 'Reddit is down' });
      assert.match((await pair(ALICE, 'u/alice')).reply, /^Sorry, I couldn't check u\/alice right now/);
      world.reddit.lookupUser = lookup;

      const send = world.reddit.sendPrivateMessage.bind(world.reddit);
      world.reddit.sendPrivateMessage = async () => {
        throw new Error('NOT_WHITELISTED_BY_USER_MESSAGE');
      };
      assert.match((await pair(BOB, 'u/bob')).reply, new RegExp(`^Sorry, <@${BOB}>, I was unable to send a message to u/bob`));
      world.reddit.sendPrivateMessage = send;
      assert.match((await pair(BOB, 'u/bob')).reply, /^I sent a code to u\/bob/);
    });

    it('lets requests expire after 30 minutes', async () => {
      const { message } = await pair(ALICE, 'u/alice');
      const code = codeSentTo('alice');
      world.clock.advance(31 * 60 * 1000);
      await sync();
      assert.match(
        world.discord.repliesTo(PAIRING, message.id).at(-1) ?? '',
        new RegExp(`^<@${ALICE}>, you have taken too long to complete this process\\.`),
      );
      assert.ok(world.discord.deleted.includes(message.id));
      await pair(ALICE, code);
      assert.deepEqual(await hub().db.getAliases('discord', ALICE), {});
    });

    it('limits requests per Discord account and per Reddit account each day', async () => {
      const expire = async () => {
        world.clock.advance(31 * 60 * 1000);
        await sync();
      };
      for (let i = 1; i <= 5; i++) {
        world.reddit.addUser(`user${i}`);
        assert.match((await pair(DAVE, `u/user${i}`)).reply, /^I sent a code/);
        await expire();
      }
      assert.match((await pair(DAVE, 'u/alice')).reply, /^Sorry, you have asked to link too many accounts today/);

      for (const asker of [ALICE, BOB, CAROL]) {
        assert.match((await pair(asker, 'u/bob')).reply, /^I sent a code to u\/bob/);
      }
      await expire();
      world.discord.usernames.set('800000000000000005', 'erin_d');
      assert.match((await pair('800000000000000005', 'u/bob')).reply, /^Sorry, u\/bob has had too many link requests today/);
    });
  });

  describe('which servers are handled', () => {
    it('skips untrusted subreddits, waits for the bot token, says why, and survives broken channels', async () => {
      const warnings: string[] = [];
      const log = { info: () => undefined, warn: (message: string) => warnings.push(message), error: () => undefined };
      const loudSync = async (services: Partial<Services> = {}) => {
        world.clock.advance(60_000);
        await runQueueTick({ ...hub(), log, ...services });
      };
      world.globalSettings = { trustedSubreddits: 'edcexchange' };
      const ignored = world.discord.post(PAIRING, { author: ALICE, content: 'u/alice' });
      await loudSync();
      assert.deepEqual(world.discord.repliesTo(PAIRING, ignored.id), []);
      assert.ok(warnings.includes("Skipping r/knife_swap's Discord server: r/knife_swap is not a trusted subreddit."), warnings.join('\n'));

      world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
      world.discord.brokenChannels.add(PAIRING);
      const request = await requestTrade(BOB, ALICE, postListing(ALICE));
      assert.match(textOf(botReplyTo(CONFIRM, request)), /^<@800000000000000001>, if you have/);

      // Without the bot token nothing is answered, and every run says why...
      world.discord.brokenChannels.clear();
      const early = world.discord.post(PAIRING, { author: BOB, content: 'u/bob' });
      await loudSync({ discord: undefined });
      assert.deepEqual(world.discord.repliesTo(PAIRING, early.id), []);
      assert.ok(
        warnings.includes('Skipping Discord: the discordBotToken app setting is empty (npx devvit settings set discordBotToken).'),
        warnings.join('\n'),
      );
      // ...and once it is set, the waiting message is answered.
      await sync();
      assert.match(world.discord.repliesTo(PAIRING, early.id)[0] ?? '', /^I sent a code to u\/bob/);
    });
  });
});

describe('Discord REST adapter', () => {
  interface Call {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
  }

  function fakeFetch(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>): {
    fetch: DiscordFetch;
    calls: Call[];
  } {
    const calls: Call[] = [];
    const fetch: DiscordFetch = async (url, init) => {
      calls.push({ url, ...init });
      const next = responses.shift() ?? { status: 204 };
      return {
        ok: next.status >= 200 && next.status < 300,
        status: next.status,
        headers: { get: (name: string) => next.headers?.[name.toLowerCase()] ?? null },
        text: async () => (next.body === undefined ? '' : JSON.stringify(next.body)),
      };
    };
    return { fetch, calls };
  }

  it('reads the bot token', () => {
    assert.equal(parseDiscordBotToken({ discordBotToken: '  token-one \n' }), 'token-one');
    assert.equal(parseDiscordBotToken({}), '');
  });

  it('maps messages and sends replies as embeds', async () => {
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
    const bot = createDiscordBot('token-one', fetch);
    const messages = await bot.recentMessages(CONFIRM);
    assert.equal(calls[0]?.url, `https://discord.com/api/v10/channels/${CONFIRM}/messages?limit=100`);
    assert.equal(calls[0]?.headers.Authorization, 'Bot token-one');
    assert.deepEqual(messages.map((message) => message.id), ['-2', '-1', '0', '1', '3']);
    assert.deepEqual(messages.map((message) => message.fromUser), [false, false, false, true, true]);
    messages.splice(0, 3);
    assert.deepEqual(messages[0]?.mentions, [{ id: ALICE, username: 'alice_d' }]);
    assert.equal(messages[0]?.replyToId, undefined);
    assert.equal(messages[1]?.replyToId, '2');
    assert.equal(messages[1]?.referencedMessage?.authorId, BOT_USER);
    assert.equal(messages[1]?.referencedMessage?.embedDescription, 'request');

    await bot.send(CONFIRM, { embed: { description: 'Recorded' }, replyTo: '3' });
    assert.equal(calls[1]?.method, 'POST');
    const body = JSON.parse(calls[1]?.body ?? '{}') as {
      embeds: Array<{ description: string; author: { name: string }; color: number }>;
      message_reference: unknown;
    };
    assert.equal(body.embeds[0]?.description, 'Recorded');
    assert.equal(body.embeds[0]?.author.name, 'RegExrBot');
    assert.equal(body.embeds[0]?.color, 8564590);
    assert.deepEqual(body.message_reference, { message_id: '3', fail_if_not_exists: false });
  });

  it('waits out short rate limits and treats missing messages and members as missing', async () => {
    const waits: number[] = [];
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
    const bot = createDiscordBot('token-two', fetch, async (ms) => {
      waits.push(ms);
    });
    assert.equal(await bot.addRole(GUILD2, ALICE, ROLE_1), true);
    assert.deepEqual(waits, [1600]);
    assert.equal(calls[0]?.url, `https://discord.com/api/v10/guilds/${GUILD2}/members/${ALICE}/roles/${ROLE_1}`);
    assert.equal(calls[0]?.method, 'PUT');
    assert.equal(calls[0]?.headers.Authorization, 'Bot token-two');
    assert.equal(await bot.addRole(GUILD2, DAVE, ROLE_1), false);
    await assert.rejects(bot.addRole(GUILD2, ALICE, ROLE_3), /HTTP 403/);
    assert.equal(await bot.getMessage(CONFIRM, '42'), undefined);
    assert.equal(await bot.userId(), BOT_USER);
    assert.equal(await bot.userId(), BOT_USER);
    assert.equal(calls.length, 6, 'the bot user ID is fetched once');
    // A missing role is a setup mistake, not a missing member.
    await assert.rejects(bot.addRole(GUILD2, ALICE, '930000000000000099'), /HTTP 404/);
    // Long waits and repeated rate limits fail the call (it is retried on a later run).
    await assert.rejects(bot.addRole(GUILD2, ALICE, ROLE_1), /HTTP 429/);
    await assert.rejects(bot.addRole(GUILD2, ALICE, ROLE_1), /HTTP 429/);
    assert.deepEqual(waits, [1600, 600]);
  });
});
