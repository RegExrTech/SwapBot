"use strict";
/** Small generic helpers. */
Object.defineProperty(exports, "__esModule", { value: true });
exports.mapWithConcurrency = mapWithConcurrency;
exports.unique = unique;
exports.sleep = sleep;
exports.errorMessage = errorMessage;
exports.toInt = toInt;
/** Runs `fn` over `items` with at most `limit` promises in flight, preserving result order. */
async function mapWithConcurrency(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const workerCount = Math.max(1, Math.min(limit, items.length));
    const workers = Array.from({ length: workerCount }, async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index], index);
        }
    });
    await Promise.all(workers);
    return results;
}
/** De-duplicates while preserving first-seen order. */
function unique(items) {
    return [...new Set(items)];
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
/** Best-effort string form of an unknown thrown value. */
function errorMessage(error) {
    if (error instanceof Error) {
        return error.message;
    }
    try {
        return typeof error === 'string' ? error : JSON.stringify(error);
    }
    catch {
        return String(error);
    }
}
/** Parses an integer, returning `fallback` for anything that is not a finite number. */
function toInt(value, fallback = 0) {
    const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}
