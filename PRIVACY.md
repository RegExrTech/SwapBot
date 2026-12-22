# SwapBot privacy policy

*Last updated: December 1, 2026*

SwapBot is an app on Reddit's Developer Platform. It records trades confirmed
between users of participating subreddits and their Discord servers. It is run by
u/RegExr ("we").

## What SwapBot stores

*   **Confirmed trades.** For each trade: who traded (Reddit usernames, or Discord
    user IDs for trades confirmed on Discord), the subreddit, where the trade was
    confirmed (the Reddit post and comment, or the Discord channel and message),
    and when.
*   **Linked accounts**, only if you link them yourself: your Discord user ID and
    your Reddit username.
*   **Pending link requests**: your Discord user ID and username, the Reddit
    username you entered, a one-time code and how many wrong codes were posted.
    They are deleted after 30 minutes.
*   **History imported from the previous version of SwapBot**, which held the same
    kinds of data.
*   **Running data**: subreddit settings, cached moderator lists, work queues and
    logs. Private messages and Discord messages sent to the bot are read to answer
    them; only a marker that they were handled is kept, and it expires.

SwapBot does not collect email addresses, IP addresses, passwords or any other
personal information.

## Where it is shown

**On Reddit**, your trade count appears in your flair on participating subreddits,
and your confirmed trades are listed on the subreddit's `confirmations/<username>`
wiki page and on r/RegExrSwapBot. Anyone can ask the bot for a user's trades by
private message. This is the same information that is already public in the trade
threads.

**On Discord, only if you opt in through Discord.** SwapBot never shows your Reddit
username or your Reddit trades in Discord unless you link your accounts yourself:
you post your Reddit username in a server's account-linking channel, SwapBot sends
a code to that Reddit account by private message, and you post the code back in
the channel. After you link them:

*   the log channel of the server where you linked shows which Reddit account your
    Discord account is linked to;
*   on every Discord server that uses SwapBot, your roles, and the trade lists the
    bot posts there, include the trades you confirmed on that server's subreddit on
    Reddit. Reddit trades are shown as links to the Reddit thread, never with your
    Reddit trade partners' usernames;
*   your Discord trades count toward your Reddit flair and appear on your
    confirmation wiki pages as links to the Discord messages, without Discord
    usernames.

You can unlink at any time by posting "unpair" in the linking channel, or by
sending "unlink discord" to SwapBot's Reddit account. Roles you already received
are kept.

Trades confirmed on a Discord server are recorded under Discord user IDs and appear
in that server's trade lists, as they did with the previous bot.

## Who receives data

*   **Reddit**, because the app runs on, and stores its data with, Reddit's
    Developer Platform.
*   **Discord**, for servers that use the integration: the messages the bot posts
    and the roles it gives out, through Discord's API.

No one else. We don't sell data, use it for advertising, or use it to train AI
models.

## Keeping and deleting data

Trade records are kept as long as SwapBot runs, because they are the reputation
history these communities rely on. Moderators can remove individual confirmations.
To have your history or an account link removed, or for any question, send a
private message to u/RegExr.

## Changes

We may update this policy. The date at the top shows when it last changed.
