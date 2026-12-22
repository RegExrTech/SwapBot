"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const admins_1 = require("../core/admins");
const announcements_1 = require("../core/announcements");
const commands_1 = require("../core/commands");
const flair_1 = require("../core/flair");
const scheduler_1 = require("../core/scheduler");
const keys_1 = require("../db/keys");
const swapDb_1 = require("../db/swapDb");
const pairing_1 = require("../discord/pairing");
const fakes_1 = require("./fakes");
const ALICE_DISCORD = '800000000000000001';
(0, node_test_1.describe)('mod menu tools', () => {
    let world;
    const hub = () => (0, fakes_1.installation)(world, 'RegExrSwapBot', { enabled: false });
    const knifeSwap = () => (0, fakes_1.installation)(world, 'knife_swap', { messageThresholds: '1: Thanks for trading!' });
    const edc = () => (0, fakes_1.installation)(world, 'edcexchange', { flairWord: 'Trades' });
    (0, node_test_1.beforeEach)(async () => {
        world = (0, fakes_1.createWorld)();
        world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
        for (const user of ['alice', 'alice2', 'bob', 'carol', 'modone']) {
            world.reddit.addUser(user);
        }
        for (const s of [hub(), knifeSwap(), edc()]) {
            await (0, scheduler_1.publishCurrentConfig)(s);
        }
        await (0, admins_1.replaceDmAdmins)(hub(), 'u/modone r/knife_swap', 'regexr');
    });
    /** A minute later: one scheduler run in every installation. */
    async function tick() {
        world.clock.advance(60_000);
        for (const s of [hub(), knifeSwap(), edc()]) {
            await (0, scheduler_1.runQueueTick)(s);
        }
    }
    (0, node_test_1.it)("removes a user's history for SwapBot admins only, leaving their partners' side", async () => {
        const s = knifeSwap();
        const config = await s.loadCurrentConfig();
        await s.db.addBatch('knife_swap', 'reddit', {
            alice: [swapDb_1.LEGACY_TRADE, { postId: 'p1', commentId: 'c1', partner: 'bob', timestamp: 1 }],
            bob: [{ postId: 'p1', commentId: 'c1', partner: 'alice', timestamp: 1 }],
        });
        strict_1.default.match(await (0, commands_1.removeUserHistory)(s, config, { username: 'bob' }, 'alice'), /^Only SwapBot admins are authorized/);
        strict_1.default.equal(await s.db.countRecord('knife_swap', 'reddit', 'alice'), 2);
        strict_1.default.equal(await (0, commands_1.removeUserHistory)(s, config, { username: 'modone' }, 'u/Alice'), "Removed all of u/alice's confirmations on r/knife_swap (2).");
        strict_1.default.equal(await s.db.getRecord('knife_swap', 'reddit', 'alice'), undefined);
        strict_1.default.equal(await s.db.countRecord('knife_swap', 'reddit', 'bob'), 1);
        strict_1.default.equal(world.reddit.flairs.get('knife_swap:alice')?.text, '0 Swaps');
        strict_1.default.deepEqual(world.reddit.modNotifications.at(-1), {
            subredditName: 'knife_swap',
            subject: '[Notification] Manual History Removal',
            body: "u/modone has removed all of u/alice's confirmations (2).",
        });
        strict_1.default.equal(await (0, commands_1.removeUserHistory)(s, config, { username: 'modone' }, 'alice'), 'u/alice has no confirmations on r/knife_swap.');
    });
    (0, node_test_1.it)('transfers a history on every subreddit for super admins only', async () => {
        const s = knifeSwap();
        const config = await s.loadCurrentConfig();
        await s.db.addBatch('knife_swap', 'reddit', { alice: [{ postId: 'p1', commentId: 'c1', partner: 'bob', timestamp: 1 }] });
        await s.db.addBatch('edcexchange', 'reddit', { alice: [swapDb_1.LEGACY_TRADE, swapDb_1.LEGACY_TRADE] });
        // Legacy data from a subreddit that hasn't installed SwapBot.
        await s.db.addBatch('oldsub', 'reddit', { alice: [swapDb_1.LEGACY_TRADE] });
        strict_1.default.equal(await (0, commands_1.transferUserEverywhere)(s, config, { username: 'modone' }, 'alice', 'alice2'), 'Only SwapBot super admins can transfer a history on every subreddit.');
        strict_1.default.equal(await (0, commands_1.transferUserEverywhere)(s, config, { username: 'regexr' }, 'u/alice', 'Alice2'), "Moved u/alice's history to u/alice2 on 3 subreddits: r/edcexchange, r/knife_swap, r/oldsub.");
        for (const [sub, count] of [['knife_swap', 1], ['edcexchange', 2], ['oldsub', 1]]) {
            strict_1.default.equal(await s.db.getRecord(sub, 'reddit', 'alice'), undefined);
            strict_1.default.equal(await s.db.countRecord(sub, 'reddit', 'alice2'), count);
        }
        // This subreddit's flair right away, the other installation's on its next run.
        strict_1.default.equal(world.reddit.flairs.get('knife_swap:alice2')?.text, '1 Swap');
        await tick();
        strict_1.default.equal(world.reddit.flairs.get('edcexchange:alice2')?.text, '2 Trades');
        strict_1.default.equal(await (0, commands_1.transferUserEverywhere)(s, config, { username: 'regexr' }, 'ghost_user', 'alice2'), 'u/ghost_user was not found in the database. Please verify the spelling and try again.');
    });
    (0, node_test_1.it)("refreshes everyone's flair a batch at a time, without wiki pages or messages", async () => {
        const users = Array.from({ length: 35 }, (_, i) => `user${i}`);
        await knifeSwap().db.addBatch('knife_swap', 'reddit', Object.fromEntries(users.map((user) => [user, [swapDb_1.LEGACY_TRADE]])));
        strict_1.default.equal(await (0, flair_1.refreshEveryonesFlair)(knifeSwap(), await knifeSwap().loadCurrentConfig()), 35);
        world.clock.advance(60_000);
        strict_1.default.equal((await (0, scheduler_1.runQueueTick)(knifeSwap())).bulkFlairRefreshes, 30);
        world.clock.advance(60_000);
        strict_1.default.equal((await (0, scheduler_1.runQueueTick)(knifeSwap())).bulkFlairRefreshes, 5);
        strict_1.default.equal(world.reddit.flairs.size, 35);
        strict_1.default.equal(world.reddit.flairs.get('knife_swap:user34')?.text, '1 Swap');
        strict_1.default.equal(await world.kv.zCard(keys_1.keys.bulkFlairQueue('knife_swap')), 0);
        // The 1-confirmation message (messageThresholds) isn't sent, and wiki pages are left alone.
        strict_1.default.equal(world.reddit.sentMessages.length, 0);
        strict_1.default.equal(world.reddit.wiki.size, 0);
    });
    (0, node_test_1.it)('messages the mod teams of the listed subreddits, even before the import finishes', async () => {
        strict_1.default.equal(await (0, announcements_1.defaultAnnouncementTargets)(hub()), 'r/edcexchange\nr/knife_swap');
        const send = (to, subject = 'SwapBot update', body = 'Hello mods!') => (0, announcements_1.queueAnnouncement)(hub(), { to, subject, body, by: 'regexr' });
        strict_1.default.equal(await send('r/knife_swap', ' '), 'Please fill in both the subject and the message.');
        strict_1.default.equal(await send('r/knife_swap\nr/knife swap!'), '"swap!" is not a valid subreddit name. Nothing was sent.');
        strict_1.default.equal(await send(''), 'Please list at least one subreddit under "To".');
        strict_1.default.equal(await send('r/not_installed'), "Nothing was sent. Not sent to r/not_installed: SwapBot isn't installed there.");
        strict_1.default.equal(await send('r/knife_swap\nr/EDCexchange, r/not_installed'), "Sending to 2 subreddits within a minute. Not sent to r/not_installed: SwapBot isn't installed there.");
        world.kv.strings.delete(keys_1.keys.importComplete());
        await tick();
        strict_1.default.deepEqual(world.reddit.modNotifications, [
            { subredditName: 'knife_swap', subject: 'SwapBot update', body: 'Hello mods!' },
            { subredditName: 'edcexchange', subject: 'SwapBot update', body: 'Hello mods!' },
        ]);
        await tick();
        strict_1.default.equal(world.reddit.modNotifications.length, 2, 'each message is sent once');
    });
    (0, node_test_1.it)('unlinks a Discord account by Reddit username or Discord user ID', async () => {
        const s = hub();
        strict_1.default.equal(await (0, pairing_1.unlinkAccounts)(s, ' ', 'regexr'), 'Please enter a Reddit username or Discord user ID.');
        strict_1.default.equal(await (0, pairing_1.unlinkAccounts)(s, 'u/alice', 'regexr'), "u/alice isn't linked to a Discord account.");
        strict_1.default.equal(await (0, pairing_1.unlinkAccounts)(s, ALICE_DISCORD, 'regexr'), `Discord user ${ALICE_DISCORD} isn't linked to a Reddit account.`);
        await s.db.addPairing('discord', ALICE_DISCORD, 'reddit', 'alice');
        await s.db.addBatch('knife_swap', 'discord', {
            [ALICE_DISCORD]: [{ postId: 'd1', commentId: 'd2', partner: '800000000000000002', timestamp: 1 }],
        });
        strict_1.default.equal(await (0, pairing_1.unlinkAccounts)(s, 'u/Alice', 'regexr'), `Unlinked u/alice from Discord user ${ALICE_DISCORD}. Roles that account already has on Discord are kept.`);
        strict_1.default.deepEqual(await s.db.getAliases('reddit', 'alice'), {});
        strict_1.default.deepEqual(await s.db.getAliases('discord', ALICE_DISCORD), {});
        // Her Discord trades no longer count on Reddit, so her flair is recalculated there.
        strict_1.default.notEqual(await world.kv.zScore(keys_1.keys.flairQueue('knife_swap'), 'alice'), undefined);
        await s.db.addPairing('discord', ALICE_DISCORD, 'reddit', 'alice');
        strict_1.default.match(await (0, pairing_1.unlinkAccounts)(s, ALICE_DISCORD, 'regexr'), /^Unlinked u\/alice from Discord user/);
        strict_1.default.deepEqual(await s.db.getAliases('reddit', 'alice'), {});
    });
});
