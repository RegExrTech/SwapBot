"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const admins_1 = require("../core/admins");
const flair_1 = require("../core/flair");
const importer_1 = require("../core/importer");
const readiness_1 = require("../core/readiness");
const scheduler_1 = require("../core/scheduler");
const keys_1 = require("../db/keys");
const fakes_1 = require("./fakes");
(0, node_test_1.describe)('applyImportCommand', () => {
    (0, node_test_1.it)('only applies HSET, SET [NX] [EX] and ZADD [NX] to swapbot keys', async () => {
        const clock = new fakes_1.FakeClock();
        const kv = new fakes_1.MemoryKV(clock.now);
        const apply = (parts) => (0, importer_1.applyImportCommand)(kv, parts, clock.now());
        strict_1.default.equal(await apply(['HSET', 'swapbot:v2:h', 'a', '1', 'b', '2']), true);
        strict_1.default.deepEqual(await kv.hGetAll('swapbot:v2:h'), { a: '1', b: '2' });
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
            strict_1.default.equal(await apply(bad), false, JSON.stringify(bad));
        }
        strict_1.default.equal(await kv.get('swapbot:v2:s'), undefined);
        strict_1.default.equal(await kv.hLen('other:h'), 0);
        strict_1.default.equal(await kv.hLen('swapbot:v2:h'), 2);
        strict_1.default.equal(await apply(['SET', 'swapbot:v2:inv:t1_c1', 'confirmed', 'EX', '60', 'NX']), true);
        strict_1.default.equal(await apply(['SET', 'swapbot:v2:inv:t1_c1', 'tracked', 'NX']), true);
        strict_1.default.equal(await kv.get('swapbot:v2:inv:t1_c1'), 'confirmed', 'NX keeps the existing value');
        clock.advance(61_000);
        strict_1.default.equal(await kv.get('swapbot:v2:inv:t1_c1'), undefined, 'EX expires');
        await kv.zAdd('swapbot:v2:subs', { member: 'live_sub', score: 123 });
        strict_1.default.equal(await apply(['ZADD', 'swapbot:v2:subs', 'NX', '0', 'live_sub', '0', 'old_sub']), true);
        strict_1.default.equal(await kv.zScore('swapbot:v2:subs', 'live_sub'), 123, 'NX keeps live heartbeats');
        strict_1.default.equal(await kv.zScore('swapbot:v2:subs', 'old_sub'), 0);
    });
});
(0, node_test_1.describe)('in-app legacy import', () => {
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
    const jsonl = (commands) => `${commands.map((command) => JSON.stringify(command)).join('\n')}\n`;
    /** 25,000 one-confirmation users: about 2.4 MB, so the importer reads it in three pieces. */
    const BIG = 25_000;
    const bigFile = () => jsonl(Array.from({ length: BIG }, (_, i) => ['HSET', `swapbot:v2:tx:knife_swap:reddit:u${i}`, `p${i}|c${i}|x`, `{"t":${T1}}`]));
    const hub = (world) => (0, fakes_1.installation)(world, 'RegExrSwapBot', { enabled: false });
    /** The hub, with a clock that moves a second every time it is read, so runs reach their deadline. */
    const slowHub = (world) => ({
        ...hub(world),
        now: () => {
            world.clock.advance(1000);
            return world.clock.now();
        },
    });
    const run = (s, world) => (0, importer_1.runImportStep)(s, world.clock.now() + 20_000);
    const progress = async (world) => (0, importer_1.describeImport)(await (0, importer_1.getImportState)(hub(world)));
    (0, node_test_1.it)('imports the whole file on the hub, then opens the gate and DMs the super admin', async () => {
        const world = (0, fakes_1.createWorld)({ ready: false });
        world.files.set(URL, jsonl(COMMANDS));
        strict_1.default.equal(await progress(world), 'No import has been started.');
        strict_1.default.match(await (0, importer_1.startImport)(hub(world), URL, 'regexr'), /^Import started/);
        // Only the hub's installation runs it.
        const other = await (0, scheduler_1.runQueueTick)((0, fakes_1.installation)(world, 'knife_swap'));
        strict_1.default.equal(other.importCommands, 0);
        strict_1.default.equal(other.importRunning, false);
        const tick = await (0, scheduler_1.runQueueTick)(hub(world));
        strict_1.default.equal(tick.importCommands, 14);
        strict_1.default.equal(tick.importRunning, false);
        strict_1.default.equal(tick.ready, true);
        strict_1.default.equal(await progress(world), 'Import finished: 13 commands applied, 1 skipped.');
        strict_1.default.deepEqual(world.reddit.sentMessages.at(-1)?.to, 'regexr');
        const db = hub(world).db;
        strict_1.default.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 4);
        strict_1.default.deepEqual(await db.findTransaction('knife_swap', 'p1', 'c1'), {
            author: 'alice',
            partner: 'bob',
            postId: 'p1',
            commentId: 'c1',
            timestamp: T1,
            platform: 'reddit',
        });
        strict_1.default.equal(await world.kv.get('swapbot:v2:inv:t1_c1'), 'confirmed');
        strict_1.default.ok((await hub(world).registry.trustedSubs()).has('knife_swap'));
        strict_1.default.equal(await (0, admins_1.isDmAdmin)(world.kv, 'modone', 'knife_swap'), true);
    });
    (0, node_test_1.it)('reads a big file in pieces and continues where each run stopped', async () => {
        // Also with a web server that ignores Range headers and always sends the whole file.
        for (const ignoreRanges of [false, true]) {
            const world = (0, fakes_1.createWorld)({ ready: false });
            world.ignoreRanges = ignoreRanges;
            world.files.set(URL, bigFile());
            await (0, importer_1.startImport)(hub(world), URL, 'regexr');
            const first = await run(slowHub(world), world);
            strict_1.default.ok(first > 0 && first < BIG, `first run stops at its deadline (${first})`);
            strict_1.default.match(await progress(world), /^Import running: 0% \(\d+ commands\)\.$/);
            strict_1.default.equal(await (0, readiness_1.isReady)(hub(world)), false);
            strict_1.default.equal(await run(hub(world), world), BIG - first);
            // Every line was applied exactly once: none was lost or split where the pieces meet.
            strict_1.default.equal(await progress(world), `Import finished: ${BIG} commands applied, 0 skipped.`);
            strict_1.default.equal([...world.kv.hashes.keys()].filter((key) => key.startsWith('swapbot:v2:tx:')).length, BIG);
            strict_1.default.equal(await (0, readiness_1.isReady)(hub(world)), true);
        }
    });
    (0, node_test_1.it)('retries failed runs, stops after five, and resumes when the URL is submitted again', async () => {
        const world = (0, fakes_1.createWorld)({ ready: false });
        const file = bigFile();
        world.files.set(URL, file);
        await (0, importer_1.startImport)(hub(world), URL, 'regexr');
        const first = await run(slowHub(world), world);
        world.files.delete(URL);
        for (let attempt = 1; attempt <= 4; attempt++) {
            strict_1.default.equal(await run(hub(world), world), 0);
            strict_1.default.match(await progress(world), /^Import running: 0% \(\d+ commands\)\. Retrying after an error: HTTP 404/);
        }
        await run(hub(world), world);
        strict_1.default.match(await progress(world), /^Import failed at 0% \(\d+ commands\): HTTP 404 .*\. Submit the URL again, or a new link to the same file, to continue\.$/);
        strict_1.default.equal((await (0, scheduler_1.runQueueTick)(hub(world))).importRunning, false);
        world.files.set(URL, file);
        strict_1.default.match(await (0, importer_1.startImport)(hub(world), URL, 'regexr'), /^Resuming the import\. Import running: 0%/);
        strict_1.default.equal(await run(hub(world), world), BIG - first);
        strict_1.default.equal(await progress(world), `Import finished: ${BIG} commands applied, 0 skipped.`);
    });
    (0, node_test_1.it)('resumes from a new signed link to the same file, and never shows the signature', async () => {
        const world = (0, fakes_1.createWorld)({ ready: false });
        const file = bigFile();
        const firstLink = `${URL}?ex=6b1e3ed6&is=6b1ced56&hm=first`;
        world.files.set(firstLink, file);
        await (0, importer_1.startImport)(hub(world), firstLink, 'regexr');
        const first = await run(slowHub(world), world);
        // The first link expires (Discord's attachment links last a few hours).
        world.files.delete(firstLink);
        await run(hub(world), world);
        strict_1.default.match(await progress(world), /Retrying after an error: HTTP 404 fetching https:\/\/files\.example\.com\/swapbot-import\.jsonl\.$/);
        // A new link to the same file continues where the import stopped.
        const secondLink = `${URL}?ex=6b1f9056&is=6b1e3ed6&hm=second`;
        world.files.set(secondLink, file);
        strict_1.default.match(await (0, importer_1.startImport)(hub(world), secondLink, 'regexr'), /^Resuming the import\. Import running: 0%/);
        strict_1.default.equal(await run(hub(world), world), BIG - first);
        strict_1.default.equal(await progress(world), `Import finished: ${BIG} commands applied, 0 skipped.`);
    });
    (0, node_test_1.it)('notices a replaced file and starts over when its URL is submitted again', async () => {
        const world = (0, fakes_1.createWorld)({ ready: false });
        world.files.set(URL, bigFile());
        await (0, importer_1.startImport)(hub(world), URL, 'regexr');
        await run(slowHub(world), world);
        world.files.set(URL, jsonl(COMMANDS));
        await run(hub(world), world);
        strict_1.default.match(await progress(world), /Retrying after an error: the file changed after the import started/);
        strict_1.default.match(await (0, importer_1.startImport)(hub(world), URL, 'regexr'), /^Import started/);
        await run(hub(world), world);
        strict_1.default.equal(await progress(world), 'Import finished: 13 commands applied, 1 skipped.');
    });
    (0, node_test_1.it)('never runs two steps at once', async () => {
        const world = (0, fakes_1.createWorld)({ ready: false });
        world.files.set(URL, jsonl(COMMANDS));
        await (0, importer_1.startImport)(hub(world), URL, 'regexr');
        const counts = await Promise.all([run(hub(world), world), run(hub(world), world)]);
        strict_1.default.deepEqual(counts.sort((a, b) => a - b), [0, 14]);
        strict_1.default.equal(await progress(world), 'Import finished: 13 commands applied, 1 skipped.');
    });
    (0, node_test_1.it)('rejects URLs that do not serve an import file', async () => {
        const world = (0, fakes_1.createWorld)({ ready: false });
        world.files.set(`${BASE}/page.html`, '<!DOCTYPE html>\n<html lang="en"></html>\n');
        world.files.set(`${BASE}/empty.jsonl`, '');
        world.files.set(`${BASE}/old.jsonl`, jsonl([['HSET', 'swapbot:v1:trusted', 'knife_swap', '1']]));
        await strict_1.default.rejects((0, importer_1.startImport)(hub(world), `${BASE}/page.html`, 'regexr'), /Not a SwapBot import file/);
        await strict_1.default.rejects((0, importer_1.startImport)(hub(world), `${BASE}/empty.jsonl`, 'regexr'), /Not a SwapBot import file/);
        await strict_1.default.rejects((0, importer_1.startImport)(hub(world), `${BASE}/missing.jsonl`, 'regexr'), /HTTP 404/);
        // A file for another key prefix would be skipped entirely and open the gate on an empty database.
        await strict_1.default.rejects((0, importer_1.startImport)(hub(world), `${BASE}/old.jsonl`, 'regexr'), /keys don't start with "swapbot:v2:"/);
        strict_1.default.equal(await (0, importer_1.getImportState)(hub(world)), undefined);
    });
});
(0, node_test_1.describe)('backfill (import_legacy_db.py --backfill)', () => {
    const URL = 'https://files.example.com/swapbot-backfill.jsonl';
    const T1 = 1_760_000_000;
    // What the script writes: each user's legacy trades without a post ID, which the first
    // import skipped.
    const LINES = [
        ['BACKFILL', 'knife_swap', 'reddit', 'alice', '||bob', '{"t":0,"i":0}', '||bob|2', '{"t":0,"i":1}'],
        ['BACKFILL', 'knife_swap', 'reddit', 'bob', '||alice', '{"t":0,"i":0}'],
        ['BACKFILL', 'knife_swap', 'reddit', 'carol', '||dave', '{"t":0,"i":1}'],
    ];
    const jsonl = (commands) => `${commands.map((command) => JSON.stringify(command)).join('\n')}\n`;
    const hub = (world) => (0, fakes_1.installation)(world, 'RegExrSwapBot', { enabled: false });
    const knifeSwap = (world) => (0, fakes_1.installation)(world, 'knife_swap');
    /** A live bot after the first import: alice and bob have records; carol's history was transferred since. */
    async function liveWorld() {
        const world = (0, fakes_1.createWorld)();
        world.globalSettings = { trustedSubreddits: 'knife_swap, edcexchange' };
        world.reddit.addUser('bob');
        await (0, scheduler_1.publishCurrentConfig)(knifeSwap(world));
        await (0, scheduler_1.publishCurrentConfig)((0, fakes_1.installation)(world, 'edcexchange', { getsFlairFrom: 'knife_swap' }));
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
    async function backfill(world) {
        world.clock.advance(60_000);
        const started = await (0, importer_1.startImport)(hub(world), URL, 'regexr');
        await (0, scheduler_1.runQueueTick)(hub(world));
        return started;
    }
    (0, node_test_1.it)('adds the trades the first import skipped, except to histories moved or removed since', async () => {
        const world = await liveWorld();
        const readySince = await world.kv.get(keys_1.keys.importComplete());
        strict_1.default.match(await backfill(world), /^Backfill started/);
        const db = hub(world).db;
        strict_1.default.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 3);
        strict_1.default.equal(await db.getCount('bob', ['knife_swap'], 'reddit'), 1);
        strict_1.default.equal(await db.getRecord('knife_swap', 'reddit', 'carol'), undefined);
        strict_1.default.equal((0, importer_1.describeImport)(await (0, importer_1.getImportState)(hub(world))), 'Backfill finished: added the missing confirmations of 2 users, skipped 1.');
        const report = world.reddit.sentMessages.at(-1);
        strict_1.default.equal(report?.subject, 'SwapBot backfill finished');
        strict_1.default.match(report?.text ?? '', /transferred to another account or removed since launch/);
        strict_1.default.match(report?.text ?? '', /^\* r\/knife_swap u\/carol \(1 confirmation\)$/m);
        strict_1.default.equal(await world.kv.get(keys_1.keys.importComplete()), readySince, 'the gate is left alone');
        // Submitting the same file again adds nothing twice.
        strict_1.default.match(await backfill(world), /^Backfill started/);
        strict_1.default.equal(await db.getCount('alice', ['knife_swap'], 'reddit'), 3);
        strict_1.default.equal(await db.getCount('bob', ['knife_swap'], 'reddit'), 1);
    });
    (0, node_test_1.it)('refreshes only users SwapBot already recalculated, wherever their score shows', async () => {
        const world = await liveWorld();
        // bob's flair was calculated since launch, with the lower score; alice's never was.
        const s = knifeSwap(world);
        await (0, flair_1.applyFlair)(s, await s.loadCurrentConfig(), 'bob', { updateWikiAndNotify: false });
        strict_1.default.equal(world.reddit.flairs.get('knife_swap:bob')?.text, '0 Swaps');
        await backfill(world);
        for (const sub of ['knife_swap', 'edcexchange']) {
            const queued = await world.kv.zRange(keys_1.keys.flairQueue(sub), 0, -1, { by: 'rank' });
            strict_1.default.deepEqual(queued.map(({ member }) => member), ['bob'], `r/${sub}'s flair queue`);
        }
        world.clock.advance(60_000);
        await (0, scheduler_1.runQueueTick)(knifeSwap(world));
        strict_1.default.equal(world.reddit.flairs.get('knife_swap:bob')?.text, '1 Swap');
        strict_1.default.match(world.reddit.wiki.get('knife_swap/confirmations/bob') ?? '', /\[knife_swap\/\]\(https:\/\/redd\.it\/\) - u\/alice/);
        strict_1.default.equal(world.reddit.flairs.get('knife_swap:alice'), undefined, "alice's legacy flair is left alone");
    });
    (0, node_test_1.it)('accepts only backfill files once SwapBot is live, and only BACKFILL lines in them', async () => {
        const world = await liveWorld();
        const full = 'https://files.example.com/swapbot-import.jsonl';
        world.files.set(full, jsonl([['HSET', 'swapbot:v2:trusted', 'other_sub', '1']]));
        await strict_1.default.rejects((0, importer_1.startImport)(hub(world), full, 'regexr'), /SwapBot is already live, so only backfill files/);
        world.files.set(URL, jsonl([...LINES, ['HSET', 'swapbot:v2:trusted', 'other_sub', '1']]));
        await backfill(world);
        strict_1.default.equal((0, importer_1.describeImport)(await (0, importer_1.getImportState)(hub(world))), 'Backfill finished: added the missing confirmations of 2 users, skipped 2.');
        strict_1.default.equal(await hub(world).registry.isTrusted('other_sub'), false);
        const notLive = (0, fakes_1.createWorld)({ ready: false });
        notLive.files.set(URL, jsonl(LINES));
        await strict_1.default.rejects((0, importer_1.startImport)(hub(notLive), URL, 'regexr'), /only be imported once the legacy import has finished/);
    });
});
