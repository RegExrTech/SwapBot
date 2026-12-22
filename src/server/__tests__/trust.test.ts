import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { describeTrustedSubreddits, replaceTrustedSubreddits, trustedSubredditsText } from '../core/trust';
import { createWorld, installation } from './fakes';

describe('trusted subreddits (edited as one list from the hub mod menu)', () => {
  it('shows the current list and replaces it with the edited one', async () => {
    const world = createWorld();
    const hub = () => installation(world, 'RegExrSwapBot');

    assert.equal(await trustedSubredditsText(hub()), '');
    assert.equal(await hub().registry.isTrusted('knife_swap'), false);
    assert.equal(await replaceTrustedSubreddits(hub(), 'r/Knife_Swap\nedcexchange, r/EDCexchange\n', 'modone'), 'Added r/edcexchange, r/knife_swap.');
    assert.equal(await hub().registry.isTrusted('knife_swap'), true);
    assert.equal(await trustedSubredditsText(hub()), 'edcexchange\nknife_swap');

    // The edited text is the whole list: missing entries are removed.
    assert.equal(await replaceTrustedSubreddits(hub(), 'knife_swap\ndroneswap', 'modone'), 'Added r/droneswap. Removed r/edcexchange.');
    assert.equal(await hub().registry.isTrusted('edcexchange'), false);
    assert.equal(await replaceTrustedSubreddits(hub(), 'droneswap\nknife_swap', 'modone'), 'No changes.');

    assert.match(await replaceTrustedSubreddits(hub(), 'knife_swap\nnot a sub!\n*', 'modone'), /^Not valid subreddit names: not a sub!, \*\. Nothing was changed\./);
    assert.equal(await trustedSubredditsText(hub()), 'droneswap\nknife_swap');

    // An empty list clears it (the hub itself stays trusted).
    assert.equal(await replaceTrustedSubreddits(hub(), '', 'modone'), 'Removed r/droneswap, r/knife_swap.');
    assert.equal(await hub().registry.isTrusted('regexrswapbot'), true);
  });

  it('explains what the list does not cover', async () => {
    const world = createWorld();
    world.globalSettings = { trustedSubreddits: 'test_sub' };
    const hub = () => installation(world, 'RegExrSwapBot');
    assert.equal(
      await describeTrustedSubreddits(hub()),
      'r/regexrswapbot is always trusted. Also trusted through the trustedSubreddits app setting (only the developer can change it): r/test_sub.',
    );
    assert.equal(await hub().registry.isTrusted('test_sub'), true);
  });
});
