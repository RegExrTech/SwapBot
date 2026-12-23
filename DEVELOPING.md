# SwapBot developer guide

SwapBot is a port of the legacy Python SwapBot (`swap.py` + the `server.py` JSON
database) to [Devvit Web](https://developers.reddit.com/docs/), Reddit's developer
platform. Users tag the bot and their trade partner in a trade thread; when the
partner replies, both get credit, their flair is updated on every subreddit that
shares flair, and their confirmation history is published to wiki pages.

This guide is for developers. [README.md](README.md) is the app's page in Reddit's
App Directory, written for moderators.

> **Why Devvit Web instead of a Blocks `main.tsx`?** Devvit has deprecated Blocks
> and `@devvit/public-api` (where `src/main.tsx` came from) in favour of Devvit
> Web. In Devvit Web, `devvit.json` declares the triggers, scheduler tasks, menus
> and the per-subreddit **install settings** (the replacement for
> `config/<sub>.json`), and a small server handles them. The "main" file is
> [`src/server/main.ts`](src/server/main.ts). It has no JSX, so it is `.ts`.

[TOC]

## Layout

Path                                                       | What it is                                                | Legacy counterpart
---------------------------------------------------------- | --------------------------------------------------------- | ------------------
[`devvit.json`](devvit.json)                               | App manifest: permissions, triggers, cron, menus, settings | `config/<sub>.json`, wiki config page, `runner_swap.py`
[`src/server/main.ts`](src/server/main.ts)                 | Entry point: every Devvit endpoint                         | `swap.py main()`
[`src/server/core/comments.ts`](src/server/core/comments.ts) | Comment pipeline: classify, track, confirm, reply        | `handle_comment`, `set_active_comments_and_messages`
[`src/server/core/validation.ts`](src/server/core/validation.ts) | Invocation checks, in the original order              | first half of `handle_comment`
[`src/server/core/flair.ts`](src/server/core/flair.ts)     | Flair calculation and updates                              | `update_flair`, `update_single_user_flair`
[`src/server/core/wiki.ts`](src/server/core/wiki.ts)       | Confirmation wiki pages + hub overview                     | `format_swap_count*`, `wiki_helper.update_confirmation_page`
[`src/server/core/booster.ts`](src/server/core/booster.ts) | Flair-booster alerts                                       | `check_booster_count`
[`src/server/core/commands.ts`](src/server/core/commands.ts) | `$add`, `$transfer`, `$batch`, `$remove`, feedback lookups | `handle_manual_adjustment` & co.
[`src/server/core/inbox.ts`](src/server/core/inbox.ts)     | DM polling and command routing                             | message half of `main()`
[`src/server/core/scheduler.ts`](src/server/core/scheduler.ts) | Per-minute queue processing, heartbeat, import steps  | `runner_swap.py` loop
[`src/server/core/registry.ts`](src/server/core/registry.ts) | Cross-installation config awareness and trust            | `Config.get_gets_flair_from` / `get_gives_flair_to`
[`src/server/core/trust.ts`](src/server/core/trust.ts)     | Editing the trusted-subreddit list from the hub's mod menu | `config/` files RegExr added
[`src/server/core/admins.ts`](src/server/core/admins.ts)   | DM command admins, assigned per subreddit from the hub     | `admins` in `config/<sub>.json`
[`src/server/core/announcements.ts`](src/server/core/announcements.ts) | Messages from the hub to subreddits' modmail | `tools/announcement.py`
[`src/server/core/config.ts`](src/server/core/config.ts)   | Settings parsing + validation                              | `Config.py`, `wiki_helper.run_config_checker`
[`src/server/core/importer.ts`](src/server/core/importer.ts) | In-app loader for the legacy database                    | —
[`src/server/core/readiness.ts`](src/server/core/readiness.ts) | "Import complete" gate                                 | —
[`src/server/core/installs.ts`](src/server/core/installs.ts) | DMs the super admins when a subreddit installs the app | —
[`src/server/db/swapDb.ts`](src/server/db/swapDb.ts)       | Transaction database on Redis                              | `server.py`
[`src/server/db/keys.ts`](src/server/db/keys.ts)           | Redis key schema (the external contract)                   | `database/*.json` layout
[`src/server/devvit/`](src/server/devvit/)                 | Adapters to `@devvit/web/server` (Reddit API, Redis, settings, fetch) and the Discord REST API | PRAW, `requests`
[`src/server/discord/servers.ts`](src/server/discord/servers.ts) | Discord servers linked to subreddits (hub mod menu)  | `Discord/config/<sub>.json`
[`src/server/discord/confirmations.ts`](src/server/discord/confirmations.ts) | Trades confirmed on Discord, feedback lookups | `Discord/confirm_transaction.py`
[`src/server/discord/pairing.ts`](src/server/discord/pairing.ts) | Linking Discord and Reddit accounts                  | `Discord/pair_discord.py` (the identity confirmer)
[`src/server/discord/roles.ts`](src/server/discord/roles.ts) | Discord roles by score                                   | `assign_role.py`, `get_discord_role`
[`src/server/discord/sync.ts`](src/server/discord/sync.ts) | The hub's per-minute Discord step                          | `runner_confirm_transaction.py`, `runner_pair_discord.py`
[`src/server/__tests__/`](src/server/__tests__/)           | In-memory fakes + end-to-end tests                         | —
[`scripts/import_legacy_db.py`](scripts/import_legacy_db.py) | Converts the legacy JSON DB into the import file          | —
[`README.md`](README.md)                                   | The app's App Directory page, for moderators               | —
[`TERMS.md`](TERMS.md), [`PRIVACY.md`](PRIVACY.md)         | Terms of use and privacy policy (required for apps that use fetch) | —

The business logic in `core/`, `db/` and `discord/` never imports Devvit; it talks
to Reddit, Redis and Discord through the interfaces in `core/services.ts` and
`db/kv.ts`. Only `src/server/devvit/` and `main.ts` touch `@devvit/web`.

## How it works

```mermaid
flowchart TD
  C["New comment"] -->|onCommentCreate| K{"Classify"}
  K -->|"tags the bot"| I["Invocation"]
  K -->|"partner replies to an invocation"| R["Response"]
  K -->|"otherwise"| X["Ignore"]
  I --> P["Pending queue: wait confirmationDelaySeconds, and until the legacy import is complete"]
  R --> P
  P -->|"invocation"| V1["Validate"]
  V1 -->|"invalid"| E["Reply with the reason"]
  V1 -->|"valid"| T["Reply: now being tracked"]
  P -->|"response"| V2["Re-validate the invocation"]
  V2 --> D[("Global Redis: record both sides")]
  D --> F["Set flair on this subreddit and reply"]
  D --> Q["Queue flair and wiki refresh for this sub and every sub that gets flair from it"]
  Q -->|"each sub's per-minute task"| W["Flair, threshold DMs, wiki page"]
  W --> O["Queue hub overview"]
  O -->|"hub installation"| H["r/RegExrSwapBot/wiki/confirmations/user"]
```

### Comments (stateless)

The bot no longer keeps a list of comments to poll. Devvit calls
`/internal/triggers/on-comment-create` for **every** new comment, and the comment
is classified once:

1. **Response** – its direct parent tags the bot, or the author is the tagged
   partner of a still-open invocation further up the thread (the legacy bot
   accepted any reply in the invocation's comment tree). Replies that *also*
   tag the bot are treated as responses, not new invocations, like the legacy
   bot did. Only the partner tagged in the invocation can confirm; everyone
   else's replies are ignored. A deeper reply that tags the bot **and a
   different partner** confirms the open invocation and also starts a new one.
2. **Invocation** – it tags the bot (or one of the subreddit's `botAliases`). It
   is validated with the legacy checks and messages, then answered with either
   the problem or "This comment is now being tracked".
3. Anything else is ignored.

Invocations and responses wait `confirmationDelaySeconds` (default 10) in a
pending queue before they are processed, so AutoModerator and the spam filter
can remove comments first. The legacy bot got this for free because it ran
30–120 seconds after comments were posted; removed invocations get the legacy
"your comment has been removed" reply instead of a public "now being tracked".
At confirmation time the invocation is re-validated, the transaction is recorded
for both users (duplicate and "too recent" checks are unchanged from
`server.py`), flair is updated on the current subreddit and the reply lists the
new flair. Failed items are retried with exponential backoff for about 10 hours,
so a Reddit or Redis outage delays confirmations instead of losing them.

Small Redis records make this idempotent even if Devvit delivers a trigger more
than once: each invocation's status (`tracked`/`rejected`/`confirmed`), the open
invocations per post, and per-invocation / per-user-pair locks.

### Global awareness, trust and flair sharing

Every installation publishes its settings to global Redis on install/upgrade and
on every scheduler tick (which also serves as a heartbeat). Any installation can
then resolve `getsFlairFrom` and the reverse "gives flair to" relation, like
`Config.py` did by scanning `config/`.

**Anyone can install a published app**, so only **trusted subreddits** can use
SwapBot. On any other subreddit the app installs, but every comment that tags the
bot gets "Sorry, but this subreddit is not authorized to use this bot. Please
have a moderator reach out to u/RegExr to get started." and is never tracked.
The check runs every time the bot is about to reply, so a subreddit that loses
its trusted status stops getting confirmations right away. Its mod tools and DM
commands are refused the same way, and it never receives flair from other
subreddits.

A subreddit is trusted when it is:

* the hub subreddit (`hubSubreddit`, r/RegExrSwapBot by default);
* on the trusted list kept in Redis. The legacy import adds every subreddit that
  had a `config/*.json` (like the legacy bot, where only subreddits RegExr gave a
  config file were counted), and moderators of the hub edit the list with the
  **SwapBot: trusted subreddits** mod menu item: it shows the current list, one
  subreddit per line, and saving replaces it. Devvit can't limit a menu item to
  one subreddit, so the item shows up everywhere but only works on the hub;
* in the `trustedSubreddits` app setting (`npx devvit settings set trustedSubreddits`),
  which only the developer can change. Unlike the Redis list, it is shared by
  every installation even without global Redis.

The `*` wildcard in `getsFlairFrom` only expands to trusted subreddits; explicitly
listed subreddits are the listing subreddit's own choice. The hub overview page
and DM lookups leave out installed subreddits that aren't trusted (legacy
subreddits that never installed the app keep showing their history).

Cross-subreddit work is never done directly. It is queued for the installation
that owns the target subreddit (`swapbot:v2:q:flair:<sub>`), which drains its
queue every minute. This keeps every flair and wiki write inside the subreddit
whose installation performs it, so it works even if Devvit restricts apps to the
subreddit they run in. The hub overview pages (`r/RegExrSwapBot/wiki/confirmations/<user>`)
are regenerated from the database by the hub's installation.

### DMs and moderator tools

Devvit has no DM trigger, so `poll-inbox` reads the app account's unread messages
about once a minute, up to five pages of 100 per poll (all installations share one
inbox, which also receives every username mention; a global lock rate-limits
polling). Because every subreddit now shares one bot account:

* `$add` and `$remove` use the subreddit in the link.
* `$batch u/<user> <n> [r/<sub>]` and `$transfer u/<old> u/<new> [r/<sub>]` accept
  an optional subreddit; without it, the sender's only admin subreddit is used.
* Commands run in the target subreddit's installation and the result is sent back
  by DM. Senders must be **DM command admins** for that subreddit or global
  `superAdmins` (who also skip the modmail notification, like u/RegExr did).
  Moderators of the hub edit the DM command admins with the **SwapBot: DM
  command admins** mod menu item on r/RegExrSwapBot: it shows the current list,
  one admin per line (for example `u/modone r/knife_swap r/edcexchange`), and
  saving replaces it. The legacy import carries over each `config/<sub>.json`
  `admins` list. Subreddits can't change this themselves. Commands never run
  twice, even if a run crashes halfway.
* Any other DM mentioning `u/<name>` in its **body** gets that user's overview
  across every subreddit, or the full history for one subreddit if the DM
  mentions `r/<sub>`. (Devvit does not expose DM subjects, so names in the
  subject are not seen, and replies are titled "re: SwapBot".)
* The moderator invitation the app account receives when a subreddit installs
  the app gets no reply. Devvit reports it as a DM from the installing moderator,
  so without this check that moderator would get an unprompted answer (swap.py
  special-cased the invitation too).
* A DM that says `unlink discord` unlinks the sender's Discord account (see
  "Discord" below).

When a subreddit installs the app, every super admin gets a DM from the app
account saying who installed it and whether the subreddit is on the trusted list
yet (with how to add it). A trigger delivered twice sends only one message.

The same commands are in the subreddit's mod menu ("SwapBot: …" items, plus
"remove this confirmation" on comments), but only for its moderators who are also
its DM command admins (called "SwapBot admins" in what moderators see) or super
admins. Other moderators are told "Only SwapBot admins are authorized to use this
command" when they open the item, and DM senders get the same error. Two more
items are for SwapBot admins only:

