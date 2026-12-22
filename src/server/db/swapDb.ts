/**
 * Transaction database backed by (global) Redis. This replaces server.py.
 *
 * server.py endpoint -> method:
 *   /check-comment/                 -> recordConfirmation()
 *   /get-summary-from-subs/         -> getUserSummary()
 *   /get-user-count-from-subs/      -> getCount()
 *   /get-transaction-data/          -> findTransaction()
 *   /add-batch-swap/                -> addBatch()
 *   /remove-swap/                   -> removeTransactions()
 *   /remove-user/                   -> removeUser()
 *   /get-sub-db/                    -> getSubUsers() + getRecord()
 *   /get-paired-usernames/          -> getAliases()
 *   /add-username-pairing/          -> addPairing()
 *   /remove-username-pairing/       -> removePairing()
 *   comment tracking endpoints      -> not needed; the app reacts to comment triggers
 *   pending Discord pairing requests -> owned by the Discord bot
 *
 * Key layout is documented in ./keys.ts.
 */

import { isPlatform, PLATFORMS } from '../core/types';
import type {
  ConfirmationStatus,
  Platform,
  Transaction,
  UserSubRecord,
  UserSummary,
} from '../core/types';
import { mapWithConcurrency, toInt, unique } from '../core/util';
import { keys } from './keys';
import type { KV } from './kv';

/** Marker used by add-batch / remove-swap for legacy (pre-bot) confirmations. */
export const LEGACY_TRADE = 'LEGACY TRADE';

/** Above this many subs, getCount() consults the user's sub index instead of probing every sub. */
const SMALL_SUB_LIST = 3;

/** Item accepted by addBatch(): a legacy confirmation or a concrete transaction. */
export type BatchItem = typeof LEGACY_TRADE | Transaction;

/** Item accepted by removeTransactions(). */
export type RemovalItem =
  | typeof LEGACY_TRADE
  | Pick<Transaction, 'postId' | 'commentId' | 'partner'>;

/** server.py `/get-transaction-data/` result. */
export interface FoundTransaction {
  author: string;
  partner: string;
  postId: string;
  commentId: string;
  timestamp: number;
  platform: Platform;
}

export function encodeTransactionField(
  tx: Pick<Transaction, 'postId' | 'commentId' | 'partner'>,
  duplicateIndex = 1,
): string {
  const base = `${tx.postId}|${tx.commentId}|${tx.partner}`;
  return duplicateIndex > 1 ? `${base}|${duplicateIndex}` : base;
}

export function encodeTransactionValue(tx: Pick<Transaction, 'timestamp' | 'order'>): string {
  return JSON.stringify(tx.order === undefined ? { t: tx.timestamp } : { t: tx.timestamp, i: tx.order });
}

export function decodeTransaction(field: string, value: string): Transaction {
  const [postId = '', commentId = '', partner = ''] = field.split('|');
  let timestamp = 0;
  let order: number | undefined;
  try {
    const parsed = JSON.parse(value) as { t?: unknown; i?: unknown } | number;
    if (typeof parsed === 'number') {
      timestamp = parsed;
    } else {
      timestamp = toInt(parsed.t);
      order = parsed.i === undefined ? undefined : toInt(parsed.i);
    }
  } catch {
    timestamp = toInt(value);
  }
  const tx: Transaction = { partner, postId, commentId, timestamp };
  if (order !== undefined) {
    tx.order = order;
  }
  return tx;
}

/** Oldest first, which matches the append order of the legacy JSON lists. */
export function sortTransactions(transactions: Transaction[]): Transaction[] {
  return transactions.sort((a, b) => {
    if (a.timestamp !== b.timestamp) {
      return a.timestamp - b.timestamp;
    }
    const orderA = a.order ?? Number.MAX_SAFE_INTEGER;
    const orderB = b.order ?? Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) {
      return orderA - orderB;
    }
    return `${a.postId}|${a.commentId}|${a.partner}`.localeCompare(
      `${b.postId}|${b.commentId}|${b.partner}`,
    );
  });
}

/** Total confirmations in a summary (swap.py get_count_from_summary). */
export function countFromSummary(summary: UserSummary): number {
  let count = 0;
  for (const platforms of Object.values(summary)) {
    for (const record of Object.values(platforms)) {
      if (record) {
        count += record.legacyCount + record.transactions.length;
      }
    }
  }
  return count;
}

