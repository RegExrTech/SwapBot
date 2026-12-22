/**
 * In-app loader for the legacy database.
 *
 * Devvit's Redis cannot be reached from outside the app, so
 * `scripts/import_legacy_db.py --output swapbot-import.jsonl` writes one file with one
 * Redis command per line (a JSON array). You host it on a web server whose domain is
 * allow-listed under `permissions.http` in devvit.json, and a super admin submits its
 * URL with the "SwapBot: legacy data import" menu item on the hub subreddit.
 *
 * The hub's installation then works through the file in runs of about 20 seconds: one
 * in every scheduler tick (core/scheduler.ts) plus two that main.ts schedules in
 * between, so the import runs continuously. Each run reads the file 1 MB at a time
 * with HTTP range requests and saves its position after every batch, so a failed run
 * is simply retried by the next one. At the end of the file it sets the
 * import-complete flag (core/readiness.ts) and DMs the super admin.
 *
 * Only HSET, SET (with NX/EX) and ZADD (with NX) on keys under KEY_PREFIX are accepted.
 * Commands within a batch run concurrently, so the file must not depend on their order;
 * the Python importer only emits commutative writes (distinct hash fields, one SET per key).
 *
 * Once the bot is live, only backfill files (`import_legacy_db.py --backfill`) are
 * accepted: importing the full file again would undo changes made since. Each of their
 * lines adds one user's legacy transactions that the first import skipped (see
 * applyBackfill).
 */

import { KEY_PREFIX, keys } from '../db/keys';
import type { KV } from '../db/kv';
import { enqueueFlairFanout } from './flair';
import { LOCKED, withLock } from './locks';
import { isReady, markReady } from './readiness';
import type { Services } from './services';
import { plural } from './text';
import { isPlatform } from './types';
import type { Platform } from './types';
import { errorMessage } from './util';

/** Commands applied concurrently per batch; the position is saved after every batch. */
const BATCH_SIZE = 50;
/** Bytes read per HTTP request. Every line of the file must be shorter than this. */
const RANGE_BYTES = 1 << 20;
/** The import stops after this many failed runs in a row (about two minutes). */
const MAX_FAILURES = 5;
/** Runs hold the import lock for longer than they last, so two never overlap... */
const LOCK_TTL_MS = 60_000;
/** ...and a run that starts while the previous one finishes its last batch waits for it. */
const LOCK_WAIT_MS = 5_000;
const NEWLINE = 0x0a;
/** The first word of every line of a backfill file. */
const BACKFILL = 'BACKFILL';
/** Skipped backfill users listed in the report DM (the logs have all of them). */
const MAX_LISTED_SKIPS = 50;

export interface ImportState {
  url: string;
  /** Size of the file when the import started; another size means it was replaced. */
  totalBytes: number;
  /** Position (in bytes) of the next command in the file. */
  offset: number;
  applied: number;
  skipped: number;
  status: 'running' | 'done' | 'failed';
  /** The last error, and how many runs in a row have failed. */
  error: string;
  failures: number;
  startedBy: string;
  /** Identifies this import, so a run never overwrites an import started after it. */
  startedAt: number;
  updatedAt: number;
  /** A backfill file (`import_legacy_db.py --backfill`) rather than the first import. */
  backfill?: boolean;
  /** Backfill only: users skipped because their history was moved or removed (applyBackfill). */
  skippedUsers?: string[];
}

export async function getImportState(s: Services): Promise<ImportState | undefined> {
  const raw = await s.kv.get(keys.importState());
  try {
    const state = raw ? (JSON.parse(raw) as Partial<ImportState>) : undefined;
    // State saved by older versions (which imported chunk files) counts as no import.
    return typeof state?.url === 'string' && typeof state.offset === 'number' ? (state as ImportState) : undefined;
  } catch {
    return undefined;
  }
}

async function saveImportState(s: Services, state: ImportState): Promise<void> {
  state.updatedAt = s.now();
  await s.kv.set(keys.importState(), JSON.stringify(state));
}

export function describeImport(state: ImportState | undefined): string {
  if (!state) {
    return 'No import has been started.';
  }
  const label = state.backfill ? 'Backfill' : 'Import';
  const percent = state.totalBytes > 0 ? Math.floor((100 * state.offset) / state.totalBytes) : 100;
  const progress = `${percent}% (${state.applied + state.skipped} ${state.backfill ? 'users' : 'commands'})`;
  switch (state.status) {
    case 'done':
      return state.backfill
        ? `Backfill finished: added the missing confirmations of ${plural(state.applied, 'user')}, skipped ${state.skipped}.`
        : `Import finished: ${state.applied} commands applied, ${state.skipped} skipped.`;
    case 'failed':
      return `${label} failed at ${progress}: ${state.error}. Submit the URL again, or a new link to the same file, to continue.`;
    default:
      return `${label} running: ${progress}.${state.error ? ` Retrying after an error: ${state.error}.` : ''}`;
  }
}