* "Refresh everyone's flair" (`tools/assign_all_flair.py`) queues every user with
  confirmations on the subreddit in `q:flair-all:<sub>`. The installation works
  through 30 of them per scheduler run, after all its other work, and only sets
  flair, like the legacy script: wiki pages are left alone and threshold messages
  aren't sent (they never went out before, see below, so everyone sitting at a
  threshold score would be messaged).
* "Remove a user's history" (`tools/remove_user.py`) deletes the user's record on
  the subreddit. Their partners keep their side of each trade.

The transfer form also has an "on every subreddit" option (`tools/copy_user.py`
with `all`) for super admins: it moves the history on every subreddit where the
old account has one, and the other installations refresh flair through their
flair queues.

Every moderator can use "refresh a user's flair", and "process this comment" on
comments: like `tools/add_comment.py`, it handles a comment the bot missed (posted
before the app was installed, say) as if it had just been posted. It goes through
the pending queue with the usual checks, and leaves comments the bot already
handled alone. "Process comments" in the subreddit menu does the same for up to 50
pasted links or comment IDs at once (short `/s/` share links don't contain the
comment, so they are refused with a hint).

Six items only work on the hub subreddit: "legacy data import" (for
`superAdmins`), and, for the hub's moderators, "trusted subreddits", "DM command
admins", "Discord servers", "unlink a Discord account"
(`tools/remove_username_pairing.py`, by Reddit username or Discord user ID) and
"message subreddits" (`tools/announcement.py`). "Message subreddits" queues the
message in `q:announce:<sub>` for each listed subreddit with a live installation,
which posts it to its own modmail on its next run, even before the legacy import
finishes. Its "To" starts out with every trusted, live installation except the
hub. Settings changes reach the other installations within a minute (each
installation republishes its settings on every scheduler run).

