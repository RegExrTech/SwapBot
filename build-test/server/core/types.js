"use strict";
/**
 * Domain types shared by the SwapBot server.
 *
 * These mirror the data model of the legacy Python bot (swap.py / server.py)
 * so that imported data keeps working unchanged.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PLATFORMS = void 0;
exports.isPlatform = isPlatform;
exports.PLATFORMS = ['reddit', 'discord'];
function isPlatform(value) {
    return exports.PLATFORMS.includes(value);
}
