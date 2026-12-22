"use strict";
/**
 * Best-effort distributed locks on top of Redis `SET NX` with an expiration.
 *
 * The lock is verified by reading the key back, so it stays correct no matter
 * what the client returns from `set` when NX prevents the write.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.LOCKED = void 0;
exports.acquireLock = acquireLock;
exports.releaseLock = releaseLock;
exports.setOnce = setOnce;
exports.withLock = withLock;
const keys_1 = require("../db/keys");
const util_1 = require("./util");
async function acquireLock(kv, name, ttlMs, nowMs) {
    const key = keys_1.keys.lock(name);
    const token = `${nowMs}:${Math.random().toString(36).slice(2)}`;
    await kv.set(key, token, { nx: true, expiration: new Date(nowMs + ttlMs) });
    return (await kv.get(key)) === token ? token : undefined;
}
async function releaseLock(kv, name, token) {
    const key = keys_1.keys.lock(name);
    if ((await kv.get(key)) === token) {
        await kv.del(key);
    }
}
/**
 * Creates `key` if it does not exist yet and reports whether this call created it.
 * Used for "do this only once" markers (e.g. threshold DMs).
 */
async function setOnce(kv, key, nowMs, ttlSeconds) {
    const token = `${nowMs}:${Math.random().toString(36).slice(2)}`;
    await kv.set(key, token, {
        nx: true,
        ...(ttlSeconds ? { expiration: new Date(nowMs + ttlSeconds * 1000) } : {}),
    });
    return (await kv.get(key)) === token;
}
exports.LOCKED = Symbol('locked');
const LOCK_RETRY_INTERVAL_MS = 250;
/**
 * Runs `fn` while holding the lock. Retries for up to `waitMs` (default: no
 * waiting) and returns `LOCKED` if the lock could not be acquired.
 */
async function withLock(kv, name, options, fn) {
    const attempts = 1 + Math.ceil((options.waitMs ?? 0) / LOCK_RETRY_INTERVAL_MS);
    let token;
    for (let attempt = 0; attempt < attempts && !token; attempt++) {
        if (attempt > 0) {
            await (0, util_1.sleep)(LOCK_RETRY_INTERVAL_MS);
        }
        token = await acquireLock(kv, name, options.ttlMs, options.now());
    }
    if (!token) {
        return exports.LOCKED;
    }
    try {
        return await fn();
    }
    finally {
        await releaseLock(kv, name, token);
    }
}