### Discord

The legacy Discord scripts read Discord channels through Discord's REST API every
10 seconds, so the app makes the same calls itself: there is no separate Discord
bot or database server any more. Once a minute, the hub's installation
([`discord/sync.ts`](src/server/discord/sync.ts)) goes through every server on the
hub's **Discord servers** list, using SwapBot's Discord bot (the same bot on every
server):

* **Confirmation channel.** A user tags their trade partner and links (or gives
  the ID of) the listing in one of the server's buy/sell/trade channels; one of
  them must have posted it. The bot asks the partner to reply, and the partner's
  reply records the trade for both of them on the server's subreddit, with the
  same duplicate and 6-hour rules as Reddit. The bot's texts are the legacy ones.
* **Feedback channel.** Tagging a user lists their trades on that subreddit.
* **Pairing channel** (replaces the identity confirmer). A user posts their
  Reddit username, the app account DMs that Reddit account a code, and the user
  posts the code back in the channel within 30 minutes. Only the Reddit account's
  owner can read the code, so this proves they hold both accounts. Linked
  accounts' trades count together (flair, roles, wiki pages), the server's
  verified role is added, and the Reddit account is told how to undo the link.
  Posting again re-adds the role; posting `unpair` in the channel, or DMing
  `unlink discord` to the app account on Reddit, unlinks (hub moderators can also
  unlink accounts from the mod menu).
