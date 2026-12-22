/**
 * Text parsing helpers ported from swap.py.
 *
 * Everything in this file is pure so it can be unit tested without Devvit.
 */

/**
 * swap.py get_comment_text(): lowercases, trims, removes markdown escape
 * backslashes (e.g. `u\_name`) and normalizes `/user/` profile links to `/u/`.
 */
export function normalizeCommentText(body: string): string {
  return body
    .toLowerCase()
    .trim()
    .replace(/\\/g, '')
    .replace(/www\.reddit\.com\/user\//g, 'www.reddit.com/u/');
}

/**
 * Matches `u/<name>` tags. Unlike swap.py's `u\/([A-Za-z0-9_-]+)`, the lookbehind
 * prevents false positives such as `menu/foo` being read as a tag for `u/foo`.
 */
const USERNAME_TAG_PATTERN = /(?<![a-z0-9_])u\/([a-z0-9_-]+)/g;

/** Returns every username tagged in `text`, lowercased and in order of appearance (no `u/` prefix). */
export function extractUsernames(text: string): string[] {
  const normalized = text.toLowerCase().replace(/\/user\//g, '/u/');
  const names: string[] = [];
  for (const match of normalized.matchAll(USERNAME_TAG_PATTERN)) {
    if (match[1]) {
      names.push(match[1]);
    }
  }
  return names;
}

/**
 * swap.py get_username_from_text(): the first tagged username that is not in
 * `ignore`. Returns the bare lowercase name, or '' when nobody else was tagged.
 */
export function getUsernameFromText(text: string, ignore: Iterable<string> = []): string {
  const ignored = new Set<string>();
  for (const name of ignore) {
    ignored.add(name.toLowerCase());
  }
  for (const name of extractUsernames(text)) {
    if (!ignored.has(name)) {
      return name;
    }
  }
  return '';
}

/** True if `text` tags (`u/<name>`) any of `names`. */
export function mentionsAny(text: string, names: Iterable<string>): boolean {
  const wanted = new Set<string>();
  for (const name of names) {
    wanted.add(name.toLowerCase());
  }
  return extractUsernames(text).some((name) => wanted.has(name));
}

/** Strips a Reddit fullname prefix (`t1_abc` -> `abc`). */
export function bareId(id: string): string {
  return id.replace(/^t[1-6]_/, '');
}

/** Ensures a comment ID has the `t1_` prefix Devvit expects. */
export function commentFullname(id: string): string {
  return id.startsWith('t1_') ? id : `t1_${bareId(id)}`;
}

/** Ensures a post ID has the `t3_` prefix Devvit expects. */
export function postFullname(id: string): string {
  return id.startsWith('t3_') ? id : `t3_${bareId(id)}`;
}

/** The pieces of a Reddit permalink that the mod commands care about. */
export interface RedditLink {
  subreddit?: string;
  postId: string;
  commentId?: string;
}

/**
 * Parses links such as `https://www.reddit.com/r/<sub>/comments/<post>/<slug>/<comment>/`.
 * swap.py split the URL on `/` and used indices 6 and 8; this accepts the same
 * links plus variants without `www`, without a slug, or with query strings.
 */
export function parseRedditLink(url: string): RedditLink | undefined {
  const trimmed = url.trim().replace(/^<|>$/g, '');
  const match = /\/comments\/([a-z0-9]+)(?:\/[^/?#\s]*)?(?:\/([a-z0-9]+))?/i.exec(trimmed);
  if (!match || !match[1]) {
    return undefined;
  }
  const subreddit = /\/r\/([a-z0-9_]+)/i.exec(trimmed)?.[1]?.toLowerCase();
  const link: RedditLink = { postId: match[1].toLowerCase() };
  if (subreddit) {
    link.subreddit = subreddit;
  }
  if (match[2]) {
    link.commentId = match[2].toLowerCase();
  }
  return link;
}

/**
 * The comment ID in `input`: a link to a comment (any reddit.com link that includes
 * the comment), or a bare ID (`abc123` or `t1_abc123`). Undefined for anything else,
 * such as a link to a post.
 */
export function parseCommentReference(input: string): string | undefined {
  const text = input.trim().replace(/^<|>$/g, '');
  const bare = /^(?:t1_)?([a-z0-9]{1,13})$/i.exec(text);
  if (bare?.[1]) {
    return bare[1].toLowerCase();
  }
  return parseRedditLink(text)?.commentId;
}

/** Reddit's short share links (`reddit.com/r/<sub>/s/<code>`) redirect, so they don't contain the comment ID. */
export function isShortShareLink(input: string): boolean {
  return /reddit\.com\/r\/[a-z0-9_]+\/s\/[a-z0-9]+/i.test(input);
}

/**
 * Parses a `u/<name>` command argument (swap.py required the `u/` and took the
 * text after the last slash). Returns undefined if the token is not a username.
 */
export function parseUsernameToken(token: string): string | undefined {
  if (!token.toLowerCase().includes('u/')) {
    return undefined;
  }
  const name = token.split('/').pop()?.trim().toLowerCase() ?? '';
  return /^[a-z0-9_-]+$/.test(name) ? name : undefined;
}

/** Parses an `r/<name>` command argument. */
export function parseSubredditToken(token: string): string | undefined {
  const match = /^\/?r\/([a-z0-9_]+)\/?$/i.exec(token.trim());
  return match?.[1]?.toLowerCase();
}

/** Normalizes a username typed into a setting or form (`/u/Name`, `u/Name`, `@Name` -> `name`). */
export function normalizeUsername(raw: string): string {
  return raw
    .trim()
    .replace(/^@/, '')
    .replace(/^\/?u\//i, '')
    .replace(/\/$/, '')
    .toLowerCase();
}

/** Normalizes a subreddit typed into a setting (`/r/Name`, `r/Name` -> `name`). `*` is preserved. */
export function normalizeSubreddit(raw: string): string {
  return raw
    .trim()
    .replace(/^\/?r\//i, '')
    .replace(/\/$/, '')
    .toLowerCase();
}

/** Splits a comma- or newline-separated list, trimming and dropping empty entries. */
export function splitList(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** swap.py used `flair_word[:-1]` for the singular; only drop a trailing `s` so "Feedback" stays intact. */
export function singular(word: string): string {
  return word.endsWith('s') ? word.slice(0, -1) : word;
}

/** Formats a unix timestamp (seconds) as `YYYY-MM-DD` in UTC (swap.py format_swap_count). */
export function formatUtcDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

/** Reddit subjects are limited to 100 characters. */
export function truncateSubject(subject: string): string {
  return subject.length > 100 ? `${subject.slice(0, 97)}...` : subject;
}

/** "r/a, r/b and 3 more": at most five subreddits, for short messages such as toasts. */
export function shortSubredditList(subs: readonly string[]): string {
  const shown = subs.slice(0, 5).map((sub) => `r/${sub}`).join(', ');
  return subs.length > 5 ? `${shown} and ${subs.length - 5} more` : shown;
}

/** "1 user", "2 users". */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
