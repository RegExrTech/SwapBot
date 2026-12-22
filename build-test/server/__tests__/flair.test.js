"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const config_1 = require("../core/config");
const flair_1 = require("../core/flair");
const fakes_1 = require("./fakes");
const DAY_MS = 24 * 60 * 60 * 1000;
(0, node_test_1.describe)('setting flair', () => {
    let world;
    const knifeSwap = (settings = {}) => (0, fakes_1.installation)(world, 'knife_swap', settings);
    (0, node_test_1.beforeEach)(() => {
        world = (0, fakes_1.createWorld)();
        world.globalSettings = { trustedSubreddits: 'knife_swap' };
        world.reddit.addUser('alice');
        world.reddit.userFlairTemplates.set('knife_swap', ['tmpl-real']);
    });
    async function flair(settings = {}) {
        const s = knifeSwap(settings);
        return (0, flair_1.applyFlair)(s, await s.loadCurrentConfig(), 'alice', { updateWikiAndNotify: false });
    }
    (0, node_test_1.it)('uses a template the subreddit has', async () => {
        const decision = await flair({ flairTemplates: '0: tmpl-real' });
        strict_1.default.deepEqual(decision, { action: 'set', count: 0, text: '0 Swaps', templateId: 'tmpl-real' });
        strict_1.default.equal(world.reddit.flairs.get('knife_swap:alice')?.flairTemplateId, 'tmpl-real');
        strict_1.default.equal(world.reddit.modNotifications.length, 0);
    });
    (0, node_test_1.it)("sets plain text flair instead of a template the subreddit lacks, and tells the mods once a day", async () => {
        // Reddit would quietly ignore the template, so the flair would never change.
        const decision = await flair({ flairTemplates: '0: tmpl-typo' });
        strict_1.default.ok(decision.action === 'set' && decision.note && !decision.error);
        strict_1.default.deepEqual(world.reddit.flairs.get('knife_swap:alice'), {
            subredditName: 'knife_swap',
            username: 'alice',
            text: '0 Swaps',
            cssClass: '0',
        });
        strict_1.default.equal(world.reddit.modNotifications.length, 1);
        strict_1.default.equal(world.reddit.modNotifications[0]?.subject, 'SwapBot: a problem updating flair on r/knife_swap');
        strict_1.default.match(world.reddit.modNotifications[0]?.body ?? '', /Flair template tmpl-typo in SwapBot's settings isn't one of r\/knife_swap's user flair templates/);
        await flair({ flairTemplates: '0: tmpl-typo' });
        strict_1.default.equal(world.reddit.modNotifications.length, 1, 'at most one message a day');
        world.clock.advance(DAY_MS + 1000);
        await flair({ flairTemplates: '0: tmpl-typo' });
        strict_1.default.equal(world.reddit.modNotifications.length, 2);
    });
    (0, node_test_1.it)('reports flair Reddit refuses instead of claiming it was set', async () => {
        world.reddit.flairError = 'USER_REQUIRED';
        const decision = await flair();
        strict_1.default.ok(decision.action === 'set');
        strict_1.default.equal(decision.error, 'USER_REQUIRED');
        strict_1.default.equal(world.reddit.flairs.size, 0);
        strict_1.default.match(world.reddit.modNotifications[0]?.body ?? '', /SwapBot couldn't set u\/alice's flair to "0 Swaps"\. Reddit said: USER_REQUIRED/);
    });
    (0, node_test_1.it)("keeps using the template when Reddit can't list the templates", async () => {
        world.reddit.getUserFlairTemplateIds = async () => {
            throw new Error('Reddit is down');
        };
        await flair({ flairTemplates: '0: tmpl-real' });
        strict_1.default.equal(world.reddit.flairs.get('knife_swap:alice')?.flairTemplateId, 'tmpl-real');
        strict_1.default.equal(world.reddit.modNotifications.length, 0);
    });
    (0, node_test_1.it)('notices flair updates Reddit accepts but never applies (refresh a user\'s flair)', async () => {
        const s = knifeSwap();
        const config = await s.loadCurrentConfig();
        world.reddit.ignoreFlairUpdates = true;
        await (0, flair_1.applyFlair)(s, config, 'alice', { updateWikiAndNotify: false });
        strict_1.default.match((await (0, flair_1.checkFlairApplied)(s, config, 'alice', '0 Swaps')) ?? '', /^Reddit accepted SwapBot's update of u\/alice's flair to "0 Swaps" but didn't apply it \(the flair is empty\)/);
        strict_1.default.equal(world.reddit.modNotifications.length, 1);
        world.reddit.ignoreFlairUpdates = false;
        await (0, flair_1.applyFlair)(s, config, 'alice', { updateWikiAndNotify: false });
        strict_1.default.equal(await (0, flair_1.checkFlairApplied)(s, config, 'alice', '0 Swaps'), undefined);
    });
    (0, node_test_1.it)('checks template IDs when the settings are saved', async () => {
        const s = knifeSwap();
        strict_1.default.deepEqual((0, config_1.flairTemplateIdsInSetting)('flair-templates', '0: tmpl-real\n10: tmpl-typo'), ['tmpl-real', 'tmpl-typo']);
        strict_1.default.deepEqual((0, config_1.flairTemplateIdsInSetting)('flair-template', ' tmpl-mod '), ['tmpl-mod']);
        strict_1.default.deepEqual((0, config_1.flairTemplateIdsInSetting)('flair-template', ''), []);
        strict_1.default.equal(await (0, flair_1.unknownFlairTemplates)(s, ['tmpl-real', 'tmpl-typo']), "tmpl-typo isn't one of this subreddit's user flair templates. Copy each template's ID from Mod Tools > User flair.");
        strict_1.default.equal(await (0, flair_1.unknownFlairTemplates)(s, ['tmpl-real']), undefined);
        // A template made a moment ago is accepted, and flair can use it right away.
        world.reddit.userFlairTemplates.set('knife_swap', ['tmpl-real', 'tmpl-new']);
        strict_1.default.equal(await (0, flair_1.unknownFlairTemplates)(s, ['tmpl-new']), undefined);
        await flair({ flairTemplates: '0: tmpl-new' });
        strict_1.default.equal(world.reddit.flairs.get('knife_swap:alice')?.flairTemplateId, 'tmpl-new');
    });
});