* **Roles.** Whenever a user's score may have changed on a subreddit with a
  Discord server (a confirmation on Reddit or Discord, a new link), the hub adds
  the role for the highest `discordRoles` threshold they reached. Lower roles are
  kept, and nothing is removed when an account is unlinked, like the legacy bot.

The bot only answers messages that people posted in the last two days (not other
bots or system messages), and a message counts as handled once the bot has
replied to it or marked it in Redis. A trade's outcome is saved before the bot
announces it, so a reply that fails is sent on the next run without recording the
trade twice.

Discord IDs identify Discord users in the database (`tx:<sub>:discord:<id>`), and
links are `alias:*` hashes, as in the legacy database. A Reddit username or
Reddit trade count only reaches Discord after its owner links their account from
Discord ([PRIVACY.md](PRIVACY.md)); Discord trade lists show Reddit trades as
links, without partner usernames.

## Setup

1. Install dependencies (Node 22+): `npm install`. The `@devvit/web` and
   `devvit` versions are pinned to 0.15.x, the version this port was checked
   against.
2. Log in: `npx devvit login`.
3. Pick the app name in `devvit.json` (`"name"`, 3–20 lowercase characters). It
   becomes the bot's username (`u/<name>`), which users will tag. The published
   app is `swapbot` (u/SwapBot).
4. **Global Redis.** The app keeps its database in `redis.global`, which every
   installation shares. Reddit enables it per app (it is enabled for this one);
   without it every Redis call fails (typically `FAILED_PRECONDITION`) and the bot
   does nothing. Keep `USE_GLOBAL_REDIS = true` in
   [`src/server/devvit/kv.ts`](src/server/devvit/kv.ts).
5. App-wide settings (defaults match the legacy bot):

   ```shell
   npx devvit settings set hubSubreddit            # default RegExrSwapBot
   npx devvit settings set superAdmins             # default regexr
   npx devvit settings set recentPartnerWindowHours  # default 6
   npx devvit settings set ignoredBotUsernames
   npx devvit settings set trustedSubreddits       # subreddits that may use the bot
   npx devvit settings set discordBotToken         # secret; see "Setting up Discord"
   ```

6. Verify and try it: `npm run check && npm test`, then
   `npm run build && npx devvit playtest <test-subreddit>`. The bot only queues
   work until the legacy import is complete (below); on a test deployment, open
   "SwapBot: legacy data import" on the hub subreddit and choose **Start
   processing now**.
7. Upload with `npm run deploy` and install the app on the hub subreddit (set
   **Enable SwapBot** off on the hub if it should not confirm trades itself).
8. Publish the [terms](TERMS.md) and [privacy policy](PRIVACY.md), which Reddit
   requires from apps that use fetch: paste them into the wiki pages
   `swapbot/terms` and `swapbot/privacy` on r/RegExrSwapBot (editable by mods
   only; [README.md](README.md) links there), and link those pages in the app's
   details on developers.reddit.com.
9. Publish the app with `npm run launch`. It is submitted for review as a public
   app, listed in the App Directory, so each subreddit's moderators install it
   themselves; [README.md](README.md) is its page there. Set its display name
   (SwapBot) in the app's settings on developers.reddit.com. A subreddit can use
   the bot once it is on the trusted list (**SwapBot: trusted subreddits** on the
   hub; the import adds the legacy subreddits); its DM command admins are
   assigned with **SwapBot: DM command admins**.

   Publishing also sends the project's source to Reddit for review: everything in
   the project directory except what the root `.gitignore` and `sourceIgnores` in
   `devvit.json` exclude (and `node_modules/`, `.env` and `.git/`). `sourceIgnores`
   keeps out `legacy_impl/` (the old bot, whose config files hold credentials) and
   `*.jsonl` (import and backfill files, which hold user data).

### Setting up Discord

1. SwapBot uses one Discord bot on every server. Invite it to each server. It
   needs the **Message Content** intent (Discord developer portal) and these
   permissions in each server: View Channels, Read Message History, Send
   Messages, Manage Roles (its role must be above the roles it hands out) and
   Manage Messages (to delete timed-out link requests).
2. Put the bot's token in the secret `discordBotToken` app setting: run
   `npx devvit settings set discordBotToken` and paste just the token. Only the
   developer can set or read it, and the app never logs or stores it anywhere
   else. Until it is set, the hub's logs say so on every run.
3. On r/RegExrSwapBot, open **SwapBot: Discord servers**. One line per subreddit
   (the import adds the legacy servers):

   ```text
   r/knife_swap server=<id> confirmations=<channel> feedback=<channel> pairing=<channel> log=<channel> verified-role=<role> bst=<channel>,<channel>
   ```

   Only `server` is required; leave out a channel to turn that feature off. The
   form points out a missing bot token and subreddits that aren't trusted (their
   servers are skipped). The list lives on the hub because the server decides
   where the bot hands out roles.
4. Each subreddit sets **Discord roles by score** and, optionally, **Discord:
   moderator contact text** in its install settings.
