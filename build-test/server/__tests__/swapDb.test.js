"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const keys_1 = require("../db/keys");
const swapDb_1 = require("../db/swapDb");
const fakes_1 = require("./fakes");
const HOUR = 60 * 60;
(0, node_test_1.describe)('SwapDb (server.py replacement)', () => {
    let clock;
    let kv;
    let db;
    const now = () => Math.floor(clock.now() / 1000);
    (0, node_test_1.beforeEach)(() => {
        clock = new fakes_1.FakeClock();
        kv = new fakes_1.MemoryKV(clock.now);
        db = new swapDb_1.SwapDb(kv);
    });
    function record(author1, author2, postId, commentId, sub = 'knife_swap', topLevelCommentId) {
        return db.recordConfirmation({
            sub,
            platform: 'reddit',
            author1,
            author2,
            postId,
            commentId,
            ...(topLevelCommentId ? { topLevelCommentId } : {}),
            nowSeconds: now(),
            recentWindowSeconds: 6 * HOUR,
        });
    }
    (0, node_test_1.it)('records both sides of a confirmation and maintains the indexes', async () => {
        const result = await record('alice', 'bob', 'p1', 'c1');
        strict_1.default.deepEqual(result, {
            alice: { isDuplicate: false, isRecent: false },
            bob: { isDuplicate: false, isRecent: false },
        });
        strict_1.default.deepEqual(await db.getTransactions('knife_swap', 'reddit', 'alice'), [
            { partner: 'bob', postId: 'p1', commentId: 'c1', timestamp: now() },
        ]);
        strict_1.default.equal(await db.getCount('bob', ['knife_swap'], 'reddit'), 1);
        strict_1.default.deepEqual(await db.getUserSubs('reddit', 'alice'), ['knife_swap']);
        strict_1.default.deepEqual((await db.getSubUsers('knife_swap', 'reddit')).sort(), ['alice', 'bob']);
        strict_1.default.deepEqual(await db.findTransaction('knife_swap', 'p1', 'c1'), {
            author: 'alice',
            partner: 'bob',
            postId: 'p1',
            commentId: 'c1',
            timestamp: now(),
            platform: 'reddit',
        });
    });
    (0, node_test_1.it)('flags duplicates on the same post (one confirmation per partner per post)', async () => {
        await record('alice', 'bob', 'p1', 'c1');
        clock.advance(10 * 24 * HOUR * 1000);
        const result = await record('bob', 'alice', 'p1', 'c9');
        strict_1.default.equal(result.alice?.isDuplicate, true);
        strict_1.default.equal(result.bob?.isDuplicate, true);
        strict_1.default.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 1);
    });
    (0, node_test_1.it)('flags partners who confirmed together too recently on any subreddit', async () => {
        await record('alice', 'bob', 'p1', 'c1', 'knife_swap');
        clock.advance(2 * HOUR * 1000);
        const recent = await record('alice', 'bob', 'p2', 'c2', 'edcexchange');
        strict_1.default.equal(recent.alice?.isRecent, true);
        strict_1.default.equal(recent.bob?.isRecent, true);
        clock.advance(5 * HOUR * 1000);
        const later = await record('alice', 'bob', 'p3', 'c3', 'edcexchange');
        strict_1.default.equal(later.alice?.isRecent, false);
        strict_1.default.equal(await db.getCount('alice', ['knife_swap', 'edcexchange'], 'reddit'), 2);
    });
    (0, node_test_1.it)('uses the top-level comment for AutoModerator threads', async () => {
        await record('alice', 'bob', 'mega', 'c1', 'knife_swap', 'top1');
        clock.advance(7 * HOUR * 1000);
        const sameThread = await record('alice', 'bob', 'mega', 'c2', 'knife_swap', 'top1');
        strict_1.default.equal(sameThread.alice?.isDuplicate, true);
        clock.advance(7 * HOUR * 1000);
        const otherThread = await record('alice', 'bob', 'mega', 'c3', 'knife_swap', 'top2');
        strict_1.default.equal(otherThread.alice?.isDuplicate, false);
        strict_1.default.deepEqual((await db.getTransactions('knife_swap', 'reddit', 'alice')).map((tx) => tx.commentId), ['top1', 'top2']);
    });
    (0, node_test_1.it)('counts paired Discord accounts and Discord transactions (written by the Discord bot)', async () => {
        await db.addPairing('reddit', 'alice', 'discord', '1234');
        await kv.hSet(keys_1.keys.transactions('knife_swap', 'discord', '1234'), {
            'channel|msg1|5678': JSON.stringify({ t: now() - 100 * HOUR }),
        });
        await db.touchUser('knife_swap', 'discord', '1234');
        await record('alice', 'bob', 'p1', 'c1');
        strict_1.default.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 2);
        const summary = await db.getUserSummary(['knife_swap'], 'alice', 'reddit');
        strict_1.default.deepEqual(Object.keys(summary.knife_swap ?? {}).sort(), ['discord', 'reddit']);
        strict_1.default.equal((0, swapDb_1.countFromSummary)(summary), 2);
        strict_1.default.deepEqual(await db.removePairing('reddit', 'alice', 'discord', '1234'), { reddit: 'alice', discord: '1234' });
        strict_1.default.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 1);
    });
    (0, node_test_1.it)('add-batch adds legacy counts and skips duplicate transactions', async () => {
        const tx = { postId: 'p1', commentId: 'c1', partner: 'bob', timestamp: 5 };
        strict_1.default.deepEqual(await db.addBatch('knife_swap', 'reddit', { Alice: [swapDb_1.LEGACY_TRADE, swapDb_1.LEGACY_TRADE, tx] }), { alice: true });
        strict_1.default.deepEqual(await db.addBatch('knife_swap', 'reddit', { alice: [tx] }), { alice: false });
        strict_1.default.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 3);
        strict_1.default.deepEqual(await db.getRecord('knife_swap', 'reddit', 'alice'), {
            legacyCount: 2,
            transactions: [{ partner: 'bob', postId: 'p1', commentId: 'c1', timestamp: 5 }],
        });
    });
    (0, node_test_1.it)('add-batch keeps legacy trades without a post ID, even several with the same partner', async () => {
        const idless = { postId: '', commentId: '', partner: 'bob', timestamp: 0 };
        strict_1.default.deepEqual(await db.addBatch('knife_swap', 'reddit', { alice: [{ ...idless, order: 0 }, { ...idless, order: 1 }] }), { alice: true });
        strict_1.default.deepEqual(await kv.hGetAll(keys_1.keys.transactions('knife_swap', 'reddit', 'alice')), {
            '||bob': '{"t":0,"i":0}',
            '||bob|2': '{"t":0,"i":1}',
        });
        strict_1.default.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 2);
        // $remove can't look them up, so they aren't indexed.
        strict_1.default.equal(await kv.hLen(keys_1.keys.transactionIndex('knife_swap', 'reddit', '', '')), 0);
    });
    (0, node_test_1.it)('removes transactions, legacy confirmations and whole users', async () => {
        await record('alice', 'bob', 'p1', 'c1');
        await db.addBatch('knife_swap', 'reddit', { alice: [swapDb_1.LEGACY_TRADE] });
        await db.removeTransactions('knife_swap', 'reddit', 'alice', [{ postId: 'p1', commentId: 'c1', partner: 'bob' }, swapDb_1.LEGACY_TRADE, swapDb_1.LEGACY_TRADE]);
        strict_1.default.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 0);
        strict_1.default.deepEqual(await db.findTransaction('knife_swap', 'p1', 'c1'), {
            author: 'bob',
            partner: 'alice',
            postId: 'p1',
            commentId: 'c1',
            timestamp: now(),
            platform: 'reddit',
        });
        strict_1.default.equal(await db.removeUser('knife_swap', 'reddit', 'bob'), 'bob removed from knife_swap on reddit');
        strict_1.default.equal(await db.removeUser('knife_swap', 'reddit', 'bob'), 'bob not found');
        strict_1.default.deepEqual(await db.findTransaction('knife_swap', 'p1', 'c1'), {
            error: 'Unable to find transaction in database for r/knife_swap',
        });
        strict_1.default.deepEqual(await db.findTransaction('nosuchsub', 'p1', 'c1'), { error: 'r/nosuchsub was not found in the database' });
    });
    (0, node_test_1.it)('counts across long subreddit lists (wildcard flair sharing) via the user index', async () => {
        await record('alice', 'bob', 'p1', 'c1', 'knife_swap');
        clock.advance(7 * HOUR * 1000);
        await record('alice', 'bob', 'p2', 'c2', 'edcexchange');
        await db.addBatch('gamesale', 'reddit', { alice: [swapDb_1.LEGACY_TRADE, swapDb_1.LEGACY_TRADE] });
        const subs = ['a', 'knife_swap', 'b', 'edcexchange', 'c', 'gamesale', 'd'];
        strict_1.default.equal(await db.getCount('alice', subs, 'reddit'), 4);
        strict_1.default.equal(await db.getCount('alice', ['knife_swap', 'edcexchange'], 'reddit'), 2);
        strict_1.default.equal(await db.getCount('nobody', subs, 'reddit'), 0);
    });
    (0, node_test_1.it)('keeps imported legacy rows in their original order', async () => {
        await kv.hSet(keys_1.keys.transactions('knife_swap', 'reddit', 'alice'), {
            'p2||bob': JSON.stringify({ t: 0, i: 1 }),
            'p1||carol': JSON.stringify({ t: 0, i: 0 }),
            'p3|c3|dave': JSON.stringify({ t: 1700000000, i: 2 }),
        });
        strict_1.default.deepEqual((await db.getTransactions('knife_swap', 'reddit', 'alice')).map((tx) => tx.postId), ['p1', 'p2', 'p3']);
    });
});
