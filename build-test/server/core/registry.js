"use strict";
/**
 * Cross-installation awareness.
 *
 * Every installation publishes its SubConfig to global Redis (on install/upgrade
 * and on every scheduler tick, which doubles as a heartbeat). Any installation
 * can then resolve flair sharing like Config.get_gets_flair_from() and
 * Config.get_gives_flair_to() did by scanning the config/ directory.
 *
 * Trust: anyone can install the app, so only trusted subreddits may use it (see
 * core/comments.ts and core/commands.ts). They are the hub subreddit, the
 * `trustedSubreddits` app setting, and the list kept in Redis, which the importer
 * seeds from the legacy config/ directory and hub moderators edit from the mod menu
 * (core/trust.ts). The `*` wildcard only expands to trusted subreddits, and only
 * trusted subreddits receive flair from others.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.Registry = void 0;
exports.isActiveConfig = isActiveConfig;
exports.resolveGetsFlairFrom = resolveGetsFlairFrom;
exports.resolveGivesFlairTo = resolveGivesFlairTo;
const constants_1 = require("./constants");
const keys_1 = require("../db/keys");
class Registry {
    kv;
    configuredTrusted;
    configCache = new Map();
    subsCache;
    trustedCache;
    /** `configuredTrusted`: the hub subreddit plus the trustedSubreddits app setting. */
    constructor(kv, configuredTrusted = []) {
        this.kv = kv;
        this.configuredTrusted = configuredTrusted;
    }
    /** Publishes a config snapshot and heartbeat. Skips the config write when nothing changed. */
    async publish(config, nowMs) {
        const key = keys_1.keys.config(config.subredditName);
        const previous = await this.kv.get(key);
        const comparable = (raw) => {
            if (!raw) {
                return undefined;
            }
            try {
                const { updatedAt: _ignored, ...rest } = JSON.parse(raw);
                return JSON.stringify(rest);
            }
            catch {
                return undefined;
            }
        };
        const serialized = JSON.stringify(config);
        if (comparable(previous) !== comparable(serialized)) {
            await this.kv.set(key, serialized);
        }
        await this.kv.zAdd(keys_1.keys.subRegistry(), { member: config.subredditName, score: nowMs });
        this.configCache.set(config.subredditName, config);
        this.subsCache?.set(config.subredditName, nowMs);
    }
    /** Every known subreddit (installed or imported) -> last heartbeat (epoch ms, 0 for imports). */
    async listSubs() {
        if (!this.subsCache) {
            const members = await this.kv.zRange(keys_1.keys.subRegistry(), 0, -1, { by: 'rank' });
            this.subsCache = new Map(members.map(({ member, score }) => [member, score]));
        }
        return this.subsCache;
    }
    /** Every trusted subreddit: the hub, the trustedSubreddits app setting and the Redis list. */
    async trustedSubs() {
        if (!this.trustedCache) {
            const listed = await this.kv.hKeys(keys_1.keys.trustedSubs());
            this.trustedCache = new Set([...this.configuredTrusted, ...listed].map((sub) => sub.toLowerCase()));
        }
        return this.trustedCache;
    }
    /** Whether `sub` may use the bot. */
    async isTrusted(sub) {
        return (await this.trustedSubs()).has(sub.toLowerCase());
    }
    /** The editable part of the trusted list (kept in Redis), sorted. */
    async listedTrustedSubs() {
        return (await this.kv.hKeys(keys_1.keys.trustedSubs())).map((sub) => sub.toLowerCase()).sort();
    }
    /** Adds and removes entries of the editable trusted list (see core/trust.ts). */
    async updateTrustedList(add, remove, by, nowMs) {
        if (add.length > 0) {
            const value = JSON.stringify({ by, at: new Date(nowMs).toISOString() });
            await this.kv.hSet(keys_1.keys.trustedSubs(), Object.fromEntries(add.map((sub) => [sub, value])));
        }
        if (remove.length > 0) {
            await this.kv.hDel(keys_1.keys.trustedSubs(), [...remove]);
        }
        this.trustedCache = undefined;
    }
    async getConfig(sub) {
        const name = sub.toLowerCase();
        if (!this.configCache.has(name)) {
            const raw = await this.kv.get(keys_1.keys.config(name));
            this.configCache.set(name, parseConfig(raw));
        }
        return this.configCache.get(name);
    }
    /** Loads many configs with a single MGET. */
    async getConfigs(subs) {
        const names = subs.map((sub) => sub.toLowerCase());
        const missing = names.filter((name) => !this.configCache.has(name));
        if (missing.length > 0) {
            const raws = await this.kv.mGet(missing.map((name) => keys_1.keys.config(name)));
            missing.forEach((name, index) => this.configCache.set(name, parseConfig(raws[index] ?? undefined)));
        }
        const configs = new Map();
        for (const name of names) {
            const config = this.configCache.get(name);
            if (config) {
                configs.set(name, config);
            }
        }
        return configs;
    }
    async getAllConfigs() {
        const subs = await this.listSubs();
        return [...(await this.getConfigs([...subs.keys()])).values()];
    }
    /** True when a live, enabled installation published a heartbeat recently. */
    async isActive(sub, nowMs) {
        const config = await this.getConfig(sub);
        const lastSeen = (await this.listSubs()).get(sub.toLowerCase()) ?? 0;
        return isActiveConfig(config, lastSeen, nowMs);
    }
    /**
     * Whether a subreddit may appear in cross-subreddit overviews (hub pages and DM
     * lookups). Subreddits that installed the app without being trusted are hidden;
     * legacy subreddits that never installed it keep showing their history.
     */
    async isListable(sub) {
        const name = sub.toLowerCase();
        if ((await this.trustedSubs()).has(name)) {
            return true;
        }
        return !(await this.getConfig(name))?.installed;
    }
    /** Config.get_gets_flair_from(): subs whose confirmations count toward `config`'s flair. */
    async resolveGetsFlairFrom(config) {
        return resolveGetsFlairFrom(config, await this.trustedSubs());
    }
    /** Config.get_gives_flair_to(): active subs that count confirmations made on `sub`. */
    async resolveGivesFlairTo(sub, nowMs) {
        const subs = await this.listSubs();
        const configs = await this.getConfigs([...subs.keys()]);
        return resolveGivesFlairTo(sub, [...configs.values()].filter((c) => isActiveConfig(c, subs.get(c.subredditName) ?? 0, nowMs)), await this.trustedSubs());
    }
}
exports.Registry = Registry;
function parseConfig(raw) {
    if (!raw) {
        return undefined;
    }
    try {
        return JSON.parse(raw);
    }
    catch {
        return undefined;
    }
}
function isActiveConfig(config, lastSeenMs, nowMs) {
    return Boolean(config?.installed && config.enabled && nowMs - lastSeenMs <= constants_1.ACTIVE_SUBREDDIT_WINDOW_MS);
}
/**
 * Pure version of Config.get_gets_flair_from(). A leading `*` expands to every
 * trusted subreddit except this one and the ones listed after the `*`.
 */
function resolveGetsFlairFrom(config, trusted) {
    const list = config.getsFlairFrom;
    if (list.length === 0) {
        return [];
    }
    if (list[0] === '*') {
        return [...trusted].filter((sub) => sub !== config.subredditName && !list.includes(sub)).sort();
    }
    return list.filter((sub) => sub !== config.subredditName);
}
/**
 * Pure version of Config.get_gives_flair_to(). `configs` should only contain active
 * subs. Only trusted subreddits receive flair from others.
 */
function resolveGivesFlairTo(sub, configs, trusted) {
    const name = sub.toLowerCase();
    return configs
        .filter((config) => {
        const list = config.getsFlairFrom;
        if (config.subredditName === name || list.length === 0 || !trusted.has(config.subredditName)) {
            return false;
        }
        // A leading wildcard counts every trusted sub except the ones listed after it;
        // otherwise only explicitly listed subs are counted.
        return list[0] === '*' ? trusted.has(name) && !list.includes(name) : list.includes(name);
    })
        .map((config) => config.subredditName);
}