5. **Switching over:** stop the legacy `Discord/runner_confirm_transaction.py`
   and `Discord/runner_pair_discord.py` processes before the app starts reading
   the same channels (both would answer), and `server.py` once nothing uses it.
   The app only recognizes earlier replies from its own bot. If that is the
   legacy bot, it doesn't answer messages twice; otherwise messages from the last
   two days that the legacy bot already answered are answered again. Messages
   more than two days old are always ignored.
   Pending legacy link requests are dropped; those users just post their Reddit
   username again.

### Trying it on a test subreddit

Every installation of an app shares one database, and the hub's wiki holds the
overview pages, so never test with the published app. Use a separate test app: a
different `name` in `devvit.json` and `package.json`, with global Redis enabled
by Reddit for it too (see Setup) and its `hubSubreddit` set to a test subreddit.

1. If your Reddit username is not `regexr`, make yourself a super admin:
   `npx devvit settings set superAdmins` (comma-separated usernames).
2. Trust the test subreddit: on the hub subreddit, open **SwapBot: trusted
   subreddits** and add it to the list (or use `npx devvit settings set trustedSubreddits`).
   Testing on the hub subreddit itself also works; it is always trusted.
3. Run `npm run dev` (or `npm run build && npx devvit playtest r/<test-subreddit>`).
   Playtest streams the app's logs; otherwise use `npx devvit logs r/<test-subreddit>`.
   `npm run dev` rebuilds the server whenever a source file changes. Playtest only
   updates its own subreddit: any other subreddit (such as the hub) runs the
   version last uploaded and installed there (`npm run deploy`, then
   `npx devvit install r/<subreddit>`).
4. On the hub subreddit, open the moderator menu item **SwapBot: legacy data
   import**, turn on **Start processing now**, and submit (once: it applies to
   every subreddit). Without this the bot queues every comment and never replies
   (the logs say so).
5. Optional: set the subreddit setting **Processing delay (seconds)** to 0 so the
   bot replies right away instead of within 30–90 seconds.
6. Test with two accounts. Account A makes a post. Account B comments on it,
   tagging the bot and A: `u/<app name> u/<A>`. The bot replies "This comment is
   now being tracked". A replies to B's comment, and the bot answers "Added",
   sets both users' flair and queues their wiki pages. The bot's username is the
   app name from `devvit.json`, so here it's your test app's name.

A comment that only tags the bot, tags someone who isn't a real account, or is
on a post neither user wrote gets a reply explaining what's wrong, so any reply
means the bot is working. "Not authorized to use this bot" means the subreddit
isn't trusted yet (step 2).

### Migrating the legacy data and settings

Until the legacy database is imported, recalculating anyone's flair would
overwrite it with a count from an empty database. So the app starts in a
**waiting** state: comments wait in the pending queue, DMs stay unread, and no
flair or wiki page is touched. Devvit's Redis cannot be reached from outside the
app, so the app loads the data itself, for every subreddit at once, from one file:

1. From the old `SwapBot-master` directory, run this project's copy of the script.
   It reads `database/`, `config/` and `Discord/` from the current directory.

   ```shell
   python3 <this project>/scripts/import_legacy_db.py --dry-run          # statistics only
   python3 <this project>/scripts/import_legacy_db.py --output swapbot-import.jsonl
   ```

   Don't keep a separate copy of the script in the old directory. It has to match
   the app's `KEY_PREFIX`, and the app refuses files made for another prefix.

   The file has one Redis command per line. It covers `database/*-swaps.json`
   (every subreddit and shard), `Discord/paired_usernames.json`, a config
   snapshot, a **trusted** entry and the DM command admins (its `admins` list)
   for each `config/*.json` (retired subreddits that only have database files are
   not trusted, as in the legacy bot), the Discord server list from
   `Discord/config/*.json`, and `confirmed` statuses for invocations from the
   last 200 days so that later replies under them are ignored. It never copies
   the credentials stored in `config/*.json` or `Discord/config/*.json`.
2. **Upload the file and get its host approved.**
   - Upload the file as a Discord attachment, in a channel only you can see. The
     legacy database makes a file of about 450 MB, too big for GitHub, and files
     that size need Discord Nitro.
   - Make sure `cdn.discordapp.com` is in `permissions.http.domains` in
     `devvit.json` and in README.md's Fetch domains.
   - Deploy, and wait for Reddit to approve the domain:

     ```json
     "http": { "enable": true, "domains": ["discord.com", "cdn.discordapp.com"] }
     ```

   - Right before importing, copy the attachment's link (right-click the file,
     then Copy Link). Discord's links stop working after a few hours.

   The app reads the file 1 MB at a time with HTTP range requests, which Discord
   and most web servers support. Without them it still works, but downloads the
   whole file for every piece, which only suits small files.
3. As a super admin, open **SwapBot: legacy data import** on r/RegExrSwapBot (the
   hub subreddit) and submit the file's URL. Devvit stops every request after
   about 30 seconds, so the hub's installation imports the file in back-to-back
   steps of about 20 seconds, in the background, saving its position as it goes;
   reopen the form to see the progress. A failed step is retried; after five
   failures in a row the import stops. Submitting the same URL again, or a new
   link to the same file (such as a freshly copied Discord link), continues where
   it stopped; a link to a different file starts a new import. When it finishes,
   the app starts processing the queued comments and DMs everywhere and the super
   admin gets a DM. Remove the file host from `domains` once you're done, including
   any backfill (keep `discord.com`).

