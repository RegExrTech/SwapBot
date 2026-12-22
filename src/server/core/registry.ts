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

import { ACTIVE_SUBREDDIT_WINDOW_MS } from './constants';
import { keys } from '../db/keys';
import type { KV } from '../db/kv';
import type { SubConfig } from './types';

export class Registry {
  private readonly configCache = new Map<string, SubConfig | undefined>();
  private subsCache: Map<string, number> | undefined;
  private trustedCache: Set<string> | undefined;

  /** `configuredTrusted`: the hub subreddit plus the trustedSubreddits app setting. */
  constructor(
    private readonly kv: KV,
    private readonly configuredTrusted: readonly string[] = [],
  ) {}

  /** Publishes a config snapshot and heartbeat. Skips the config write when nothing changed. */
  async publish(config: SubConfig, nowMs: number): Promise<void> {
    const key = keys.config(config.subredditName);
    const previous = await this.kv.get(key);
    const comparable = (raw: string | undefined) => {
      if (!raw) {
        return undefined;
      }
      try {
        const { updatedAt: _ignored, ...rest } = JSON.parse(raw) as SubConfig;
        return JSON.stringify(rest);
      } catch {
        return undefined;
      }
    };
    const serialized = JSON.stringify(config);
    if (comparable(previous) !== comparable(serialized)) {
      await this.kv.set(key, serialized);
    }
    await this.kv.zAdd(keys.subRegistry(), { member: config.subredditName, score: nowMs });
    this.configCache.set(config.subredditName, config);
    this.subsCache?.set(config.subredditName, nowMs);
  }

  /** Every known subreddit (installed or imported) -> last heartbeat (epoch ms, 0 for imports). */
  async listSubs(): Promise<Map<string, number>> {
    if (!this.subsCache) {
      const members = await this.kv.zRange(keys.subRegistry(), 0, -1, { by: 'rank' });
      this.subsCache = new Map(members.map(({ member, score }) => [member, score]));
    }
    return this.subsCache;
  }

  /** Every trusted subreddit: the hub, the trustedSubreddits app setting and the Redis list. */
  async trustedSubs(): Promise<Set<string>> {
    if (!this.trustedCache) {
      const listed = await this.kv.hKeys(keys.trustedSubs());
      this.trustedCache = new Set([...this.configuredTrusted, ...listed].map((sub) => sub.toLowerCase()));
    }
    return this.trustedCache;
  }

  /** Whether `sub` may use the bot. */
  async isTrusted(sub: string): Promise<boolean> {
    return (await this.trustedSubs()).has(sub.toLowerCase());
  }

  /** The editable part of the trusted list (kept in Redis), sorted. */
  async listedTrustedSubs(): Promise<string[]> {
    return (await this.kv.hKeys(keys.trustedSubs())).map((sub) => sub.toLowerCase()).sort();
  }

  /** Adds and removes entries of the editable trusted list (see core/trust.ts). */
  async updateTrustedList(add: readonly string[], remove: readonly string[], by: string, nowMs: number): Promise<void> {
    if (add.length > 0) {
      const value = JSON.stringify({ by, at: new Date(nowMs).toISOString() });
      await this.kv.hSet(keys.trustedSubs(), Object.fromEntries(add.map((sub) => [sub, value])));
    }
    if (remove.length > 0) {
      await this.kv.hDel(keys.trustedSubs(), [...remove]);
    }
    this.trustedCache = undefined;
  }

  async getConfig(sub: string): Promise<SubConfig | undefined> {
    const name = sub.toLowerCase();
    if (!this.configCache.has(name)) {
      const raw = await this.kv.get(keys.config(name));
      this.configCache.set(name, parseConfig(raw));
    }
    return this.configCache.get(name);
  }

  /** Loads many configs with a single MGET. */
  async getConfigs(subs: readonly string[]): Promise<Map<string, SubConfig>> {
    const names = subs.map((sub) => sub.toLowerCase());
    const missing = names.filter((name) => !this.configCache.has(name));
    if (missing.length > 0) {
      const raws = await this.kv.mGet(missing.map((name) => keys.config(name)));
      missing.forEach((name, index) => this.configCache.set(name, parseConfig(raws[index] ?? undefined)));
    }
    const configs = new Map<string, SubConfig>();
    for (const name of names) {
      const config = this.configCache.get(name);
      if (config) {
        configs.set(name, config);
      }
    }
    return configs;
  }

  async getAllConfigs(): Promise<SubConfig[]> {
    const subs = await this.listSubs();
    return [...(await this.getConfigs([...subs.keys()])).values()];
  }

  /** True when a live, enabled installation published a heartbeat recently. */
  async isActive(sub: string, nowMs: number): Promise<boolean> {
    const config = await this.getConfig(sub);
    const lastSeen = (await this.listSubs()).get(sub.toLowerCase()) ?? 0;
    return isActiveConfig(config, lastSeen, nowMs);
  }

  /**
   * Whether a subreddit may appear in cross-subreddit overviews (hub pages and DM
   * lookups). Subreddits that installed the app without being trusted are hidden;
   * legacy subreddits that never installed it keep showing their history.
   */
  async isListable(sub: string): Promise<boolean> {
    const name = sub.toLowerCase();
    if ((await this.trustedSubs()).has(name)) {
      return true;
    }
    return !(await this.getConfig(name))?.installed;
  }

  /** Config.get_gets_flair_from(): subs whose confirmations count toward `config`'s flair. */
  async resolveGetsFlairFrom(config: SubConfig): Promise<string[]> {
    return resolveGetsFlairFrom(config, await this.trustedSubs());
  }

  /** Config.get_gives_flair_to(): active subs that count confirmations made on `sub`. */
  async resolveGivesFlairTo(sub: string, nowMs: number): Promise<string[]> {
    const subs = await this.listSubs();
    const configs = await this.getConfigs([...subs.keys()]);
    return resolveGivesFlairTo(
      sub,
      [...configs.values()].filter((c) => isActiveConfig(c, subs.get(c.subredditName) ?? 0, nowMs)),
      await this.trustedSubs(),
    );
  }
}

function parseConfig(raw: string | null | undefined): SubConfig | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as SubConfig;
  } catch {
    return undefined;
  }
}

export function isActiveConfig(config: SubConfig | undefined, lastSeenMs: number, nowMs: number): boolean {
  return Boolean(config?.installed && config.enabled && nowMs - lastSeenMs <= ACTIVE_SUBREDDIT_WINDOW_MS);
}

/**
 * Pure version of Config.get_gets_flair_from(). A leading `*` expands to every
 * trusted subreddit except this one and the ones listed after the `*`.
 */
export function resolveGetsFlairFrom(config: SubConfig, trusted: ReadonlySet<string>): string[] {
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
export function resolveGivesFlairTo(
  sub: string,
  configs: readonly SubConfig[],
  trusted: ReadonlySet<string>,
): string[] {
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