interface Line {
  text: string;
  /** Position in the file just past the line's newline. */
  end: number;
}

/**
 * Splits `bytes`, read from position `start` of the file, into lines. A line cut off
 * at the end of `bytes` is left for the next read, unless `bytes` reach the end of
 * the file (whose last line may have no newline).
 */
function splitLines(bytes: Uint8Array, start: number, atEndOfFile: boolean): Line[] {
  const decoder = new TextDecoder();
  const lines: Line[] = [];
  let lineStart = 0;
  for (let newline = bytes.indexOf(NEWLINE); newline !== -1; newline = bytes.indexOf(NEWLINE, lineStart)) {
    lines.push({ text: decoder.decode(bytes.subarray(lineStart, newline)), end: start + newline + 1 });
    lineStart = newline + 1;
  }
  if (atEndOfFile && lineStart < bytes.length) {
    lines.push({ text: decoder.decode(bytes.subarray(lineStart)), end: start + bytes.length });
  }
  return lines;
}

/** The command on one line of the file, or undefined if the line isn't one. */
function parseCommand(text: string): string[] | undefined {
  try {
    const parts: unknown = JSON.parse(text);
    return Array.isArray(parts) && parts.length >= 2 && parts.every((part) => typeof part === 'string')
      ? (parts as string[])
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether two links point at the same file. Signed links (Discord attachment links,
 * S3 presigned URLs) differ only in their query string each time one is made, so a
 * new link to the same file resumes an import instead of starting it over.
 */
function sameFile(a: string, b: string): boolean {
  const withoutQuery = (url: string) => url.split(/[?#]/, 1)[0];
  return withoutQuery(a) === withoutQuery(b);
}

/**
 * Starts importing the file at `url`, or resumes if that file was already being
 * imported. Fails right away if the URL serves something else (a web page, say), or
 * if the kind of file doesn't fit: full imports before SwapBot is live, backfills after.
 */
export async function startImport(s: Services, url: string, startedBy: string): Promise<string> {
  const { bytes, totalBytes } = await s.http.getRange(url, 0, RANGE_BYTES - 1);
  const [first] = splitLines(bytes, 0, bytes.length >= totalBytes);
  const command = first ? parseCommand(first.text) : undefined;
  if (!command) {
    throw new Error('Not a SwapBot import file (expected one JSON array per line, from scripts/import_legacy_db.py).');
  }
  const backfill = command[0] === BACKFILL;
  // Every line of a file written for another key prefix would be skipped, and the
  // gate would then open on an empty database.
  if (!backfill && !command[1]?.startsWith(`${KEY_PREFIX}:`)) {
    throw new Error(
      `This import file is for a different database: its keys don't start with "${KEY_PREFIX}:". Write a new one with the current scripts/import_legacy_db.py.`,
    );
  }
  const live = await isReady(s);
  if (live && !backfill) {
    throw new Error(
      'SwapBot is already live, so only backfill files (scripts/import_legacy_db.py --backfill) can be imported. Importing the full file again would undo changes made since launch.',
    );
  }
  if (backfill && !live) {
    throw new Error('Backfill files can only be imported once the legacy import has finished.');
  }
  const label = backfill ? 'Backfill' : 'Import';
  const existing = await getImportState(s);
  if (existing && sameFile(existing.url, url) && existing.totalBytes === totalBytes && existing.status !== 'done') {
    // Keep going from the saved position, reading through the new link.
    const resumed: ImportState = { ...existing, url, status: 'running', error: '', failures: 0 };
    await saveImportState(s, resumed);
    return `Resuming the ${label.toLowerCase()}. ${describeImport(resumed)}`;
  }
  await saveImportState(s, {
    url,
    totalBytes,
    offset: 0,
    applied: 0,
    skipped: 0,
    status: 'running',
    error: '',
    failures: 0,
    startedBy,
    startedAt: s.now(),
    updatedAt: s.now(),
    ...(backfill ? { backfill: true, skippedUsers: [] } : {}),
  });
  return `${label} started. It runs in the background and you'll get a DM when it's done; reopen this form to see its progress.`;
}

/**
 * Applies one imported Redis command. Returns false (and changes nothing) for
 * anything other than HSET / SET [NX] [EX seconds] / ZADD [NX] on swapbot keys.
 */
export async function applyImportCommand(kv: KV, parts: unknown, nowMs: number): Promise<boolean> {
  if (!Array.isArray(parts) || !parts.every((part) => typeof part === 'string')) {
    return false;
  }
  const [command, key, ...args] = parts as string[];
  if (!command || !key || !key.startsWith(`${KEY_PREFIX}:`)) {
    return false;
  }
  switch (command.toUpperCase()) {
    case 'HSET': {
      if (args.length === 0 || args.length % 2 !== 0) {
        return false;
      }
      const fields: Record<string, string> = {};
      for (let i = 0; i < args.length; i += 2) {
        fields[args[i] as string] = args[i + 1] as string;
      }
      await kv.hSet(key, fields);
      return true;
    }
    case 'SET': {
      const [value, ...options] = args;
      if (value === undefined) {
        return false;
      }
      let nx = false;
      let expiresInSeconds: number | undefined;
      for (let i = 0; i < options.length; i++) {
        const option = (options[i] as string).toUpperCase();
        if (option === 'NX') {
          nx = true;
        } else if (option === 'EX') {
          expiresInSeconds = Number(options[++i]);
          if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) {
            return false;
          }
        } else {
          return false;
        }
      }
      await kv.set(key, value, {
        ...(nx ? { nx: true } : {}),
        ...(expiresInSeconds ? { expiration: new Date(nowMs + expiresInSeconds * 1000) } : {}),
      });
      return true;
    }
    case 'ZADD': {
      let rest = args;
      const nx = rest[0]?.toUpperCase() === 'NX';
      if (nx) {
        rest = rest.slice(1);
      }
      if (rest.length === 0 || rest.length % 2 !== 0) {
        return false;
      }
      const members: Array<{ member: string; score: number }> = [];
      for (let i = 0; i < rest.length; i += 2) {
        const score = Number(rest[i]);
        const member = rest[i + 1] as string;
        if (!Number.isFinite(score)) {
          return false;
        }
        if (nx && (await kv.zScore(key, member)) !== undefined) {
          continue;
        }
        members.push({ member, score });
      }
      if (members.length > 0) {
        await kv.zAdd(key, ...members);
      }
      return true;
    }
    default:
      return false;
  }
}

interface LineResult {
  applied: boolean;
  /** Backfill only: the user whose line was skipped, for the report DM. */
  skippedUser?: string;
}

/** Applies one line: a Redis command, or in a backfill file a BACKFILL line (nothing else). */
async function applyLine(s: Services, line: string, backfill: boolean): Promise<LineResult> {
  try {
    const parts: unknown = JSON.parse(line);
    return backfill ? await applyBackfill(s, parts) : { applied: await applyImportCommand(s.kv, parts, s.now()) };
  } catch {
    return { applied: false };
  }
}

/**
 * A backfill line, `["BACKFILL", sub, platform, user, field, value, ...]`: legacy
 * transactions of one user that the first import skipped, as fields of their
 * transactions hash (the same fields a full import writes, so adding them twice changes
 * nothing). Users without a record on the subreddit any more are skipped: their history
 * was transferred to another account or removed since launch, and adding the fields
 * would bring the old account back.
 */
async function applyBackfill(s: Services, parts: unknown): Promise<LineResult> {
  if (!Array.isArray(parts) || !parts.every((part) => typeof part === 'string')) {
    return { applied: false };
  }
  const [command, sub = '', platform = '', user = '', ...pairs] = parts as string[];
  if (
    command !== BACKFILL ||
    !/^[a-z0-9_]+$/.test(sub) ||
    !isPlatform(platform) ||
    !/^[^\s:]+$/.test(user) ||
    pairs.length === 0 ||
    pairs.length % 2 !== 0
  ) {
    return { applied: false };
  }
  if ((await s.kv.hGet(keys.subUsers(sub, platform), user)) === undefined) {
    const who = platform === 'reddit' ? `u/${user}` : `Discord user ${user}`;
    return { applied: false, skippedUser: `r/${sub} ${who} (${plural(pairs.length / 2, 'confirmation')})` };
  }
  const fields: Record<string, string> = {};
  for (let i = 0; i < pairs.length; i += 2) {
    fields[pairs[i] as string] = pairs[i + 1] as string;
  }
  await s.kv.hSet(keys.transactions(sub, platform, user), fields);
  await refreshIfRecalculated(s, sub, platform, user);
  return { applied: true };
}

/**
 * Users SwapBot never calculated flair for still show the old bot's flair and wiki
 * page, which already count the backfilled trades. Users it did calculate since launch
 * were shown the lower score, so they get the refresh a confirmation triggers (flair and
 * wiki page there and on the subreddits that count its trades). applyFlair() caches
 * every user's account age the first time, and the import never wrote those keys, so
 * that tells the two apart.
 */
async function refreshIfRecalculated(s: Services, sub: string, platform: Platform, user: string): Promise<void> {
  // Discord trades count toward the linked Reddit account's flair.
  const redditUser = platform === 'reddit' ? user : (await s.db.getAliases('discord', user)).reddit;
  if (!redditUser || (await s.kv.get(keys.userCreated(redditUser))) === undefined) {
    return;
  }
  const config = await s.registry.getConfig(sub);
  if (config) {
    await enqueueFlairFanout(s, config, [redditUser]);
  }
}

/** True on the hub while an import is running (main.ts then schedules extra runs). */
export async function isImportRunning(s: Services): Promise<boolean> {
  return s.currentSub === s.global.hubSubreddit && (await getImportState(s))?.status === 'running';
}

/**
 * Works through the import file until `deadlineMs`. Only the hub's installation runs
 * the import, one run at a time. Returns the number of commands processed.
 */
export async function runImportStep(s: Services, deadlineMs: number): Promise<number> {
  if (!(await isImportRunning(s))) {
    return 0;
  }
  const processed = await withLock(
    s.kv,
    'import',
    { ttlMs: LOCK_TTL_MS, waitMs: LOCK_WAIT_MS, now: () => s.now() },
    () => applyCommands(s, deadlineMs),
  );
  return processed === LOCKED ? 0 : processed;
}

async function applyCommands(s: Services, deadlineMs: number): Promise<number> {
  // Read the state under the lock: the previous run may have moved on or finished.
  const state = await getImportState(s);
  if (state?.status !== 'running') {
    return 0;
  }
  let processed = 0;
  try {
    while (state.offset < state.totalBytes && s.now() < deadlineMs) {
      const { bytes, totalBytes } = await s.http.getRange(state.url, state.offset, state.offset + RANGE_BYTES - 1);
      if (totalBytes !== state.totalBytes) {
        throw new Error(`the file changed after the import started (it has ${totalBytes} bytes now, ${state.totalBytes} before)`);
      }
      const lines = splitLines(bytes, state.offset, state.offset + bytes.length >= totalBytes);
      if (lines.length === 0) {
        throw new Error(`the line at byte ${state.offset} is longer than ${RANGE_BYTES} bytes`);
      }
      for (let i = 0; i < lines.length && s.now() < deadlineMs; i += BATCH_SIZE) {
        const batch = lines.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(batch.map((line) => applyLine(s, line.text, state.backfill === true)));
        processed += batch.length;
        // A super admin may have started another import meanwhile: never overwrite it.
        if ((await getImportState(s))?.startedAt !== state.startedAt) {
          return processed;
        }
        const applied = results.filter((result) => result.applied).length;
        state.applied += applied;
        state.skipped += batch.length - applied;
        for (const { skippedUser } of results) {
          if (skippedUser) {
            s.log.warn(`Backfill skipped ${skippedUser}: no record left there (transferred or removed since launch).`);
            const listed = (state.skippedUsers ??= []);
            if (listed.length < MAX_LISTED_SKIPS && !listed.includes(skippedUser)) {
              listed.push(skippedUser);
            }
          }
        }
        state.offset = (batch.at(-1) as Line).end;
        state.error = '';
        state.failures = 0;
        await saveImportState(s, state);
      }
    }
    if (state.offset >= state.totalBytes) {
      await finishImport(s, state);
    }
  } catch (error) {
    state.failures += 1;
    state.error = errorMessage(error);
    if (state.failures >= MAX_FAILURES) {
      state.status = 'failed';
    }
    await saveImportState(s, state);
    s.log.error(`Legacy import: ${describeImport(state)}`);
  }
  return processed;
}

async function finishImport(s: Services, state: ImportState): Promise<void> {
  if (!state.backfill) {
    // Open the gate first: if that fails, the import is still running and the next run retries.
    await markReady(s, state.startedBy);
  }
  state.status = 'done';
  await saveImportState(s, state);
  s.log.info(describeImport(state));
  try {
    await s.reddit.sendPrivateMessage({
      to: state.startedBy,
      subject: state.backfill ? 'SwapBot backfill finished' : 'SwapBot legacy import finished',
      text: state.backfill
        ? backfillReport(state)
        : `${describeImport(state)}\n\nSwapBot is now processing confirmations.`,
    });
  } catch (error) {
    s.log.warn(`Could not notify u/${state.startedBy}: ${errorMessage(error)}`);
  }
}

/** The DM at the end of a backfill: how many users got their trades back, and who was skipped. */
function backfillReport(state: ImportState): string {
  const skipped = state.skippedUsers ?? [];
  if (skipped.length === 0) {
    return describeImport(state);
  }
  const more =
    skipped.length >= MAX_LISTED_SKIPS ? `\n\nOnly the first ${MAX_LISTED_SKIPS} are listed; the app's logs have all of them.` : '';
  return (
    `${describeImport(state)}\n\nThese users were skipped because their history on that subreddit was transferred to another account or removed since launch. To credit a new account, use "SwapBot: add legacy confirmations" on its subreddit:\n\n` +
    `${skipped.map((who) => `* ${who}`).join('\n')}${more}`
  );
}
