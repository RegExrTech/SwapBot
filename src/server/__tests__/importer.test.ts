import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isDmAdmin } from '../core/admins';
import { applyFlair } from '../core/flair';
import { applyImportCommand, describeImport, getImportState, runImportStep, startImport } from '../core/importer';
import { isReady } from '../core/readiness';
import { publishCurrentConfig, runQueueTick } from '../core/scheduler';
import type { Services } from '../core/services';
import { keys } from '../db/keys';
import { createWorld, FakeClock, installation, MemoryKV } from './fakes';
import type { World } from './fakes';

describe('applyImportCommand', () => {
  it('only applies HSET, SET [NX] [EX] and ZADD [NX] to swapbot keys', async () => {
    const clock = new FakeClock();
    const kv = new MemoryKV(clock.now);
    const apply = (parts: unknown) => applyImportCommand(kv, parts, clock.now());

    assert.equal(await apply(['HSET', 'swapbot:v2:h', 'a', '1', 'b', '2']), true);
    assert.deepEqual(await kv.hGetAll('swapbot:v2:h'), { a: '1', b: '2' });
    for (const bad of [
      ['DEL', 'swapbot:v2:h'],
      ['HSET', 'other:h', 'a', '1'],
      ['HSET', 'swapbot:v2:h', 'odd'],
      ['SET', 'swapbot:v2:s', 'v', 'PX', '100'],
      ['SET', 'swapbot:v2:s', 'v', 'EX', '-5'],
      ['SET', 'swapbot:v2:s', 1],
      ['ZADD', 'swapbot:v2:z', 'not-a-number', 'm'],
      'SET swapbot:v2:s v',
    ]) {
      assert.equal(await apply(bad), false, JSON.stringify(bad));
    }
    assert.equal(await kv.get('swapbot:v2:s'), undefined);
    assert.equal(await kv.hLen('other:h'), 0);
    assert.equal(await kv.hLen('swapbot:v2:h'), 2);

    assert.equal(await apply(['SET', 'swapbot:v2:inv:t1_c1', 'confirmed', 'EX', '60', 'NX']), true);
    assert.equal(await apply(['SET', 'swapbot:v2:inv:t1_c1', 'tracked', 'NX']), true);
    assert.equal(await kv.get('swapbot:v2:inv:t1_c1'), 'confirmed', 'NX keeps the existing value');
    clock.advance(61_000);
    assert.equal(await kv.get('swapbot:v2:inv:t1_c1'), undefined, 'EX expires');

    await kv.zAdd('swapbot:v2:subs', { member: 'live_sub', score: 123 });
    assert.equal(await apply(['ZADD', 'swapbot:v2:subs', 'NX', '0', 'live_sub', '0', 'old_sub']), true);
    assert.equal(await kv.zScore('swapbot:v2:subs', 'live_sub'), 123, 'NX keeps live heartbeats');
    assert.equal(await kv.zScore('swapbot:v2:subs', 'old_sub'), 0);
  });
});

