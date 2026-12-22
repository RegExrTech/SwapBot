import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { keys } from '../db/keys';
import { LEGACY_TRADE, SwapDb, countFromSummary } from '../db/swapDb';
import { FakeClock, MemoryKV } from './fakes';

const HOUR = 60 * 60;

describe('SwapDb (server.py replacement)', () => {
  let clock: FakeClock;
  let kv: MemoryKV;
  let db: SwapDb;
  const now = () => Math.floor(clock.now() / 1000);

  beforeEach(() => {
    clock = new FakeClock();
    kv = new MemoryKV(clock.now);
    db = new SwapDb(kv);
  });

  function record(author1: string, author2: string, postId: string, commentId: string, sub = 'knife_swap', topLevelCommentId?: string) {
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

  it('records both sides of a confirmation and maintains the indexes', async () => {
    const result = await record('alice', 'bob', 'p1', 'c1');
    assert.deepEqual(result, {
      alice: { isDuplicate: false, isRecent: false },
      bob: { isDuplicate: false, isRecent: false },
    });
    assert.deepEqual(await db.getTransactions('knife_swap', 'reddit', 'alice'), [
      { partner: 'bob', postId: 'p1', commentId: 'c1', timestamp: now() },
    ]);
    assert.equal(await db.getCount('bob', ['knife_swap'], 'reddit'), 1);
    assert.deepEqual(await db.getUserSubs('reddit', 'alice'), ['knife_swap']);
    assert.deepEqual((await db.getSubUsers('knife_swap', 'reddit')).sort(), ['alice', 'bob']);
    assert.deepEqual(await db.findTransaction('knife_swap', 'p1', 'c1'), {
      author: 'alice',
      partner: 'bob',
      postId: 'p1',
      commentId: 'c1',
      timestamp: now(),
      platform: 'reddit',
    });
  });

  it('flags duplicates on the same post (one confirmation per partner per post)', async () => {
    await record('alice', 'bob', 'p1', 'c1');
    clock.advance(10 * 24 * HOUR * 1000);
    const result = await record('bob', 'alice', 'p1', 'c9');
    assert.equal(result.alice?.isDuplicate, true);
    assert.equal(result.bob?.isDuplicate, true);
    assert.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 1);
  });

  it('flags partners who confirmed together too recently on any subreddit', async () => {
    await record('alice', 'bob', 'p1', 'c1', 'knife_swap');
    clock.advance(2 * HOUR * 1000);
    const recent = await record('alice', 'bob', 'p2', 'c2', 'edcexchange');
    assert.equal(recent.alice?.isRecent, true);
    assert.equal(recent.bob?.isRecent, true);
    clock.advance(5 * HOUR * 1000);
    const later = await record('alice', 'bob', 'p3', 'c3', 'edcexchange');
    assert.equal(later.alice?.isRecent, false);
    assert.equal(await db.getCount('alice', ['knife_swap', 'edcexchange'], 'reddit'), 2);
  });

  it('uses the top-level comment for AutoModerator threads', async () => {
    await record('alice', 'bob', 'mega', 'c1', 'knife_swap', 'top1');
    clock.advance(7 * HOUR * 1000);
    const sameThread = await record('alice', 'bob', 'mega', 'c2', 'knife_swap', 'top1');
    assert.equal(sameThread.alice?.isDuplicate, true);
    clock.advance(7 * HOUR * 1000);
    const otherThread = await record('alice', 'bob', 'mega', 'c3', 'knife_swap', 'top2');
    assert.equal(otherThread.alice?.isDuplicate, false);
    assert.deepEqual(
      (await db.getTransactions('knife_swap', 'reddit', 'alice')).map((tx) => tx.commentId),
      ['top1', 'top2'],
    );
  });

  it('counts paired Discord accounts and Discord transactions (written by the Discord bot)', async () => {
    await db.addPairing('reddit', 'alice', 'discord', '1234');
    await kv.hSet(keys.transactions('knife_swap', 'discord', '1234'), {
      'channel|msg1|5678': JSON.stringify({ t: now() - 100 * HOUR }),
    });
    await db.touchUser('knife_swap', 'discord', '1234');
    await record('alice', 'bob', 'p1', 'c1');
    assert.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 2);
    const summary = await db.getUserSummary(['knife_swap'], 'alice', 'reddit');
    assert.deepEqual(Object.keys(summary.knife_swap ?? {}).sort(), ['discord', 'reddit']);
    assert.equal(countFromSummary(summary), 2);
    assert.deepEqual(await db.removePairing('reddit', 'alice', 'discord', '1234'), { reddit: 'alice', discord: '1234' });
    assert.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 1);
  });

  it('add-batch adds legacy counts and skips duplicate transactions', async () => {
    const tx = { postId: 'p1', commentId: 'c1', partner: 'bob', timestamp: 5 };
    assert.deepEqual(await db.addBatch('knife_swap', 'reddit', { Alice: [LEGACY_TRADE, LEGACY_TRADE, tx] }), { alice: true });
    assert.deepEqual(await db.addBatch('knife_swap', 'reddit', { alice: [tx] }), { alice: false });
    assert.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 3);
    assert.deepEqual(await db.getRecord('knife_swap', 'reddit', 'alice'), {
      legacyCount: 2,
      transactions: [{ partner: 'bob', postId: 'p1', commentId: 'c1', timestamp: 5 }],
    });
  });

  it('add-batch keeps legacy trades without a post ID, even several with the same partner', async () => {
    const idless = { postId: '', commentId: '', partner: 'bob', timestamp: 0 };
    assert.deepEqual(
      await db.addBatch('knife_swap', 'reddit', { alice: [{ ...idless, order: 0 }, { ...idless, order: 1 }] }),
      { alice: true },
    );
    assert.deepEqual(await kv.hGetAll(keys.transactions('knife_swap', 'reddit', 'alice')), {
      '||bob': '{"t":0,"i":0}',
      '||bob|2': '{"t":0,"i":1}',
    });
    assert.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 2);
    // $remove can't look them up, so they aren't indexed.
    assert.equal(await kv.hLen(keys.transactionIndex('knife_swap', 'reddit', '', '')), 0);
  });

  it('removes transactions, legacy confirmations and whole users', async () => {
    await record('alice', 'bob', 'p1', 'c1');
    await db.addBatch('knife_swap', 'reddit', { alice: [LEGACY_TRADE] });
    await db.removeTransactions('knife_swap', 'reddit', 'alice', [{ postId: 'p1', commentId: 'c1', partner: 'bob' }, LEGACY_TRADE, LEGACY_TRADE]);
    assert.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 0);
    assert.deepEqual(await db.findTransaction('knife_swap', 'p1', 'c1'), {
      author: 'bob',
      partner: 'alice',
      postId: 'p1',
      commentId: 'c1',
      timestamp: now(),
      platform: 'reddit',
    });
    assert.equal(await db.removeUser('knife_swap', 'reddit', 'bob'), 'bob removed from knife_swap on reddit');
    assert.equal(await db.removeUser('knife_swap', 'reddit', 'bob'), 'bob not found');
    assert.deepEqual(await db.findTransaction('knife_swap', 'p1', 'c1'), {
      error: 'Unable to find transaction in database for r/knife_swap',
    });
    assert.deepEqual(await db.findTransaction('nosuchsub', 'p1', 'c1'), { error: 'r/nosuchsub was not found in the database' });
  });

  it('counts across long subreddit lists (wildcard flair sharing) via the user index', async () => {
    await record('alice', 'bob', 'p1', 'c1', 'knife_swap');
    clock.advance(7 * HOUR * 1000);
    await record('alice', 'bob', 'p2', 'c2', 'edcexchange');
    await db.addBatch('gamesale', 'reddit', { alice: [LEGACY_TRADE, LEGACY_TRADE] });
    const subs = ['a', 'knife_swap', 'b', 'edcexchange', 'c', 'gamesale', 'd'];
    assert.equal(await db.getCount('alice', subs, 'reddit'), 4);
    assert.equal(await db.getCount('alice', ['knife_swap', 'edcexchange'], 'reddit'), 2);
    assert.equal(await db.getCount('nobody', subs, 'reddit'), 0);
  });

  it('keeps imported legacy rows in their original order', async () => {
    await kv.hSet(keys.transactions('knife_swap', 'reddit', 'alice'), {
      'p2||bob': JSON.stringify({ t: 0, i: 1 }),
      'p1||carol': JSON.stringify({ t: 0, i: 0 }),
      'p3|c3|dave': JSON.stringify({ t: 1700000000, i: 2 }),
    });
    assert.deepEqual(
      (await db.getTransactions('knife_swap', 'reddit', 'alice')).map((tx) => tx.postId),
      ['p1', 'p2', 'p3'],
    );
  });
});
