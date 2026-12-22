import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { handleNewComment } from '../core/comments';
import { canRunCommands, replaceDmAdmins } from '../core/admins';
import { runCommand } from '../core/commands';
import { markReady } from '../core/readiness';
import { publishCurrentConfig, runInboxTick, runQueueTick } from '../core/scheduler';
import type { CommentInfo, PostInfo, Services } from '../core/services';
import { bareId } from '../core/text';
import { keys } from '../db/keys';
import { createWorld, installation } from './fakes';
import type { World } from './fakes';

const BOT = 'swapbot-app';

describe('DM commands and feedback lookups', () => {
  let world: World;
  const knifeSwap = (): Services => installation(world, 'knife_swap');
  const edc = (): Services => installation(world, 'edcexchange', { flairWord: 'Trades' });

  beforeEach(async () => {
    world = createWorld();
    world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
    for (const user of ['alice', 'alice2', 'bob', 'carol', 'modone', 'modtwo', 'regexr', 'randomuser']) {
      world.reddit.addUser(user);
    }
    world.reddit.moderators.set('knife_swap', ['modone', 'menuonlymod']);
    await publishCurrentConfig(knifeSwap());
    await publishCurrentConfig(edc());
    // DM command admins are assigned on the hub subreddit.
    await replaceDmAdmins(installation(world, 'RegExrSwapBot'), 'u/modone r/knife_swap\nu/modtwo r/edcexchange', 'regexr');
  });

  async function confirmedTrade(): Promise<{ post: PostInfo; invocation: CommentInfo; response: CommentInfo }> {
    const post = world.reddit.addPost({ authorName: 'alice', subredditName: 'knife_swap' });
    const invocation = world.reddit.addComment({ authorName: 'bob', parentId: post.id, postId: post.id, body: `u/${BOT} u/alice` });
    await handleNewComment(knifeSwap(), invocation);
    const response = world.reddit.addComment({ authorName: 'alice', parentId: invocation.id, postId: post.id, body: 'confirmed' });
    await handleNewComment(knifeSwap(), response);
    return { post, invocation, response };
  }

  /** DM -> inbox poll (any installation) -> command queue -> target installation's tick. */
  async function dm(author: string, body: string, subject = 'command'): Promise<string | undefined> {
    world.reddit.receiveDm(author, subject, body);
    world.clock.advance(60_000); // the inbox is polled about once a minute
    await runInboxTick(edc());
    await runQueueTick(knifeSwap());
    await runQueueTick(edc());
    return world.reddit.sentMessages.filter((m) => m.to === author).at(-1)?.text;
  }

  it('$batch from an admin adds legacy confirmations, updates flair and notifies mods', async () => {
    const reply = await dm('modone', '$batch u/alice 3');
    assert.match(reply ?? '', /^Success!/);
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 3);
    assert.equal(world.reddit.flairs.get('knife_swap:alice')?.text, '3 Swaps');
    assert.match(world.reddit.wiki.get('knife_swap/confirmations/alice') ?? '', /\* 3 Legacy Trades/);
    assert.deepEqual(world.reddit.modNotifications.at(-1), {
      subredditName: 'knife_swap',
      subject: '[Notification] Manual Flair Update',
      body: 'u/modone has manually updated flair for u/alice by 3 Swaps',
    });
    assert.ok(world.reddit.inbox.every((message) => message.read));
  });

  it('rejects unauthorized users and bad arguments', async () => {
    assert.match((await dm('randomuser', '$batch u/alice 3 r/knife_swap')) ?? '', /^Error: Only SwapBot admins are authorized/);
    assert.match((await dm('modone', '$batch u/alice 11')) ?? '', /^Error: 11 is an invalid amount\./);
    assert.match((await dm('modone', '$batch u/alice three')) ?? '', /^Error: three is not an integer\./);
    assert.match((await dm('modone', '$batch u/ghost_user 1')) ?? '', /^Error: u\/ghost_user is not a real redditor/);
    assert.match((await dm('regexr', '$batch u/alice 1')) ?? '', /could not tell which subreddit/);
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
  });

  it('super admins can target any subreddit and skip modmail notifications', async () => {
    const reply = await dm('regexr', '$batch u/alice 2 r/edcexchange');
    assert.match(reply ?? '', /^Success!/);
    assert.equal(await edc().db.getCount('alice', ['edcexchange'], 'reddit'), 2);
    assert.equal(world.reddit.modNotifications.length, 0);
  });

  it('$add credits the requester for an unresponsive partner', async () => {
    const post = world.reddit.addPost({ authorName: 'alice', subredditName: 'knife_swap' });
    const link = `https://www.reddit.com/r/knife_swap/comments/${bareId(post.id)}/-/abc123`;
    assert.match((await dm('modone', `$add u/alice u/bob ${link}`)) ?? '', /^Success!/);
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 1);
    assert.equal(await knifeSwap().db.getCount('bob', ['knife_swap'], 'reddit'), 0);
    assert.match((await dm('modone', `$add u/alice u/bob ${link}`)) ?? '', /previously recorded for u\/alice/);
    assert.match((await dm('modone', `$add u/carol u/bob ${link}`)) ?? '', /Neither u\/carol nor u\/bob are the author/);
  });

  it('$remove deletes a confirmation from both users', async () => {
    const { post, invocation } = await confirmedTrade();
    const link = `https://www.reddit.com/r/knife_swap/comments/${bareId(post.id)}/-/${bareId(invocation.id)}`;
    const reply = await dm('modone', `$remove ${link}`);
    assert.match(reply ?? '', /^I have successfully removed the confirmation from/);
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
    assert.equal(await knifeSwap().db.getCount('bob', ['knife_swap'], 'reddit'), 0);
    assert.equal(world.reddit.modNotifications.at(-1)?.subject, '[Notification] Manual Swap Removal');
    assert.match((await dm('modone', `$remove ${link}`)) ?? '', /^Unable to find transaction in database for r\/knife_swap/);
  });

  it('$remove also accepts a link to the confirming reply', async () => {
    const { post, response } = await confirmedTrade();
    const link = `https://www.reddit.com/r/knife_swap/comments/${bareId(post.id)}/-/${bareId(response.id)}`;
    assert.match((await dm('modone', `$remove ${link}`)) ?? '', /for u\/bob and u\/alice\n/);
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
  });

  it('$remove only removes the linked trade when several share an AutoModerator thread comment', async () => {
    const mega = world.reddit.addPost({ authorName: 'AutoModerator', subredditName: 'knife_swap', title: 'Weekly WTB' });
    const wtb = world.reddit.addComment({ authorName: 'alice', parentId: mega.id, postId: mega.id, body: 'WTB knives' });
    await handleNewComment(knifeSwap(), wtb);
    const invocations: CommentInfo[] = [];
    for (const seller of ['bob', 'carol']) {
      const invocation = world.reddit.addComment({ authorName: seller, parentId: wtb.id, postId: mega.id, body: `u/${BOT} u/alice` });
      await handleNewComment(knifeSwap(), invocation);
      const reply = world.reddit.addComment({ authorName: 'alice', parentId: invocation.id, postId: mega.id, body: 'confirmed' });
      await handleNewComment(knifeSwap(), reply);
      invocations.push(invocation);
    }
    // Both trades are stored under the top-level WTB comment.
    assert.equal((await knifeSwap().db.findTransactions('knife_swap', bareId(mega.id), bareId(wtb.id))).length, 4);

    const link = `https://www.reddit.com/r/knife_swap/comments/${bareId(mega.id)}/-/${bareId(invocations[1]?.id ?? '')}`;
    assert.match((await dm('modone', `$remove ${link}`)) ?? '', /for u\/(carol and u\/alice|alice and u\/carol)\n/);
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 1);
    assert.equal(await knifeSwap().db.getCount('bob', ['knife_swap'], 'reddit'), 1);
    assert.equal(await knifeSwap().db.getCount('carol', ['knife_swap'], 'reddit'), 0);
    // The remaining trade can still be found and removed.
    const bobLink = `https://www.reddit.com/r/knife_swap/comments/${bareId(mega.id)}/-/${bareId(invocations[0]?.id ?? '')}`;
    assert.match((await dm('modone', `$remove ${bobLink}`)) ?? '', /for u\/(bob and u\/alice|alice and u\/bob)\n/);
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
  });

  it('$transfer moves history to a new account', async () => {
    await confirmedTrade();
    const reply = await dm('modone', '$transfer u/alice u/alice2');
    assert.match(reply ?? '', /^Success!/);
    assert.equal(await knifeSwap().db.getCount('alice2', ['knife_swap'], 'reddit'), 1);
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);
    assert.equal(world.reddit.flairs.get('knife_swap:alice2')?.text, '1 Swap');
  });

  it('$transfer keeps legacy trades without a post ID', async () => {
    // As imported: two old trades with the same partner and no post ID.
    await world.kv.hSet(keys.transactions('knife_swap', 'reddit', 'alice'), {
      '||bob': '{"t":0,"i":0}',
      '||bob|2': '{"t":0,"i":1}',
    });
    await knifeSwap().db.touchUser('knife_swap', 'reddit', 'alice');
    assert.match((await dm('modone', '$transfer u/alice u/alice2')) ?? '', /^Success!/);
    assert.equal(await knifeSwap().db.getCount('alice2', ['knife_swap'], 'reddit'), 2);
    assert.equal(await knifeSwap().db.getRecord('knife_swap', 'reddit', 'alice'), undefined);
  });

  it('$transfer refuses to copy a user onto themselves (which would delete their history)', async () => {
    await confirmedTrade();
    assert.match((await dm('modone', '$transfer u/alice u/Alice')) ?? '', /^Error: The old and new usernames are the same\./);
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 1);
  });

  it('answers feedback requests with a cross-subreddit overview or one subreddit', async () => {
    await confirmedTrade();
    assert.match((await dm('randomuser', 'How about u/bob?', 'feedback')) ?? '', /u\/bob has 1 confirmations across the following subreddits:\n\n\* \[1 Swaps\]/);
    assert.match((await dm('randomuser', 'u/bob on r/knife_swap', 'feedback')) ?? '', /^u\/bob has had the following 1 Swaps:/);
    assert.match((await dm('randomuser', 'hello there', 'feedback')) ?? '', /You did not specify a username to check/);
  });

  it('ignores the moderator invitation sent when a subreddit installs the app', async () => {
    // Devvit reports the invitation as a DM from the moderator who installed the app.
    world.reddit.receiveDm(
      'modone',
      '',
      'gadzooks! **you are invited to become a moderator** of [r/knife_swap: Knife Swap](https://www.reddit.com/r/knife_swap/)!',
    );
    world.clock.advance(60_000);
    assert.equal(await runInboxTick(edc()), 1);
    assert.deepEqual(world.reddit.sentMessages, []);
    assert.ok(world.reddit.inbox.every((message) => message.read));
  });

  it('only lets SwapBot admins run commands, not every moderator', async () => {
    // menuonlymod moderates r/knife_swap but is not one of its DM command admins.
    assert.equal(await canRunCommands(knifeSwap(), 'menuonlymod', 'knife_swap'), false);
    assert.equal(await canRunCommands(knifeSwap(), 'modone', 'knife_swap'), true);
    assert.equal(await canRunCommands(knifeSwap(), 'regexr', 'any_sub'), true, 'super admins');
    const config = await knifeSwap().loadCurrentConfig();
    assert.match(
      await runCommand(knifeSwap(), config, { username: 'menuonlymod' }, '$batch u/bob 1'),
      /^Error: Only SwapBot admins are authorized to use this command\. To become a SwapBot admin for r\/knife_swap, message u\/RegExr\.\n\n/,
    );
    assert.equal(await knifeSwap().db.getCount('bob', ['knife_swap'], 'reddit'), 0);
    assert.equal(await runCommand(knifeSwap(), config, { username: 'modone' }, '$batch u/bob 1'), 'Success!');
  });

  it('limits DM command admins to the subreddits assigned to them on the hub', async () => {
    assert.match((await dm('modtwo', '$batch u/alice 1 r/knife_swap')) ?? '', /^Error: Only SwapBot admins are authorized/);
    assert.match((await dm('modtwo', '$batch u/alice 1')) ?? '', /^Success!/);
    assert.equal(await edc().db.getCount('alice', ['edcexchange'], 'reddit'), 1);
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 0);

    // A subreddit's own settings can no longer make someone an admin.
    const withOldSetting = () => installation(world, 'knife_swap', { admins: 'randomuser' });
    const config = await withOldSetting().loadCurrentConfig();
    assert.match(
      await runCommand(withOldSetting(), config, { username: 'randomuser' }, '$batch u/bob 1'),
      /^Error: Only SwapBot admins are authorized/,
    );
  });

  it('refuses commands for subreddits that are not trusted', async () => {
    const scam = () => installation(world, 'scam_swap');
    await publishCurrentConfig(scam());
    const expected = /^Error: r\/scam_swap is not authorized to use this bot\. Please reach out to u\/RegExr to get started\./;
    const config = await scam().loadCurrentConfig();
    assert.match(await runCommand(scam(), config, { username: 'modone' }, '$batch u/bob 1'), expected);

    world.reddit.receiveDm('regexr', '', '$batch u/bob 2 r/scam_swap');
    world.clock.advance(60_000);
    await runInboxTick(edc());
    await runQueueTick(scam());
    assert.match(world.reddit.sentMessages.filter((m) => m.to === 'regexr').at(-1)?.text ?? '', expected);
    assert.equal(await scam().db.getCount('bob', ['scam_swap'], 'reddit'), 0);
  });

  it('leaves DMs unread until the legacy import is complete', async () => {
    await world.kv.del(keys.importComplete());
    world.reddit.receiveDm('modone', 'command', '$batch u/alice 3');
    world.clock.advance(60_000);
    assert.equal(await runInboxTick(edc()), 0);
    assert.ok(world.reddit.inbox.every((message) => !message.read));

    await markReady(edc(), 'regexr');
    assert.equal(await runInboxTick(edc()), 1);
    await runQueueTick(knifeSwap());
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 3);
  });

  it('reads several pages of a busy inbox in one poll', async () => {
    for (let i = 0; i < 230; i++) {
      world.reddit.receiveDm('randomuser', '', 'hello there');
    }
    world.reddit.receiveDm('modone', '', '$batch u/alice 2');
    world.clock.advance(60_000);
    assert.equal(await runInboxTick(edc()), 231);
    await runQueueTick(knifeSwap());
    assert.equal(await knifeSwap().db.getCount('alice', ['knife_swap'], 'reddit'), 2);
  });
});
