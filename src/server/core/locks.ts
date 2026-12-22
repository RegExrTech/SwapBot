/**
 * Best-effort distributed locks on top of Redis `SET NX` with an expiration.
 *
 * The lock is verified by reading the key back, so it stays correct no matter
 * what the client returns from `set` when NX prevents the write.
 */

import { keys } from '../db/keys';
import type { KV } from '../db/kv';
import { sleep } from './util';

export async function acquireLock(
  kv: KV,
  name: string,
  ttlMs: number,
  nowMs: number,
): Promise<string | undefined> {
  const key = keys.lock(name);
  const token = `${nowMs}:${Math.random().toString(36).slice(2)}`;
  await kv.set(key, token, { nx: true, expiration: new Date(nowMs + ttlMs) });
  return (await kv.get(key)) === token ? token : undefined;
}

export async function releaseLock(kv: KV, name: string, token: string): Promise<void> {
  const key = keys.lock(name);
  if ((await kv.get(key)) === token) {
    await kv.del(key);
  }
}

/**
 * Creates `key` if it does not exist yet and reports whether this call created it.
 * Used for "do this only once" markers (e.g. threshold DMs).
 */
export async function setOnce(
  kv: KV,
  key: string,
  nowMs: number,
  ttlSeconds?: number,
): Promise<boolean> {
  const token = `${nowMs}:${Math.random().toString(36).slice(2)}`;
  await kv.set(key, token, {
    nx: true,
    ...(ttlSeconds ? { expiration: new Date(nowMs + ttlSeconds * 1000) } : {}),
  });
  return (await kv.get(key)) === token;
}

export const LOCKED = Symbol('locked');

const LOCK_RETRY_INTERVAL_MS = 250;

/**
 * Runs `fn` while holding the lock. Retries for up to `waitMs` (default: no
 * waiting) and returns `LOCKED` if the lock could not be acquired.
 */
export async function withLock<T>(
  kv: KV,
  name: string,
  options: { ttlMs: number; waitMs?: number; now: () => number },
  fn: () => Promise<T>,
): Promise<T | typeof LOCKED> {
  const attempts = 1 + Math.ceil((options.waitMs ?? 0) / LOCK_RETRY_INTERVAL_MS);
  let token: string | undefined;
  for (let attempt = 0; attempt < attempts && !token; attempt++) {
    if (attempt > 0) {
      await sleep(LOCK_RETRY_INTERVAL_MS);
    }
    token = await acquireLock(kv, name, options.ttlMs, options.now());
  }
  if (!token) {
    return LOCKED;
  }
  try {
    return await fn();
  } finally {
    await releaseLock(kv, name, token);
  }
}
