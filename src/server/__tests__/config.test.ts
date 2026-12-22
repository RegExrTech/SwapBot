import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  parseGlobalSettings,
  parseSubConfig,
  parseThresholdMap,
  SETTING_VALIDATORS,
} from '../core/config';
import { computeFlair } from '../core/flair';
import { resolveGetsFlairFrom, resolveGivesFlairTo } from '../core/registry';
import { pickThreshold } from '../core/thresholds';
import type { SubConfig } from '../core/types';

const META = { name: 'TestSub', displayName: 'TestSub', id: 't5_test' };

function config(values: Record<string, unknown> = {}, name = 'testsub'): SubConfig {
  return parseSubConfig(values, { ...META, name, displayName: name }, 0);
}

describe('parseThresholdMap', () => {
  it('parses the line format, ignoring comments and blank lines', () => {
    const result = parseThresholdMap('# templates\n0: abc-123\n\n10 = def-456\n25:  ghi:789 ');
    assert.deepEqual(result.value, { '0': 'abc-123', '10': 'def-456', '25': 'ghi:789' });
    assert.deepEqual(result.errors, []);
  });

  it('accepts the legacy JSON format', () => {
    assert.deepEqual(parseThresholdMap('{"5": "Trusted", "50": "Veteran"}').value, { '5': 'Trusted', '50': 'Veteran' });
  });

  it('reports bad lines', () => {
    const result = parseThresholdMap('ten: x\n5:\nnonsense');
    assert.deepEqual(result.value, {});
    assert.equal(result.errors.length, 3);
  });

  it('unescapes \\n in message thresholds', () => {
    assert.deepEqual(parseThresholdMap('25: Hi!\\n\\nClaim r/yourname.', true).value, { '25': 'Hi!\n\nClaim r/yourname.' });
  });
});

describe('parseSubConfig', () => {
  it('applies defaults', () => {
    const c = config();
    assert.equal(c.enabled, true);
    assert.equal(c.flairWord, 'Swaps');
    assert.equal(c.confirmationText, 'Added');
    assert.equal(c.confirmationDelaySeconds, 30);
    assert.deepEqual(c.getsFlairFrom, []);
  });

  it('normalizes lists', () => {
    const c = config({
      blackList: 'u/Alice, /u/BOB\ncarol',
      getsFlairFrom: '*, r/Knife_Swap, /r/EDCexchange',
      titleBlackList: 'WTB, Giveaway ',
      botAliases: 'KnifeSwapBot,u/OldBot',
    });
    assert.deepEqual(c.blackList, ['alice', 'bob', 'carol']);
    assert.deepEqual(c.getsFlairFrom, ['*', 'knife_swap', 'edcexchange']);
    assert.deepEqual(c.titleBlackList, ['wtb', 'giveaway']);
    assert.deepEqual(c.botAliases, ['knifeswapbot', 'oldbot']);
  });

  it('global settings fall back to the legacy values', () => {
    const g = parseGlobalSettings({});
    assert.equal(g.hubSubreddit, 'regexrswapbot');
    assert.deepEqual(g.superAdmins, ['regexr']);
    assert.equal(g.recentPartnerWindowSeconds, 6 * 60 * 60);
    assert.ok(g.ignoredBotUsernames.includes('c4c_bot'));
    assert.deepEqual(g.trustedSubreddits, []);
  });

  it('parses trusted subreddits (never the * wildcard)', () => {
    assert.deepEqual(parseGlobalSettings({ trustedSubreddits: 'r/Knife_Swap\n*, /r/EDCexchange' }).trustedSubreddits, [
      'knife_swap',
      'edcexchange',
    ]);
  });
});

describe('settings validators', () => {
  it('validates regexes, numbers, usernames and subreddit lists', () => {
    assert.match(SETTING_VALIDATORS.regex?.('(unclosed') ?? '', /Invalid regular expression/);
    assert.equal(SETTING_VALIDATORS.regex?.('price:\\s*\\$\\d+'), undefined);
    assert.ok(SETTING_VALIDATORS['non-negative-number']?.(-1));
    assert.equal(SETTING_VALIDATORS['non-negative-number']?.(3), undefined);
    assert.ok(SETTING_VALIDATORS['username-list']?.('ok_name, not a name!'));
    assert.ok(SETTING_VALIDATORS['subreddit-list']?.('knife_swap, *'));
    assert.equal(SETTING_VALIDATORS['subreddit-list']?.('*, knife_swap'), undefined);
  });
});