export interface RecordConfirmationInput {
  sub: string;
  platform: Platform;
  author1: string;
  author2: string;
  postId: string;
  commentId: string;
  /** Set for AutoModerator threads; the top-level comment is what makes the trade unique. */
  topLevelCommentId?: string;
  nowSeconds: number;
  recentWindowSeconds: number;
}

export class SwapDb {
  constructor(private readonly kv: KV) {}

  // ---------------------------------------------------------------- reads

  async getTransactions(sub: string, platform: Platform, user: string): Promise<Transaction[]> {
    const raw = await this.kv.hGetAll(keys.transactions(sub, platform, user));
    return sortTransactions(
      Object.entries(raw).map(([field, value]) => decodeTransaction(field, value)),
    );
  }

  async getLegacyCount(sub: string, platform: Platform, user: string): Promise<number> {
    return Math.max(0, toInt(await this.kv.get(keys.legacyCount(sub, platform, user))));
  }

  /** The user's record on one sub, or undefined if the user has never been seen there. */
  async getRecord(sub: string, platform: Platform, user: string): Promise<UserSubRecord | undefined> {
    const [transactions, legacy, member] = await Promise.all([
      this.getTransactions(sub, platform, user),
      this.kv.get(keys.legacyCount(sub, platform, user)),
      this.kv.hGet(keys.subUsers(sub, platform), user),
    ]);
    if (transactions.length === 0 && legacy === undefined && member === undefined) {
      return undefined;
    }
    return { legacyCount: Math.max(0, toInt(legacy)), transactions };
  }

  /** legacy + transactions for one user on one sub + platform. */
  async countRecord(sub: string, platform: Platform, user: string): Promise<number> {
    const [transactions, legacy] = await Promise.all([
      this.kv.hLen(keys.transactions(sub, platform, user)),
      this.kv.get(keys.legacyCount(sub, platform, user)),
    ]);
    return transactions + Math.max(0, toInt(legacy));
  }

  /** Accounts paired with `user` on other platforms (server.py username_lookup). */
  async getAliases(platform: Platform, user: string): Promise<Partial<Record<Platform, string>>> {
    const raw = await this.kv.hGetAll(keys.alias(platform, user));
    const aliases: Partial<Record<Platform, string>> = {};
    for (const [otherPlatform, otherUser] of Object.entries(raw)) {
      if (isPlatform(otherPlatform) && otherPlatform !== platform && otherUser) {
        aliases[otherPlatform] = otherUser.toLowerCase();
      }
    }
    return aliases;
  }

  /** `[platform, name]` pairs for the user and every paired account. */
  private async identities(platform: Platform, user: string): Promise<Array<[Platform, string]>> {
    const aliases = await this.getAliases(platform, user);
    const identities: Array<[Platform, string]> = [[platform, user]];
    for (const otherPlatform of PLATFORMS) {
      const name = aliases[otherPlatform];
      if (name) {
        identities.push([otherPlatform, name]);
      }
    }
    return identities;
  }

  /** server.py `/get-user-count-from-subs/`: confirmations across `subs`, including paired accounts. */
  async getCount(user: string, subs: readonly string[], platform: Platform): Promise<number> {
    const wanted = unique(subs);
    if (wanted.length === 0) {
      return 0;
    }
    const identities = await this.identities(platform, user);
    const counts = await Promise.all(
      identities.map(async ([identityPlatform, name]) => {
        let relevant = wanted;
        // For long lists (e.g. `*` flair sharing) only look at subs the user has data in.
        if (wanted.length > SMALL_SUB_LIST) {
          const userSubs = new Set(await this.getUserSubs(identityPlatform, name));
          relevant = wanted.filter((sub) => userSubs.has(sub));
        }
        const perSub = await Promise.all(relevant.map((sub) => this.countRecord(sub, identityPlatform, name)));
        return perSub.reduce((total, count) => total + count, 0);
      }),
    );
    return counts.reduce((total, count) => total + count, 0);
  }

  /** Counts for many users on the same subs (used for "(Has N Swaps)" next to each partner). */
  async getCounts(
    users: readonly string[],
    subs: readonly string[],
    platform: Platform,
  ): Promise<Map<string, number>> {
    const distinct = unique(users);
    const counts = await mapWithConcurrency(distinct, 10, (user) => this.getCount(user, subs, platform));
    return new Map(distinct.map((user, index) => [user, counts[index] ?? 0]));
  }

