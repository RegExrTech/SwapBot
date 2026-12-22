"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.pickThreshold = pickThreshold;
/**
 * Returns the value for the highest threshold that is <= `value`, or '' if none.
 * This is swap.py's get_flair_template(), get_age_title() and get_discord_role().
 */
function pickThreshold(map, value) {
    if (!map) {
        return '';
    }
    let picked = '';
    const thresholds = Object.keys(map)
        .map((key) => Number.parseInt(key, 10))
        .filter((key) => Number.isFinite(key))
        .sort((a, b) => a - b);
    for (const threshold of thresholds) {
        if (threshold > value) {
            break;
        }
        picked = map[String(threshold)] ?? picked;
    }
    return picked;
}
