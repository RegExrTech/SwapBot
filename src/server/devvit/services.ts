/**
 * Builds the per-request Services bundle from the Devvit runtime context.
 */

import { context, reddit, settings } from '@devvit/web/server';

import { parseDiscordBotToken, parseGlobalSettings, parseSubConfig } from '../core/config';
import type { SettingsValues, SubredditMeta } from '../core/config';
import { Registry } from '../core/registry';
import { consoleLogger } from '../core/services';
import type { RedditPort, Services } from '../core/services';
import { errorMessage } from '../core/util';
import { SwapDb } from '../db/swapDb';
import { createDiscordBot } from './discord';
import { createHttpPort } from './http';
import { createKV } from './kv';
import { DevvitRedditPort } from './redditAdapter';

/**
 * The app account's username, asked from Reddit once per server instance. It isn't
 * saved in Redis, so after the account is renamed the next deploy uses the new name.
 */
let appUsernameMemo: string | undefined;

async function resolveAppUsername(port: RedditPort): Promise<string> {
  if (!appUsernameMemo) {
    try {
      appUsernameMemo = (await port.getAppUsername()).toLowerCase();
    } catch (error) {
      // Usually the same name. Not remembered, so the next request asks Reddit again.
      consoleLogger.warn(`getAppUser failed, falling back to the app slug: ${errorMessage(error)}`);
      return context.appSlug.toLowerCase();
    }
  }
  return appUsernameMemo;
}

async function resolveSubreddit(hint?: string): Promise<SubredditMeta> {
  let name = context.subredditName || hint || '';
  let id: string = context.subredditId || '';
  if (!name || !id) {
    const subreddit = await reddit.getCurrentSubreddit();
    name = name || subreddit.name;
    id = id || subreddit.id;
  }
  return { name: name.toLowerCase(), displayName: name, id };
}

async function readAllSettings(): Promise<SettingsValues> {
  try {
    return (await settings.getAll()) ?? {};
  } catch (error) {
    consoleLogger.error(`Unable to read settings, using defaults: ${errorMessage(error)}`);
    return {};
  }
}

/** Outbound HTTP for the legacy importer. Requires `permissions.http` with the host's domain. */
const http = createHttpPort();

export async function buildServices(subredditHint?: string): Promise<Services> {
  const kv = createKV();
  const port = new DevvitRedditPort();
  const [values, subreddit, appUsername] = await Promise.all([
    readAllSettings(),
    resolveSubreddit(subredditHint),
    resolveAppUsername(port),
  ]);
  const now = () => Date.now();
  const global = parseGlobalSettings(values);
  // The Discord bot's token is the secret discordBotToken setting (the same bot on every server).
  const discordToken = parseDiscordBotToken(values);
  return {
    reddit: port,
    kv,
    db: new SwapDb(kv),
    // The hub subreddit is always trusted.
    registry: new Registry(kv, [...global.trustedSubreddits, global.hubSubreddit]),
    http,
    discord: discordToken ? createDiscordBot(discordToken) : undefined,
    global,
    currentSub: subreddit.name,
    appUsername,
    now,
    log: consoleLogger,
    loadCurrentConfig: async () => parseSubConfig(values, subreddit, now()),
  };
}
