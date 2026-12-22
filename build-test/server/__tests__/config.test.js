"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const config_1 = require("../core/config");
const flair_1 = require("../core/flair");
const registry_1 = require("../core/registry");
const thresholds_1 = require("../core/thresholds");
const META = { name: 'TestSub', displayName: 'TestSub', id: 't5_test' };
function config(values = {}, name = 'testsub') {
    return (0, config_1.parseSubConfig)(values, { ...META, name, displayName: name }, 0);
}
(0, node_test_1.describe)('parseThresholdMap', () => {
    (0, node_test_1.it)('parses the line format, ignoring comments and blank lines', () => {
        const result = (0, config_1.parseThresholdMap)('# templates\n0: abc-123\n\n10 = def-456\n25:  ghi:789 ');
        strict_1.default.deepEqual(result.value, { '0': 'abc-123', '10': 'def-456', '25': 'ghi:789' });
        strict_1.default.deepEqual(result.errors, []);
    });
    (0, node_test_1.it)('accepts the legacy JSON format', () => {
        strict_1.default.deepEqual((0, config_1.parseThresholdMap)('{"5": "Trusted", "50": "Veteran"}').value, { '5': 'Trusted', '50': 'Veteran' });
    });
    (0, node_test_1.it)('reports bad lines', () => {
        const result = (0, config_1.parseThresholdMap)('ten: x\n5:\nnonsense');
        strict_1.default.deepEqual(result.value, {});
        strict_1.default.equal(result.errors.length, 3);
    });
    (0, node_test_1.it)('unescapes \\n in message thresholds', () => {
        strict_1.default.deepEqual((0, config_1.parseThresholdMap)('25: Hi!\\n\\nClaim r/yourname.', true).value, { '25': 'Hi!\n\nClaim r/yourname.' });
    });
});
(0, node_test_1.describe)('parseSubConfig', () => {
    (0, node_test_1.it)('applies defaults', () => {
        const c = config();
        strict_1.default.equal(c.enabled, true);
        strict_1.default.equal(c.flairWord, 'Swaps');
        strict_1.default.equal(c.confirmationText, 'Added');
        strict_1.default.equal(c.confirmationDelaySeconds, 30);
        strict_1.default.deepEqual(c.getsFlairFrom, []);
    });
    (0, node_test_1.it)('normalizes lists', () => {
        const c = config({
            blackList: 'u/Alice, /u/BOB\ncarol',
            getsFlairFrom: '*, r/Knife_Swap, /r/EDCexchange',
            titleBlackList: 'WTB, Giveaway ',
            botAliases: 'KnifeSwapBot,u/OldBot',
        });
        strict_1.default.deepEqual(c.blackList, ['alice', 'bob', 'carol']);
        strict_1.default.deepEqual(c.getsFlairFrom, ['*', 'knife_swap', 'edcexchange']);
        strict_1.default.deepEqual(c.titleBlackList, ['wtb', 'giveaway']);
        strict_1.default.deepEqual(c.botAliases, ['knifeswapbot', 'oldbot']);
    });
    (0, node_test_1.it)('global settings fall back to the legacy values', () => {
        const g = (0, config_1.parseGlobalSettings)({});
        strict_1.default.equal(g.hubSubreddit, 'regexrswapbot');
        strict_1.default.deepEqual(g.superAdmins, ['regexr']);
        strict_1.default.equal(g.recentPartnerWindowSeconds, 6 * 60 * 60);
        strict_1.default.ok(g.ignoredBotUsernames.includes('c4c_bot'));
        strict_1.default.deepEqual(g.trustedSubreddits, []);
    });
    (0, node_test_1.it)('parses trusted subreddits (never the * wildcard)', () => {
        strict_1.default.deepEqual((0, config_1.parseGlobalSettings)({ trustedSubreddits: 'r/Knife_Swap\n*, /r/EDCexchange' }).trustedSubreddits, [
            'knife_swap',
            'edcexchange',
        ]);
    });
});
(0, node_test_1.describe)('settings validators', () => {
    (0, node_test_1.it)('validates regexes, numbers, usernames and subreddit lists', () => {
        strict_1.default.match(config_1.SETTING_VALIDATORS.regex?.('(unclosed') ?? '', /Invalid regular expression/);
        strict_1.default.equal(config_1.SETTING_VALIDATORS.regex?.('price:\\s*\\$\\d+'), undefined);
        strict_1.default.ok(config_1.SETTING_VALIDATORS['non-negative-number']?.(-1));
        strict_1.default.equal(config_1.SETTING_VALIDATORS['non-negative-number']?.(3), undefined);
        strict_1.default.ok(config_1.SETTING_VALIDATORS['username-list']?.('ok_name, not a name!'));
        strict_1.default.ok(config_1.SETTING_VALIDATORS['subreddit-list']?.('knife_swap, *'));
        strict_1.default.equal(config_1.SETTING_VALIDATORS['subreddit-list']?.('*, knife_swap'), undefined);
    });
});
(0, node_test_1.describe)('flair sharing resolution (Config.get_gets_flair_from / get_gives_flair_to)', () => {
    const trusted = new Set(['a', 'b', 'c', 'd']);
    (0, node_test_1.it)('expands wildcards to trusted subreddits only, with exclusions', () => {
        strict_1.default.deepEqual((0, registry_1.resolveGetsFlairFrom)(config({ getsFlairFrom: '*, c' }, 'a'), trusted), ['b', 'd']);
        strict_1.default.deepEqual((0, registry_1.resolveGetsFlairFrom)(config({ getsFlairFrom: 'b, c' }, 'a'), trusted), ['b', 'c']);
        strict_1.default.deepEqual((0, registry_1.resolveGetsFlairFrom)(config({}, 'a'), trusted), []);
        strict_1.default.deepEqual((0, registry_1.resolveGetsFlairFrom)(config({ getsFlairFrom: '*' }, 'a'), new Set()), []);
        // Explicitly listed subreddits are the subreddit's own choice, trusted or not.
        strict_1.default.deepEqual((0, registry_1.resolveGetsFlairFrom)(config({ getsFlairFrom: 'zzz' }, 'a'), new Set()), ['zzz']);
    });
    (0, node_test_1.it)('finds the subs that count a sub', () => {
        const configs = [
            config({ getsFlairFrom: '*' }, 'b'),
            config({ getsFlairFrom: '*, a' }, 'c'),
            config({ getsFlairFrom: 'a' }, 'd'),
            config({}, 'e'),
        ];
        strict_1.default.deepEqual((0, registry_1.resolveGivesFlairTo)('a', configs, trusted), ['b', 'd']);
        // An untrusted sub only counts where it is listed explicitly...
        strict_1.default.deepEqual((0, registry_1.resolveGivesFlairTo)('a', configs, new Set(['b', 'd'])), ['d']);
        // ...and only trusted subs receive flair at all.
        strict_1.default.deepEqual((0, registry_1.resolveGivesFlairTo)('a', configs, new Set(['a', 'b'])), ['b']);
    });
});
(0, node_test_1.describe)('pickThreshold / computeFlair (update_single_user_flair)', () => {
    (0, node_test_1.it)('picks the highest threshold not above the value', () => {
        const map = { '0': 'zero', '10': 'ten', '5': 'five' };
        strict_1.default.equal((0, thresholds_1.pickThreshold)(map, 0), 'zero');
        strict_1.default.equal((0, thresholds_1.pickThreshold)(map, 7), 'five');
        strict_1.default.equal((0, thresholds_1.pickThreshold)(map, 99), 'ten');
        strict_1.default.equal((0, thresholds_1.pickThreshold)({ '3': 'x' }, 2), '');
    });
    (0, node_test_1.it)('builds the flair text like swap.py', () => {
        const c = config({
            flairTemplates: '0: tmpl-new\n10: tmpl-ten',
            titles: '10: Trader',
            ageTitles: '365: Veteran',
        });
        strict_1.default.deepEqual((0, flair_1.computeFlair)(c, { username: 'alice', count: 1, ageDays: 10, isModerator: false }), {
            action: 'set',
            count: 1,
            text: '1 Swap',
            templateId: 'tmpl-new',
        });
        strict_1.default.deepEqual((0, flair_1.computeFlair)(c, { username: 'alice', count: 12, ageDays: 400, isModerator: false }), {
            action: 'set',
            count: 12,
            text: '12 Swaps | Veteran Trader',
            templateId: 'tmpl-ten',
        });
    });
    (0, node_test_1.it)('uses a css class when there is no template, and handles mods, thresholds and the black list', () => {
        const c = config({ modFlairWord: 'Mod', modFlairTemplate: 'tmpl-mod', displayModCount: false, flairThreshold: 3, blackList: 'carol' });
        strict_1.default.deepEqual((0, flair_1.computeFlair)(c, { username: 'alice', count: 4, ageDays: 1, isModerator: false }), {
            action: 'set',
            count: 4,
            text: '4 Swaps',
            cssClass: '4',
        });
        strict_1.default.deepEqual((0, flair_1.computeFlair)(c, { username: 'mo', count: 4, ageDays: 1, isModerator: true }), {
            action: 'set',
            count: 4,
            text: 'Mod',
            templateId: 'tmpl-mod',
        });
        strict_1.default.deepEqual((0, flair_1.computeFlair)(c, { username: 'bob', count: 2, ageDays: 1, isModerator: false }), {
            action: 'below-threshold',
            count: 2,
        });
        strict_1.default.deepEqual((0, flair_1.computeFlair)(c, { username: 'carol', count: 50, ageDays: 1, isModerator: false }), {
            action: 'blacklisted',
        });
    });
});
