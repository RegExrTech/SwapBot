import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { acquireLock, setOnce, withLock, LOCKED } from '../core/locks';
import { drainQueue, exponentialBackoff } from '../core/queues';
import { FakeClock, MemoryKV, silentLogger } from './fakes';

describe('drainQueue', () => {
  function setup() {
    const clock = new FakeClock();
    const kv = new MemoryKV(clock.now);
    const options = () => ({ maxItems: 10, deadlineMs: clock.now() + 1000, now: clock.now, log: silentLogger });
    return { clock, kv, options };
  }

  it('only takes due items, oldest first, and removes them', async () => {
    const { clock, kv, options } = setup();
    await kv.zAdd('q', { member: 'later', score: clock.now() + 5000 }, { member: 'b', score: clock.now() - 1 }, { member: 'a', score: clock.now() - 2 });
    const seen: string[] = [];
    assert.equal(await drainQueue(kv, 'q', options(), async (m) => void seen.push(m)), 2);
    assert.deepEqual(seen, ['a', 'b']);
    assert.deepEqual((await kv.zRange('q', 0, -1, { by: 'rank' })).map((m) => m.member), ['later']);
  });

  it('keeps items that were re-queued while being processed', async () => {
    const { clock, kv, options } = setup();
    await kv.zAdd('q', { member: 'user', score: clock.now() });
    await drainQueue(kv, 'q', options(), async () => {
      await kv.zAdd('q', { member: 'user', score: clock.now() + 1 });
    });
    assert.equal(await kv.zCard('q'), 1);
  });

  it('retries failures later and drops them after five attempts', async () => {
    const { clock, kv, options } = setup();
    await kv.zAdd('q', { member: 'bad', score: clock.now() });
    let calls = 0;
    const failing = async () => {
      calls += 1;
      throw new Error('boom');
    };
    await drainQueue(kv, 'q', options(), failing);
    assert.equal(await kv.zCard('q'), 1);
    assert.equal(await drainQueue(kv, 'q', options(), failing), 0, 'not due again yet');
    for (let attempt = 0; attempt < 4; attempt++) {
      clock.advance(5 * 60 * 1000 + 1);
      await drainQueue(kv, 'q', options(), failing);
    }
    assert.equal(calls, 5);
    assert.equal(await kv.zCard('q'), 0);
  });

  it('at-most-once queues remove items first and never retry', async () => {
    const { clock, kv, options } = setup();
    await kv.zAdd('q', { member: 'cmd', score: clock.now() });
    let calls = 0;
    await drainQueue(kv, 'q', { ...options(), atMostOnce: true }, async () => {
      calls += 1;
      throw new Error('boom');
    });
    clock.advance(10 * 60 * 1000);
    await drainQueue(kv, 'q', { ...options(), atMostOnce: true }, async () => {
      calls += 1;
    });
    assert.equal(calls, 1);
  });

  it('supports per-queue retry policies with exponential backoff', async () => {
    const backoff = exponentialBackoff(10 * 60 * 1000);
    assert.deepEqual([1, 2, 3, 4, 5, 6].map((attempt) => backoff(attempt) / 60_000), [1, 2, 4, 8, 10, 10]);

    const { clock, kv, options } = setup();
    await kv.zAdd('q', { member: 'bad', score: clock.now() });
    const policy = { maxAttempts: 3, retryDelayMs: backoff };
    let calls = 0;
    const failing = async () => {
      calls += 1;
      throw new Error('boom');
    };
    await drainQueue(kv, 'q', { ...options(), ...policy }, failing);
    assert.equal(await kv.zScore('q', 'bad'), clock.now() + 60_000);
    clock.advance(60_000);
    await drainQueue(kv, 'q', { ...options(), ...policy }, failing);
    assert.equal(await kv.zScore('q', 'bad'), clock.now() + 2 * 60_000);
    clock.advance(2 * 60_000);
    await drainQueue(kv, 'q', { ...options(), ...policy }, failing);
    assert.equal(calls, 3);
    assert.equal(await kv.zCard('q'), 0, 'dropped after maxAttempts');
  });
});

describe('locks', () => {
  it('excludes concurrent holders and expires', async () => {
    const clock = new FakeClock();
    const kv = new MemoryKV(clock.now);
    assert.ok(await acquireLock(kv, 'x', 1000, clock.now()));
    assert.equal(await acquireLock(kv, 'x', 1000, clock.now()), undefined);
    assert.equal(await withLock(kv, 'x', { ttlMs: 1000, now: clock.now }, async () => 'ran'), LOCKED);
    clock.advance(1001);
    assert.equal(await withLock(kv, 'x', { ttlMs: 1000, now: clock.now }, async () => 'ran'), 'ran');
    assert.ok(await acquireLock(kv, 'x', 1000, clock.now()), 'released after withLock');
  });

  it('setOnce reports only the first caller', async () => {
    const clock = new FakeClock();
    const kv = new MemoryKV(clock.now);
    assert.equal(await setOnce(kv, 'k', clock.now()), true);
    assert.equal(await setOnce(kv, 'k', clock.now()), false);
  });
});
