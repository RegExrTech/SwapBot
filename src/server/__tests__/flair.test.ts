import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { flairTemplateIdsInSetting } from '../core/config';
import { applyFlair, checkFlairApplied, unknownFlairTemplates } from '../core/flair';
import type { FlairDecision } from '../core/flair';
import type { SettingsValues } from '../core/config';
import type { Services } from '../core/services';
import { createWorld, installation } from './fakes';
import type { World } from './fakes';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('setting flair', () => {
  let world: World;
  const knifeSwap = (settings: SettingsValues = {}): Services => installation(world, 'knife_swap', settings);

  beforeEach(() => {
    world = createWorld();
    world.globalSettings = { trustedSubreddits: 'knife_swap' };
    world.reddit.addUser('alice');
    world.reddit.userFlairTemplates.set('knife_swap', ['tmpl-real']);
  });

  async function flair(settings: SettingsValues = {}): Promise<FlairDecision> {
    const s = knifeSwap(settings);
    return applyFlair(s, await s.loadCurrentConfig(), 'alice', { updateWikiAndNotify: false });
  }

  it('uses a template the subreddit has', async () => {
    const decision = await flair({ flairTemplates: '0: tmpl-real' });
    assert.deepEqual(decision, { action: 'set', count: 0, text: '0 Swaps', templateId: 'tmpl-real' });
    assert.equal(world.reddit.flairs.get('knife_swap:alice')?.flairTemplateId, 'tmpl-real');
    assert.equal(world.reddit.modNotifications.length, 0);
  });

  it("sets plain text flair instead of a template the subreddit lacks, and tells the mods once a day", async () => {
    // Reddit would quietly ignore the template, so the flair would never change.
    const decision = await flair({ flairTemplates: '0: tmpl-typo' });
    assert.ok(decision.action === 'set' && decision.note && !decision.error);
    assert.deepEqual(world.reddit.flairs.get('knife_swap:alice'), {
      subredditName: 'knife_swap',
      username: 'alice',
      text: '0 Swaps',
      cssClass: '0',
    });
    assert.equal(world.reddit.modNotifications.length, 1);
    assert.equal(world.reddit.modNotifications[0]?.subject, 'SwapBot: a problem updating flair on r/knife_swap');
    assert.match(world.reddit.modNotifications[0]?.body ?? '', /Flair template tmpl-typo in SwapBot's settings isn't one of r\/knife_swap's user flair templates/);

    await flair({ flairTemplates: '0: tmpl-typo' });
    assert.equal(world.reddit.modNotifications.length, 1, 'at most one message a day');
    world.clock.advance(DAY_MS + 1000);
    await flair({ flairTemplates: '0: tmpl-typo' });
    assert.equal(world.reddit.modNotifications.length, 2);
  });

  it('reports flair Reddit refuses instead of claiming it was set', async () => {
    world.reddit.flairError = 'USER_REQUIRED';
    const decision = await flair();
    assert.ok(decision.action === 'set');
    assert.equal(decision.error, 'USER_REQUIRED');
    assert.equal(world.reddit.flairs.size, 0);
    assert.match(world.reddit.modNotifications[0]?.body ?? '', /SwapBot couldn't set u\/alice's flair to "0 Swaps"\. Reddit said: USER_REQUIRED/);
  });

  it("keeps using the template when Reddit can't list the templates", async () => {
    world.reddit.getUserFlairTemplateIds = async () => {
      throw new Error('Reddit is down');
    };
    await flair({ flairTemplates: '0: tmpl-real' });
    assert.equal(world.reddit.flairs.get('knife_swap:alice')?.flairTemplateId, 'tmpl-real');
    assert.equal(world.reddit.modNotifications.length, 0);
  });

  it('notices flair updates Reddit accepts but never applies (refresh a user\'s flair)', async () => {
    const s = knifeSwap();
    const config = await s.loadCurrentConfig();
    world.reddit.ignoreFlairUpdates = true;
    await applyFlair(s, config, 'alice', { updateWikiAndNotify: false });
    assert.match(
      (await checkFlairApplied(s, config, 'alice', '0 Swaps')) ?? '',
      /^Reddit accepted SwapBot's update of u\/alice's flair to "0 Swaps" but didn't apply it \(the flair is empty\)/,
    );
    assert.equal(world.reddit.modNotifications.length, 1);

    world.reddit.ignoreFlairUpdates = false;
    await applyFlair(s, config, 'alice', { updateWikiAndNotify: false });
    assert.equal(await checkFlairApplied(s, config, 'alice', '0 Swaps'), undefined);
  });

  it('checks template IDs when the settings are saved', async () => {
    const s = knifeSwap();
    assert.deepEqual(flairTemplateIdsInSetting('flair-templates', '0: tmpl-real\n10: tmpl-typo'), ['tmpl-real', 'tmpl-typo']);
    assert.deepEqual(flairTemplateIdsInSetting('flair-template', ' tmpl-mod '), ['tmpl-mod']);
    assert.deepEqual(flairTemplateIdsInSetting('flair-template', ''), []);
    assert.equal(
      await unknownFlairTemplates(s, ['tmpl-real', 'tmpl-typo']),
      "tmpl-typo isn't one of this subreddit's user flair templates. Copy each template's ID from Mod Tools > User flair.",
    );
    assert.equal(await unknownFlairTemplates(s, ['tmpl-real']), undefined);

    // A template made a moment ago is accepted, and flair can use it right away.
    world.reddit.userFlairTemplates.set('knife_swap', ['tmpl-real', 'tmpl-new']);
    assert.equal(await unknownFlairTemplates(s, ['tmpl-new']), undefined);
    await flair({ flairTemplates: '0: tmpl-new' });
    assert.equal(world.reddit.flairs.get('knife_swap:alice')?.flairTemplateId, 'tmpl-new');
  });
});
