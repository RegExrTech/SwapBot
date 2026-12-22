/**
 * The subset of the Devvit Redis client that SwapBot uses.
 *
 * In production this is backed by Devvit's `redis.global` client (see
 * src/server/devvit/kv.ts), so every installation reads and writes the same
 * keyspace. Tests use an in-memory implementation of the same interface.
 */

export interface KVSetOptions {
  /** Only set the key if it does not already exist. */
  nx?: boolean;
  /** Absolute expiration time. */
  expiration?: Date;
}

export interface KVSortedSetMember {
  member: string;
  score: number;
}

export interface KVRangeOptions {
  by: 'score' | 'lex' | 'rank';
  reverse?: boolean;
  limit?: { offset: number; count: number };
}

export interface KV {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, options?: KVSetOptions): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  incrBy(key: string, value: number): Promise<number>;
  mGet(keys: string[]): Promise<Array<string | null | undefined>>;

  hGet(key: string, field: string): Promise<string | undefined>;
  hSet(key: string, fieldValues: Record<string, string>): Promise<number>;
  hGetAll(key: string): Promise<Record<string, string>>;
  hDel(key: string, fields: string[]): Promise<number>;
  hKeys(key: string): Promise<string[]>;
  hLen(key: string): Promise<number>;

  zAdd(key: string, ...members: KVSortedSetMember[]): Promise<number>;
  zRange(
    key: string,
    start: number | string,
    stop: number | string,
    options?: KVRangeOptions,
  ): Promise<KVSortedSetMember[]>;
  zRem(key: string, members: string[]): Promise<number>;
  zScore(key: string, member: string): Promise<number | undefined>;
  zCard(key: string): Promise<number>;
}