describe('in-app legacy import', () => {
  const BASE = 'https://files.example.com';
  const URL = `${BASE}/swapbot-import.jsonl`;
  const T1 = 1_760_000_000;
  // The shape of scripts/import_legacy_db.py output for a tiny fictional database.
  const COMMANDS = [
    ['HSET', 'swapbot:v2:tx:knife_swap:reddit:alice', 'p1|c1|bob', `{"t":${T1},"i":0}`, 'p2|c2|carol', `{"t":${T1 + 60},"i":1}`],
    ['HSET', 'swapbot:v2:txidx:knife_swap:reddit:p1:c1', 'alice', 'bob'],
    ['HSET', 'swapbot:v2:txidx:knife_swap:reddit:p2:c2', 'alice', 'carol'],
    ['SET', 'swapbot:v2:legacy:knife_swap:reddit:alice', '2'],
    ['HSET', 'swapbot:v2:usersubs:reddit:alice', 'knife_swap', '1'],
    ['HSET', 'swapbot:v2:tx:knife_swap:reddit:bob', 'p1|c1|alice', `{"t":${T1},"i":0}`],
    ['HSET', 'swapbot:v2:txidx:knife_swap:reddit:p1:c1', 'bob', 'alice'],
    ['HSET', 'swapbot:v2:usersubs:reddit:bob', 'knife_swap', '1'],
    ['HSET', 'swapbot:v2:subusers:knife_swap:reddit', 'alice', '1', 'bob', '1'],
    ['SET', 'swapbot:v2:inv:t1_c1', 'confirmed', 'EX', '3600', 'NX'],
    ['DEL', 'swapbot:v2:subs'],
    ['ZADD', 'swapbot:v2:subs', 'NX', '0', 'knife_swap'],
    ['HSET', 'swapbot:v2:trusted', 'knife_swap', '1'],
    ['HSET', 'swapbot:v2:dmadmins', 'modone|knife_swap', '1'],
  ];
  const jsonl = (commands: unknown[][]) => `${commands.map((command) => JSON.stringify(command)).join('\n')}\n`;
  /** 25,000 one-confirmation users: about 2.4 MB, so the importer reads it in three pieces. */
  const BIG = 25_000;
  const bigFile = () =>
    jsonl(Array.from({ length: BIG }, (_, i) => ['HSET', `swapbot:v2:tx:knife_swap:reddit:u${i}`, `p${i}|c${i}|x`, `{"t":${T1}}`]));

  const hub = (world: World) => installation(world, 'RegExrSwapBot', { enabled: false });
  /** The hub, with a clock that moves a second every time it is read, so runs reach their deadline. */
  const slowHub = (world: World): Services => ({
    ...hub(world),
    now: () => {
      world.clock.advance(1000);
      return world.clock.now();
    },
  });
  const run = (s: Services, world: World) => runImportStep(s, world.clock.now() + 20_000);
  const progress = async (world: World) => describeImport(await getImportState(hub(world)));

  it('imports the whole file on the hub, then opens the gate and DMs the super admin', async () => {
    const world = createWorld({ ready: false });
    world.files.set(URL, jsonl(COMMANDS));
    assert.equal(await progress(world), 'No import has been started.');
    assert.match(await startImport(hub(world), URL, 'regexr'), /^Import started/);

    // Only the hub's installation runs it.
    const other = await runQueueTick(installation(world, 'knife_swap'));
    assert.equal(other.importCommands, 0);
    assert.equal(other.importRunning, false);
    const tick = await runQueueTick(hub(world));
    assert.equal(tick.importCommands, 14);
    assert.equal(tick.importRunning, false);
    assert.equal(tick.ready, true);
    assert.equal(await progress(world), 'Import finished: 13 commands applied, 1 skipped.');
    assert.deepEqual(world.reddit.sentMessages.at(-1)?.to, 'regexr');

    const db = hub(world).db;
    assert.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 4);
    assert.deepEqual(await db.findTransaction('knife_swap', 'p1', 'c1'), {
      author: 'alice',
      partner: 'bob',
      postId: 'p1',
      commentId: 'c1',
      timestamp: T1,
      platform: 'reddit',
    });
    assert.equal(await world.kv.get('swapbot:v2:inv:t1_c1'), 'confirmed');
    assert.ok((await hub(world).registry.trustedSubs()).has('knife_swap'));
    assert.equal(await isDmAdmin(world.kv, 'modone', 'knife_swap'), true);
  });

  it('reads a big file in pieces and continues where each run stopped', async () => {
    // Also with a web server that ignores Range headers and always sends the whole file.
    for (const ignoreRanges of [false, true]) {
      const world = createWorld({ ready: false });
      world.ignoreRanges = ignoreRanges;
      world.files.set(URL, bigFile());
      await startImport(hub(world), URL, 'regexr');

      const first = await run(slowHub(world), world);
      assert.ok(first > 0 && first < BIG, `first run stops at its deadline (${first})`);
      assert.match(await progress(world), /^Import running: 0% \(\d+ commands\)\.$/);
      assert.equal(await isReady(hub(world)), false);

      assert.equal(await run(hub(world), world), BIG - first);
      // Every line was applied exactly once: none was lost or split where the pieces meet.
      assert.equal(await progress(world), `Import finished: ${BIG} commands applied, 0 skipped.`);
      assert.equal([...world.kv.hashes.keys()].filter((key) => key.startsWith('swapbot:v2:tx:')).length, BIG);
      assert.equal(await isReady(hub(world)), true);
    }
  });

  it('retries failed runs, stops after five, and resumes when the URL is submitted again', async () => {
    const world = createWorld({ ready: false });
    const file = bigFile();
    world.files.set(URL, file);
    await startImport(hub(world), URL, 'regexr');
    const first = await run(slowHub(world), world);

    world.files.delete(URL);
    for (let attempt = 1; attempt <= 4; attempt++) {
      assert.equal(await run(hub(world), world), 0);
      assert.match(await progress(world), /^Import running: 0% \(\d+ commands\)\. Retrying after an error: HTTP 404/);
    }
    await run(hub(world), world);
    assert.match(
      await progress(world),
      /^Import failed at 0% \(\d+ commands\): HTTP 404 .*\. Submit the URL again, or a new link to the same file, to continue\.$/,
    );
    assert.equal((await runQueueTick(hub(world))).importRunning, false);

    world.files.set(URL, file);
    assert.match(await startImport(hub(world), URL, 'regexr'), /^Resuming the import\. Import running: 0%/);
    assert.equal(await run(hub(world), world), BIG - first);
    assert.equal(await progress(world), `Import finished: ${BIG} commands applied, 0 skipped.`);
  });

  it('resumes from a new signed link to the same file, and never shows the signature', async () => {
    const world = createWorld({ ready: false });
    const file = bigFile();
    const firstLink = `${URL}?ex=6b1e3ed6&is=6b1ced56&hm=first`;
    world.files.set(firstLink, file);
    await startImport(hub(world), firstLink, 'regexr');
    const first = await run(slowHub(world), world);

    // The first link expires (Discord's attachment links last a few hours).
    world.files.delete(firstLink);
    await run(hub(world), world);
    assert.match(await progress(world), /Retrying after an error: HTTP 404 fetching https:\/\/files\.example\.com\/swapbot-import\.jsonl\.$/);

    // A new link to the same file continues where the import stopped.
    const secondLink = `${URL}?ex=6b1f9056&is=6b1e3ed6&hm=second`;
    world.files.set(secondLink, file);
    assert.match(await startImport(hub(world), secondLink, 'regexr'), /^Resuming the import\. Import running: 0%/);
    assert.equal(await run(hub(world), world), BIG - first);
    assert.equal(await progress(world), `Import finished: ${BIG} commands applied, 0 skipped.`);
  });

  it('notices a replaced file and starts over when its URL is submitted again', async () => {
    const world = createWorld({ ready: false });
    world.files.set(URL, bigFile());
    await startImport(hub(world), URL, 'regexr');
    await run(slowHub(world), world);

    world.files.set(URL, jsonl(COMMANDS));
    await run(hub(world), world);
    assert.match(await progress(world), /Retrying after an error: the file changed after the import started/);
    assert.match(await startImport(hub(world), URL, 'regexr'), /^Import started/);
    await run(hub(world), world);
    assert.equal(await progress(world), 'Import finished: 13 commands applied, 1 skipped.');
  });

  it('never runs two steps at once', async () => {
    const world = createWorld({ ready: false });
    world.files.set(URL, jsonl(COMMANDS));
    await startImport(hub(world), URL, 'regexr');
    const counts = await Promise.all([run(hub(world), world), run(hub(world), world)]);
    assert.deepEqual(counts.sort((a, b) => a - b), [0, 14]);
    assert.equal(await progress(world), 'Import finished: 13 commands applied, 1 skipped.');
  });

  it('rejects URLs that do not serve an import file', async () => {
    const world = createWorld({ ready: false });
    world.files.set(`${BASE}/page.html`, '<!DOCTYPE html>\n<html lang="en"></html>\n');
    world.files.set(`${BASE}/empty.jsonl`, '');
    world.files.set(`${BASE}/old.jsonl`, jsonl([['HSET', 'swapbot:v1:trusted', 'knife_swap', '1']]));
    await assert.rejects(startImport(hub(world), `${BASE}/page.html`, 'regexr'), /Not a SwapBot import file/);
    await assert.rejects(startImport(hub(world), `${BASE}/empty.jsonl`, 'regexr'), /Not a SwapBot import file/);
    await assert.rejects(startImport(hub(world), `${BASE}/missing.jsonl`, 'regexr'), /HTTP 404/);
    // A file for another key prefix would be skipped entirely and open the gate on an empty database.
    await assert.rejects(startImport(hub(world), `${BASE}/old.jsonl`, 'regexr'), /keys don't start with "swapbot:v2:"/);
    assert.equal(await getImportState(hub(world)), undefined);
  });
});

