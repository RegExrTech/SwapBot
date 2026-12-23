import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { notifySuperAdminsOfInstall } from '../core/installs';
import { createWorld, installation } from './fakes';
import type { World } from './fakes';

describe('new installations', () => {
  let world: World;

  beforeEach(() => {
    world = createWorld();
    world.globalSettings = { superAdmins: 'regexr, otheradmin', trustedSubreddits: 'knife_swap' };
  });

  it('tell every super admin who installed SwapBot and whether the subreddit is trusted', async () => {
    await notifySuperAdminsOfInstall(installation(world, 'NewTradingSub'), 'somemod');
    assert.deepEqual(
      world.reddit.sentMessages.map((message) => message.to),
      ['regexr', 'otheradmin'],
    );
    const [message] = world.reddit.sentMessages;
    assert.equal(message?.subject, 'SwapBot was installed on r/NewTradingSub');
    assert.match(message?.text ?? '', /^u\/somemod installed SwapBot on r\/NewTradingSub\.\n\nr\/NewTradingSub isn't on the trusted list yet/);
    assert.match(message?.text ?? '', /add it with "SwapBot: trusted subreddits" on r\/regexrswapbot\.$/);

    await notifySuperAdminsOfInstall(installation(world, 'knife_swap'), undefined);
    assert.equal(
      world.reddit.sentMessages.at(-1)?.text,
      'A moderator installed SwapBot on r/knife_swap.\n\nr/knife_swap is on the trusted list, so SwapBot is ready to use there.',
    );
  });

  it('are announced once even if Devvit delivers the trigger twice', async () => {
    await notifySuperAdminsOfInstall(installation(world, 'knife_swap'), 'somemod');
    await notifySuperAdminsOfInstall(installation(world, 'knife_swap'), 'somemod');
    assert.equal(world.reddit.sentMessages.length, 2, 'one message per super admin');
    // Installing again later is announced again.
    world.clock.advance(2 * 60 * 60 * 1000);
    await notifySuperAdminsOfInstall(installation(world, 'knife_swap'), 'somemod');
    assert.equal(world.reddit.sentMessages.length, 4);
  });
});