#### Backfilling

Versions of `import_legacy_db.py` before the fix skipped legacy transactions without
a post ID: old trades that the legacy bot counted like any other and listed as
`<sub>/ - u/<partner>`, with no date. The production import ran with that bug, so
users with such trades were shown lower scores. To add them to the live bot:

1. Run the script with `--backfill`, from the same directory and on the same
   `database/` as the import:

   ```shell
   python3 <this project>/scripts/import_legacy_db.py --backfill --dry-run    # statistics only
   python3 <this project>/scripts/import_legacy_db.py --backfill --output swapbot-backfill.jsonl
   ```

   Each line holds one user's skipped transactions, with the fields a full import
   now writes, for example
   `["BACKFILL", "pkmntcgtrades", "reddit", "nolatcg", "||wastedyu6", "{\"t\":0,\"i\":0}"]`.
   Nothing else is in the file.
2. Upload it and submit its URL in **SwapBot: legacy data import**, as above. The
   bot keeps running meanwhile. Once the bot is live, the form only accepts backfill
   files: importing the full file again would undo everything changed since launch
   (legacy counts, removed confirmations, the hub's lists).

For each line, the app ([`core/importer.ts`](src/server/core/importer.ts)):

* skips the user if they no longer have a record on that subreddit (their history
  was transferred or removed since launch), and lists them in the DM it sends when
  it's done;
* adds the transactions. Adding the same fields twice changes nothing, so the file
  can safely be submitted again;
* refreshes the user, like after a confirmation, only if the app has calculated
  their flair since launch. It caches every user's account age the first time, and
  the import never wrote those keys. Everyone else still shows the old bot's flair
  and wiki page, which already counted these trades.

Install settings must be entered by each subreddit's mods (Devvit settings are
the source of truth now). `--print-settings` prints every subreddit's legacy
values in the settings' format. Put the subreddit's **old bot username** in
`botAliases` so users who still tag the old bot are understood. Mods who set
`messageThresholds` should know these DMs will now actually be sent (see
"Differences").

## Settings

Subreddit settings (Mod Tools → Installed apps → SwapBot → Settings):

Setting                       | Legacy config key           | Format
----------------------------- | --------------------------- | ------
`enabled`                     | `disabled` (inverted)       | toggle
`flairWord`                   | `flair_word`                | text
`modFlairWord`                | `mod_flair_word`            | text
`displayModCount`             | `display_mod_count`         | toggle
`modFlairTemplate`            | `mod_flair_template`        | user flair template ID (checked when saved)
`confirmationText`            | `confirmation_text`         | text (default `Added`)
`flairThreshold`              | `flair_threshold`           | number
`postAgeThreshold`            | `post_age_threshold`        | days
`flairTemplates`              | `flair_templates`           | one `<count>: <template ID>` per line (IDs checked when saved)
`titles`                      | `titles`                    | one `<count>: <title>` per line
`ageTitles`                   | `age_titles`                | one `<days>: <prefix>` per line
`titleBlackList`              | `title_black_list`          | comma-separated words
`blackList`                   | `black_list`                | usernames, comma/newline separated
`getsFlairFrom`               | `gets_flair_from`           | comma-separated subs; leading `*` = all trusted subs except listed
`commentValidator`            | `comment_validator`         | regex (case-insensitive)
`boosterCheckCountThreshold`  | `booster_check_count_threshold` | number (0 disables)
`boosterCheckHoursThreshold`  | `booster_check_hours_threshold` | number (0 disables)
`boosterCheckMaxScore`        | `booster_check_max_score`   | number (0 disables)
`messageThresholds`           | `message_thresholds`        | one `<count>: <message>` per line (`\n` = newline) or JSON
`discordRoles`                | `discord_roles`             | one `<count>: <role ID>` per line, added in the subreddit's Discord server
`discordModContactText`       | `discord_mod_contact_text`  | text added to the bot's Discord confirmation requests
`botAliases`                  | *(new)*                     | old bot usernames that also count as tagging the bot
`confirmationDelaySeconds`    | *(new)*                     | seconds to wait before handling invocations and replies; 0 = immediately

Threshold maps also accept the legacy JSON objects, so values can be pasted
straight from `config/<sub>.json`. Values are validated when mods save them.

App settings (`npx devvit settings set <name>`):

Setting                    | Default                 | Meaning
-------------------------- | ----------------------- | -------
`hubSubreddit`             | `RegExrSwapBot`         | hosts the cross-subreddit overview pages
`superAdmins`              | `regexr`                | may run commands everywhere (no modmail), and run the import
`recentPartnerWindowHours` | `6`                     | `server.py` `TIMESTAMP_DELTA_THRESHOLD`
`ignoredBotUsernames`      | the legacy list         | never treated as a trade partner
`trustedSubreddits`        | *(empty)*               | subreddits that may use the bot, besides the hub and the trusted list in Redis
`discordBotToken`          | *(none; secret)*        | token of the Discord bot SwapBot uses on every server

## Fetch domains

The app fetches from these domains (`permissions.http` in `devvit.json`):

* `discord.com`: the Discord integration reads the configured channels of each
  linked Discord server, posts the bot's replies, and adds roles.