describe('flair sharing resolution (Config.get_gets_flair_from / get_gives_flair_to)', () => {
  const trusted = new Set(['a', 'b', 'c', 'd']);

  it('expands wildcards to trusted subreddits only, with exclusions', () => {
    assert.deepEqual(resolveGetsFlairFrom(config({ getsFlairFrom: '*, c' }, 'a'), trusted), ['b', 'd']);
    assert.deepEqual(resolveGetsFlairFrom(config({ getsFlairFrom: 'b, c' }, 'a'), trusted), ['b', 'c']);
    assert.deepEqual(resolveGetsFlairFrom(config({}, 'a'), trusted), []);
    assert.deepEqual(resolveGetsFlairFrom(config({ getsFlairFrom: '*' }, 'a'), new Set()), []);
    // Explicitly listed subreddits are the subreddit's own choice, trusted or not.
    assert.deepEqual(resolveGetsFlairFrom(config({ getsFlairFrom: 'zzz' }, 'a'), new Set()), ['zzz']);
  });

  it('finds the subs that count a sub', () => {
    const configs = [
      config({ getsFlairFrom: '*' }, 'b'),
      config({ getsFlairFrom: '*, a' }, 'c'),
      config({ getsFlairFrom: 'a' }, 'd'),
      config({}, 'e'),
    ];
    assert.deepEqual(resolveGivesFlairTo('a', configs, trusted), ['b', 'd']);
    // An untrusted sub only counts where it is listed explicitly...
    assert.deepEqual(resolveGivesFlairTo('a', configs, new Set(['b', 'd'])), ['d']);
    // ...and only trusted subs receive flair at all.
    assert.deepEqual(resolveGivesFlairTo('a', configs, new Set(['a', 'b'])), ['b']);
  });
});

describe('pickThreshold / computeFlair (update_single_user_flair)', () => {
  it('picks the highest threshold not above the value', () => {
    const map = { '0': 'zero', '10': 'ten', '5': 'five' };
    assert.equal(pickThreshold(map, 0), 'zero');
    assert.equal(pickThreshold(map, 7), 'five');
    assert.equal(pickThreshold(map, 99), 'ten');
    assert.equal(pickThreshold({ '3': 'x' }, 2), '');
  });

  it('builds the flair text like swap.py', () => {
    const c = config({
      flairTemplates: '0: tmpl-new\n10: tmpl-ten',
      titles: '10: Trader',
      ageTitles: '365: Veteran',
    });
    assert.deepEqual(computeFlair(c, { username: 'alice', count: 1, ageDays: 10, isModerator: false }), {
      action: 'set',
      count: 1,
      text: '1 Swap',
      templateId: 'tmpl-new',
    });
    assert.deepEqual(computeFlair(c, { username: 'alice', count: 12, ageDays: 400, isModerator: false }), {
      action: 'set',
      count: 12,
      text: '12 Swaps | Veteran Trader',
      templateId: 'tmpl-ten',
    });
  });

  it('uses a css class when there is no template, and handles mods, thresholds and the black list', () => {
    const c = config({ modFlairWord: 'Mod', modFlairTemplate: 'tmpl-mod', displayModCount: false, flairThreshold: 3, blackList: 'carol' });
    assert.deepEqual(computeFlair(c, { username: 'alice', count: 4, ageDays: 1, isModerator: false }), {
      action: 'set',
      count: 4,
      text: '4 Swaps',
      cssClass: '4',
    });
    assert.deepEqual(computeFlair(c, { username: 'mo', count: 4, ageDays: 1, isModerator: true }), {
      action: 'set',
      count: 4,
      text: 'Mod',
      templateId: 'tmpl-mod',
    });
    assert.deepEqual(computeFlair(c, { username: 'bob', count: 2, ageDays: 1, isModerator: false }), {
      action: 'below-threshold',
      count: 2,
    });
    assert.deepEqual(computeFlair(c, { username: 'carol', count: 50, ageDays: 1, isModerator: false }), {
      action: 'blacklisted',
    });
  });
});
