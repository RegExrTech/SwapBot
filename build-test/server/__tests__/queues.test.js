"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const locks_1 = require("../core/locks");
const queues_1 = require("../core/queues");
const fakes_1 = require("./fakes");
(0, node_test_1.describe)('drainQueue', () => {
    function setup() {
        const clock = new fakes_1.FakeClock();
        const kv = new fakes_1.MemoryKV(clock.now);
        const options = () => ({ maxItems: 10, deadlineMs: clock.now() + 1000, now: clock.now, log: fakes_1.silentLogger });
        return { clock, kv, options };
    }
    (0, node_test_1.it)('only takes due items, oldest first, and removes them', async () => {
        const { clock, kv, options } = setup();
        await kv.zAdd('q', { member: 'later', score: clock.now() + 5000 }, { member: 'b', score: clock.now() - 1 }, { member: 'a', score: clock.now() - 2 });
        const seen = [];
        strict_1.default.equal(await (0, queues_1.drainQueue)(kv, 'q', options(), async (m) => void seen.push(m)), 2);
        strict_1.default.deepEqual(seen, ['a', 'b']);
        strict_1.default.deepEqual((await kv.zRange('q', 0, -1, { by: 'rank' })).map((m) => m.member), ['later']);
    });
    (0, node_test_1.it)('keeps items that were re-queued while being processed', async () => {
        const { clock, kv, options } = setup();
        await kv.zAdd('q', { member: 'user', score: clock.now() });
        await (0, queues_1.drainQueue)(kv, 'q', options(), async () => {
            await kv.zAdd('q', { member: 'user', score: clock.now() + 1 });
        });
        strict_1.default.equal(await kv.zCard('q'), 1);
    });
    (0, node_test_1.it)('retries failures later and drops them after five attempts', async () => {
        const { clock, kv, options } = setup();
        await kv.zAdd('q', { member: 'bad', score: clock.now() });
        let calls = 0;
        const failing = async () => {
            calls += 1;
            throw new Error('boom');
        };
        await (0, queues_1.drainQueue)(kv, 'q', options(), failing);
        strict_1.default.equal(await kv.zCard('q'), 1);
        strict_1.default.equal(await (0, queues_1.drainQueue)(kv, 'q', options(), failing), 0, 'not due again yet');
        for (let attempt = 0; attempt < 4; attempt++) {
            clock.advance(5 * 60 * 1000 + 1);
            await (0, queues_1.drainQueue)(kv, 'q', options(), failing);
        }
        strict_1.default.equal(calls, 5);
        strict_1.default.equal(await kv.zCard('q'), 0);
    });
    (0, node_test_1.it)('at-most-once queues remove items first and never retry', async () => {
        const { clock, kv, options } = setup();
        await kv.zAdd('q', { member: 'cmd', score: clock.now() });
        let calls = 0;
        await (0, queues_1.drainQueue)(kv, 'q', { ...options(), atMostOnce: true }, async () => {
            calls += 1;
            throw new Error('boom');
        });
        clock.advance(10 * 60 * 1000);
        await (0, queues_1.drainQueue)(kv, 'q', { ...options(), atMostOnce: true }, async () => {
            calls += 1;
        });
        strict_1.default.equal(calls, 1);
    });
    (0, node_test_1.it)('supports per-queue retry policies with exponential backoff', async () => {
        const backoff = (0, queues_1.exponentialBackoff)(10 * 60 * 1000);
        strict_1.default.deepEqual([1, 2, 3, 4, 5, 6].map((attempt) => backoff(attempt) / 60_000), [1, 2, 4, 8, 10, 10]);
        const { clock, kv, options } = setup();
        await kv.zAdd('q', { member: 'bad', score: clock.now() });
        const policy = { maxAttempts: 3, retryDelayMs: backoff };
        let calls = 0;
        const failing = async () => {
            calls += 1;
            throw new Error('boom');
        };
        await (0, queues_1.drainQueue)(kv, 'q', { ...options(), ...policy }, failing);
        strict_1.default.equal(await kv.zScore('q', 'bad'), clock.now() + 60_000);
        clock.advance(60_000);
        await (0, queues_1.drainQueue)(kv, 'q', { ...options(), ...policy }, failing);
        strict_1.default.equal(await kv.zScore('q', 'bad'), clock.now() + 2 * 60_000);
        clock.advance(2 * 60_000);
        await (0, queues_1.drainQueue)(kv, 'q', { ...options(), ...policy }, failing);
        strict_1.default.equal(calls, 3);
        strict_1.default.equal(await kv.zCard('q'), 0, 'dropped after maxAttempts');
    });
});
(0, node_test_1.describe)('locks', () => {
    (0, node_test_1.it)('excludes concurrent holders and expires', async () => {
        const clock = new fakes_1.FakeClock();
        const kv = new fakes_1.MemoryKV(clock.now);
        strict_1.default.ok(await (0, locks_1.acquireLock)(kv, 'x', 1000, clock.now()));
        strict_1.default.equal(await (0, locks_1.acquireLock)(kv, 'x', 1000, clock.now()), undefined);
        strict_1.default.equal(await (0, locks_1.withLock)(kv, 'x', { ttlMs: 1000, now: clock.now }, async () => 'ran'), locks_1.LOCKED);
        clock.advance(1001);
        strict_1.default.equal(await (0, locks_1.withLock)(kv, 'x', { ttlMs: 1000, now: clock.now }, async () => 'ran'), 'ran');
        strict_1.default.ok(await (0, locks_1.acquireLock)(kv, 'x', 1000, clock.now()), 'released after withLock');
    });
    (0, node_test_1.it)('setOnce reports only the first caller', async () => {
        const clock = new fakes_1.FakeClock();
        const kv = new fakes_1.MemoryKV(clock.now);
        strict_1.default.equal(await (0, locks_1.setOnce)(kv, 'k', clock.now()), true);
        strict_1.default.equal(await (0, locks_1.setOnce)(kv, 'k', clock.now()), false);
    });
});