* `cdn.discordapp.com`: the legacy import file, only during the migration. The
  file (about 450 MB, too big for GitHub) is a Discord attachment, read through
  its link (see "Migrating the legacy data and settings"). Remove the domain after
  the import, here, in `devvit.json` and in README.md.

## Redis schema

All keys live in the global keyspace under `swapbot:v2:`; see
[`src/server/db/keys.ts`](src/server/db/keys.ts) for the authoritative list.
Post and comment IDs are stored without their `t3_`/`t1_` prefixes, usernames
lowercase.

Changing `KEY_PREFIX` (in `keys.ts` and `scripts/import_legacy_db.py`) starts a
new, empty database. Devvit can't list or delete keys in bulk, so the old keys
are simply never read again; those with an expiry disappear on their own.
`swapbot:v1` held the pre-launch test data.

Key                                        | Type   | Contents
------------------------------------------ | ------ | --------
`tx:<sub>:<platform>:<user>`               | hash   | `<postId>\|<commentId>\|<partner>` → `{"t": <unix secs>}` (Discord: channel, listing message, partner's Discord ID)
`legacy:<sub>:<platform>:<user>`           | string | legacy confirmation count
`usersubs:<platform>:<user>`               | hash   | subs the user has data in → `1`
`subusers:<sub>:<platform>`                | hash   | users with data in the sub → `1`
`txidx:<sub>:<platform>:<postId>:<commentId>` | hash | user → partner (used by `$remove`)
`alias:<platform>:<user>`                  | hash   | other platform → linked account
`config:<sub>` / `subs`                    | string / zset | config snapshots / known subs (score = heartbeat ms)
`trusted`                                  | hash   | subs that may use the bot → `1` (import) or `{"by", "at"}` (hub menu)
`dmadmins`                                 | hash   | `<user>\|<sub>` DM command admins → `1` (import) or `{"by", "at"}` (hub menu)
`meta:import-complete` / `meta:import-state` | string | the readiness flag / in-app import progress
`inv:t1_<commentId>` / `postinv:<postId>`  | string / hash | invocation status / open invocations of a post (expire)
`q:pending:<sub>` / `q:cmd:<sub>`          | zset   | delayed comments / DM commands for that sub's installation
`q:flair:<sub>` / `q:overview`             | zset   | usernames to refresh (score = not-before ms)
`q:flair-all:<sub>`                        | zset   | usernames for "refresh everyone's flair" (flair only)
`q:announce:<sub>`                         | zset   | JSON messages from the hub for that sub's modmail
`flairtemplates:<sub>` / `flairproblem:<sub>` | string | the sub's user flair template IDs (10 minutes) / mods were told about a flair problem (a day)
`installnotice:<sub>`                      | string | super admins were told about this installation (an hour)
`discord:servers`                          | hash   | sub → Discord server JSON (IDs only, no tokens; hub menu)
`q:discord-roles`                          | zset   | `<sub>\|<discordId>` role updates for the hub
`discord:pairing`                          | hash   | Discord ID → pending link request (code, Reddit username; 30 minutes)
`discord:pairing-count:<who>` / `discord:done:<messageId>` | string | daily link requests per Discord or Reddit account / handled Discord messages, or a trade outcome not yet announced (expire)

A user's score is `HLEN tx:...` + `legacy:...`, summed over the relevant subs
and over linked accounts on other platforms — the same rules as `server.py`.

## Differences from the legacy bot

* **No polling or comment tracking.** Archiving, the 1-day/7-day reminder
  replies, "stuck" comment blacklisting and the comments database are gone. A
  partner can confirm at any time until the post is archived.
* **One bot account.** Mod invites, claiming `r/<botname>` and wrong-bot detection
  are unnecessary; `botAliases` keeps old tags working. DM commands carry a
  subreddit (see above).
* **Removed comments.** Shadowban/removal checks use the comment's `removed`/`spam`
  state after `confirmationDelaySeconds`, for invocations as well as replies.
* **Trust is explicit.** Only trusted subreddits can use the bot; others get a
  "not authorized" reply. `*` flair sharing and the hub overview only count
  trusted subreddits (see above).
* **DM command admins are assigned on the hub.** Like the legacy `admins` lists
  (which RegExr controlled through the config files), they are per subreddit, and
  only hub moderators can change them. They are also the only moderators who can
  use the `$command` items of the mod menu, which the legacy bot didn't have.
* **Suspended partners** get the "not a real redditor" reply, reworded to cover
  suspended accounts: Devvit reports suspended and missing users the same way.
* **Sister subreddits update asynchronously**, within about a minute, instead of
  inline; the confirmation reply only lists users below the threshold on the
  current subreddit.
* **The hub overview page is rebuilt from the database**, which also fixes the
  legacy duplicate-line bug when a subreddit's display name was not lowercase.
* **Threshold DMs** (`messageThresholds`) are sent once per user, subreddit and
  count. The legacy code referenced an undefined `config` variable here, so
  these messages never went out; they will start going out after the migration.
* **Flair problems reach the mods.** swap.py only printed flair errors to its
  console. Reddit's flair endpoint quietly ignores a template the subreddit
  doesn't have, so SwapBot checks template IDs against the subreddit's user flair
  templates (cached for 10 minutes) and sets plain text flair instead when one is
  missing. That, and any flair update Reddit refuses, is logged and reported to the
  subreddit's mods by modmail, at most once a day. "Refresh a user's flair" reads
  the flair back and says when Reddit didn't apply it, and the settings page
  rejects template IDs the subreddit doesn't have.
* **Small fixes:** `u/` tags must be whole words (`menu/foo` is not a tag);
  `$remove` also finds AutoModerator-thread confirmations, accepts a link to the
  partner's reply, and only removes the trade between the linked comment's two
  users when several trades share an AutoModerator thread comment;
  `$transfer u/x u/x` is refused instead of deleting the user's history;
  `$transfer` keeps every old trade without a post ID (the legacy bot merged those
  with the same partner); `$transfer`'s help text no longer says `$add`; the
  singular flair word only drops a trailing `s`; and `commentValidator` is matched
  case-insensitively instead of lowercasing the regex (which broke escapes like
  `\S`).
* Unchanged on purpose: blacklisted users and users below `flairThreshold` get no
  flair, wiki update or threshold DM, exactly as before.
* **Discord.** The app now runs the Discord side too, with the same channels and
  texts, but:
  * one Discord bot serves every server (the legacy config allowed a bot per
    server);
  * it answers within about a minute (the legacy scripts checked every 10
    seconds);
  * linking works the other way round: the app account DMs the Reddit account a
    code, which the user posts back in the pairing channel (the separate Reddit
    pairing account is gone). This proves they hold both accounts, so nobody can
    take over someone else's Reddit history by getting them to answer a DM. The
    verified role is added as soon as the link is made, the Reddit account is told
    and can unlink by DM, three wrong codes cancel a request, and each day a
    Discord account can make five requests and a Reddit account receive three;
  * replies that would reveal or ping someone else's linked account, or post a
    Reddit username when someone unlinks, are worded generically;
  * only the partner the bot asked can confirm a trade, even if more people were
    tagged or the request was edited later (the legacy bot accepted anyone tagged);
  * messages from other bots, system messages and messages more than two days
    old are ignored, and feedback answers stop after three messages with
    "...and N more";
  * timed-out link requests are cleaned up correctly (the legacy bot used the
    user ID as the message ID);
  * Discord feedback lists show Reddit trades as "Reddit trade" links without
    the partner's Reddit username;
  * a new link refreshes the user's roles on every server and their flair
    everywhere their Discord trades count.
* **Not ported:** the r/edefinition easter egg and one-off maintenance scripts in
  `tools/` and `Discord/tools/`. Their main operations are covered by the mod menu
  and DM commands: `add_comment.py`, `assign_all_flair.py`, `remove_user.py`,
  `remove_username_pairing.py`, `announcement.py` and `copy_user.py` are mod menu
  items (see "DMs and moderator tools").

## Testing and verification status

`npm test` compiles `core/`, `db/`, `discord/` and the tests to CommonJS and runs
them with `node --test`. They drive the real business logic against in-memory
Redis, Reddit and Discord fakes that behave like Devvit and Discord (no DM
subjects, suspended users look missing, replies include the replied-to message
one level deep): invocation validation messages, delayed invocations and confirmations,
removed comments, the import gate, duplicate and concurrent trigger deliveries,
AutoModerator threads, duplicates and recent partners, deep replies (including
ones that start a new trade), trusted flair sharing between installations, the
"not authorized" reply on untrusted subreddits, managing the trusted list, wiki
and hub pages, threshold DMs, flair template checks and flair problem reports,
booster alerts, every DM command, inbox paging,
retry backoff, the in-app importer (command filtering, reading the file in
pieces with and without range support, resuming, retries, replaced files, gate,
backfills),
and the Discord integration (the server list, both steps of a Discord trade and
every legacy error reply, only the asked partner confirming, a failed reply being
sent again without recording twice, ignored bots and old messages, duplicates and
recent partners, feedback lists and their splitting, roles after Reddit and
Discord trades, linking with the code posted back on Discord, takeover attempts,
wrong codes, unlinking from either side, expiry and limits, skipped servers, and
the REST adapter's requests, message types, rate limits and missing members).

What was checked while writing this port (without network access to npm):

* `tsc --noEmit` passes against the **published `@devvit/web` 0.15.0 typings**
  (`@devvit/reddit`, `@devvit/redis`, `@devvit/shared`, …), including the
  menu/form responses typed as `UiResponse` and the settings validation responses.
* `devvit.json` validates against the official `config-file.v1.json` schema,
  and every trigger, task, menu item, form and setting maps to a route and a
  parser in the code.
* `scripts/import_legacy_db.py` was run on a sample legacy database; its import
  file was loaded through the in-app importer (also with one batch per step, and
  from a server that ignores range requests), and every user's count,
  transaction order and `$remove` index matched the legacy JSON. A sample
  Discord config came through as the Discord server list, without its tokens.
  With trades without a post ID added to the sample, the old import followed by
  a `--backfill` file gives every user the legacy count and the same database as
  the fixed import.

The bot has since run on a real test subreddit (confirmations, mod-menu forms
and DM lookups work), and Reddit has enabled global Redis for the app and
approved `discord.com`. Still to confirm on a real deployment (all isolated in
`src/server/devvit/` and `main.ts`): `getMessages` paging beyond one page,
`markAsRead()`, that the import host's domain is approved for `fetch` and its
range requests get through, and the Discord integration against real servers.
