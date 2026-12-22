import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { describeSuperAdmins, dmAdminsText, dmAdminSubreddits, isDmAdmin, listDmAdmins, replaceDmAdmins } from '../core/admins';
import { createWorld, installation } from './fakes';

describe('DM command admins (edited as one list from the hub mod menu)', () => {
  it('shows the current admins and replaces them with the edited list', async () => {
    const world = createWorld();
    const hub = () => installation(world, 'RegExrSwapBot');

    assert.equal(await dmAdminsText(hub()), '');
    assert.equal(
      await replaceDmAdmins(hub(), 'u/ModOne r/knife_swap, r/EDCexchange\n\nmodtwo droneswap', 'regexr'),
      'Added u/modone (r/knife_swap), u/modone (r/edcexchange), u/modtwo (r/droneswap).',
    );
    assert.equal(await isDmAdmin(world.kv, 'modone', 'knife_swap'), true);
    assert.equal(await isDmAdmin(world.kv, 'modone', 'droneswap'), false);
    assert.deepEqual(await dmAdminSubreddits(world.kv, 'ModOne'), ['edcexchange', 'knife_swap']);
    assert.equal(await dmAdminsText(hub()), 'u/modone r/edcexchange r/knife_swap\nu/modtwo r/droneswap');

    // The edited text is the whole list: missing assignments are removed.
    assert.equal(
      await replaceDmAdmins(hub(), 'u/modone r/edcexchange\nu/modtwo r/droneswap r/knife_swap', 'regexr'),
      'Added u/modtwo (r/knife_swap). Removed u/modone (r/knife_swap).',
    );
    assert.deepEqual(await listDmAdmins(world.kv), [
      { user: 'modone', sub: 'edcexchange' },
      { user: 'modtwo', sub: 'droneswap' },
      { user: 'modtwo', sub: 'knife_swap' },
    ]);
    // Submitting the pre-filled text unchanged changes nothing.
    assert.equal(await replaceDmAdmins(hub(), await dmAdminsText(hub()), 'regexr'), 'No changes.');
    assert.equal(describeSuperAdmins(hub()), 'Super admins (an app setting) can run commands for every subreddit: u/regexr.');
  });

  it('rejects malformed lines without changing anything', async () => {
    const world = createWorld();
    const hub = () => installation(world, 'RegExrSwapBot');
    await replaceDmAdmins(hub(), 'u/modone r/knife_swap', 'regexr');
    assert.match(await replaceDmAdmins(hub(), 'u/modone', 'regexr'), /^No subreddit is listed after u\/modone\. Nothing was changed\./);
    assert.match(await replaceDmAdmins(hub(), 'u/modone r/*', 'regexr'), /"r\/\*" is not a valid subreddit name/);
    assert.match(await replaceDmAdmins(hub(), 'not!a!user r/knife_swap', 'regexr'), /"not!a!user" is not a valid username/);
    assert.deepEqual(await listDmAdmins(world.kv), [{ user: 'modone', sub: 'knife_swap' }]);
  });
});
