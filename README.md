# SwapBot

SwapBot keeps track of completed trades on buy/sell/trade subreddits. When two
users finish a trade, one of them tags SwapBot and their trade partner in the
trade's thread, and the partner replies to confirm. Both users get credit: their
user flair shows how many trades they have confirmed, and each user's trades are
listed on the subreddit's wiki.

This is the new version of the SwapBot run by u/RegExr, rebuilt on Reddit's
Developer Platform. Every confirmation recorded by the old bot carries over.

## Getting started

SwapBot only works on subreddits on its trusted list.

1. Install SwapBot on your subreddit.
2. Have a moderator message u/RegExr to ask for the subreddit to be added.
3. Review the settings: Mod Tools → Installed apps → SwapBot → Settings.

Until the subreddit is added, SwapBot answers anyone who tags it with "this
subreddit is not authorized to use this bot". Subreddits that used the old SwapBot
are already on the list; ask u/RegExr for your old settings to copy over.

## Confirming a trade

1. Once both sides have received their end of the trade, one partner comments in
   the trade's thread, tagging SwapBot and the other partner:

   ```text
   u/SwapBot u/partner_name
   ```

2. SwapBot replies that the comment is being tracked.
3. The partner replies to that comment, for example "Confirmed, thanks!". SwapBot
   records the trade for both users and updates their flair.

Good to know:

* Only the tagged partner can confirm. Anyone tagged for a trade they didn't make
  should not reply, and should message the subreddit's moderators instead.
* One confirmation per trade, not per item: the same two users can confirm another
  trade after 6 hours.
* One of the two users must have written the post. Removed or deleted posts, and
  posts with words the subreddit blocks (such as giveaways), can't be used.
* Editing a comment does nothing. To fix a mistake, post a new comment.
* When something is wrong, SwapBot replies with the reason.

To look someone up, send u/SwapBot a private message with their username
(`u/name`) in the message. Add `r/subreddit` to get that subreddit's full list.

## For moderators

### Settings

Each setting is explained on the settings page. The main ones:

Setting                                         | What it does
----------------------------------------------- | ------------
Enable SwapBot                                  | Turn SwapBot off without uninstalling it
Flair word                                      | The word after the count, such as Swaps, Trades or Sales
Flair threshold                                 | Confirmations needed before SwapBot sets a user's flair and wiki page
Flair templates, titles and title prefixes      | Flair style and titles by score or account age
Also count confirmations from these subreddits  | Share counts with other SwapBot subreddits (`*` for all of them)
Old bot usernames                               | Your previous bot's username, so tagging it still works
Private messages by score                       | Message users when they reach a score
Flair-booster alert                             | Alert the moderators when a low-score user confirms many trades in a short time
Required comment format                         | A regular expression every confirmation comment must match

Flair template IDs come from Mod Tools → User flair ("Copy ID" on each template);
SwapBot checks them when you save the settings. If SwapBot can't update someone's
flair, for example because a template was deleted, it messages your mod team, at
most once a day.

### Mod menu

Every moderator can use:

* **SwapBot: refresh a user's flair**: recalculate a user's flair and wiki page
  from their confirmations.
* **SwapBot: process this comment** (on a comment SwapBot missed, for example one
  posted before SwapBot was installed): handle it as if it had just been posted.
  **SwapBot: process comments** in the subreddit's menu does the same from links:
  on each comment, choose Share, then Copy link, and paste the links (or comment
  IDs), one per line.

Your subreddit's SwapBot admins can also fix mistakes:

* **SwapBot: add a confirmation manually**: credit a user whose partner never
  replied.
* **SwapBot: remove this confirmation** (on the comment that tagged SwapBot):
  remove a trade from both users.
* **SwapBot: add legacy confirmations**: credit trades made before SwapBot.
* **SwapBot: transfer a user's history** to the user's new account.
* **SwapBot: refresh everyone's flair**: recalculate the flair of everyone with
  confirmations on the subreddit, for example after changing the flair settings.
  It runs in the background, about 30 users a minute, and doesn't change wiki
  pages or message anyone.
* **SwapBot: remove a user's history**: delete every confirmation a user has on
  the subreddit. Their trade partners keep their side of each trade.

SwapBot admins are moderators approved by u/RegExr; message u/RegExr to add one.
Anyone else gets "Only SwapBot admins are authorized to use this command". Admins
can also add, remove and transfer confirmations by private message to u/SwapBot
(`$add`, `$remove`, `$batch`, `$transfer`).

The mod menu also lists "legacy data import", "trusted subreddits", "DM command
admins", "Discord servers", "unlink a Discord account" and "message subreddits".
Those are for SwapBot's own team and only work on r/RegExrSwapBot. The transfer
tool's "on every subreddit" option is also only for SwapBot's team.

### Wiki pages

* `r/<your subreddit>/wiki/confirmations/<username>`: the user's trades on your
  subreddit.
* `r/RegExrSwapBot/wiki/confirmations/<username>`: the user's counts on every
  SwapBot subreddit.

## Discord (optional)

If your community also trades on Discord, SwapBot can work there too. Ask u/RegExr
to connect your server; SwapBot's Discord bot needs to be a member.

* **Confirmations channel:** tag your partner and link the listing. The partner
  replies to SwapBot's message to confirm, and the trade counts on your subreddit.
* **Pairing channel:** users link their Discord and Reddit accounts by posting
  their Reddit username, then the code SwapBot sends to that Reddit account.
  Linked accounts' trades count together. Posting "unpair" there, or sending
  "unlink discord" to u/SwapBot on Reddit, unlinks them.
* **Feedback channel:** tag a user to see their trades.
* **Roles:** set "Discord roles by score" to give roles as users reach a score.

## Privacy and terms

SwapBot stores what it needs to count trades: who traded, where the trade was
confirmed and when. Reddit usernames and Reddit trades appear on Discord only for
users who link their accounts themselves. See the
[Terms of Use](https://www.reddit.com/r/RegExrSwapBot/wiki/swapbot/terms) and the
[Privacy Policy](https://www.reddit.com/r/RegExrSwapBot/wiki/swapbot/privacy).

## How SwapBot uses the Developer Platform

* **Fetch domains:**
  * `discord.com`, for the Discord features above: reading the SwapBot channels
    of connected servers, posting replies and adding roles.
  * `cdn.discordapp.com`, only while moving from the old SwapBot: the app
    downloads the old bot's database once, from a file shared on Discord, because
    there is no other way to load data into the app's Redis. This domain is
    removed once the import is done.
* **Global Redis:** SwapBot keeps one database for every subreddit that uses it.
  Subreddits can share counts with each other, each user's overview page on
  r/RegExrSwapBot combines every subreddit, and the trusted list, DM command
  admins and Discord servers are managed in one place.

## Version history

* **2.0:** SwapBot moves to Reddit's Developer Platform. Confirmations from the old
  bot carry over, and linking a Discord account now uses a code sent to the Reddit
  account.

## Support

Message u/RegExr, or send modmail to r/RegExrSwapBot. Developer documentation is
in [DEVELOPING.md](DEVELOPING.md).