describe('backfill (import_legacy_db.py --backfill)', () => {
  const URL = 'https://files.example.com/swapbot-backfill.jsonl';
  const T1 = 1_760_000_000;
  // What the script writes: each user's legacy trades without a post ID, which the first
  // import skipped.
  const LINES = [
    ['BACKFILL', 'knife_swap', 'reddit', 'alice', '||bob', '{"t":0,"i":0}', '||bob|2', '{"t":0,"i":1}'],
    ['BACKFILL', 'knife_swap', 'reddit', 'bob', '||alice', '{"t":0,"i":0}'],
    ['BACKFILL', 'knife_swap', 'reddit', 'carol', '||dave', '{"t":0,"i":1}'],
  ];
  const jsonl = (commands: unknown[][]) => `${commands.map((command) => JSON.stringify(command)).join('\n')}\n`;
  const hub = (world: World) => installation(world, 'RegExrSwapBot', { enabled: false });
  const knifeSwap = (world: World) => installation(world, 'knife_swap');

  /** A live bot after the first import: alice and bob have records; carol's history was transferred since. */
  async function liveWorld(): Promise<World> {
    const world = createWorld();
    world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
    world.reddit.addUser('bob');
    await publishCurrentConfig(knifeSwap(world));
    await publishCurrentConfig(installation(world, 'edcexchange', { getsFlairFrom: 'knife_swap' }));
    const db = hub(world).db;
    await db.addBatch('knife_swap', 'reddit', {
      alice: [{ postId: 'p1', commentId: 'c1', partner: 'carol', timestamp: T1 }],
      bob: [],
      carol: [{ postId: 'p1', commentId: 'c1', partner: 'alice', timestamp: T1 }],
    });
    await db.removeUser('knife_swap', 'reddit', 'carol');
    world.files.set(URL, jsonl(LINES));
    return world;
  }

  /** Submits the backfill URL, then one hub run (which applies the whole small file). */
  async function backfill(world: World): Promise<string> {
    world.clock.advance(60_000);
    const started = await startImport(hub(world), URL, 'regexr');
    await runQueueTick(hub(world));
    return started;
  }

  it('adds the trades the first import skipped, except to histories moved or removed since', async () => {
    const world = await liveWorld();
    const readySince = await world.kv.get(keys.importComplete());
    assert.match(await backfill(world), /^Backfill started/);

    const db = hub(world).db;
    assert.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 3);
    assert.equal(await db.getCount('bob', ['knife_swap'], 'reddit'), 1);
    assert.equal(await db.getRecord('knife_swap', 'reddit', 'carol'), undefined);
    assert.equal(
      describeImport(await getImportState(hub(world))),
      'Backfill finished: added the missing confirmations of 2 users, skipped 1.',
    );
    const report = world.reddit.sentMessages.at(-1);
    assert.equal(report?.subject, 'SwapBot backfill finished');
    assert.match(report?.text ?? '', /transferred to another account or removed since launch/);
    assert.match(report?.text ?? '', /^\* r\/knife_swap u\/carol \(1 confirmation\)$/m);
    assert.equal(await world.kv.get(keys.importComplete()), readySince, 'the gate is left alone');

    // Submitting the same file again adds nothing twice.
    assert.match(await backfill(world), /^Backfill started/);
    assert.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 3);
    assert.equal(await db.getCount('bob', ['knife_swap'], 'reddit'), 1);
  });

  it('refreshes only users SwapBot already recalculated, wherever their score shows', async () => {
    const world = await liveWorld();
    // bob's flair was calculated since launch, with the lower score; alice's never was.
    const s = knifeSwap(world);
    await applyFlair(s, await s.loadCurrentConfig(), 'bob', { updateWikiAndNotify: false });
    assert.equal(world.reddit.flairs.get('knife_swap:bob')?.text, '0 Swaps');

    await backfill(world);
    for (const sub of ['knife_swap', 'edcexchange']) {
      const queued = await world.kv.zRange(keys.flairQueue(sub), 0, -1, { by: 'rank' });
      assert.deepEqual(
        queued.map(({ member }) => member),
        ['bob'],
        `r/${sub}'s flair queue`,
      );
    }
    world.clock.advance(60_000);
    await runQueueTick(knifeSwap(world));
    assert.equal(world.reddit.flairs.get('knife_swap:bob')?.text, '1 Swap');
    assert.match(world.reddit.wiki.get('knife_swap/confirmations/bob') ?? '', /\[knife_swap\/\]\(https:\/\/redd\.it\/\) - u\/alice/);
    assert.equal(world.reddit.flairs.get('knife_swap:alice'), undefined, "alice's legacy flair is left alone");
  });

  it('accepts only backfill files once SwapBot is live, and only BACKFILL lines in them', async () => {
    const world = await liveWorld();
    const full = 'https://files.example.com/swapbot-import.jsonl';
    world.files.set(full, jsonl([['HSET', 'swapbot:v2:trusted', 'other_sub', '1']]));
    await assert.rejects(startImport(hub(world), full, 'regexr'), /SwapBot is already live, so only backfill files/);

    world.files.set(URL, jsonl([...LINES, ['HSET', 'swapbot:v2:trusted', 'other_sub', '1']]));
    await backfill(world);
    assert.equal(
      describeImport(await getImportState(hub(world))),
      'Backfill finished: added the missing confirmations of 2 users, skipped 2.',
    );
    assert.equal(await hub(world).registry.isTrusted('other_sub'), false);

    const notLive = createWorld({ ready: false });
    notLive.files.set(URL, jsonl(LINES));
    await assert.rejects(startImport(hub(notLive), URL, 'regexr'), /only be imported once the legacy import has finished/);
  });
});
