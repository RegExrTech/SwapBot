"use strict";
/**
 * Ports (interfaces) between the business logic and the Devvit platform.
 *
 * The core logic only talks to Reddit through `RedditPort` and to Redis through
 * `KV`, using plain data objects. src/server/devvit/ implements these on top of
 * `@devvit/web/server`; tests implement them in memory.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.consoleLogger = void 0;
exports.consoleLogger = {
    info: (message, ...details) => console.log(`[swapbot] ${message}`, ...details),
    warn: (message, ...details) => console.warn(`[swapbot] ${message}`, ...details),
    error: (message, ...details) => console.error(`[swapbot] ${message}`, ...details),
};