  /** server.py `/get-summary-from-subs/`. Subs where the user has no data are omitted. */
  async getUserSummary(
    subs: readonly string[],
    user: string,
    platform: Platform,
  ): Promise<UserSummary> {
    const identities = await this.identities(platform, user);
    const perSub = await Promise.all(
      unique(subs).map(async (sub) => {
        const entry: Partial<Record<Platform, UserSubRecord>> = {};
        for (const [identityPlatform, name] of identities) {
          const record = await this.getRecord(sub, identityPlatform, name);
          if (record) {
            entry[identityPlatform] = record;
          }
        }
        return [sub, entry] as const;
      }),
    );
    const summary: UserSummary = {};
    for (const [sub, entry] of perSub) {
      if (Object.keys(entry).length > 0) {
        summary[sub] = entry;
      }
    }
    return summary;
  }

  /** Subreddits the user has data in. */
  async getUserSubs(platform: Platform, user: string): Promise<string[]> {
    return this.kv.hKeys(keys.userSubs(platform, user));
  }

  /** Subreddits the user or any paired account has data in. */
  async getUserSubsIncludingAliases(platform: Platform, user: string): Promise<string[]> {
    const identities = await this.identities(platform, user);
    const lists = await Promise.all(
      identities.map(([identityPlatform, name]) => this.getUserSubs(identityPlatform, name)),
    );
    return unique(lists.flat());
  }

  /** Every user with data on a subreddit (server.py `/get-sub-db/`). */
  async getSubUsers(sub: string, platform: Platform): Promise<string[]> {
    return this.kv.hKeys(keys.subUsers(sub, platform));
  }

