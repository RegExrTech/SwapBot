import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { replaceDmAdmins } from '../core/admins';
import { defaultAnnouncementTargets, queueAnnouncement } from '../core/announcements';
import { removeUserHistory, transferUserEverywhere } from '../core/commands';
import { refreshEveryonesFlair } from '../core/flair';
import { publishCurrentConfig, runQueueTick } from '../core/scheduler';
import type { Services } from '../core/services';
import { keys } from '../db/keys';
import { LEGACY_TRADE } from '../db/swapDb';
import { unlinkAccounts } from '../discord/pairing';
import { createWorld, installation } from './fakes';
import type { World } from './fakes';

const ALICE_DISCORD = '800000000000000001';

describe('mod menu tools', () => {
  let world: World;
  const hub = (): Services => installation(world, 'RegExrSwapBot', { enabled: false });
  const knifeSwap = (): Services => installation(world, 'knife_swap', { messageThresholds: '1: Thanks for trading!' });
  const edc = (): Services => installation(world, 'edcexchange', { flairWord: 'Trades' });

  beforeEach(async () => {
    world = createWorld();
    world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
    for (const user of ['alice', 'alice2', 'bob', 'carol', 'modone']) {
      world.reddit.addUser(user);
    }
    for (const s of [hub(), knifeSwap(), edc()]) {
      await publishCurrentConfig(s);
    }
    await replaceDmAdmins(hub(), 'u/modone r/knife_swap', 'regexr');
  });

  /** A minute later: one scheduler run in every installation. */
  async function tick(): Promise<void> {
    world.clock.advance(60_000);
    for (const s of [hub(), knifeSwap(), edc()]) {
      await runQueueTick(s);
    }
  }

  it("removes a user's history for SwapBot admins only, leaving their partners' side", async () => {
    const s = knifeSwap();
    const config = await s.loadCurrentConfig();
    await s.db.addBatch('knife_swap', 'reddit', {
      alice: [LEGACY_TRADE, { postId: 'p1', commentId: 'c1', partner: 'bob', timestamp: 1 }],
      bob: [{ postId: 'p1', commentId: 'c1', partner: 'alice', timestamp: 1 }],
    });

    assert.match(await removeUserHistory(s, config, { username: 'bob' }, 'alice'), /^Only SwapBot admins are authorized/);
    assert.equal(await s.db.countRecord('knife_swap', 'reddit', 'alice'), 2);

    assert.equal(
      await removeUserHistory(s, config, { username: 'modone' }, 'u/Alice'),
      "Removed all of u/alice's confirmations on r/knife_swap (2).",
    );
    assert.equal(await s.db.getRecord('knife_swap', 'reddit', 'alice'), undefined);
    assert.equal(await s.db.countRecord('knife_swap', 'reddit', 'bob'), 1);
    assert.equal(world.reddit.flairs.get('knife_swap:alice')?.text, '0 Swaps');
    assert.deepEqual(world.reddit.modNotifications.at(-1), {
      subredditName: 'knife_swap',
      subject: '[Notification] Manual History Removal',
      body: "u/modone has removed all of u/alice's confirmations (2).",
    });
    assert.equal(
      await removeUserHistory(s, config, { username: 'modone' }, 'alice'),
      'u/alice has no confirmations on r/knife_swap.',
    );
  });

  it('transfers a history on every subreddit for super admins only', async () => {
    const s = knifeSwap();
    const config = await s.loadCurrentConfig();
    await s.db.addBatch('knife_swap', 'reddit', { alice: [{ postId: 'p1', commentId: 'c1', partner: 'bob', timestamp: 1 }] });
    await s.db.addBatch('edcexchange', 'reddit', { alice: [LEGACY_TRADE, LEGACY_TRADE] });
    // Legacy data from a subreddit that hasn't installed SwapBot.
    await s.db.addBatch('oldsub', 'reddit', { alice: [LEGACY_TRADE] });

    assert.equal(
      await transferUserEverywhere(s, config, { username: 'modone' }, 'alice', 'alice2'),
      'Only SwapBot super admins can transfer a history on every subreddit.',
    );
    assert.equal(
      await transferUserEverywhere(s, config, { username: 'regexr' }, 'u/alice', 'Alice2'),
      "Moved u/alice's history to u/alice2 on 3 subreddits: r/edcexchange, r/knife_swap, r/oldsub.",
    );
    for (const [sub, count] of [['knife_swap', 1], ['edcexchange', 2], ['oldsub', 1]] as const) {
      assert.equal(await s.db.getRecord(sub, 'reddit', 'alice'), undefined);
      assert.equal(await s.db.countRecord(sub, 'reddit', 'alice2'), count);
    }
    // This subreddit's flair right away, the other installation's on its next run.
    assert.equal(world.reddit.flairs.get('knife_swap:alice2')?.text, '1 Swap');
    await tick();
    assert.equal(world.reddit.flairs.get('edcexchange:alice2')?.text, '2 Trades');

    assert.equal(
      await transferUserEverywhere(s, config, { username: 'regexr' }, 'ghost_user', 'alice2'),
      'u/ghost_user was not found in the database. Please verify the spelling and try again.',
    );
  });

  it("refreshes everyone's flair a batch at a time, without wiki pages or messages", async () => {
    const users = Array.from({ length: 35 }, (_, i) => `user${i}`);
    await knifeSwap().db.addBatch('knife_swap', 'reddit', Object.fromEntries(users.map((user) => [user, [LEGACY_TRADE]])));
    assert.equal(await refreshEveryonesFlair(knifeSwap(), await knifeSwap().loadCurrentConfig()), 35);

    world.clock.advance(60_000);
    assert.equal((await runQueueTick(knifeSwap())).bulkFlairRefreshes, 30);
    world.clock.advance(60_000);
    assert.equal((await runQueueTick(knifeSwap())).bulkFlairRefreshes, 5);
    assert.equal(world.reddit.flairs.size, 35);
    assert.equal(world.reddit.flairs.get('knife_swap:user34')?.text, '1 Swap');
    assert.equal(await world.kv.zCard(keys.bulkFlairQueue('knife_swap')), 0);
    // The 1-confirmation message (messageThresholds) isn't sent, and wiki pages are left alone.
    assert.equal(world.reddit.sentMessages.length, 0);
    assert.equal(world.reddit.wiki.size, 0);
  });

  it('messages the mod teams of the listed subreddits, even before the import finishes', async () => {
    assert.equal(await defaultAnnouncementTargets(hub()), 'r/edcexchange\nr/knife_swap');
    const send = (to: string, subject = 'SwapBot update', body = 'Hello mods!') =>
      queueAnnouncement(hub(), { to, subject, body, by: 'regexr' });

    assert.equal(await send('r/knife_swap', ' '), 'Please fill in both the subject and the message.');
    assert.equal(await send('r/knife_swap\nr/knife swap!'), '"swap!" is not a valid subreddit name. Nothing was sent.');
    assert.equal(await send(''), 'Please list at least one subreddit under "To".');
    assert.equal(await send('r/not_installed'), "Nothing was sent. Not sent to r/not_installed: SwapBot isn't installed there.");
    assert.equal(
      await send('r/knife_swap\nr/EDCexchange, r/not_installed'),
      "Sending to 2 subreddits within a minute. Not sent to r/not_installed: SwapBot isn't installed there.",
    );

    world.kv.strings.delete(keys.importComplete());
    await tick();
    assert.deepEqual(world.reddit.modNotifications, [
      { subredditName: 'knife_swap', subject: 'SwapBot update', body: 'Hello mods!' },
      { subredditName: 'edcexchange', subject: 'SwapBot update', body: 'Hello mods!' },
    ]);
    await tick();
    assert.equal(world.reddit.modNotifications.length, 2, 'each message is sent once');
  });

  it('unlinks a Discord account by Reddit username or Discord user ID', async () => {
    const s = hub();
    assert.equal(await unlinkAccounts(s, ' ', 'regexr'), 'Please enter a Reddit username or Discord user ID.');
    assert.equal(await unlinkAccounts(s, 'u/alice', 'regexr'), "u/alice isn't linked to a Discord account.");
    assert.equal(
      await unlinkAccounts(s, ALICE_DISCORD, 'regexr'),
      `Discord user ${ALICE_DISCORD} isn't linked to a Reddit account.`,
    );

    await s.db.addPairing('discord', ALICE_DISCORD, 'reddit', 'alice');
    await s.db.addBatch('knife_swap', 'discord', {
      [ALICE_DISCORD]: [{ postId: 'd1', commentId: 'd2', partner: '800000000000000002', timestamp: 1 }],
    });
    assert.equal(
      await unlinkAccounts(s, 'u/Alice', 'regexr'),
      `Unlinked u/alice from Discord user ${ALICE_DISCORD}. Roles that account already has on Discord are kept.`,
    );
    assert.deepEqual(await s.db.getAliases('reddit', 'alice'), {});
    assert.deepEqual(await s.db.getAliases('discord', ALICE_DISCORD), {});
    // Her Discord trades no longer count on Reddit, so her flair is recalculated there.
    assert.notEqual(await world.kv.zScore(keys.flairQueue('knife_swap'), 'alice'), undefined);

    await s.db.addPairing('discord', ALICE_DISCORD, 'reddit', 'alice');
    assert.match(await unlinkAccounts(s, ALICE_DISCORD, 'regexr'), /^Unlinked u\/alice from Discord user/);
    assert.deepEqual(await s.db.getAliases('reddit', 'alice'), {});
  });
});
