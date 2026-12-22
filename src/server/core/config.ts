/**
 * Settings parsing (the replacement for Config.py and wiki_helper.run_config_checker).
 *
 * Moderators edit these values in the app's install settings; their names and
 * types are declared in devvit.json and MUST stay in sync with SETTING below.
 * Multi-value settings use a friendly line format so mods don't have to write JSON:
 *
 *   flairTemplates / titles / ageTitles / discordRoles   one `<number>: <value>` per line
 *   messageThresholds                                    `<number>: <message>` per line
 *                                                        (`\n` inside a message = newline)
 *                                                        or a JSON object
 *   blackList / botAliases                               comma or newline separated usernames
 *   getsFlairFrom                                        comma separated subreddits, `*` first
 *                                                        means "all other subs except ..."
 *   titleBlackList                                       comma separated words
 */

import {
  DEFAULT_HUB_SUBREDDIT,
  DEFAULT_IGNORED_BOT_USERNAMES,
  DEFAULT_RECENT_PARTNER_WINDOW_HOURS,
  DEFAULT_SUPER_ADMINS,
} from './constants';
import { normalizeSubreddit, normalizeUsername, splitList } from './text';
import type { GlobalSettings, SubConfig, ThresholdMap } from './types';
import { unique } from './util';

/** Subreddit-scoped setting names (devvit.json `settings.subreddit`). */
export const SETTING = {
  enabled: 'enabled',
  flairWord: 'flairWord',
  modFlairWord: 'modFlairWord',
  displayModCount: 'displayModCount',
  confirmationText: 'confirmationText',
  flairThreshold: 'flairThreshold',
  postAgeThreshold: 'postAgeThreshold',
  flairTemplates: 'flairTemplates',
  modFlairTemplate: 'modFlairTemplate',
  titles: 'titles',
  ageTitles: 'ageTitles',
  titleBlackList: 'titleBlackList',
  blackList: 'blackList',
  getsFlairFrom: 'getsFlairFrom',
  commentValidator: 'commentValidator',
  boosterCheckCountThreshold: 'boosterCheckCountThreshold',
  boosterCheckHoursThreshold: 'boosterCheckHoursThreshold',
  boosterCheckMaxScore: 'boosterCheckMaxScore',
  messageThresholds: 'messageThresholds',
  botAliases: 'botAliases',
  confirmationDelaySeconds: 'confirmationDelaySeconds',
  discordRoles: 'discordRoles',
  discordModContactText: 'discordModContactText',
} as const;

/** App-scoped setting names (devvit.json `settings.global`, set with `devvit settings set`). */
export const GLOBAL_SETTING = {
  hubSubreddit: 'hubSubreddit',
  superAdmins: 'superAdmins',
  recentPartnerWindowHours: 'recentPartnerWindowHours',
  ignoredBotUsernames: 'ignoredBotUsernames',
  trustedSubreddits: 'trustedSubreddits',
  /** Secret: read only by devvit/services.ts, never part of GlobalSettings. */
  discordBotToken: 'discordBotToken',
} as const;

export type SettingsValues = Record<string, unknown>;

// ------------------------------------------------------------ primitives

function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    // select settings arrive as string arrays
    return value.map(String).join(',');
  }
  return value === undefined || value === null ? fallback : String(value);
}

function asNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(asString(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asNonNegativeInt(value: unknown, fallback: number): number {
  return Math.max(0, Math.trunc(asNumber(value, fallback)));
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    if (value.toLowerCase() === 'true') {
      return true;
    }
    if (value.toLowerCase() === 'false') {
      return false;
    }
  }
  return fallback;
}

// ------------------------------------------------------- list / map parsing

export function parseUsernameList(raw: unknown): string[] {
  return unique(splitList(asString(raw)).map(normalizeUsername).filter((name) => name.length > 0));
}

export function parseSubredditList(raw: unknown): string[] {
  return unique(splitList(asString(raw)).map(normalizeSubreddit).filter((name) => name.length > 0));
}

export function parseWordList(raw: unknown): string[] {
  return unique(
    asString(raw)
      .split(',')
      .map((word) => word.trim().toLowerCase())
      .filter((word) => word.length > 0),
  );
}

export interface ParseResult<T> {
  value: T;
  errors: string[];
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parses a threshold map. Accepts one `<number>: <value>` (or `<number>=<value>`)
 * per line, `#` comments, or a JSON object (the legacy config format).
 */
export function parseThresholdMap(raw: unknown, unescapeNewlines = false): ParseResult<ThresholdMap> {
  const text = asString(raw).trim();
  const value: ThresholdMap = {};
  const errors: string[] = [];
  if (!text) {
    return { value, errors };
  }
  const entries: Array<[string, string]> = [];
  if (text.startsWith('{')) {
    const json = parseJsonObject(text);
    if (!json) {
      return { value, errors: ['Could not parse the JSON object.'] };
    }
    for (const [key, entry] of Object.entries(json)) {
      entries.push([key, asString(entry)]);
    }
  } else {
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      const match = /^(\S+?)\s*[:=]\s*(.*)$/.exec(trimmed);
      if (!match) {
        errors.push(`"${trimmed}" is not in the form <number>: <value>.`);
        continue;
      }
      let entryValue = (match[2] ?? '').trim();
      if (unescapeNewlines) {
        entryValue = entryValue.replace(/\\n/g, '\n');
      }
      entries.push([match[1] ?? '', entryValue]);
    }
  }
  for (const [key, entryValue] of entries) {
    if (!/^\d+$/.test(key.trim())) {
      errors.push(`"${key}" is not a whole number.`);
      continue;
    }
    if (!entryValue) {
      errors.push(`The value for ${key} is empty.`);
      continue;
    }
    value[String(Number.parseInt(key, 10))] = entryValue;
  }
  return { value, errors };
}

/** Validates a regular expression the same way it is used at runtime. */
export function validateRegex(pattern: string): string | undefined {
  if (!pattern.trim()) {
    return undefined;
  }
  try {
    new RegExp(pattern, 'i');
    return undefined;
  } catch (error) {
    return `Invalid regular expression: ${(error as Error).message}`;
  }
}

/** Compiles the comment validator; returns undefined (no validation) if empty or invalid. */
export function compileCommentValidator(pattern: string): RegExp | undefined {
  if (!pattern.trim()) {
    return undefined;
  }
  try {
    // swap.py lowercased both the pattern and the comment. Lowercasing a pattern
    // breaks escapes such as \S or \D, so match case-insensitively instead.
    return new RegExp(pattern, 'i');
  } catch {
    return undefined;
  }
}

// ----------------------------------------------------------- config build

export interface SubredditMeta {
  name: string;
  displayName: string;
  id: string;
}

/** Builds a SubConfig from the installation's settings values. */
export function parseSubConfig(values: SettingsValues, meta: SubredditMeta, nowMs: number): SubConfig {
  const confirmationText = asString(values[SETTING.confirmationText]).trim();
  return {
    subredditName: meta.name.toLowerCase(),
    subredditDisplayName: meta.displayName || meta.name,
    subredditId: meta.id,
    installed: true,
    enabled: asBoolean(values[SETTING.enabled], true),
    flairWord: asString(values[SETTING.flairWord], 'Swaps').trim(),
    modFlairWord: asString(values[SETTING.modFlairWord]).trim(),
    displayModCount: asBoolean(values[SETTING.displayModCount], true),
    confirmationText: confirmationText || 'Added',
    flairThreshold: asNonNegativeInt(values[SETTING.flairThreshold], 0),
    postAgeThresholdDays: Math.max(0, asNumber(values[SETTING.postAgeThreshold], 0)),
    flairTemplates: parseThresholdMap(values[SETTING.flairTemplates]).value,
    modFlairTemplate: asString(values[SETTING.modFlairTemplate]).trim(),
    titles: parseThresholdMap(values[SETTING.titles]).value,
    ageTitles: parseThresholdMap(values[SETTING.ageTitles]).value,
    titleBlackList: parseWordList(values[SETTING.titleBlackList]),
    blackList: parseUsernameList(values[SETTING.blackList]),
    getsFlairFrom: parseSubredditList(values[SETTING.getsFlairFrom]),
    commentValidator: asString(values[SETTING.commentValidator]).trim(),
    boosterCheckCountThreshold: asNonNegativeInt(values[SETTING.boosterCheckCountThreshold], 0),
    boosterCheckHoursThreshold: asNonNegativeInt(values[SETTING.boosterCheckHoursThreshold], 0),
    boosterCheckMaxScore: asNonNegativeInt(values[SETTING.boosterCheckMaxScore], 0),
    messageThresholds: parseThresholdMap(values[SETTING.messageThresholds], true).value,
    discordRoles: parseThresholdMap(values[SETTING.discordRoles]).value,
    discordModContactText: asString(values[SETTING.discordModContactText]).trim(),
    botAliases: parseUsernameList(values[SETTING.botAliases]),
    confirmationDelaySeconds: asNonNegativeInt(values[SETTING.confirmationDelaySeconds], 30),
    updatedAt: nowMs,
  };
}

/** Builds GlobalSettings, falling back to the legacy hard-coded values. */
export function parseGlobalSettings(values: SettingsValues): GlobalSettings {
  const hub = normalizeSubreddit(asString(values[GLOBAL_SETTING.hubSubreddit]));
  const superAdmins = parseUsernameList(values[GLOBAL_SETTING.superAdmins]);
  const ignored = parseUsernameList(values[GLOBAL_SETTING.ignoredBotUsernames]);
  const hours = asNumber(values[GLOBAL_SETTING.recentPartnerWindowHours], DEFAULT_RECENT_PARTNER_WINDOW_HOURS);
  return {
    hubSubreddit: hub || DEFAULT_HUB_SUBREDDIT,
    superAdmins: superAdmins.length > 0 ? superAdmins : [...DEFAULT_SUPER_ADMINS],
    recentPartnerWindowSeconds: Math.max(0, Math.round(hours * 60 * 60)),
    ignoredBotUsernames: ignored.length > 0 ? ignored : [...DEFAULT_IGNORED_BOT_USERNAMES],
    trustedSubreddits: parseSubredditList(values[GLOBAL_SETTING.trustedSubreddits]).filter((sub) => sub !== '*'),
  };
}

/**
 * The token of SwapBot's Discord bot, from the secret discordBotToken app setting
 * ('' when it isn't set). The same bot is used on every Discord server.
 */
export function parseDiscordBotToken(values: SettingsValues): string {
  return asString(values[GLOBAL_SETTING.discordBotToken]).trim();
}

// ------------------------------------------------- settings validation API

export type SettingValidator = (value: unknown) => string | undefined;

function joinErrors(errors: string[]): string | undefined {
  return errors.length === 0 ? undefined : errors.slice(0, 5).join(' ');
}

/**
 * Validators wired to devvit.json `validationEndpoint`s (see main.ts). Each returns
 * an error message for the mod, or undefined when the value is acceptable.
 */
export const SETTING_VALIDATORS: Record<string, SettingValidator> = {
  'threshold-map': (value) => joinErrors(parseThresholdMap(value).errors),
  // The template IDs are also checked against the subreddit's templates (main.ts).
  'flair-templates': (value) => joinErrors(parseThresholdMap(value).errors),
  'flair-template': () => undefined,
  'message-thresholds': (value) => joinErrors(parseThresholdMap(value, true).errors),
  regex: (value) => validateRegex(asString(value)),
  'non-negative-number': (value) => {
    if (value === undefined || value === null || asString(value) === '') {
      return undefined;
    }
    const parsed = asNumber(value, Number.NaN);
    return Number.isFinite(parsed) && parsed >= 0 ? undefined : 'Please enter a number that is 0 or greater.';
  },
  'username-list': (value) => {
    const invalid = splitList(asString(value))
      .map(normalizeUsername)
      .filter((name) => !/^[a-z0-9_-]{2,20}$/.test(name));
    return invalid.length > 0 ? `Not valid usernames: ${invalid.slice(0, 5).join(', ')}` : undefined;
  },
  'subreddit-list': (value) => {
    const entries = parseSubredditList(value);
    const errors: string[] = [];
    entries.forEach((entry, index) => {
      if (entry === '*' && index !== 0) {
        errors.push('The * wildcard must be the first entry.');
      } else if (entry !== '*' && !/^[a-z0-9_]{2,21}$/.test(entry)) {
        errors.push(`"${entry}" is not a valid subreddit name.`);
      }
    });
    return joinErrors(errors);
  },
};

/**
 * The template IDs in a flair template setting (validators `flair-templates` and
 * `flair-template`), which main.ts checks against the subreddit's user flair templates
 * when the settings are saved.
 */
export function flairTemplateIdsInSetting(kind: string, value: unknown): string[] {
  if (kind === 'flair-templates') {
    return Object.values(parseThresholdMap(value).value);
  }
  const id = kind === 'flair-template' ? asString(value).trim() : '';
  return id ? [id] : [];
}
