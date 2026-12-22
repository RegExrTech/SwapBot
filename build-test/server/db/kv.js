"use strict";
/**
 * The subset of the Devvit Redis client that SwapBot uses.
 *
 * In production this is backed by Devvit's `redis.global` client (see
 * src/server/devvit/kv.ts), so every installation reads and writes the same
 * keyspace. Tests use an in-memory implementation of the same interface.
 */
Object.defineProperty(exports, "__esModule", { value: true });