  /**
   * server.py check_is_recent_transaction(): true if `user1` (or a paired account)
   * confirmed with `user2` (or their paired account) on any subreddit within the window.
   */
  async isRecentPartner(
    user1: string,
    user2: string,
    nowSeconds: number,
    platform: Platform,
    windowSeconds: number,
  ): Promise<boolean> {
    if (windowSeconds <= 0) {
      return false;
    }
    const [identities1, aliases2] = await Promise.all([
      this.identities(platform, user1),
      this.getAliases(platform, user2),
    ]);
    const subs = await this.getUserSubsIncludingAliases(platform, user1);
    for (const sub of subs) {
      for (const [identityPlatform, name] of identities1) {
        const partner = identityPlatform === platform ? user2 : aliases2[identityPlatform];
        if (!partner) {
          continue;
        }
        const transactions = await this.getTransactions(sub, identityPlatform, name);
        if (
          transactions.some(
            (tx) => tx.partner === partner && Math.abs(tx.timestamp - nowSeconds) < windowSeconds,
          )
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * server.py `/get-transaction-data/`: who recorded the transaction for a post + comment.
   * Returns an error string (same wording as server.py) when nothing is found.
   */
  async findTransaction(
    sub: string,
    postId: string,
    commentId: string,
  ): Promise<FoundTransaction | { error: string }> {
    const [first] = await this.findTransactions(sub, postId, commentId);
    return first ?? { error: await this.missingTransactionError(sub) };
  }

  /**
   * Every transaction recorded under a post + comment, from each user's side. In
   * AutoModerator threads several trades can share one top-level comment.
   */
  async findTransactions(sub: string, postId: string, commentId: string): Promise<FoundTransaction[]> {
    const found: FoundTransaction[] = [];
    for (const platform of PLATFORMS) {
      const index = await this.kv.hGetAll(keys.transactionIndex(sub, platform, postId, commentId));
      for (const user of Object.keys(index)) {
        const transactions = await this.getTransactions(sub, platform, user);
        for (const tx of transactions) {
          if (tx.postId === postId && tx.commentId === commentId) {
            found.push({ author: user, partner: tx.partner, postId, commentId, timestamp: tx.timestamp, platform });
          }
        }
      }
    }
    return found;
  }

  /** server.py's error text when `/get-transaction-data/` finds nothing. */
  async missingTransactionError(sub: string): Promise<string> {
    const knownUsers = await Promise.all(PLATFORMS.map((p) => this.kv.hLen(keys.subUsers(sub, p))));
    if (knownUsers.every((count) => count === 0)) {
      return `r/${sub} was not found in the database`;
    }
    return `Unable to find transaction in database for r/${sub}`;
  }

  // --------------------------------------------------------------- writes

  /**
   * server.py `/check-comment/`. For each side of the trade, records the
   * transaction unless it is a duplicate (same partner + post, or same partner +
   * top-level comment in AutoModerator threads, or same partner + message on
   * Discord) or the two partners confirmed together too recently.
   *
   * Callers must hold a lock on the user pair (see core/confirm.ts).
   */
  async recordConfirmation(input: RecordConfirmationInput): Promise<Record<string, ConfirmationStatus>> {
    const { sub, platform, author1, author2, postId, commentId, topLevelCommentId } = input;
    const result: Record<string, ConfirmationStatus> = {
      [author1]: { isDuplicate: false, isRecent: false },
      [author2]: { isDuplicate: false, isRecent: false },
    };
    for (const [user1, user2] of [
      [author1, author2],
      [author2, author1],
    ] as const) {
      const status = result[user1] as ConfirmationStatus;
      const existing = await this.getTransactions(sub, platform, user1);
      let isDuplicate: boolean;
      if (topLevelCommentId) {
        isDuplicate = existing.some(
          (tx) => tx.partner === user2 && tx.postId === postId && tx.commentId === topLevelCommentId,
        );
      } else if (platform === 'discord') {
        isDuplicate = existing.some((tx) => tx.partner === user2 && tx.commentId === commentId);
      } else {
        isDuplicate = existing.some((tx) => tx.partner === user2 && tx.postId === postId);
      }
      if (isDuplicate) {
        status.isDuplicate = true;
      } else if (
        await this.isRecentPartner(user1, user2, input.nowSeconds, platform, input.recentWindowSeconds)
      ) {
        status.isRecent = true;
      } else {
        await this.addTransaction(sub, platform, user1, {
          partner: user2,
          postId,
          commentId: topLevelCommentId || commentId,
          timestamp: input.nowSeconds,
        });
      }
    }
    return result;
  }

  /** Appends a transaction and maintains the indexes. */
  async addTransaction(sub: string, platform: Platform, user: string, tx: Transaction): Promise<void> {
    const key = keys.transactions(sub, platform, user);
    let field = encodeTransactionField(tx);
    if (!tx.postId) {
      // Old legacy trades without a post ID can't be told apart, so several with the same
      // partner get numbered fields, like scripts/import_legacy_db.py writes them.
      const taken = new Set(await this.kv.hKeys(key));
      for (let n = 2; taken.has(field); n++) {
        field = encodeTransactionField(tx, n);
      }
    }
    await this.kv.hSet(key, { [field]: encodeTransactionValue(tx) });
    const writes: Array<Promise<unknown>> = [this.touchUser(sub, platform, user)];
    // $remove can't look up trades without a post ID.
    if (tx.postId) {
      writes.push(this.kv.hSet(keys.transactionIndex(sub, platform, tx.postId, tx.commentId), { [user]: tx.partner }));
    }
    await Promise.all(writes);
  }

  /** Registers the user in the sub <-> user indexes (server.py created an empty record). */
  async touchUser(sub: string, platform: Platform, user: string): Promise<void> {
    await Promise.all([
      this.kv.hSet(keys.userSubs(platform, user), { [sub]: '1' }),
      this.kv.hSet(keys.subUsers(sub, platform), { [user]: '1' }),
    ]);
  }

  /**
   * server.py `/add-batch-swap/`. Returns, per user, whether anything was added
   * (server.py returned the strings 'True'/'False').
   */
  async addBatch(
    sub: string,
    platform: Platform,
    userData: Record<string, readonly BatchItem[]>,
  ): Promise<Record<string, boolean>> {
    const result: Record<string, boolean> = {};
    for (const [rawUser, items] of Object.entries(userData)) {
      const user = rawUser.toLowerCase();
      result[user] = false;
      await this.touchUser(sub, platform, user);
      const existing = await this.getTransactions(sub, platform, user);
      let legacyToAdd = 0;
      for (const item of items) {
        if (item === LEGACY_TRADE) {
          legacyToAdd += 1;
          result[user] = true;
          continue;
        }
        // Old legacy trades without a post ID can't be told apart, so none of them is a duplicate.
        if (item.postId && existing.some((tx) => tx.postId === item.postId && tx.partner === item.partner)) {
          continue;
        }
        const tx: Transaction = {
          partner: item.partner,
          postId: item.postId,
          commentId: item.commentId,
          timestamp: item.timestamp,
          // Keeps imported trades in their legacy order when they move ($transfer).
          ...(item.order === undefined ? {} : { order: item.order }),
        };
        await this.addTransaction(sub, platform, user, tx);
        existing.push(tx);
        result[user] = true;
      }
      if (legacyToAdd > 0) {
        await this.kv.incrBy(keys.legacyCount(sub, platform, user), legacyToAdd);
      }
    }
    return result;
  }

  /** server.py `/remove-swap/`. */
  async removeTransactions(
    sub: string,
    platform: Platform,
    user: string,
    items: readonly RemovalItem[],
  ): Promise<void> {
    const txKey = keys.transactions(sub, platform, user);
    for (const item of items) {
      if (item === LEGACY_TRADE) {
        if ((await this.getLegacyCount(sub, platform, user)) > 0) {
          await this.kv.incrBy(keys.legacyCount(sub, platform, user), -1);
        }
        continue;
      }
      const raw = await this.kv.hGetAll(txKey);
      const fields = Object.entries(raw)
        .filter(([field, value]) => {
          const tx = decodeTransaction(field, value);
          return (
            tx.postId === item.postId && tx.commentId === item.commentId && tx.partner === item.partner
          );
        })
        .map(([field]) => field);
      if (fields.length > 0) {
        await this.kv.hDel(txKey, fields);
      }
      // Other trades can share the post + comment (AutoModerator threads); keep the index for them.
      const stillIndexed = Object.entries(raw).some(([field, value]) => {
        const tx = decodeTransaction(field, value);
        return !fields.includes(field) && tx.postId === item.postId && tx.commentId === item.commentId;
      });
      if (!stillIndexed) {
        await this.kv.hDel(keys.transactionIndex(sub, platform, item.postId, item.commentId), [user]);
      }
    }
  }

  /** server.py `/remove-user/`: removes a user and all of their feedback from a sub. */
  async removeUser(sub: string, platform: Platform, user: string): Promise<string> {
    const record = await this.getRecord(sub, platform, user);
    if (!record) {
      return `${user} not found`;
    }
    await Promise.all(
      record.transactions.map((tx) =>
        this.kv.hDel(keys.transactionIndex(sub, platform, tx.postId, tx.commentId), [user]),
      ),
    );
    await this.kv.del(keys.transactions(sub, platform, user), keys.legacyCount(sub, platform, user));
    await Promise.all([
      this.kv.hDel(keys.userSubs(platform, user), [sub]),
      this.kv.hDel(keys.subUsers(sub, platform), [user]),
    ]);
    return `${user} removed from ${sub} on ${platform}`;
  }

  /** server.py `/add-username-pairing/` (only adds pairings for accounts that have none yet). */
  async addPairing(platform1: Platform, user1: string, platform2: Platform, user2: string): Promise<void> {
    const [existing1, existing2] = await Promise.all([
      this.kv.hLen(keys.alias(platform1, user1)),
      this.kv.hLen(keys.alias(platform2, user2)),
    ]);
    if (existing1 === 0) {
      await this.kv.hSet(keys.alias(platform1, user1), { [platform2]: user2 });
    }
    if (existing2 === 0) {
      await this.kv.hSet(keys.alias(platform2, user2), { [platform1]: user1 });
    }
  }

  /** server.py `/remove-username-pairing/`. Returns `{platform: removedUser}`. */
  async removePairing(
    platform1: Platform,
    user1: string,
    platform2: Platform,
    user2: string,
  ): Promise<Partial<Record<Platform, string>>> {
    const removed: Partial<Record<Platform, string>> = {};
    for (const [platform, user] of [
      [platform1, user1],
      [platform2, user2],
    ] as const) {
      if ((await this.kv.hLen(keys.alias(platform, user))) > 0) {
        await this.kv.del(keys.alias(platform, user));
        removed[platform] = user;
      }
    }
    return removed;
  }
}
